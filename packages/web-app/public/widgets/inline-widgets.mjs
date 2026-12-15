// The editor's inline widgets: controls drawn in the code and displays drawn under it.
//
//   slider(0.5, 0, 1)   a box slider before the call's name; dragging it rewrites the first argument
//   knob() toggle() button()                       ...and the other controls of that kind
//   steps("x . x .") sliders("...") matrix({...})   drawn IN PLACE of their call: the call's text
//   shiftreg("x . x x")                             folds away under the control (see makeFold)
//   xy()                                            a pad in a row under the line
//   .scope() .spectrum() .waveform() .imager()     the track's sound, from the engine's taps
//   .meter()                                        the track's level, before the call's name
//   .punchcard() .plot() .chroma()                  the pattern itself, from data the host works out
//   punchcard() spectrum() ... on their own line    drawn BEHIND the code (see drawBackground)
//   switcher(a, b, { on: 2 })                       nothing drawn: the pattern playing is lit in
//                                                   the code, the rest dimmed, and a click on one
//                                                   plays it (see the switcher section)
//
// How they are found and keyed: the evaluation and this editor run the same scan over the same
// text (pattern-core's widget-calls.mjs), so the position each call sits at when its buffer is
// evaluated is the key both sides use. beforeEval() drops a bookmark on every call it finds in the
// code being sent; afterEval() keeps the ones the host reports back and builds a widget at each.
// The bookmark moves with the text, and the key it was evaluated under stays its key until the next
// evaluation - so a widget keeps reaching its control however the code around it is edited.
//
// The buffer is the truth. A control's gesture writes its new value into the call - the same text
// an evaluation reads - and hands it to the host, whose store the call's signal reads, so it is
// heard without an evaluation. Typing a new number into the call moves the control to match.
//
// Every control is drawn at the size of the app's own control of its kind (see pattern-core's
// INPUT_SIZES and WIDGET_BOXES), and its corner drags it bigger or smaller: the size is written
// into the call when the hand lets go - `{ width, height }`, or `{ size }` for a square kind -
// only those options, the rest of the call as it was written.
//
// Nothing here is part of client.js's own state: the editor hands this module what it needs (the
// CodeMirror instance, its request helper, its clock mirror), and calls a few things back.

import * as M from './widget-math.mjs';
import { editOutsideHistory } from './history-rebase.mjs';
import { openTypeField } from './type-field.mjs';
import { SCALE_PATTERNED } from './scale-picker.mjs';

const INLINE_KINDS = new Set(['slider', 'knob', 'toggle', 'button', 'meter']);
const HARDWARE = new Set(['slider', 'knob', 'toggle', 'button', 'xy', 'pads', 'steps', 'matrix', 'sliders', 'switcher']); // what a MIDI controller moves
const TRACED = new Set(['steps', 'matrix', 'sliders']); // learned by tracing a rectangle on the controller

// The typing keyboard's keys for pads(), bottom row first, as a drum controller lays its pads out:
// pad 0 is z, pad 15 is 4. Fewer pads use fewer rows, from the bottom.
const PAD_KEY_ROWS = [['z', 'x', 'c', 'v'], ['a', 's', 'd', 'f'], ['q', 'w', 'e', 'r'], ['1', '2', '3', '4']];
const PAD_OF_KEY = new Map(PAD_KEY_ROWS.flatMap((row, r) => row.map((k, c) => [k, r * 4 + c])));
// How long a pad stays lit for a hit with no release of its own to wait for.
const PAD_FLASH_MS = 120;

// The pads the typing keyboard plays (its ⌨ on), one for the page: `{ w, hit(pad, down) }` or null.
let padsKeys = null;

/** Whether a pads() widget has the typing keyboard. */
export function padsKeyboardOn() {
  return !!padsKeys;
}

/** The typing keyboard leaves the pads it was playing. */
export function padsKeyboardOff() {
  padsKeys?.off();
}

/**
 * A key going down (`down`) or up while a pads() widget has the typing keyboard: true when it is
 * one of its pads' keys, which it hits (or lets go of).
 */
export function padsKey(key, down) {
  const pad = PAD_OF_KEY.get(String(key).toLowerCase());
  if (!padsKeys || pad === undefined || pad >= padsKeys.count()) return false;
  padsKeys.hit(pad, down);
  return true;
}
const AUDIO_KINDS = new Set(['scope', 'spectrum', 'waveform', 'imager', 'meter']);
const SQUARE_DISPLAYS = new Set(['imager', 'chroma']);

// The piano roll's box slider: the sideways travel for its whole range, a tenth of it with shift.
const BOX_SWEEP_PX = 170;
// The desk's and the device windows' knob: the upward travel for the whole range, and with shift.
const KNOB_SWEEP_PX = 150;
const KNOB_FINE_PX = 1200;

const FRAME_POLL_MS = 40;
const WINDOW_PREFETCH = 4; // cycles of headroom before a display's data runs out
const LEVEL_KEEP_MS = 20000;

// Learn mode (see learnControl): one for the whole page, whichever editor's control is clicked.
// `{ say, w, learner, unlisten, stopFor }` while on, else null.
let learning = null;

// Focus (see pattern-core's grid-focus.mjs): the steps(), matrix() or acid() a grid controller's
// free pads follow - `{ deck, at }`, one for the page, whichever editor it is in - and each editor's
// redraw of its rings when it moves.
let focusKey = null;
const focusRepaints = new Set();
const FOCUSABLE = new Set(['steps', 'matrix', 'kit', 'acid', 'seq']);
// Two presses on a kit() this close together are a double-click: they open its Kit's window.
const KIT_DOUBLE_MS = 350;

// A matrix(): the rows one written as nothing starts with in an s(), how many cells a row added
// has, and what a row added is named: after the last note, or the next of these not taken yet.
const MATRIX_SAMPLE_ROWS = ['bd', 'sd', 'hh', 'oh', 'cp', 'rim', 'lt', 'ht'];
const MATRIX_ADD_STEPS = 16;
function nextRowName(keys) {
  const nums = keys.filter((k) => /^\d+$/.test(k)).map(Number);
  if (nums.length === keys.length && nums.length) return String(Math.max(...nums) + 1);
  const free = MATRIX_SAMPLE_ROWS.find((n) => !keys.includes(n));
  if (free) return free;
  for (let i = keys.length + 1; ; i++) if (!keys.includes(`row${i}`)) return `row${i}`;
}
// A row's name as an object key: bare when it can be, quoted otherwise ("hh:3").
const keyText = (name) => (/^(?:[A-Za-z_$][\w$]*|\d+)$/.test(name) ? name : JSON.stringify(name));

// What learn asks the hand to move, by the kind of control waiting.
const MOVE_WHAT = {
  pads: 'the first pad',
  steps: 'the pad for its first cell',
  matrix: 'the pad for its first cell (top row, left)',
  sliders: 'the knob for its first bar',
  slider: 'a knob or fader',
  knob: 'a knob or fader',
  xy: 'an xy pad or two knobs',
  toggle: 'a key, pad or button',
  button: 'a key, pad or button',
  switcher: 'the pad for its first pattern, or turn a knob',
};

// Performance mode (see pattern-core's performance-learn.mjs), as the host tells it: `{ on, deck, label }` -
// on or off, and the open track. A binding written `{ midi: { performance: true } }` is followed only
// while it is on and its control is in the open track; and learn, while it is on, takes the controls of
// the open track only, writing that into what it learns. Each editor's repaint of its bindings when it changes.
let perf = { on: false, deck: null, label: null };
const perfRepaints = new Set();

/** Performance mode and the open track, from the host. */
export function setPerformanceState(s) {
  const next = { on: !!s?.on, deck: s?.deck ?? null, label: s?.label ?? null };
  if (next.on === perf.on && next.deck === perf.deck && next.label === perf.label) return;
  perf = next;
  for (const fn of perfRepaints) fn();
}

/** `{ on, deck, label }`: performance mode and the open track. */
export const performanceNow = () => ({ ...perf });

/** Whether learn mode is on. */
export function widgetLearnOn() {
  return !!learning;
}

/** Ends learn mode, if it is on. `said` puts "learn off" where its prompts went. */
export function endWidgetLearn(said = false) {
  learning?.stopFor(said);
}

let cssLoaded = false;
function loadCss() {
  if (cssLoaded || typeof document === 'undefined') return;
  cssLoaded = true;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('./inline-widgets.css', import.meta.url).href;
  document.head.append(link);
}

/**
 * One editor's widgets. `cm` is the CodeMirror instance, `calls` pattern-core's widget-calls.mjs,
 * `api(method, path, body)` the editor's request helper, `deck` which deck the buffer is.
 * `cyclePos()` is the deck's clock now, `cycleAtMs(ms)` the same at a wall-clock time, and
 * `isPlaying()` whether it runs. `probedSpans(from, to)` is the cells of the drawn rows the track
 * playing the block holding that range of the document is at now, as it reads them - rests too, and
 * under .rib(), .fast(), .rev() where the track goes rather than the transport - or null while the
 * grid has none to say; the ruler playheads follow it. `litSpans()` is what the playback highlighter is lighting in
 * this document right now, as `[from, to)` offsets: the folded controls light the cells whose
 * text it names, so a cell is lit when it sounds and not otherwise; `gridChanged()`, when given,
 * is told once a folded control's new row has reached the host, so the highlighter can fetch the
 * steps that row now makes (a set changes what sounds without an evaluation). `trackColor(label)`, when
 * given, is the color a track is drawn in across the app; without it a track takes its .color()
 * or its name's own from the palette. `listenHardware(fn)` hears the MIDI that moves the controls
 * (`{ type, device, channel, num, value }`, see pattern-core's widget-midi.mjs) until the function
 * it returns is called; `say(text)` puts learn mode's prompts where a person reads them, and
 * `say(text, 'done')` says learn mode is over (with nothing to say when `text` is empty).
 * `trackOfAt(index)` is the label of the track whose block holds that document index, or null:
 * what a control bound to a controller is lit in (see bindingColors). `evaluate()` runs the
 * buffer again, keeping its play state: what a click on a switcher()'s pattern does once the call
 * says it. `songScale()` is the song's key as setscale() set it, or null: the scale seq() picks
 * from when its call names none.
 */
export function createInlineWidgets({
  cm,
  calls,
  api,
  deck = 'a',
  cyclePos = () => 0,
  cycleAtMs = null,
  isPlaying = () => false,
  litSpans = () => [],
  probedSpans = () => null,
  gridChanged = null,
  trackColor = null,
  listenHardware = null,
  trackOfAt = null,
  say = null,
  onPadsKeys = null,
  evaluate = null,
  songScale = () => null,
  openDevice = null,
  typedValue = null,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
}) {
  loadCss();
  let widgets = []; // every live widget built from an evaluation, in document order
  let folds = []; // every folded control (steps, sliders, matrix), whether evaluated or not
  let backs = []; // the displays behind the code - a bare punchcard(), spectrum(), ... - in the order written
  let bg = null; // the canvas they are drawn on, behind the text: { canvas, ctx, width, height, left, still }
  let keys = []; // { kind, at, entry, mark } - the evaluated key of each folded call (see keyOf)
  let switchers = []; // every switcher() the last evaluation found (see the switcher section)
  const rows = new Map(); // line handle -> { lw, el } holding that line's block widgets
  let colors = null;
  let colorsAt = 0;
  let rafId = 0;
  let polling = false;
  let pendingRelayout = false;
  const frames = new Map(); // target -> latest frame
  const levels = new Map(); // target -> [{ ms, pk, l, r }]
  let over = new Set(); // targets the engine reports it could not tap (none today)
  let liveNow = {}; // plot at -> value right now
  const dataWin = { from: 0, to: 0, fetching: false };
  const FOLDED = new Set(calls.FOLDED_WIDGETS ?? ['steps', 'sliders', 'matrix']);
  // The seed and knobs each acid() line was thrown by, by the line's text: a fold is built again
  // whenever the buffer is evaluated, and its knobs have to keep moving the line they made.
  const acidSeeds = new Map(); // text -> { seed, knobs }
  // The kit() sounds held through a throw, by name: a fold is built again on every evaluation.
  const kitHeld = new Set();

  // ---------------------------------------------------------------------------- the code side

  // Where a widget's call starts: a bookmark's position, or a fold's - the start of its range when
  // the whole call folded, else the name just before the cells it covers (see foldRange).
  function startOf(w) {
    const found = w.mark?.find();
    if (!found) return null;
    const pos = found.from ?? found;
    if (!w.folded || callNameAt(w, pos)) return pos;
    const idx = cm.indexFromPos(pos);
    const before = cm.getRange(cm.posFromIndex(Math.max(0, idx - 400)), pos);
    // A dotted call is somebody else's method - but for `.seq(…)`, a track's seq() (see Sig#seq).
    const m = new RegExp(`(?:^|[^\\w$${w.kind === 'seq' ? '' : '.'}])(${w.kind}\\s*\\(\\s*)$`).exec(before);
    return m ? cm.posFromIndex(idx - m[1].length) : null;
  }

  // Whether the call's name is written at `pos`: the match of `name(` there, or null.
  function callNameAt(w, pos) {
    const m = /^([A-Za-z_$][\w$]*)\s*\(/.exec((cm.getLine(pos.line) ?? '').slice(pos.ch));
    return m && m[1] === w.kind ? m : null;
  }

  /** Whether a widget's call is still where its mark is. */
  function alive(w) {
    const pos = startOf(w);
    return !!pos && !!callNameAt(w, pos);
  }

  /**
   * Where a widget's call is now: `base` (the name's index), `open` (its paren, from base), every
   * argument (`args`, see callArgs), the ones a position names (`pos`), the options object
   * (`opts`, or null), and `close` - all of them offsets from base.
   */
  function locate(w) {
    const found = w.mark?.find();
    const pos = found ? startOf(w) : null;
    const m = pos ? callNameAt(w, pos) : null;
    if (!m) return null;
    const base = cm.indexFromPos(pos);
    // A call folded whole is exactly its fold's range; anything else - a call folded only as far as its
    // `seq(`, its options object left written beside it - is read far enough to close.
    const reach = () => {
      const last = Math.min(cm.lineCount() - 1, pos.line + 60);
      return { line: last, ch: (cm.getLine(last) ?? '').length };
    };
    const open = m[0].length - 1;
    const foldEnd = found.to && cm.indexFromPos(found.from) === base ? found.to : null;
    const read = calls.callParsedFolded(foldEnd ? cm.getRange(pos, foldEnd) : null, () => cm.getRange(pos, reach()), open);
    const text = read.text;
    const parsed = read.parsed ?? { close: -1, args: [] };
    const oi = calls.optionsIndex(w.kind, parsed.args);
    return {
      base,
      open,
      args: parsed.args,
      pos: calls.positionalArgs(w.kind, parsed.args),
      opts: oi >= 0 ? parsed.args[oi] : null,
      close: parsed.close,
      parsed,
      text,
    };
  }

  function replaceIdx(from, to, text) {
    const a = cm.posFromIndex(from);
    const b = cm.posFromIndex(to);
    if (cm.getRange(a, b) === text) return;
    cm.replaceRange(text, a, b, '+widget');
  }

  /**
   * Rewrites the call's positional arguments - `[[i, text], ...]` - inserting one that is not
   * written yet when it is the next in line. The options object, if any, stays where it is.
   */
  function writeArgs(w, texts) {
    const edits = argEdits(w, texts);
    if (!edits) return false;
    cm.operation(() => {
      // Back to front, so the earlier spans stay where they were measured.
      edits.sort((x, y) => y[0] - x[0]);
      for (const [from, to, text] of edits) replaceIdx(from, to, text);
    });
    return true;
  }

  // The `[from, to, text]` edits (document offsets) writeArgs makes, or null when the call is gone.
  function argEdits(w, texts) {
    const at = locate(w);
    if (!at) return null;
    const edits = [];
    for (const [i, text] of texts) {
      const a = at.pos[i];
      if (a) edits.push([at.base + a.from, at.base + a.to, text]);
      else if (i === at.pos.length) {
        if (at.pos.length) {
          const where = at.base + at.pos[at.pos.length - 1].to;
          edits.push([where, where, `, ${text}`]);
        } else {
          const where = at.base + at.open + 1;
          edits.push([where, where, at.opts ? `${text}, ` : text]);
        }
      }
    }
    return edits;
  }

  /** Rewrites the content of a positional argument that is a string literal. */
  function writeLiteral(w, text, argIndex = 0) {
    const at = locate(w);
    const a = at?.pos[argIndex];
    const lit = a && M.stringContent(a.text);
    if (!lit) return false;
    replaceIdx(at.base + a.from + lit.from, at.base + a.from + lit.to, text);
    return true;
  }

  /** Sets one option of the call (`{ size }`, `{ height }`), leaving everything else as written. */
  function writeOption(w, key, value) {
    const at = locate(w);
    if (!at || at.parsed.close < 0) return false;
    const e = calls.optionEdit(w.kind, at.parsed, key, value);
    cm.operation(() => replaceIdx(at.base + e.from, at.base + e.to, e.text));
    return true;
  }

  /** The number an option of the call says right now, or null. */
  function optionOf(w, key) {
    const at = locate(w);
    if (!at) return null;
    // A display's only argument is its options object.
    const text = at.opts?.text ?? (!w.input && at.args[0]?.text[0] === '{' ? at.args[0].text : null);
    return text ? calls.optionNumber(text, key) : null;
  }

  // What rowOptionOf says of an option written as a signal or a pattern: only the host can read it.
  const ON_HOST = Symbol('on the host');

  // A row's option - `mutate`, `deviation` - as its call says it now: the number written there, or,
  // written as anything else, what the evaluation found there - where the knob or slider it named
  // is set now (the hand keeps that control's call up to date), else the number it read. Null when
  // the call does not have it. A shiftreg()'s second argument is its `mutate`.
  function rowOptionOf(w, key, at = locate(w)) {
    if (!at) return null;
    const positional = w.kind === 'shiftreg' && key === calls.MUTATE_OPTION ? at.pos[1] : null;
    if (positional) {
      const v = M.literalNumber(positional.text);
      if (v !== null) return v;
    } else {
      const written = at.opts && new RegExp(`(?:^|[{,\\s])${key}\\s*:`).test(calls.optionsMask(at.opts.text));
      if (!written) return null;
      const v = calls.optionNumber(at.opts.text, key);
      if (v !== null) return v;
    }
    const opts = keyEntryOf(w)?.entry?.opts ?? {};
    const from = opts[`${key}From`];
    const control = from == null ? null : widgets.find((x) => x.at === from && !x.gone);
    const live = control ? numArg(locate(control), 0, null) : null;
    if (live !== null) return live;
    if (opts[`${key}Live`]) return ON_HOST;
    return Number.isFinite(opts[key]) ? opts[key] : null;
  }

  // A row's option at cycle `pos`, as rowOptionOf reads it - and, for one written as a signal or a
  // pattern (`{ mutate: cc(12) }`, "<0 0.1>"), as the host reads it there: MIDI, OSC and the
  // patterns live on the host. A promise of a number, or null.
  async function optionAt(w, key, pos) {
    const v = rowOptionOf(w, key);
    if (v !== ON_HOST) return v;
    const at = keyOf(w);
    if (at == null) return null;
    const res = await api('GET', `/api/widgets/option?deck=${deck}&at=${at}&key=${encodeURIComponent(key)}&pos=${pos}`);
    return Number.isFinite(res?.value) ? res.value : null;
  }

  // Writes `[from, to, text]` edits (document offsets) into the code as a gesture does, but outside
  // the undo history: these are the code's own changes - a row mutating - and undo steps over them.
  function writeQuietly(edits, w = null) {
    return edits?.length ? holdingFold(w, () => editOutsideHistory(cm, edits)) > 0 : false;
  }

  // The edits that make a row of cells read `next`: `edits` (mutateRow's, over the row's text) where
  // its text is written out, else the whole row written in place of its count.
  function rowEdits(w, r, next, edits) {
    if (r.abs >= 0) return edits.map((e) => [r.abs + e.from, r.abs + e.to, e.text]);
    return argEdits(w, [[0, quoteRow(next)]]);
  }

  // The key a widget's value goes to the host under: its own, for one built from an evaluation;
  // for a fold, the key the evaluation gave the call it covers - none until it has been evaluated.
  function keyOf(w) {
    if (!w.folded) return w.at;
    return keyEntryOf(w)?.at ?? null;
  }

  // What the evaluation said about a fold's call - `{ at, entry }` - or null before it has been.
  function keyEntryOf(w) {
    const start = startOf(w);
    if (!start) return null;
    const idx = cm.indexFromPos(start);
    return keys.find((x) => x.kind === w.kind && x.mark.find() && cm.indexFromPos(x.mark.find()) === idx) ?? null;
  }

  // One value in flight per widget, and the newest one waiting behind it: a drag makes more values
  // than any host needs, and the last one is the one that matters.
  // `release` says the hand has let go with this value, which ends a take a `.record()` on the
  // control is recording (see pattern-core's motion.mjs).
  function push(w, value, release = false) {
    const at = keyOf(w);
    if (at == null) return; // not evaluated yet: the code is all there is, and it has been written
    // A button's every edge, and every hit of a pad, reaches the host: none is a newer value of another.
    if (w.kind === 'button' || w.kind === 'pads') return pushEdge(w, at, value, release);
    const fold = FOLDED.has(w.kind);
    w.lastValue = value;
    // A fold's row has just been written, so where its text is goes with the value: a count
    // written out as cells has a text the evaluation never saw.
    w.want = { value, at, lit: fold ? evaluatedLit(w, at, textAt(w)) : undefined, release: release || !!w.want?.release };
    if (w.sending) return;
    const send = () => {
      const next = w.want;
      w.want = null;
      if (!next) {
        w.sending = false;
        return;
      }
      w.sending = true;
      const body = { deck, at: next.at, value: next.value, lit: next.lit };
      if (next.release) body.release = true;
      Promise.resolve(api('POST', '/api/widgets/set', body))
        .then((res) => {
          if (fold && res?.ok) gridChanged?.();
        })
        .catch(() => {})
        .finally(send);
    };
    send();
  }

  // Where a fold's text starts (textAt's) in the document as it was EVALUATED, which is what every
  // span the highlighter is handed counts in - it moves them with the code itself. The call was at
  // `at` then: an edit above it since (a row of sliders() above mutating to longer numbers) moved
  // the call and its text alike.
  function evaluatedLit(w, at, lit) {
    const start = startOf(w);
    if (lit === undefined || !start) return lit;
    const moved = cm.indexFromPos(start) - at;
    if (typeof lit === 'number') return lit - moved;
    return Object.fromEntries(Object.entries(lit).map(([k, v]) => [k, v - moved]));
  }

  // Runs `fn`, a write of the hand's, as an undo step of its own: not merged into a click made just
  // before it, nor the next one into it.
  function asOneStep(fn) {
    cm.changeGeneration(true);
    const out = fn();
    cm.changeGeneration(true);
    return out;
  }

  // Runs `fn`, a write that replaces a fold's whole text (a count written out as cells), with the
  // fold taking in what is written at its edges, so the new text stays folded rather than landing
  // beside it. Only for the length of the write: typed beside a fold, text stays outside it.
  function holdingFold(w, fn) {
    const mk = w?.folded ? w.mark : null;
    if (!mk) return fn();
    const was = [mk.inclusiveLeft, mk.inclusiveRight];
    mk.inclusiveLeft = mk.inclusiveRight = true;
    try {
      return fn();
    } finally {
      [mk.inclusiveLeft, mk.inclusiveRight] = was;
    }
  }

  // "add page" and "remove page" for a seq() or steps(), `times` over: the row's last page copied onto
  // its end, or taken off it, and `{ pages }` written to match (see pattern-core's pageEdits) - one
  // undo step, evaluated as an option's write is. False when there is nothing to do.
  function writePages(w, op, times = 1) {
    let done = 0;
    asOneStep(() => holdingFold(w, () => cm.operation(() => {
      for (let k = 0; k < times; k++) {
        const at = locate(w);
        const out = at && at.parsed.close >= 0 ? calls.pageEdits(w.kind, at.text, at.parsed, op) : null;
        if (!out) break;
        for (const e of out.edits) replaceIdx(at.base + e.from, at.base + e.to, e.text);
        done++;
      }
    })));
    if (!done) return false;
    w.dirty = true;
    evaluate?.();
    return true;
  }

  // Whether drawn step `i` of a row of `n` on `pages` pages begins a page after the first (see pattern-core's rowPages).
  const pageStart = (i, n, pages) => pages > 1 && i > 0 && i % calls.rowPages(n, pages).per === 0;

  // A button's every edge reaches the host, in order: a press is a trigger (see pattern-core's
  // triggers.mjs), so a tap shorter than a round trip is two edges, not a newest value. Each says
  // how long it waited here, which the host stamps the press back by.
  const clockMs = () => globalThis.performance?.now?.() ?? Date.now();
  function pushEdge(w, at, value, release) {
    w.lastValue = value;
    (w.edges ??= []).push({ at, value, release, t: clockMs() });
    if (w.sending) return;
    const send = () => {
      const next = w.edges.shift();
      if (!next) {
        w.sending = false;
        return;
      }
      w.sending = true;
      const body = { deck, at: next.at, value: next.value, ago: Math.max(0, clockMs() - next.t) / 1000 };
      if (next.release) body.release = true;
      Promise.resolve(api('POST', '/api/widgets/set', body)).catch(() => {}).finally(send);
    };
    send();
  }

  /** The hand let go of a control it moved: the last value again, saying so. */
  function release(w) {
    if (w.lastValue === undefined) return;
    push(w, w.lastValue, true);
  }

  // Where a fold's text starts in the document, for the host (see setWidgetValue's `lit`): the
  // row's content for steps()/sliders(), each row's by name for a matrix. Undefined when unknown.
  function textAt(w) {
    const at = locate(w);
    const a = at?.pos[0];
    if (!a) return undefined;
    if (w.kind === 'matrix' || w.kind === 'kit') {
      if (a.text[0] !== '{') return undefined;
      const rows = {};
      for (const r of calls.matrixRows(a.text, 0)) if (r.form === 'text' && !(r.key in rows)) rows[r.key] = at.base + a.from + r.from;
      return rows;
    }
    const src = calls.rowSource(a.text);
    if (src.form !== 'text') return undefined;
    return at.base + a.from + (a.text.length - a.text.trimStart().length) + src.from;
  }

  // ---------------------------------------------------------------------------- theme

  function theme() {
    const now = Date.now();
    if (colors && now - colorsAt < 1000) return colors;
    colorsAt = now;
    const css = win && doc ? win.getComputedStyle(doc.documentElement) : null;
    const v = (name, fallback) => (css?.getPropertyValue(name).trim() || fallback);
    colors = {
      accent: v('--accent', '#ff7a9c'),
      text: v('--text', '#d7dbe4'),
      dim: v('--text-dim', '#8189a0'),
      border: v('--border', '#262a34'),
      panel: v('--bg-panel', '#191c23'),
      bg: v('--bg', '#0e0f13'),
      ok: v('--ok', '#7ed896'),
      warn: v('--warn', '#ffcb6b'),
      err: v('--err', '#ff8080'),
      mono: v('--mono', 'ui-monospace, Menlo, monospace'),
    };
    colors.palette = M.trackPalette(colors.accent, colors.bg);
    return colors;
  }

  // Whether the browser can draw a .color() - a name it does not know is drawn the automatic way.
  const isColor = (x) => (win?.CSS?.supports ? win.CSS.supports('color', x) : true);

  // The color a display draws its track in: the track's .color(), or its name's own from the
  // theme's palette; the accent for a display that belongs to no track.
  function traceColor(w, c = theme()) {
    return colorOfTrack(w.entry?.track, c);
  }

  function colorOfTrack(track, c = theme()) {
    if (trackColor && track?.label) return trackColor(track.label) ?? c.accent;
    return M.resolveTrackColor(track, c.palette, { isColor, fallback: c.accent });
  }

  // ---------------------------------------------------------------------------- building

  function el(tag, cls) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }

  function sizeCanvas(w, canvas, width, height) {
    const dpr = win?.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    w.ctx = canvas.getContext?.('2d') ?? null;
    w.ctx?.setTransform?.(dpr, 0, 0, dpr, 0, 0);
    w.cw = width;
    w.ch = height;
  }

  // Pointer drags on a control: report every move, end on release. The moves are listened for on
  // the document, not on the control: each one rewrites the code, the editor redraws the line,
  // and an inline control is taken out of the page and put back - which drops a pointer capture,
  // and with it every move after the first.
  function onDrag(node, { down, move, up }) {
    node.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (down?.(e) === false) return;
      const onMove = (ev) => move?.(ev);
      const onUp = (ev) => {
        doc.removeEventListener('pointermove', onMove);
        doc.removeEventListener('pointerup', onUp);
        doc.removeEventListener('pointercancel', onUp);
        up?.(ev);
      };
      doc.addEventListener('pointermove', onMove);
      doc.addEventListener('pointerup', onUp);
      doc.addEventListener('pointercancel', onUp);
    });
    // Neither a click nor a double-click on a control is the editor's to see, and pressing one
    // leaves the keyboard where it was: in the code.
    node.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
    });
    node.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
  }

  // The resize gesture: a grip over the control's lower right corner - drawn only while hovered,
  // like the app's other grips - that drags the control bigger or smaller, previewed as the hand
  // moves and written into the call when it lets go. A square kind (knob, pad, stereo image,
  // pitch wheel) keeps its one `size`, whichever way the hand went further (see draggedSize); every
  // other kind takes each side from the hand's own travel along it and writes `{ width, height }`
  // (see draggedBox and pattern-core's WIDGET_BOXES).
  function addGrip(w, root, { axis = 'xy', key = 'size', range, current, preview, box = false }) {
    const grip = el('span', `iw-grip iw-grip-${axis}`);
    grip.title = box ? 'drag to resize - written into the code as { width, height }' : `drag to resize - written into the code as { ${key} }`;
    root.append(grip);
    let start = null;
    onDrag(grip, {
      down: (e) => {
        const r = root.getBoundingClientRect();
        start = { x: e.clientX, y: e.clientY, size: current(), box: { width: r.width, height: r.height } };
        if (box) {
          // A side the app's own CSS draws (a slider's height) starts from what is on screen.
          const s = start.size;
          start.size = { width: s.width ?? r.width, height: s.height ?? r.height };
        }
        grip.classList.add('dragging');
        doc.body.classList.add('iw-resizing');
        w.resizing = true;
      },
      move: (e) => {
        if (!start) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (box) {
          const next = M.draggedBox(start.size, start.box, dx, dy, calls.WIDGET_BOXES[w.kind]);
          if (w.previewBox && next.width === w.previewBox.width && next.height === w.previewBox.height) return;
          w.previewBox = next;
          preview(next);
        } else {
          const next = M.draggedSize(start.size, start.box, dx, dy, axis, range);
          if (next === w.previewSize) return;
          w.previewSize = next;
          preview(next);
        }
        w.marker()?.changed?.();
      },
      up: () => {
        grip.classList.remove('dragging');
        doc.body.classList.remove('iw-resizing');
        w.resizing = false;
        if (box) {
          const next = w.previewBox;
          w.previewBox = null;
          if (start && next && (next.width !== start.size.width || next.height !== start.size.height)) writeSize(w, next);
        } else {
          const next = w.previewSize;
          w.previewSize = null;
          if (start && next != null && next !== start.size) writeOption(w, key, next);
        }
        start = null;
        w.dirty = true;
      },
    });
    return grip;
  }

  // The size a square control is drawn at: mid-drag, what the hand is showing; otherwise what its
  // call says, or the kind's default.
  function inputSize(w) {
    if (w.previewSize != null) return w.previewSize;
    return calls.widgetSize(w.kind, optionOf(w, 'size'));
  }

  // The `{ width, height }` a box kind is drawn at: mid-drag what the hand shows, otherwise what
  // its call says (a lone `{ size }` or `{ height }` counting as it always did), or the default.
  function boxOf(w) {
    if (w.previewBox) return w.previewBox;
    return calls.widgetBox(w.kind, (k) => optionOf(w, k) ?? w.entry?.opts?.[k] ?? null);
  }

  // The row a steps() or sliders() call draws, and how a new row is written back: the content of
  // its string in place, or - for a count, or nothing written - the whole row as a string where
  // the count was (see pattern-core's rowSource). `fill(n)` makes the n cells a count stands for.
  // `abs` is where the row's text starts in the document, or -1 when it isn't written out.
  function rowOfCall(w, fill) {
    const at = locate(w);
    const a = at?.pos[0];
    const src = calls.rowSource(a?.text);
    if (src.form === 'text') {
      const lead = a.text.length - a.text.trimStart().length;
      return { text: src.text, abs: at.base + a.from + lead + src.from, write: (next) => writeLiteral(w, next) };
    }
    const n = src.form === 'count' ? src.count : calls.DEFAULT_CELL_COUNT;
    return { text: fill(n), abs: -1, write: (next) => holdingFold(w, () => writeArgs(w, [[0, quoteRow(next)]])) };
  }

  // The lit spans that fall inside a fold's call, document-absolute - what its cells can be lit
  // by. Read before locating the call, so a fold nothing is lighting costs nothing per tick.
  function litWithin(w) {
    const spans = litSpans();
    if (!spans.length) return spans;
    const found = w.mark?.find();
    if (!found?.from || !found.to) return [];
    const from = cm.indexFromPos(found.from);
    const to = cm.indexFromPos(found.to);
    return spans.filter(([a, b]) => a >= from && b <= to);
  }

  // The cell of a row the track's own reading has playing now, for its ruler's playhead: its index
  // in `cells` (parseCells' read of the row's text, which starts at `abs`), null when no cell of
  // the row is playing (a row the track does not play has no playhead), undefined when there is no
  // reading to follow yet - the row is not written out, or the grid has not said - and the playhead
  // counts steps from the clock instead.
  function probedCell(w, abs, cells) {
    if (abs < 0) return undefined;
    const found = w.mark?.find();
    if (!found?.from || !found.to) return undefined;
    const from = cm.indexFromPos(found.from);
    const to = cm.indexFromPos(found.to);
    const spans = probedSpans(from, to);
    if (spans == null) return undefined;
    const lit = M.litCells(spans.filter(([a, b]) => a >= from && b <= to), abs, cells);
    return lit.length ? lit[0] : null;
  }

  // Lights the cells (`'now'`) whose text is sounding, as the highlighter would light the text
  // under the fold; `els` are the cells' elements. Cheap when nothing changed.
  function lightCells(w, els, on) {
    const key = on.join(',');
    if (key === w.lit) return;
    w.lit = key;
    const set = new Set(on);
    els.forEach((c, i) => c.classList.toggle('now', set.has(i)));
  }

  const quoteRow = (text) => `"${String(text).replace(/["\\]/g, '\\$&')}"`;

  // A cell's tooltip: where it is and what it does - the only words the grid carries.
  function cellTitle(rowKey, i, count, token) {
    const where = `${rowKey ? `${rowKey} · ` : ''}step ${i + 1} of ${count}`;
    return `${where}: ${token ?? 'rest'} - click to switch, drag to paint; right-click to randomize or edit as text`;
  }

  // A grid's cells: `--iw-cell` wide and `--iw-cell-h` tall.
  function cellSize(node, b) {
    node.style.setProperty('--iw-cell', `${b.width}px`);
    node.style.setProperty('--iw-cell-h', `${b.height}px`);
  }

  // An inline control's box: its width, and its height only when the call gives one (otherwise
  // the app's own CSS draws it), its text centered in whatever height it has.
  function sizeBox(node, b) {
    node.style.width = `${b.width}px`;
    node.style.height = b.height == null ? '' : `${b.height}px`;
    node.style.lineHeight = b.height == null ? '' : `${Math.max(0, b.height - 4)}px`;
  }

  // A finished drag's size, written into the call: both sides, and a lone `size` they now replace.
  function writeSize(w, box) {
    const keys = calls.sizeKeys(w.kind);
    cm.operation(() => {
      for (const k of keys.write) writeOption(w, k, box[k]);
      for (const k of keys.drop) {
        const at = locate(w);
        if (!at || at.parsed.close < 0) continue;
        const e = calls.optionDrop(w.kind, at.parsed, k);
        if (e) replaceIdx(at.base + e.from, at.base + e.to, e.text);
      }
    });
  }

  function build(entry, mark) {
    const w = {
      kind: entry.kind, at: entry.at, entry, mark, input: !!calls.INPUT_WIDGETS?.includes(entry.kind),
      inline: INLINE_KINDS.has(entry.kind), folded: false, dirty: true,
    };
    const make = BUILDERS[entry.kind];
    if (!make) return null;
    w.el = make(w);
    w.el.classList.add('iw', `iw-${entry.kind}`);
    if (!w.el.title) w.el.title = entry.kind;
    if (w.inline) {
      // The widget rides a bookmark of its own, just before the name; the plain one keeps the key.
      w.widgetMark = cm.setBookmark(mark.find(), { widget: w.el, insertLeft: false, handleMouseEvents: true });
    }
    w.marker = () => w.widgetMark ?? rows.get(anchorLine(w))?.lw ?? null;
    // While learning, a press on a control picks it to learn instead of moving it: taken here, in
    // the capture phase, before the control's own drag hears it.
    if (HARDWARE.has(w.kind)) {
      w.el.addEventListener('pointerdown', (e) => {
        if (!learning || e.button !== 0) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        learnControl(w);
      }, true);
    }
    return w;
  }

  // What the call says of `mutate` now (see pattern-core's mutateWritten), or null if it is gone.
  function mutateWritten(w) {
    const at = locate(w);
    return at ? calls.mutateWritten(w.kind, at.parsed) : null;
  }

  // Writes `mutate` into the call as a gesture does (one undo step), or takes it out for null.
  function setMutate(w, p) {
    const at = locate(w);
    if (!at || at.parsed.close < 0) return false;
    const e = calls.mutateEdit(w.kind, at.parsed, p);
    if (!e) return false;
    cm.operation(() => replaceIdx(at.base + e.from, at.base + e.to, e.text));
    return true;
  }

  function destroy(w) {
    w.dispose?.();
    w.widgetMark?.clear();
    if (!w.folded) w.mark?.clear();
    w.el?.remove();
    w.gone = true;
  }

  // ---- input controls

  function rangedState(w) {
    const at = locate(w);
    const e = w.entry ?? {};
    const min = numArg(at, 1, e.min ?? 0);
    const max = numArg(at, 2, e.max ?? 1);
    const step = at?.pos[3] ? M.literalNumber(at.pos[3].text) : e.step ?? null;
    const value = numArg(at, 0, w.value ?? e.value ?? min);
    // The curve the control turns on, from its options (see pattern-core's widgets.mjs).
    const c = e.opts?.curve;
    const curve = c && c !== 'lin' ? { curve: c, curveExp: e.opts.curveExp ?? 2 } : null;
    return { min, max, step, value, curve };
  }

  // A ranged control's value as its 0..1 position, and back, along its curve when it has one.
  const posOf = (s) => (s.curve && calls.positionOnCurve ? calls.positionOnCurve({ min: s.min, max: s.max, ...s.curve }, s.value) : M.positionOf(s.value, s.min, s.max));
  const valAt = (s, t) => (s.curve && calls.valueOnCurve ? calls.valueOnCurve({ min: s.min, max: s.max, ...s.curve }, Math.min(1, Math.max(0, t))) : M.valueAt(t, s.min, s.max));

  // The option a value is on, for a knob or slider written straight into a control that picks from
  // a list (its index rounded, as the engines read it) - or null on any other control.
  function listOptionAt(w, v) {
    const options = w.entry?.options;
    if (!Array.isArray(options) || !options.length) return null;
    return options[Math.min(options.length - 1, Math.max(0, Math.round(Number(v))))];
  }

  function numArg(at, i, fallback) {
    const a = at?.pos[i];
    if (!a) return fallback;
    const v = M.literalNumber(a.text);
    return v === null ? fallback : v;
  }

  function setRanged(w, value) {
    const s = rangedState(w);
    const v = M.snapValue(value, s.min, s.max, s.step);
    const decimals = M.decimalsFor(s.min, s.max, s.step);
    const text = calls.formatNumber(v, decimals);
    if (Number(text) === s.value && at0(w)) return;
    w.value = Number(text);
    writeArgs(w, [[0, text]]);
    push(w, w.value);
    w.dirty = true;
  }
  // Whether the call already writes its value out (a bare `knob()` has none to keep as it is).
  const at0 = (w) => !!locate(w)?.pos[0];

  // A ranged control's double-click: a value typed over `anchor` (see type-field.mjs), written
  // into the call as a drag writes it. A number in the control's range, or - on a control handed
  // to one that picks from a list - an option's name (see pattern-core's units.mjs typedValue).
  function onType(node, w, anchor, text) {
    node.addEventListener('dblclick', () => {
      if (learning || !typedValue) return;
      const s = rangedState(w);
      openTypeField(anchor, {
        text: text(),
        doc,
        win,
        parse: (typed) => {
          const r = typedValue(typed, { min: s.min, max: s.max, step: s.step, options: w.entry?.options?.length ? w.entry.options : null });
          return r && Number.isFinite(r.value) ? r.value : null;
        },
        commit: (v) => {
          if (w.gone) return;
          setRanged(w, v);
          release(w);
        },
        // The keyboard goes back to the code, where a drag on the control leaves it.
        onClose: (away) => { if (!away) cm.focus?.(); },
      });
    });
  }

  // What a knob or fader on a controller does to a slider or a knob: the drag's own moves, with
  // the control held while it turns (see hardware below).
  function rangedHand(w, root) {
    return {
      move: (_axis, p) => setRanged(w, valAt(rangedState(w), p)),
      position: () => posOf(rangedState(w)),
      press() {
        w.dragging = true;
        root.classList.add('dragging');
      },
      release() {
        w.dragging = false;
        root.classList.remove('dragging');
        release(w);
      },
      flip() {},
    };
  }

  // The loop ruler of a row of steps that loops (acid(), seq()), as the piano roll's loop bar: the
  // loop drawn as one bar, dragged by its body to move it and by either end to stretch it; a drag
  // off it draws a new one. Only the hand's sideways place counts once it has started, so it can
  // wander off the row. `read()` is the row's text and `write(next)` writes it; the caller makes
  // the ruler's cells (`els`, one a step), and `show(text)` puts the bar over the loop the text
  // says, giving that back.
  function loopRuler(ruler, read, write, loopOf = calls.acidLoop, setLoop = calls.setAcidLoop) {
    const bar = el('span', 'iw-acid-loopbar');
    ruler.append(bar);
    // While the deck plays, a mark over the step playing now, hits or not (see `play`).
    const head = el('span', 'iw-acid-playhead');
    head.hidden = true;
    const EDGE_PX = 6;
    const lr = { bar, els: [], at: null, now: null };
    // The playhead over step `lr.now`, or hidden: moved, never sized by the row, so nothing reflows.
    const placeHead = () => {
      const c = lr.now == null ? null : lr.els[lr.now];
      if (c && head.parentNode !== ruler) ruler.append(head);
      head.hidden = !c;
      if (!c) return;
      const left = `${c.offsetLeft}px`;
      const width = `${c.offsetWidth}px`;
      if (head.style.left !== left) head.style.left = left;
      if (head.style.width !== width) head.style.width = width;
    };
    // The step playing at cycle position `pos` while `running` - or, given `stepAt`, the one it says
    // (seq()'s mono row, pushed) - marked on the ruler. A step is 1/(the row's steps) of a cycle and
    // the loop's steps play over and over from cycle 0, as acid(), kit() and seq() play them.
    // `probed()`, when given, is what the track's own reading says (see probedCell): a step, or null
    // for none, wins over the count; undefined leaves it to the count.
    lr.play = (pos, running, stepAt = null, probed = null) => {
      let step = null;
      const probe = running && lr.els.length ? probed?.() : undefined;
      if (probe !== undefined) step = probe;
      else if (running && lr.els.length) {
        if (stepAt) step = stepAt(pos);
        else {
          const { from, to } = loopOf(read());
          const span = Math.max(1, to - from);
          const g = Math.floor(pos * lr.els.length + 1e-9);
          step = from + (((g % span) + span) % span);
        }
      }
      lr.now = step;
      placeHead();
    };
    // The loop's bar, from its first step's left edge to its last step's right; none when the
    // whole row loops. Placed again every frame it is drawn, since it is measured from the steps
    // and they have no place until the widget is on the page.
    lr.place = () => {
      bar.hidden = !lr.at;
      if (!lr.at) return placeHead();
      const first = lr.els[lr.at.from];
      const last = lr.els[lr.at.to - 1];
      const left = `${first.offsetLeft}px`;
      const width = `${last.offsetLeft + last.offsetWidth - first.offsetLeft}px`;
      if (bar.style.left !== left) bar.style.left = left;
      if (bar.style.width !== width) bar.style.width = width;
      placeHead();
    };
    lr.show = (text) => {
      const loop = loopOf(text);
      lr.at = (loop.from === 0 && loop.to === lr.els.length) || !lr.els.length ? null : loop;
      lr.place();
      return loop;
    };
    // The step under x: past either end, the end step; in a beat gap, the nearer side.
    const stepAt = (x) => {
      let best = 0;
      let bestD = Infinity;
      lr.els.forEach((c, i) => {
        const r = c.getBoundingClientRect();
        const d = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
        if (d < bestD) { bestD = d; best = i; }
      });
      return best;
    };
    // What a press at x takes hold of: an end of the loop, its body, or nothing (a new loop).
    const holdAt = (x) => {
      const loop = loopOf(read());
      const n = lr.els.length;
      if (!n || (loop.from === 0 && loop.to === n)) return 'new';
      const left = lr.els[loop.from].getBoundingClientRect().left;
      const right = lr.els[loop.to - 1].getBoundingClientRect().right;
      if (Math.abs(x - left) <= EDGE_PX) return 'from';
      if (Math.abs(x - right) <= EDGE_PX) return 'to';
      return x > left && x < right ? 'move' : 'new';
    };
    let grip = null;
    const loopTo = (e) => {
      if (!grip) return;
      const n = lr.els.length;
      const i = stepAt(e.clientX);
      let from;
      let to;
      if (grip.kind === 'new') [from, to] = [Math.min(grip.anchor, i), Math.max(grip.anchor, i) + 1];
      else if (grip.kind === 'from') [from, to] = [Math.min(i, grip.to - 1), grip.to];
      else if (grip.kind === 'to') [from, to] = [grip.from, Math.max(i + 1, grip.from + 1)];
      else {
        const len = grip.to - grip.from;
        from = Math.max(0, Math.min(n - len, grip.from + i - grip.at));
        to = from + len;
      }
      write(setLoop(read(), from, to));
    };
    onDrag(ruler, {
      down: (e) => {
        if (!lr.els.length) return false;
        const loop = loopOf(read());
        const kind = holdAt(e.clientX);
        grip = { kind, anchor: stepAt(e.clientX), at: stepAt(e.clientX), from: loop.from, to: loop.to };
        ruler.classList.add('dragging');
        if (kind === 'new') loopTo(e);
        return true;
      },
      move: loopTo,
      up: () => {
        grip = null;
        ruler.classList.remove('dragging');
      },
    });
    // The pointer says what a press would take hold of.
    ruler.addEventListener('pointermove', (e) => {
      if (grip) return;
      const kind = holdAt(e.clientX);
      ruler.style.cursor = kind === 'move' ? 'grab' : kind === 'new' ? 'crosshair' : 'ew-resize';
    });
    return lr;
  }

  // A slider in the head of acid() or seq(): the value where the hand is across the box, from a
  // press anywhere in it and on through a drag. `spec` is `{ key, min, max, step }`, read at each
  // press; `hold()` is what a press keeps for its drag, and `set(v, held, raw)` what a value does
  // (`raw` the value where the hand is, before it is rounded to a step), and `done(moved)` the
  // let-go. With `jump` false a press sets nothing until the hand moves, so a click or a
  // double-click (to type a value) leaves the value as it was; while `locked()` it takes no hand. The
  // drag is measured against the box as it was pressed: the box can change size under the hand
  // (more steps, a wider widget). `show(v)` draws a value.
  function headSlider(head, spec, { hold, set, done = null, jump = true, locked = null }) {
    const box = el('span', 'pr-box-slider iw-acid-box');
    const fill = el('span', 'pr-box-fill');
    const val = el('span', 'pr-box-val');
    box.append(fill, val);
    head.append(box);
    let held = null;
    const setAt = (e) => {
      const r = held.rect;
      const t = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
      const v = spec.min + t * (spec.max - spec.min);
      set(spec.step ? Math.round(v) : v, held.data, v);
    };
    onDrag(box, {
      down: (e) => {
        if (locked?.()) return false;
        held = { rect: box.getBoundingClientRect(), data: hold(), x: e.clientX, moved: jump };
        box.classList.add('dragging');
        if (jump) setAt(e);
        return true;
      },
      move: (e) => {
        if (!held) return;
        if (!held.moved && Math.abs(e.clientX - held.x) < 3) return;
        held.moved = true;
        setAt(e);
      },
      up: () => {
        const moved = !!held?.moved;
        held = null;
        box.classList.remove('dragging');
        done?.(moved);
      },
    });
    return {
      box,
      // `text`, when given, is what the value reads as (written as wide whatever the value).
      show(v, width = String(spec.max).length, text = null) {
        const span = spec.max - spec.min;
        fill.style.width = `${span > 0 ? ((Math.min(spec.max, v) - spec.min) / span) * 100 : 0}%`;
        // Fixed width, so the box holds still while it is dragged.
        val.textContent = `${spec.key} ${text ?? (spec.step ? String(v).padStart(width, ' ') : v.toFixed(2))}`;
      },
    };
  }

  // The head options seq() and acid() share (see pattern-core's seqOption): `{ root, span }`, as the
  // call writes them, a pattern or a signal in them, or a head slider under the hand - read here
  // (`reachNow`), drawn by two sliders (`mountReach`) and written back into the call (`writeOpt`).
  // `keys` are the options the head drives (`fractional` the ones that are not whole numbers); `home`
    // is acid()'s default root, the scale's own.
  function headOptions(w, { kind, keys, home = false, fractional = [] }) {
    let rootEl = null;
    let spanEl = null;
    // The options the head writes (seq: `{ pulses }`, `{ rotate }`, `{ root }`, `{ span }` and
    // `{ mono: false }`; acid: `{ root }` and `{ span }`), each left out at its default (pulses has
    // none: written, it is the loop's rhythm, and an edit by hand takes it out - see seq's own). They
    // change what an evaluation reads, so the code is evaluated once a value is set (a drag's at its
    // let-go).
    const optionsAt = () => {
      const at = locate(w);
      return at && at.parsed.close >= 0 ? at : null;
    };
    const writeOpt = (key, value, evaluateNow = true) => {
      const at = optionsAt();
      const edit = at && calls.optionWrite(kind, at.parsed, key, value);
      if (!edit) return;
      cm.operation(() => replaceIdx(at.base + edit.from, at.base + edit.to, edit.text));
      w.dirty = true;
      if (evaluateNow) evaluate?.();
    };
    // Several options as one edit: each written into the call's text as the one before left it.
    const writeOpts = (pairs, evaluateNow = true) => {
      const at = optionsAt();
      if (!at) return;
      let text = cm.getRange(cm.posFromIndex(at.base), cm.posFromIndex(at.base + at.parsed.close + 1));
      for (const [key, value] of pairs) {
        const parsed = calls.callArgs(text, at.open);
        const edit = parsed && calls.optionWrite(kind, parsed, key, value);
        if (edit) text = text.slice(0, edit.from) + edit.text + text.slice(edit.to);
      }
      cm.operation(() => replaceIdx(at.base, at.base + at.parsed.close + 1, text));
      w.dirty = true;
      if (evaluateNow) evaluate?.();
    };
    const optOf = (key) => {
      const at = optionsAt();
      return at?.opts ? calls.optionNumber(at.opts.text, key) : null;
    };
    // A head slider's value while the hand is on it (see optionSlider), else null.
    let dragged = null;
    const handOf = (key) => (dragged?.key === key && dragged.value != null ? dragged.value : null);
    // A root or span the code writes as a pattern or a signal - "<36 41>", a knob(), an lfo - is
    // the code's: its slider shows what it reads now and takes no hand, as any control the code
    // drives. What it reads is the knob's place, or asked of the host (see optionAt) at most every
    // DRIVEN_POLL_MS.
    const DRIVEN_POLL_MS = 150;
    const drivenNow = { root: null, span: null, pulses: null, rotate: null };
    let drivenAsked = 0;
    const drivenOf = (key) => {
      const at = optionsAt();
      if (!at?.opts) return false;
      const written = new RegExp(`(?:^|[{,\\s])${key}\\s*:`).test(calls.optionsMask(at.opts.text));
      return written && calls.optionNumber(at.opts.text, key) === null;
    };
    const askDriven = () => {
      const now = Date.now();
      if (now - drivenAsked < DRIVEN_POLL_MS) return;
      drivenAsked = now;
      for (const key of keys) {
        if (!drivenOf(key)) continue;
        Promise.resolve(optionAt(w, key, cyclePos()))
          .then((v) => {
            if (!Number.isFinite(v) || w.gone) return;
            const next = fractional.includes(key) ? v : Math.round(v);
            if (drivenNow[key] !== next) {
              drivenNow[key] = next;
              w.dirty = true;
            }
          })
          .catch(() => {});
      }
    };
    // The scale the row plays in: the `.scale("...")` written straight after the call, else the
    // song's, else C minor (see signal.mjs's acidSongScale). One written as a pattern is not known
    // here, and the song's stands in for it. The call's text is read on past its close for it (a
    // call folded whole is read only as far as its close, see locate).
    const scaleNow = () => {
      const fallback = songScale?.() ?? 'c minor';
      const at = optionsAt();
      if (!at) return fallback;
      const last = Math.min(cm.lineCount() - 1, cm.posFromIndex(at.base + at.parsed.close).line + 20);
      const text = cm.getRange(cm.posFromIndex(at.base), { line: last, ch: (cm.getLine(last) ?? '').length });
      const arg = calls.trailingScale(text, at.parsed.close)?.arg?.text ?? '';
      const lit = M.stringContent(arg);
      return lit && !SCALE_PATTERNED.test(lit.text) ? lit.text : fallback;
    };
    // Where the heights start and how far they reach, as the code says them or by default (see
    // seq.mjs's seqReach): for seq, root 60 and two octaves of the scale; for acid, the scale's own
    // root in the acid register and two octaves of the scale.
    const defaultRoot = () => {
      if (!home) return calls.SEQ_ROOT;
      try {
        return calls.seqReach(calls.acidScale(scaleNow()), { home: true }).root;
      } catch {
        return calls.seqReach('c minor', { home: true }).root;
      }
    };
    const reachNow = () => {
      const root = handOf('root') ?? (drivenOf('root') ? drivenNow.root : optOf('root'));
      const span = handOf('span') ?? (drivenOf('span') ? drivenNow.span : optOf('span'));
      let size = 7;
      try {
        size = calls.parseScaleName(scaleNow()).intervals.length;
      } catch {
        // a scale this side cannot read: a mode's seven steps stand in for it
      }
      return {
        root: Number.isFinite(root) ? Math.min(127, Math.max(0, Math.round(root))) : defaultRoot(),
        span: Number.isFinite(span) ? Math.max(1, Math.round(span)) : 2 * size,
        size,
      };
    };
    // A move of a head slider, kept for the header's capture as a device control moved by hand is
    // (the hosts' seqMove): the capture writes its take as the option, a knob() with a .record().
    const moved = (spec, v) => {
      const at = keyOf(w);
      if (at == null) return;
      Promise.resolve(api('POST', '/api/seqMove', { deck, at, option: spec.key, min: spec.min, max: spec.max, value: v })).catch(() => {});
    };
    const rootSpec = { key: 'root', min: 0, max: 127, step: 1 };
    const spanSpec = { key: 'span', min: 0, max: 28, step: 1 };
    // A head slider for an option: a drag draws and plays its value as it goes (the host plays it
    // ahead of the code, see pattern-core's setSeqHand) and writes it at the let-go - an option
    // written into a call that had none changes what folds, which a write under the hand would
    // pull away from it - left out at `fallback()` (null: never). A click alone writes nothing.
    // One the code drives with a pattern or a signal shows what it reads and takes no hand.
    // `jump` sets a press at once (acid's knobs do); `held()` is more for the drag to keep, and
    // `live(v, held)` what a value is played as while the hand moves it; `current()` is the value to
    // learn when `now()` says the code has none written.
    const optionSlider = (container, spec, { now, fallback, show, jump = false, held = null, live = null, current = null }) => {
      const el = headSlider(container, spec, {
        jump,
        locked: () => drivenOf(spec.key),
        hold: () => (dragged = { key: spec.key, value: null, fallback: fallback(), ...(held?.() ?? {}) }),
        set: (raw, d) => {
          // Written as the code spells a number: two places at most.
          const v = spec.step ? raw : Number(calls.formatNumber(raw, 2));
          const was = d.value;
          d.value = v;
          show(v);
          if (v !== was) {
            w.dirty = true;
            live?.(v, d);
          }
          moved(spec, v);
        },
        done: (wasMoved) => {
          const d = dragged;
          dragged = null;
          if (wasMoved && d?.value != null && d.value !== now()) writeOpt(spec.key, d.value === d.fallback ? null : d.value);
          else w.dirty = true;
        },
      });
      // While learning, a press on it picks it to learn: the option becomes a knob() where it stood,
      // and that knob is what the hardware is learned for.
      el.box.classList.add('iw-learnable');
      el.box.addEventListener('pointerdown', (e) => {
        if (!learning || e.button !== 0) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        learnOption(spec, current ? current() : now());
      }, true);
      return el;
    };
    // The knob() written as option `key` in the call starting at document index `base`, drawn: the
    // control learn takes for it. Found by index, not through this fold: writing the option draws the
    // fold anew.
    const optionKnob = (key, base = optionsAt()?.base) => {
      if (base == null) return null;
      const text = cm.getValue().slice(base, base + 2000);
      const m = new RegExp(`(?:^|[{,\\s])${key}\\s*:\\s*(knob\\s*\\()`).exec(text);
      if (!m) return null;
      const idx = base + m.index + m[0].length - m[1].length;
      return widgets.find((x) => !x.gone && x.kind === 'knob' && x.hw && locate(x)?.base === idx) ?? null;
    };
    const learnOption = (spec, value) => {
      if (perf.on && !inOpenTrack(w)) {
        learnSay(`performance mode learns the controls of ${perf.label ?? 'the open track'} only`, 'warn');
        return;
      }
      const has = optionKnob(spec.key);
      if (has) {
        learnControl(has);
        return;
      }
      if (drivenOf(spec.key)) {
        learnSay(`${kind}({ ${spec.key} }) is set by the code`, 'warn');
        return;
      }
      const start = startOf(w);
      const mark = start ? cm.setBookmark(start, { insertLeft: false }) : null;
      writeOpt(spec.key, `knob(${calls.formatNumber(value, 2)}, ${spec.min}, ${spec.max}${spec.step ? `, ${spec.step}` : ''})`);
      // The evaluation draws the knob a moment later: learned once it is there.
      let tries = 0;
      const pick = () => {
        const at = mark?.find();
        const k = learning && at ? optionKnob(spec.key, cm.indexFromPos(at)) : null;
        if (k) learnControl(k);
        if (k || !learning || !at || ++tries >= 40) mark?.clear();
        else setTimeout(pick, 100);
      };
      setTimeout(pick, 100);
    };
    const showRoot = (v) => rootEl.show(v, 3, `${calls.midiNoteName(v).padEnd(3, ' ')} · ${String(v).padStart(3, ' ')}`);
    const showSpan = (v) => spanEl.show(v, String(spanSpec.max).length);
    // The root and span sliders, in `container`, and the root typed: a MIDI note or a note's name
    // ("c2"), read as a typed value is anywhere.
    const mountReach = (container) => {
      rootEl = optionSlider(container, rootSpec, { now: () => reachNow().root, fallback: defaultRoot, show: showRoot });
      spanEl = optionSlider(container, spanSpec, { now: () => reachNow().span, fallback: () => 2 * reachNow().size, show: showSpan });
      rootEl.box.addEventListener('dblclick', () => {
        if (learning || drivenOf('root')) return;
        openTypeField(rootEl.box, {
          text: String(reachNow().root),
          doc,
          win,
          parse: (typed) => {
            const r = typedValue ? typedValue(typed, { min: 0, max: 127, step: 1 }) : null;
            const v = Number.isFinite(r?.value) ? r.value : calls.noteToMidi(String(typed).trim());
            return Number.isFinite(v) ? Math.min(127, Math.max(0, Math.round(v))) : null;
          },
          commit: (v) => {
            if (w.gone) return;
            writeOpt('root', v === defaultRoot() ? null : v);
          },
          onClose: (away) => { if (!away) cm.focus?.(); },
        });
      });
      return { rootEl, spanEl };
    };
    // A capture's take of a head slider (see client.js's captureAll): `text`, a knob() with its
    // .record(), written as the option. Not over one the code drives some other way.
    w.writeSeqOption = (key, text) => {
      if (drivenOf(key)) return false;
      writeOpt(key, text, false);
      return true;
    };
    return { optionsAt, writeOpt, writeOpts, optOf, handOf, drivenOf, drivenNow, askDriven, reachNow, scaleNow, optionSlider, mountReach, rootSpec, spanSpec, showRoot, showSpan, dragged: () => dragged };
  }

  const BUILDERS = {
    // The piano roll's box slider: a value box with a fill behind the number, dragged sideways.
    slider(w) {
      const root = el('span', 'pr-box-slider');
      const fill = el('span', 'pr-box-fill');
      const val = el('span', 'pr-box-val');
      root.append(fill, val);
      let start = null;
      onDrag(root, {
        down: (e) => {
          const s = rangedState(w);
          start = { x: e.clientX, t: posOf(s) };
          w.dragging = true;
          root.classList.add('dragging');
        },
        move: (e) => {
          if (!start) return;
          const s = rangedState(w);
          const t = start.t + ((e.clientX - start.x) / BOX_SWEEP_PX) * (e.shiftKey ? 0.1 : 1);
          setRanged(w, valAt(s, t));
          if (t < 0 || t > 1) start = { x: e.clientX, t: Math.min(1, Math.max(0, t)) };
        },
        up: () => {
          start = null;
          w.dragging = false;
          root.classList.remove('dragging');
          release(w);
        },
      });
      onType(root, w, val, () => val.textContent.trim());
      w.hw = rangedHand(w, root);
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: (b) => sizeBox(root, b) });
      w.render = () => {
        const s = rangedState(w);
        const played = playedOf(w);
        const shown = played ? { ...s, value: played[0] } : s;
        const t = posOf(shown);
        const decimals = M.decimalsFor(s.min, s.max, s.step);
        sizeBox(root, boxOf(w));
        root.classList.toggle('iw-played', !!played);
        fill.style.left = '0';
        fill.style.width = `${t * 100}%`;
        // Fixed decimals, padded to the wider end of the range, so the number holds still in its
        // box while it is dragged or played (the code keeps its own short spelling).
        const fixed = (v) => Number(v).toFixed(decimals);
        // On a list control, the option's name, padded to the longest the box can land on.
        const option = listOptionAt(w, shown.value);
        if (option != null) {
          const reach = w.entry.options.filter((o, i) => i >= Math.round(s.min) && i <= Math.round(s.max));
          val.textContent = option.padEnd(Math.max(option.length, ...reach.map((o) => o.length)), ' ');
        } else val.textContent = fixed(shown.value).padStart(Math.max(fixed(s.min).length, fixed(s.max).length), ' ');
        root.title = `${s.min} - ${s.max}`;
      };
      return root;
    },

    // The desk's knob, as the device windows draw it.
    knob(w) {
      const root = el('span', 'mix-knob');
      let start = null;
      onDrag(root, {
        down: (e) => {
          const s = rangedState(w);
          start = { y: e.clientY, t: posOf(s) };
          w.dragging = true;
          root.classList.add('dragging');
        },
        move: (e) => {
          if (!start) return;
          const s = rangedState(w);
          const t = start.t + (start.y - e.clientY) / (e.shiftKey ? KNOB_FINE_PX : KNOB_SWEEP_PX);
          setRanged(w, valAt(s, t));
          if (t < 0 || t > 1) start = { y: e.clientY, t: Math.min(1, Math.max(0, t)) };
        },
        up: () => {
          start = null;
          w.dragging = false;
          root.classList.remove('dragging');
          release(w);
        },
      });
      onType(root, w, root, () => {
        const s = rangedState(w);
        return listOptionAt(w, s.value) ?? calls.formatNumber(s.value, M.decimalsFor(s.min, s.max, s.step));
      });
      w.hw = rangedHand(w, root);
      addGrip(w, root, {
        axis: 'xy',
        range: calls.INPUT_SIZES.knob,
        current: () => inputSize(w),
        preview: (n) => { root.style.width = root.style.height = `${n}px`; },
      });
      w.render = () => {
        const s = rangedState(w);
        const played = playedOf(w);
        const shown = played ? { ...s, value: played[0] } : s;
        const t = posOf(shown);
        const n = inputSize(w);
        root.style.width = root.style.height = `${n}px`;
        root.classList.toggle('iw-played', !!played);
        root.style.setProperty('--ang', `${-135 + t * 270}deg`);
        root.title = `${listOptionAt(w, shown.value) ?? calls.formatNumber(shown.value, M.decimalsFor(s.min, s.max, s.step))}  (${s.min} - ${s.max})`;
      };
      return root;
    },

    // A device window's switch.
    toggle(w) {
      const root = el('button', 'small device-toggle iw-switch');
      const flip = () => {
        const at = locate(w);
        const on = numArg(at, 0, w.entry.value ?? 0) ? 0 : 1;
        writeArgs(w, [[0, String(on)]]);
        push(w, on);
        w.dirty = true;
      };
      onDrag(root, { down: flip });
      // A key or pad flips it as a click does (see hardware below).
      w.hw = { flip, press() {}, release() {} };
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: (b) => sizeBox(root, b) });
      w.render = () => {
        const played = playedOf(w);
        const on = played ? played[0] >= 0.5 : !!numArg(locate(w), 0, w.entry.value ?? 0);
        root.classList.toggle('iw-played', !!played);
        sizeBox(root, boxOf(w));
        root.classList.toggle('on', on);
        root.firstChild.nodeValue = on ? 'on' : 'off';
      };
      root.prepend(doc.createTextNode('off'));
      return root;
    },

    // The same switch, lit for as long as it is held.
    button(w) {
      const root = el('button', 'small device-toggle iw-switch');
      root.prepend(doc.createTextNode('press'));
      root.title = 'button: 1 while held';
      const press = () => {
        root.classList.add('on');
        push(w, 1);
      };
      const lift = () => {
        root.classList.remove('on');
        push(w, 0, true);
      };
      onDrag(root, { down: press, up: lift });
      // A key or pad holds it down as a press does (see hardware below).
      w.hw = { press, release: lift, flip() {} };
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: (b) => sizeBox(root, b) });
      w.render = () => sizeBox(root, boxOf(w));
      return root;
    },

    // A grid of drum pads, four to a row, pad 0 at the bottom left as on a drum controller. A press
    // is a hit, played now or on the pads' { grid } (see pattern-core's pads.mjs); the pad stays lit
    // while it is held. Its ⌨ lends it the typing keyboard (see padsKey).
    pads(w) {
      const root = el('div', 'iw-block');
      const grid = el('div', 'iw-pad-grid');
      const keys = el('button', 'small iw-pad-keys');
      keys.textContent = '⌨';
      root.append(grid, keys);
      let cells = [];
      let built = -1;
      const count = () => Math.max(1, Number(w.entry.value) || 16);
      const lit = new Map(); // pad -> timer of a flash, or true while held
      const light = (pad, on) => {
        const cell = cells[pad];
        if (!cell) return;
        clearTimeout(lit.get(pad));
        if (on) {
          lit.set(pad, true);
          cell.classList.add('on');
          return;
        }
        // Let go: lit a moment more, so a tap shorter than a frame still shows.
        lit.set(pad, setTimeout(() => {
          lit.delete(pad);
          cell.classList.remove('on');
        }, PAD_FLASH_MS));
      };
      const hit = (pad, down) => {
        light(pad, down);
        if (down) push(w, { pad, vel: 1 });
      };
      const build = () => {
        const n = count();
        if (n === built) return;
        built = n;
        grid.replaceChildren();
        cells = [];
        const rows = Math.ceil(n / 4);
        // Drawn top row first; the bottom row holds pad 0.
        for (let r = rows - 1; r >= 0; r--) {
          for (let c = 0; c < 4; c++) {
            const pad = r * 4 + c;
            const cell = el('span', 'iw-pad-cell');
            if (pad < n) {
              cell.textContent = String(pad);
              cells[pad] = cell;
              onDrag(cell, { down: () => hit(pad, true), up: () => hit(pad, false) });
            } else cell.classList.add('none');
            grid.append(cell);
          }
        }
      };
      const keysOff = () => {
        if (padsKeys?.w !== w) return;
        padsKeys = null;
        keys.classList.remove('active');
        onPadsKeys?.(false, w.kind);
      };
      keys.title = 'computer keyboard: hit these pads from the typing keyboard (z x c v, a s d f, q w e r, 1 2 3 4 from the bottom row up)';
      keys.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      keys.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (padsKeys?.w === w) {
          keysOff();
          return;
        }
        padsKeys?.off();
        padsKeys = { w, count, hit, off: keysOff };
        keys.classList.add('active');
        onPadsKeys?.(true, w.kind);
      });
      w.dispose = keysOff;
      // A MIDI pad: the host has played it already; here it lights.
      w.hw = { light, press() {}, release() {}, flip() {} };
      const sizeTo = (side) => { grid.style.setProperty('--pad', `${side}px`); };
      addGrip(w, root, { axis: 'xy', range: calls.INPUT_SIZES.pads, current: () => inputSize(w), preview: sizeTo });
      w.render = () => {
        build();
        sizeTo(inputSize(w));
        grid.title = `pads 0 - ${count() - 1}, 0 at the bottom left`;
      };
      return root;
    },

    xy(w) {
      const root = el('div', 'iw-block');
      const pad = el('div', 'device-figure-canvas iw-pad');
      const dot = el('span', 'iw-pad-dot');
      pad.append(dot);
      root.append(pad);
      const place = (e) => {
        const r = pad.getBoundingClientRect();
        const x = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
        const y = Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / Math.max(1, r.height)));
        const tx = calls.formatNumber(x, 2);
        const ty = calls.formatNumber(y, 2);
        writeArgs(w, [[0, tx], [1, ty]]);
        push(w, [Number(tx), Number(ty)]);
        w.dirty = true;
      };
      onDrag(pad, { down: (e) => { w.dragging = true; place(e); }, move: place, up: () => { w.dragging = false; release(w); } });
      // An xy pad on a controller, or two knobs: one axis at a time, the other where the code has it.
      w.hw = {
        move(axis, p) {
          const at = locate(w);
          const [x0, y0] = Array.isArray(w.entry.value) ? w.entry.value : [0.5, 0.5];
          const xy = [numArg(at, 0, x0), numArg(at, 1, y0)];
          xy[axis] = Math.min(1, Math.max(0, p));
          const [tx, ty] = xy.map((v) => calls.formatNumber(v, 2));
          writeArgs(w, [[0, tx], [1, ty]]);
          push(w, [Number(tx), Number(ty)]);
          w.dirty = true;
        },
        position(axis) {
          const [x0, y0] = Array.isArray(w.entry.value) ? w.entry.value : [0.5, 0.5];
          return numArg(locate(w), axis, axis ? y0 : x0);
        },
        press() { w.dragging = true; },
        release() { w.dragging = false; release(w); },
        flip() {},
      };
      const sizeTo = (n) => { pad.style.width = pad.style.height = `${n}px`; };
      addGrip(w, root, { axis: 'xy', range: calls.INPUT_SIZES.xy, current: () => inputSize(w), preview: sizeTo });
      w.render = () => {
        const at = locate(w);
        const [x0, y0] = Array.isArray(w.entry.value) ? w.entry.value : [0.5, 0.5];
        const played = playedOf(w);
        const x = played ? played[0] : numArg(at, 0, x0);
        const y = played ? played[1] ?? played[0] : numArg(at, 1, y0);
        pad.classList.toggle('iw-played', !!played);
        sizeTo(inputSize(w));
        dot.style.left = `${x * 100}%`;
        dot.style.top = `${(1 - y) * 100}%`;
        pad.title = `x ${calls.formatNumber(x, 2)}  y ${calls.formatNumber(y, 2)}`;
      };
      return root;
    },

    // ---- the folded controls: drawn in place of their call (see makeFold)

    steps(w) {
      const root = el('span');
      const box = el('span', 'iw-cells');
      root.append(box);
      let cells = [];
      let paint = null;
      const row = () => rowOfCall(w, calls.restRow);
      const setCell = (i, on) => {
        const r = row();
        const parsed = calls.parseCells(r.text);
        if (!parsed[i] || parsed[i].on === on) return;
        const next = calls.toggleCell(r.text, i);
        r.write(next);
        push(w, next);
        w.dirty = true;
      };
      // "randomize" on the editor menu: the row thrown again, written and heard as a click is.
      w.randomize = () => {
        const r = row();
        const next = calls.randomRow(r.text);
        r.write(next);
        push(w, next);
        w.dirty = true;
      };
      // "coarser" and "finer": the row at half or twice its resolution, one undo step of its own.
      const resolve = (change) => {
        const r = row();
        const next = change(r.text);
        if (next === r.text) return;
        asOneStep(() => r.write(next));
        push(w, next);
        w.dirty = true;
      };
      w.coarser = () => resolve(calls.coarserRow);
      w.finer = () => resolve(calls.finerRow);
      w.canCoarsen = () => calls.parseCells(row().text).length > 1;
      // `{ pages }` as the call writes it: 1 when it says none.
      const pagesNow = () => calls.pagesOf(optionOf(w, 'pages'));
      // The density slider on the editor menu: the row thinned or filled from how it stood when the
      // slider was first moved (see densityRow), written as the hand moves it.
      w.densityStart = () => {
        const from = row().text;
        cm.changeGeneration(true);
        return {
          set(amount) {
            const r = row();
            const next = calls.densityRow(from, amount);
            if (next === r.text) return;
            r.write(next);
            push(w, next);
            w.dirty = true;
          },
          done() { cm.changeGeneration(true); },
        };
      };
      // One pass of `mutate` (see mutateTick): written outside the undo history, heard as a click is.
      w.mutate = (p) => {
        const r = row();
        const { text: next, edits } = calls.mutateRow(r.text, p);
        if (!edits.length || !writeQuietly(rowEdits(w, r, next, edits), r.abs < 0 ? w : null)) return;
        push(w, next);
        w.dirty = true;
      };
      // A pad on a controller: a click on its cell (see hardware below).
      w.hw = {
        count: () => calls.parseCells(row().text).length,
        flip: (i, on) => setCell(i, on ?? !calls.parseCells(row().text)[i]?.on),
        press() {},
        release() {},
      };
      onDrag(box, {
        down: (e) => {
          const i = cellIndex(e.target);
          if (i < 0) return false;
          paint = !calls.parseCells(row().text)[i]?.on;
          setCell(i, paint);
          return true;
        },
        move: (e) => {
          if (paint === null) return;
          const i = cellIndex(doc.elementFromPoint?.(e.clientX, e.clientY), box);
          if (i >= 0) setCell(i, paint);
        },
        up: () => { paint = null; },
      });
      const sizeTo = (b) => cellSize(root, b);
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: sizeTo });
      w.render = () => {
        const parsed = calls.parseCells(row().text);
        sizeTo(boxOf(w));
        if (parsed.length !== cells.length) {
          box.textContent = '';
          cells = parsed.map((_, i) => {
            const c = el('span', 'iw-cell');
            c.dataset.c = String(i);
            if (M.beatStart(i, parsed.length)) c.classList.add('beat');
            box.append(c);
            return c;
          });
        }
        const pages = pagesNow();
        parsed.forEach((p, i) => {
          cells[i].classList.toggle('on', p.on);
          cells[i].classList.toggle('page', pageStart(i, parsed.length, pages));
          cells[i].title = cellTitle(null, i, parsed.length, p.on ? p.token : null);
        });
      };
      w.tick = (pos, running) => {
        const spans = running ? litWithin(w) : [];
        if (!spans.length) return lightCells(w, cells, []);
        const r = row();
        lightCells(w, cells, M.litCells(spans, r.abs, calls.parseCells(r.text)));
      };
      w.lit = '';
      return root;
    },

    sliders(w) {
      const root = el('span');
      const box = el('span', 'iw-bars');
      root.append(box);
      let bars = [];
      let dragging = false;
      const state = () => {
        const at = locate(w);
        const min = numArg(at, 1, w.entry?.min ?? 0);
        const max = numArg(at, 2, w.entry?.max ?? 1);
        return { ...rowOfCall(w, (n) => calls.middleRow(n, min, max)), min, max };
      };
      // Every value is written with as many places as the range wants, as a drag writes it.
      const placesFor = (s) => M.decimalsFor(s.min, s.max);
      const setAt = (e) => {
        const r = box.getBoundingClientRect();
        const s = state();
        const cells = calls.parseCells(s.text);
        if (!cells.length) return;
        // The bar under the hand, or the nearest one at either end of the row.
        let i = cellIndex(doc.elementFromPoint?.(e.clientX, r.top + r.height / 2), box);
        if (i < 0) i = e.clientX < r.left ? 0 : cells.length - 1;
        const t = 1 - (e.clientY - r.top) / Math.max(1, r.height);
        const v = valAt(s, t);
        const next = calls.setCellValue(s.text, i, v, M.decimalsFor(s.min, s.max));
        if (next === s.text) return;
        s.write(next);
        push(w, next);
        w.dirty = true;
      };
      // A knob on a controller: its bar dragged (see hardware below).
      w.hw = {
        count: () => calls.parseCells(state().text).length,
        position: (i) => {
          const s = state();
          const v = Number(calls.parseCells(s.text)[i]?.token);
          return Number.isFinite(v) ? M.positionOf(v, s.min, s.max) : 0;
        },
        move: (i, p) => {
          const s = state();
          if (!calls.parseCells(s.text)[i]) return;
          const next = calls.setCellValue(s.text, i, valAt(s, p), M.decimalsFor(s.min, s.max));
          if (next === s.text) return;
          s.write(next);
          push(w, next);
          w.dirty = true;
        },
        press() {},
        release() {},
      };
      w.randomize = async () => {
        const deviation = await optionAt(w, calls.DEVIATION_OPTION, cyclePos());
        const s = state();
        const next = calls.randomValues(s.text, s.min, s.max, placesFor(s), Math.random, deviation);
        s.write(next);
        push(w, next);
        w.dirty = true;
      };
      w.mutate = async (p, pos) => {
        const deviation = await optionAt(w, calls.DEVIATION_OPTION, pos);
        const s = state();
        const { text: next, edits } = calls.mutateValues(s.text, p, { min: s.min, max: s.max, decimals: placesFor(s), deviation });
        if (!edits.length || !writeQuietly(rowEdits(w, s, next, edits), s.abs < 0 ? w : null)) return;
        push(w, next);
        w.dirty = true;
      };
      onDrag(box, {
        down: (e) => { dragging = true; setAt(e); },
        move: (e) => { if (dragging) setAt(e); },
        up: () => { dragging = false; },
      });
      const sizeTo = (b) => {
        root.style.setProperty('--iw-bar-w', `${b.width}px`);
        root.style.setProperty('--iw-bar-h', `${b.height}px`);
      };
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: sizeTo });
      w.render = () => {
        const s = state();
        const cells = calls.parseCells(s.text);
        sizeTo(boxOf(w));
        if (cells.length !== bars.length) {
          box.textContent = '';
          bars = cells.map((_, i) => {
            const b = el('span', 'iw-bar');
            b.dataset.c = String(i);
            if (M.beatStart(i, cells.length)) b.classList.add('beat');
            const f = el('span', 'iw-bar-fill');
            b.append(f);
            box.append(b);
            return f;
          });
        }
        cells.forEach((c, i) => {
          const v = Number(c.token);
          const bar = bars[i].parentNode;
          bar.classList.toggle('rest', !Number.isFinite(v));
          bar.title = `step ${i + 1} of ${cells.length}: ${c.token} (${s.min} - ${s.max}) - drag up or down to set`;
          bars[i].style.height = `${Number.isFinite(v) ? M.positionOf(v, s.min, s.max) * 100 : 0}%`;
        });
      };
      w.tick = (pos, running) => {
        const spans = running ? litWithin(w) : [];
        const els = bars.map((b) => b.parentNode);
        if (!spans.length) return lightCells(w, els, []);
        const s = state();
        lightCells(w, els, M.litCells(spans, s.abs, calls.parseCells(s.text)));
      };
      w.lit = '';
      return root;
    },

    matrix(w) {
      const root = el('span');
      const grid = el('span', 'iw-matrix');
      // [+] adds a row under the last, named after it: the next note, or the next sample name.
      const add = el('button', 'small iw-matrix-add');
      add.type = 'button';
      add.textContent = '+';
      add.title = 'a row more';
      root.append(grid, add);
      add.addEventListener('click', () => {
        const rows = rowsNow();
        const last = rows[rows.length - 1];
        if (!last) return;
        const name = nextRowName(rows.map((r) => r.key));
        const at = locate(w);
        const a = at?.pos[0];
        if (!a) return;
        // After the last row, before the object's closing brace: on a line of its own where the
        // rows are one to a line, else on the last row's line.
        const multi = a.text.includes('\n');
        const lineStart = a.text.lastIndexOf('\n', last.keyFrom) + 1;
        const indent = multi ? a.text.slice(lineStart, last.keyFrom).match(/^\s*/)[0] : '';
        let end = a.text.lastIndexOf('}');
        while (end > 0 && /\s/.test(a.text[end - 1])) end--;
        const comma = a.text[end - 1] === ',' ? '' : ',';
        const entry = `${keyText(name)}: ${MATRIX_ADD_STEPS}`;
        const where = at.base + a.from + end;
        asOneStep(() => replaceIdx(where, where, multi ? `${comma}\n${indent}${entry}` : `${comma} ${entry}`));
        w.dirty = true;
        evaluate?.();
      });
      // Double-click a row's name to name it again: Enter writes it, Escape leaves it as it was.
      const rename = (label, row) => {
        if (label.isContentEditable) return;
        label.contentEditable = 'true';
        label.focus();
        doc.getSelection?.()?.selectAllChildren(label);
        const done = (keep) => {
          label.contentEditable = 'false';
          label.removeEventListener('keydown', onKey);
          label.removeEventListener('blur', onBlur);
          const name = label.textContent.trim();
          const now = rowsNow().find((r) => r.key === row.key);
          if (!keep || !name || name === row.key || !now) {
            label.textContent = row.key;
            return;
          }
          const at = locate(w);
          const quoted = at && at.pos[0] && /["']/.test(at.pos[0].text[now.keyFrom - 1] ?? '');
          asOneStep(() => replaceIdx(now.abs + now.keyFrom, now.abs + now.keyTo, quoted ? name.replace(/["\\]/g, '\\$&') : keyText(name)));
          w.dirty = true;
          evaluate?.();
        };
        const onKey = (e) => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            done(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            done(false);
          }
        };
        const onBlur = () => done(true);
        label.addEventListener('keydown', onKey);
        label.addEventListener('blur', onBlur);
      };
      let shape = '';
      let rowEls = [];
      let paint = null;
      // The rows the call draws: an object's rows written as text or a count. A call with none is
      // never folded (see pattern-core's foldable), so there is always one here.
      const rowsNow = () => {
        const at = locate(w);
        const a = at?.pos[0];
        if (!a || a.text[0] !== '{') return [];
        return calls.matrixRows(a.text, 0).filter((r) => r.form !== 'code').map((r) => ({ ...r, abs: at.base + a.from }));
      };
      const toggleAt = (rowIndex, cellIndex, on) => {
        const rows = rowsNow();
        const row = rows[rowIndex];
        if (!row) return;
        const cells = calls.parseCells(row.text);
        if (!cells[cellIndex] || cells[cellIndex].on === on) return;
        const next = calls.toggleCell(row.text, cellIndex);
        if (row.form === 'text') replaceIdx(row.abs + row.from, row.abs + row.to, next);
        else replaceIdx(row.abs + row.from, row.abs + row.to, quoteRow(next)); // a count, written out
        push(w, { row: row.key, text: next });
        w.dirty = true;
      };
      // Every row thrown again, in one edit and one value to the host (the queue in push keeps
      // only the newest value, so a row per message would lose the middle ones).
      w.randomize = () => {
        const rows = rowsNow();
        if (!rows.length) return;
        const value = {};
        cm.operation(() => {
          for (const row of [...rows].reverse()) { // back to front, so the earlier spans stay put
            const next = calls.randomRow(row.text);
            value[row.key] = next;
            replaceIdx(row.abs + row.from, row.abs + row.to, row.form === 'text' ? next : quoteRow(next));
          }
        });
        push(w, value);
        w.dirty = true;
      };
      // "coarser" and "finer" on every row at once, as randomize: one edit, one value to the host.
      const resolve = (change) => {
        const value = {};
        asOneStep(() => cm.operation(() => {
          for (const row of [...rowsNow()].reverse()) { // back to front, so the earlier spans stay put
            const next = change(row.text);
            if (next === row.text) continue;
            value[row.key] = next;
            replaceIdx(row.abs + row.from, row.abs + row.to, row.form === 'text' ? next : quoteRow(next));
          }
        }));
        if (!Object.keys(value).length) return;
        push(w, value);
        w.dirty = true;
      };
      w.coarser = () => resolve(calls.coarserRow);
      w.finer = () => resolve(calls.finerRow);
      w.canCoarsen = () => rowsNow().some((r) => calls.parseCells(r.text).length > 1);
      // The density slider on the editor menu, for every row or for the one at `index`: each row
      // thinned or filled from how it stood when the slider was first moved (see densityRow), in
      // one edit and one value to the host, as randomize.
      w.densityStart = (index = null) => {
        const all = rowsNow();
        const picked = index == null ? all : all.slice(index, index + 1);
        const from = Object.fromEntries(picked.map((r) => [r.key, r.text]));
        cm.changeGeneration(true);
        return {
          set(amount) {
            const value = {};
            cm.operation(() => {
              for (const row of [...rowsNow()].reverse()) { // back to front, so the earlier spans stay put
                if (!(row.key in from)) continue;
                const next = calls.densityRow(from[row.key], amount);
                if (next === row.text) continue;
                value[row.key] = next;
                replaceIdx(row.abs + row.from, row.abs + row.to, row.form === 'text' ? next : quoteRow(next));
              }
            });
            if (!Object.keys(value).length) return;
            push(w, value);
            w.dirty = true;
          },
          done() { cm.changeGeneration(true); },
        };
      };
      // The row drawn at an element of the grid, by its place, or null.
      w.rowAt = (target) => {
        const line = target?.closest?.('.iw-mrow');
        if (!line || !grid.contains(line)) return null;
        const i = [...grid.querySelectorAll('.iw-mrow')].indexOf(line);
        const r = rowsNow()[i];
        return r ? { index: i, key: r.key } : null;
      };
      // One pass of `mutate` over every row, in one edit and one value to the host, as randomize.
      w.mutate = (p) => {
        const value = {};
        const edits = [];
        for (const row of rowsNow()) {
          const m = calls.mutateRow(row.text, p);
          if (!m.edits.length) continue;
          value[row.key] = m.text;
          if (row.form === 'text') for (const e of m.edits) edits.push([row.abs + row.from + e.from, row.abs + row.from + e.to, e.text]);
          else edits.push([row.abs + row.from, row.abs + row.to, quoteRow(m.text)]); // a count, written out
        }
        if (!edits.length || !writeQuietly(edits)) return;
        push(w, value);
        w.dirty = true;
      };
      // A pad on a controller: a click on its cell, the cells counted in reading order (see hardware below).
      const cellOf = (item) => {
        let k = item;
        const rows = rowsNow();
        for (let r = 0; r < rows.length; r++) {
          const n = calls.parseCells(rows[r].text).length;
          if (k < n) return { r, c: k, on: !!calls.parseCells(rows[r].text)[k]?.on };
          k -= n;
        }
        return null;
      };
      w.hw = {
        count: () => rowsNow().reduce((sum, r) => sum + calls.parseCells(r.text).length, 0),
        flip: (item, on) => {
          const at = cellOf(item);
          if (at) toggleAt(at.r, at.c, on ?? !at.on);
        },
        press() {},
        release() {},
      };
      const hit = (target) => {
        const cell = target?.closest?.('.iw-cell');
        if (!cell || !grid.contains(cell)) return null;
        return { r: Number(cell.dataset.r), c: Number(cell.dataset.c) };
      };
      onDrag(grid, {
        down: (e) => {
          const h = hit(e.target);
          if (!h) return false;
          const row = rowsNow()[h.r];
          paint = !calls.parseCells(row?.text ?? '')[h.c]?.on;
          toggleAt(h.r, h.c, paint);
          return true;
        },
        move: (e) => {
          if (paint === null) return;
          const h = hit(doc.elementFromPoint?.(e.clientX, e.clientY));
          if (h) toggleAt(h.r, h.c, paint);
        },
        up: () => { paint = null; },
      });
      const sizeTo = (b) => cellSize(root, b);
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: sizeTo });
      w.render = () => {
        adoptMatrix(w);
        const rows = rowsNow();
        const parsed = rows.map((r) => calls.parseCells(r.text));
        sizeTo(boxOf(w));
        const key = rows.map((r, i) => `${r.key}:${parsed[i].length}`).join('|');
        if (key !== shape) {
          shape = key;
          grid.textContent = '';
          // Every label the width of the longest, so the rows' first cells line up.
          const labelCh = Math.min(12, Math.max(2, ...rows.map((x) => x.key.length)));
          rowEls = rows.map((r, ri) => {
            const line = el('span', 'iw-mrow');
            const label = el('span', 'iw-mlabel');
            label.textContent = r.key;
            label.title = `${r.key}: what this row plays - double-click to name it`;
            label.addEventListener('dblclick', (e) => {
              e.preventDefault();
              e.stopPropagation();
              rename(label, r);
            });
            label.addEventListener('pointerdown', (e) => e.stopPropagation());
            label.style.width = `${labelCh + 1}ch`;
            line.append(label);
            const cells = parsed[ri].map((_, ci) => {
              const c = el('span', 'iw-cell');
              c.dataset.r = String(ri);
              c.dataset.c = String(ci);
              if (M.beatStart(ci, parsed[ri].length)) c.classList.add('beat');
              line.append(c);
              return c;
            });
            grid.append(line);
            return cells;
          });
        }
        parsed.forEach((cells, ri) => cells.forEach((p, ci) => {
          const c = rowEls[ri]?.[ci];
          if (!c) return;
          c.classList.toggle('on', p.on);
          c.title = cellTitle(rows[ri].key, ci, cells.length, p.on ? p.token : null);
        }));
      };
      w.tick = (pos, running) => {
        const spans = running ? litWithin(w) : [];
        const els = rowEls.flat();
        if (!spans.length) return lightCells(w, els, []);
        // Row by row, each row's indices offset into the flat list of cells.
        const rows = rowsNow();
        const on = [];
        let offset = 0;
        rowEls.forEach((cells, ri) => {
          const r = rows[ri];
          const abs = r?.form === 'text' ? r.abs + r.from : -1;
          for (const i of M.litCells(spans, abs, calls.parseCells(r?.text ?? ''))) on.push(offset + i);
          offset += cells.length;
        });
        lightCells(w, els, on);
      };
      w.lit = '';
      return root;
    },

    // A kit() (see pattern-core's kit.mjs): [new] and the Kit's spread and drift over the matrix
    // of its rows, each row named for its sound. A row's name plays its sound; shift-click holds
    // it, so [new] throws the others again and leaves it be. A kit written as nothing is thrown by its
    // evaluation, and what was thrown is written into the call (see adoptKit).
    kit(w) {
      const root = BUILDERS.matrix(w);
      const head = el('span', 'iw-acid-head iw-kit-head');
      const roll = el('button', 'small iw-acid-roll');
      roll.type = 'button';
      roll.textContent = 'new';
      roll.title = 'new sounds for every one not held';
      head.append(roll);
      root.prepend(head);
      root.classList.add('iw-kit');
      // A kit has its eight sounds: no row is added, and a sound's name is renamed by [new], not
      // typed over - a double-click on one opens the window, as anywhere on the kit.
      root.querySelector('.iw-matrix-add')?.remove();
      root.addEventListener('dblclick', (e) => {
        if (e.target.closest('.iw-mlabel')) e.stopPropagation();
      }, true);
      // A double-click anywhere on the kit but [new] and its sliders opens the Kit's window. Told
      // from two presses, on the way down, rather than from the browser's double-click: a click on a
      // cell rewrites the code and the cell is drawn again, and the browser sees two clicks on two
      // different cells. On a cell the two presses switch it and switch it back, so the groove is as
      // it was; on a sound's name they play it.
      let lastPress = null;
      root.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button, .pr-box-slider')) {
          lastPress = null;
          return;
        }
        const now = e.timeStamp;
        const near = lastPress && now - lastPress.t < KIT_DOUBLE_MS && Math.hypot(e.clientX - lastPress.x, e.clientY - lastPress.y) < 6;
        lastPress = near ? null : { t: now, x: e.clientX, y: e.clientY };
        if (!near) return;
        const start = startOf(w);
        if (start && openDevice) setTimeout(() => openDevice(cm.indexFromPos(start)), 0);
      }, true);
      const rowsNow = () => {
        const at = locate(w);
        const a = at?.pos[0];
        if (!a || a.text[0] !== '{') return [];
        return calls.matrixRows(a.text, 0).map((r) => ({ ...r, abs: at.base + a.from }));
      };
      // New sounds for the slots not held, each row renamed in place, then heard.
      w.reroll = () => {
        const rows = rowsNow();
        if (!rows.length) return;
        const names = rows.map((r) => r.key);
        const held = new Set(names.map((n, i) => (kitHeld.has(n) ? i : -1)).filter((i) => i >= 0));
        const next = calls.throwKitSounds(calls.newKitSeed(), names, held);
        asOneStep(() => cm.operation(() => {
          for (let i = rows.length - 1; i >= 0; i--) {
            if (next[i] && next[i] !== names[i]) replaceIdx(rows[i].abs + rows[i].keyFrom, rows[i].abs + rows[i].keyTo, next[i]);
          }
        }));
        w.dirty = true;
        evaluate?.();
      };
      roll.addEventListener('click', () => w.reroll());
      // Spread and drift: the value where the hand is across the box, written into the call's
      // options and heard once the hand lets go.
      const KNOBS = [{ key: 'spread', def: 0.2 }, { key: 'drift', def: 0.2 }];
      const knobEls = KNOBS.map((k) => {
        const box = el('span', 'pr-box-slider iw-acid-box');
        const fill = el('span', 'pr-box-fill');
        const val = el('span', 'pr-box-val');
        box.append(fill, val);
        head.append(box);
        let rect = null;
        const setAt = (e) => {
          const t = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
          writeOption(w, k.key, calls.formatNumber(t, 2));
          w.dirty = true;
        };
        onDrag(box, {
          down: (e) => {
            rect = box.getBoundingClientRect();
            box.classList.add('dragging');
            setAt(e);
            return true;
          },
          move: (e) => { if (rect) setAt(e); },
          up: () => {
            rect = null;
            box.classList.remove('dragging');
            evaluate?.();
          },
        });
        return { k, fill, val };
      });
      // The rows' names, as the matrix draws them, made the sounds' own: the type alone, a click
      // that plays it and a shift-click that holds it. Done again whenever the matrix redraws them.
      // One loop ruler above the rows, over every row: the first row's marks say the loop, and a
      // drag writes them into every row at the same steps (see pattern-core's setCellLoop).
      const rulerLine = el('span', 'iw-mrow iw-kit-rulerline');
      const rulerLabel = el('span', 'iw-mlabel');
      rulerLabel.textContent = 'loop';
      const ruler = el('span', 'iw-acid-ruler iw-kit-ruler');
      rulerLine.append(rulerLabel, ruler);
      root.insertBefore(rulerLine, root.querySelector('.iw-matrix'));
      const writeLoop = (next) => {
        const loop = calls.cellLoop(next);
        const value = {};
        asOneStep(() => cm.operation(() => {
          for (const row of [...rowsNow()].reverse()) { // back to front, so the earlier spans stay put
            const text = loop.marked ? calls.setCellLoop(row.text, loop.from, loop.to) : calls.setCellLoop(row.text, 0, 0);
            if (text === row.text) continue;
            value[row.key] = text;
            replaceIdx(row.abs + row.from, row.abs + row.to, row.form === 'text' ? text : quoteRow(text));
          }
        }));
        if (!Object.keys(value).length) return;
        push(w, value);
        w.dirty = true;
      };
      rulerLine.addEventListener('pointerdown', () => { lastPress = null; });
      const lr = loopRuler(ruler, () => rowsNow()[0]?.text ?? '', writeLoop, calls.cellLoop, calls.setCellLoop);
      ruler.prepend(lr.bar);
      const tick = w.tick;
      w.tick = (pos, running) => {
        lr.place();
        const r = rowsNow()[0];
        lr.play(pos, running && keyOf(w) != null, null, () => (r ? probedCell(w, r.form === 'text' ? r.abs + r.from : -1, calls.parseCells(r.text)) : undefined));
        tick(pos, running);
      };
      const render = w.render;
      w.render = () => {
        adoptKit(w);
        render();
        const rows = rowsNow();
        const names = rows.map((r) => r.key);
        // The ruler's steps are the first row's; its label as wide as the names'.
        const first = calls.parseCells(rows[0]?.text ?? '');
        rulerLine.hidden = !rows.length;
        const nameEl = root.querySelector('.iw-matrix .iw-mlabel');
        if (nameEl) rulerLabel.style.width = nameEl.style.width;
        if (first.length !== lr.els.length) {
          ruler.replaceChildren(lr.bar);
          lr.els = first.map((_, i) => {
            const c = el('span', 'iw-cell');
            if (M.beatStart(i, first.length)) c.classList.add('beat');
            ruler.append(c);
            return c;
          });
        }
        const loop = lr.show(rows[0]?.text ?? '');
        lr.els.forEach((c, i) => { c.title = `step ${i + 1}${loop.marked && i >= loop.from && i < loop.to ? ': loops' : ''}`; });
        // Steps outside the loop are drawn faint, every row by its own count of steps.
        root.querySelectorAll('.iw-matrix .iw-mrow').forEach((line, ri) => {
          const n = calls.parseCells(rows[ri]?.text ?? '').length;
          const from = Math.min(loop.from, n);
          const to = Math.min(loop.to, n);
          const looped = loop.marked && to > from && !(from === 0 && to === n);
          line.querySelectorAll('.iw-cell').forEach((c, ci) => c.classList.toggle('out', looped && (ci < from || ci >= to)));
        });
        root.querySelectorAll('.iw-matrix .iw-mlabel').forEach((label, i) => {
          const name = names[i];
          if (name == null) return;
          label.classList.toggle('held', kitHeld.has(name));
          if (label.dataset.kit === name) return;
          label.dataset.kit = name;
          label.classList.add('iw-kit-chip');
          label.textContent = calls.parseKitSound(name)?.type ?? name;
          label.title = `${name}: click plays it, shift-click holds it through [new]`;
          label.onpointerdown = (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.shiftKey) {
              if (kitHeld.has(name)) kitHeld.delete(name);
              else kitHeld.add(name);
              w.dirty = true;
              return;
            }
            push(w, { pad: i, vel: 1 });
          };
        });
        for (const { k, fill, val } of knobEls) {
          const v = optionOf(w, k.key) ?? k.def;
          fill.style.width = `${Math.min(1, Math.max(0, v)) * 100}%`;
          val.textContent = `${k.key} ${calls.formatNumber(v, 2)}`;
        }
      };
      return root;
    },

    // A shiftreg() is a row of cells as steps() is - the same cells, clicks, menu and mutation -
    // that the evaluation reads as a register. Written as a count, or as nothing, its evaluation
    // throws the row at random, and the row it threw is written into the call (see adoptRow).
    shiftreg(w) {
      const root = BUILDERS.steps(w);
      const tick = w.tick;
      w.tick = (pos, running) => {
        adoptRow(w);
        tick(pos, running);
      };
      return root;
    },

    // An acid() line (see pattern-core's acid.mjs): a row of bars, one per step, with
    // a row each for accents, long gates and octaves under it, and a head of the button that throws
    // a new line and the knobs it throws by. The knobs are the widget's own, not the code's.
    acid(w) {
      const root = el('span', 'iw-acid');
      const head = el('span', 'iw-acid-head');
      const grid = el('span', 'iw-acid-grid');
      const ruler = el('span', 'iw-acid-row iw-acid-ruler');
      const notes = el('span', 'iw-acid-notes');
      const accents = el('span', 'iw-acid-row');
      const gates = el('span', 'iw-acid-row');
      const octaves = el('span', 'iw-acid-row');
      const roll = el('button', 'small iw-acid-roll');
      roll.type = 'button';
      roll.textContent = 'new';
      roll.title = 'a new line';
      head.append(roll);
      // Each row with its name before it.
      for (const [rowEl, name] of [[ruler, 'loop'], [notes, 'step'], [accents, 'accent'], [gates, 'gate'], [octaves, 'octave']]) {
        const line = el('span', 'iw-acid-line');
        const label = el('span', 'iw-acid-label');
        label.textContent = name;
        line.append(label, rowEl);
        grid.append(line);
      }
      // Under it, the note the heights start from and how many steps of the scale they reach over,
      // as seq()'s head has them (see headOptions): the call's options.
      const keyHead = el('span', 'iw-acid-head iw-seq-key');
      root.append(head, keyHead, grid);
      let noteEls = [];
      let accentEls = [];
      let gateEls = [];
      let octaveEls = [];
      const kept = new Map(); // step -> what it played before it was turned off
      const state = () => {
        const at = locate(w);
        const a = at?.pos[0];
        const src = calls.rowSource(a?.text);
        if (src.form === 'text') {
          const lead = a.text.length - a.text.trimStart().length;
          return { text: src.text, abs: at.base + a.from + lead + src.from, write: (next) => writeLiteral(w, next) };
        }
        const n = src.form === 'count' ? src.count : calls.ACID_DEFAULT_STEPS;
        const thrown = keyEntryOf(w)?.entry?.value;
        const text = typeof thrown === 'string' && calls.parseAcidRow(thrown).length === n ? thrown : Array.from({ length: n }, () => '.').join(' ');
        return { text, abs: -1, write: (next) => holdingFold(w, () => writeArgs(w, [[0, quoteRow(next)]])) };
      };
      // The seed and knobs the line was thrown by, kept by its text: a fold is built again whenever
      // the buffer is evaluated, and the knobs have to keep moving the line they made.
      const defaults = () => Object.fromEntries(calls.ACID_KNOBS.map((k) => [k.key, k.default]));
      const thrownBy = (text) => acidSeeds.get(text) ?? { seed: null, knobs: defaults() };
      const write = (next, by = thrownBy(state().text)) => {
        const s = state();
        // The knobs are kept even when they leave the line as it was, so they show where they are.
        acidSeeds.set(next, by);
        w.dirty = true;
        if (next === s.text) return;
        s.write(next);
        push(w, next);
        w.dirty = true;
      };
      // A line's loop marks, put back around the same steps after it is thrown again.
      const keepLoop = (was, next) => {
        if (!/(^|\s)\|(\s|$)/.test(was)) return next;
        const { from, to } = calls.acidLoop(was);
        return calls.setAcidLoop(next, from, to);
      };
      const rethrow = (seed, knobs) => {
        const text = state().text;
        const n = calls.parseAcidRow(text).length || calls.ACID_DEFAULT_STEPS;
        write(keepLoop(text, calls.throwAcidRow(n, knobs, seed)), { seed, knobs });
      };
      const lr = loopRuler(ruler, () => state().text, write);
      w.randomize = () => rethrow(calls.newAcidSeed(), thrownBy(state().text).knobs);
      onDrag(roll, { down: () => { w.randomize(); return false; } });
      w.mutate = async (p) => {
        const s = state();
        const by = thrownBy(s.text);
        const { text: next, edits } = calls.mutateAcidRow(s.text, p, by.knobs);
        if (!edits.length || !writeQuietly(rowEdits(w, s, next, edits), s.abs < 0 ? w : null)) return;
        acidSeeds.set(next, by);
        push(w, next);
        w.dirty = true;
      };
      const { reachNow, drivenOf, handOf, askDriven, drivenNow, optionSlider, mountReach, spanSpec, showRoot, showSpan, dragged, writeOpt } = headOptions(w, {
        kind: 'acid', keys: ['root', 'span', ...calls.ACID_KNOBS.map((k) => k.key)], home: true, fractional: ['density', 'gravity'],
      });
      const { rootEl, spanEl } = mountReach(keyHead);
      // A knob as the call writes it: a number, or where the knob() in it is set (the hand on the
      // slider first), else what the host reads of it (see askDriven) - null when it is not written.
      const knobWritten = (k) => {
        const v = rowOptionOf(w, k.key);
        if (v === ON_HOST) return Number.isFinite(drivenNow[k.key]) ? calls.acidKnob(k.key, drivenNow[k.key]) : null;
        return Number.isFinite(v) ? calls.acidKnob(k.key, v) : null;
      };
      // What its slider shows and what plays: the hand's, else the call's, else the line's own.
      const knobNow = (k, by) => handOf(k.key) ?? knobWritten(k) ?? by.knobs[k.key] ?? k.default;
      // The knobs: moving one throws the line again from its seed - the line's, held for the drag -
      // so the line follows it. Written in the call, an option is what holds them: a drag writes it
      // at the let-go (see optionSlider), left out at its default.
      const knobEls = calls.ACID_KNOBS.map((k, i) => optionSlider(head, k, {
        now: () => knobWritten(k),
        current: () => knobNow(k, thrownBy(state().text)),
        fallback: () => k.default,
        show: (v) => knobEls[i].show(v),
        jump: true,
        held: () => ({ seed: thrownBy(state().text).seed ?? calls.newAcidSeed() }),
        live: (v, held) => rethrow(held.seed, { ...thrownBy(state().text).knobs, [k.key]: calls.acidKnob(k.key, v) }),
      }));
      // An option changed in the code - by hand, or a knob() in it moved from hardware, which rewrites
      // its value there - throws the line again from its seed with it, as its slider does. A line
      // the code has not thrown here yet (loaded as it was saved) takes the values and keeps its row.
      // Once the row's knobs match what is written nothing more happens. Not under the hand.
      let syncedAt = 0;
      const syncKnobs = () => {
        const now = Date.now();
        if (dragged() || now - syncedAt < 60) return;
        syncedAt = now;
        const s = state();
        const by = thrownBy(s.text);
        const seen = acidSeeds.has(s.text);
        let next = null;
        for (const k of calls.ACID_KNOBS) {
          const v = knobWritten(k);
          if (v !== null && Math.abs(v - by.knobs[k.key]) > 1e-9) (next ??= { ...by.knobs })[k.key] = v;
        }
        if (!seen) {
          acidSeeds.set(s.text, { seed: by.seed, knobs: next ?? by.knobs });
          if (next) w.dirty = true;
        } else if (next) rethrow(by.seed ?? calls.newAcidSeed(), next);
      };
      const change = (i, what) => {
        own();
        const s = state();
        const st = calls.parseAcidRow(s.text)[i];
        if (!st) return;
        if (st.kind === 'on') kept.set(i, st);
        write(calls.setAcidStep(s.text, i, typeof what === 'function' ? what(st) : what));
      };
      // An edit from a grid controller's pads (see pattern-core's grid-focus.mjs), done as the
      // widget's own: the loop as the ruler sets it, a knob as its slider, a new line as [new].
      w.acidOp = (op) => {
        if (!op) return;
        if (op.loop) write(calls.setAcidLoop(state().text, op.loop[0], op.loop[1]));
        else if (op.new) w.randomize();
        else if (op.knob) {
          const k = calls.ACID_KNOBS.find((x) => x.key === op.knob);
          // A knob the code writes is the code's: a number is written anew, a knob() is left to itself.
          if (k && drivenOf(k.key)) return;
          if (k && knobWritten(k) !== null) {
            writeOpt(k.key, Number(calls.formatNumber(calls.acidKnob(k.key, op.value), 2)));
            return;
          }
          const by = thrownBy(state().text);
          rethrow(by.seed ?? calls.newAcidSeed(), { ...by.knobs, [op.knob]: calls.acidKnob(op.knob, op.value) });
        } else if (op.rest) change(op.step, (st) => (st.kind === 'on' ? '.' : { ...(kept.get(op.step) ?? {}) }));
        else if (op.change) change(op.step, op.change);
      };
      // The knobs are the widget's, and so is the pool its seed gives: the host is told them, for the
      // controller's lights and its values row. A line no seed threw has no pool to tell.
      let toldKnobs = null;
      const tellKnobs = ({ seed, knobs }) => {
        const at = keyOf(w);
        const pool = seed == null ? null : calls.acidPoolFor(seed, knobs.notes);
        const said = `${at}:${JSON.stringify(knobs)}:${JSON.stringify(pool)}`;
        if (at == null || said === toldKnobs) return;
        toldKnobs = said;
        Promise.resolve(api('POST', '/api/widgets/focus', { knobs: { deck, at, knobs, pool } })).catch(() => {});
      };
      // A step's bar: dragged, its height is where the hand is; clicked, the step is turned off or
      // on. The drag is measured against the row as it was pressed.
      let drag = null;
      const valueAt = (e) => Math.min(1, Math.max(0, 1 - (e.clientY - drag.rect.top) / Math.max(1, drag.rect.height)));
      onDrag(notes, {
        down: (e) => {
          const i = cellIndex(e.target, notes);
          if (!calls.parseAcidRow(state().text)[i]) return false;
          drag = { i, y: e.clientY, rect: noteEls[i].getBoundingClientRect(), moved: false };
          return true;
        },
        move: (e) => {
          if (!drag) return;
          if (!drag.moved && Math.abs(e.clientY - drag.y) < 3) return;
          drag.moved = true;
          change(drag.i, { value: valueAt(e) });
        },
        up: () => {
          if (drag && !drag.moved) change(drag.i, (st) => (st.kind === 'on' ? '.' : { ...(kept.get(drag.i) ?? {}) }));
          drag = null;
        },
      });
      // The rows under the notes: a click switches an accent or a long gate, and steps the octave
      // up, up again, down and back; a drag across paints the first cell's new state.
      const OCTAVE_NEXT = { 0: 1, 1: 2, 2: -1, '-1': 0 };
      const rowOf = { accent: (st) => st.accent, long: (st) => st.long, octave: (st) => st.octave };
      for (const [rowEl, key] of [[accents, 'accent'], [gates, 'long'], [octaves, 'octave']]) {
        let paint = null;
        onDrag(rowEl, {
          down: (e) => {
            const i = cellIndex(e.target, rowEl);
            const st = calls.parseAcidRow(state().text)[i];
            if (!st) return false;
            const now = st.kind === 'on' ? rowOf[key](st) : key === 'octave' ? 0 : false;
            paint = key === 'octave' ? OCTAVE_NEXT[now] : !now;
            change(i, { [key]: paint });
            return true;
          },
          move: (e) => {
            if (paint === null) return;
            const i = cellIndex(doc.elementFromPoint?.(e.clientX, e.clientY), rowEl);
            const st = calls.parseAcidRow(state().text)[i];
            if (st && (st.kind !== 'on' || rowOf[key](st) !== paint)) change(i, { [key]: paint });
          },
          up: () => { paint = null; },
        });
      }
      const sizeTo = (b) => root.style.setProperty('--iw-bar-w', `${b.width}px`);
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: sizeTo });
      w.render = () => {
        const s = state();
        const steps = calls.parseAcidRow(s.text);
        sizeTo(boxOf(w));
        if (steps.length !== noteEls.length) {
          for (const r of [notes, accents, gates, octaves]) r.textContent = '';
          ruler.replaceChildren(lr.bar);
          const cell = (parent, i) => {
            const c = el('span', 'iw-cell');
            c.dataset.c = String(i);
            if (M.beatStart(i, steps.length)) c.classList.add('beat');
            parent.append(c);
            return c;
          };
          lr.els = steps.map((_, i) => cell(ruler, i));
          noteEls = steps.map((_, i) => {
            const c = cell(notes, i);
            c.append(el('span', 'iw-acid-fill'));
            return c;
          });
          accentEls = steps.map((_, i) => cell(accents, i));
          gateEls = steps.map((_, i) => cell(gates, i));
          octaveEls = steps.map((_, i) => cell(octaves, i));
        }
        // The real numbers whether written or not: the root by name and number, the span in steps.
        const reach = reachNow();
        spanSpec.max = Math.max(4 * reach.size, reach.span);
        const showing = (key) => dragged()?.key !== key || dragged().value == null;
        if (showing('root')) showRoot(reach.root);
        if (showing('span')) showSpan(reach.span);
        for (const [key, el] of [['root', rootEl], ['span', spanEl]]) el.box.classList.toggle('disabled', drivenOf(key));
        const by = thrownBy(s.text);
        tellKnobs(by);
        calls.ACID_KNOBS.forEach((k, i) => {
          knobEls[i].show(knobNow(k, by));
          knobEls[i].box.classList.toggle('disabled', drivenOf(k.key));
        });
        const loop = lr.show(s.text);
        steps.forEach((st, i) => {
          const on = st.kind === 'on';
          const tied = on && i > 0 && steps[i - 1].kind === 'on' && steps[i - 1].long && steps[i - 1].value === st.value && steps[i - 1].octave === st.octave;
          // 0 plays, so it keeps a sliver of bar: an empty step is one that is off.
          noteEls[i].firstChild.style.height = !on ? '0' : st.value === 0 ? '2px' : `${st.value * 100}%`;
          noteEls[i].classList.toggle('on', on);
          noteEls[i].classList.toggle('tie', tied);
          const inLoop = i >= loop.from && i < loop.to;
          lr.els[i].title = `step ${i + 1}${inLoop ? ': loops' : ''}`;
          for (const c of [noteEls[i], accentEls[i], gateEls[i], octaveEls[i]]) c.classList.toggle('out', !inLoop);
          noteEls[i].title = `step ${i + 1}: ${on ? st.value : 'off'}`;
          for (const c of [accentEls[i], gateEls[i], octaveEls[i]]) c.classList.toggle('idle', !on);
          accentEls[i].classList.toggle('on', on && st.accent);
          accentEls[i].title = `step ${i + 1}: ${st.accent ? 'accent' : 'no accent'}`;
          gateEls[i].classList.toggle('on', on && st.long);
          gateEls[i].title = `step ${i + 1}: ${st.long ? 'long' : 'short'}`;
          octaveEls[i].classList.toggle('on', on && st.octave > 0);
          octaveEls[i].classList.toggle('two', on && st.octave === 2);
          octaveEls[i].classList.toggle('down', on && st.octave < 0);
          octaveEls[i].title = `step ${i + 1}: ${st.octave > 0 ? `up ${st.octave}` : st.octave < 0 ? 'down 1' : 'no octave'}`;
        });
      };
      w.tick = (pos, running) => {
        adoptRow(w);
        askDriven();
        syncKnobs();
        lr.place();
        lr.play(pos, running && keyOf(w) != null, null, () => {
          const s = state();
          return probedCell(w, s.abs, calls.parseAcidRow(s.text));
        });
        const spans = running ? litWithin(w) : [];
        if (!spans.length) return lightCells(w, noteEls, []);
        const s = state();
        lightCells(w, noteEls, M.litCells(spans, s.abs, calls.parseAcidRow(s.text)));
      };
      w.lit = '';
      return root;
    },

    // A seq() row (see pattern-core's seq.mjs): the loop ruler, a bar per step for its height, and a
    // row each for its length and for whether it is struck again on every step of it - under a head
    // of the tap button and the euclid's pulses and turn, and a line of its root, span and mono. The
    // euclid's values are the widget's own, not the code's: turning one writes the rhythm of the
    // loop. The root, span and mono are the call's options.
    seq(w) {
      const root = el('span', 'iw-acid iw-seq');
      const head = el('span', 'iw-acid-head');
      const grid = el('span', 'iw-acid-grid');
      const ruler = el('span', 'iw-acid-row iw-acid-ruler');
      const notes = el('span', 'iw-acid-notes');
      const lengths = el('span', 'iw-acid-row iw-seq-lengths');
      const repeats = el('span', 'iw-acid-row');
      const tap = el('button', 'small iw-acid-roll iw-seq-tap');
      tap.type = 'button';
      tap.textContent = 'tap';
      tap.title = 'a hit where it lands, as long as it is held';
      head.append(tap);
      // Under it, the note the heights start from, how many steps of the scale they reach over, and
      // whether it plays one note at a time.
      const keyHead = el('span', 'iw-acid-head iw-seq-key');
      const mono = el('button', 'small iw-acid-roll iw-seq-mono');
      mono.type = 'button';
      mono.textContent = 'mono';
      mono.title = 'one note at a time, each hit pushing the steps after it later; off, the grid holds and long hits ring on';
      for (const [rowEl, name] of [[ruler, 'loop'], [notes, 'step'], [lengths, 'length'], [repeats, 'repeat']]) {
        const line = el('span', 'iw-acid-line');
        const label = el('span', 'iw-acid-label');
        label.textContent = name;
        line.append(label, rowEl);
        grid.append(line);
      }
      root.append(head, keyHead, grid);
      let noteEls = [];
      let lengthEls = [];
      let repeatEls = [];
      // The heights of steps turned off, by step: a step turned on again gets its height back.
      const kept = {};
      const state = () => {
        const at = locate(w);
        const a = at?.pos[0];
        const src = calls.rowSource(a?.text);
        if (src.form === 'text') {
          const lead = a.text.length - a.text.trimStart().length;
          return { text: src.text, abs: at.base + a.from + lead + src.from, write: (next) => writeLiteral(w, next) };
        }
        const n = src.form === 'count' ? src.count : calls.SEQ_DEFAULT_STEPS;
        return { text: calls.seqRestRow(n), abs: -1, write: (next) => holdingFold(w, () => writeArgs(w, [[0, quoteRow(next)]])) };
      };
      const stepsOf = (text) => calls.parseSeqRow(text);
      const write = (next) => {
        const s = state();
        w.dirty = true;
        if (next === s.text) return;
        s.write(next);
        push(w, next);
      };
      // A step turned off keeps its height here.
      const keep = (text, i) => {
        const st = stepsOf(text)[i];
        if (st?.kind === 'on') kept[i] = st.value;
      };
      // The row as drawn: what plays under `{ pulses }` and `{ rotate }` (see seq.mjs's seqDrawn).
      // A cell is a drawn step; an edit of it rewrites the step of the text it comes from.
      const drawnNow = () => calls.seqDrawn(state().text, liveNow());
      const change = (i, what) => {
        const s = state();
        const ti = drawnNow().map[i];
        const st = stepsOf(s.text)[ti];
        if (!st) return;
        if (what === '.') keep(s.text, ti);
        write(calls.setSeqStep(s.text, ti, what));
      };
      const lr = loopRuler(ruler, () => state().text, write);
      // An edit from a grid controller's pads (see pattern-core's grid-focus.mjs): one step turned off
      // or changed, as a click on its bar does, and as one edit to undo.
      w.seqOp = (op) => {
        if (!op) return;
        if (op.loop) {
          // two steps held on the pads: the loop from the one to the other, as drawn steps
          const map = drawnNow().map;
          const a = map[op.loop[0]];
          const b = map[op.loop[1] - 1];
          if (a == null || b == null) return;
          write(calls.setAcidLoop(state().text, Math.min(a, b), Math.max(a, b) + 1));
          return;
        }
        if (op.place) {
          // overdub's keys: a note on a step, beside what it plays or in place of it, the row's
          // reach widened to hold it (see seq.mjs's seqPlaceNote) - in the scale the host plays it in
          const ti = drawnNow().map[op.place.step];
          if (ti == null) return;
          const reach = reachNow();
          const got = calls.seqPlaceNote(state().text, ti, op.place.note, { scale: calls.acidScale(op.place.scale || scaleNow()), root: reach.root, span: reach.span, mode: op.place.mode });
          if ((got.root != null && drivenOf('root')) || (got.span != null && drivenOf('span'))) return; // a reach the code drives is not widened
          own();
          // the row first, then the options after it, each found again where it is now
          write(got.text);
          const opts = [['root', got.root], ['span', got.span]].filter(([, v]) => v != null);
          if (opts.length) writeOpts(opts);
          return;
        }
        if (op.octave) {
          // Shift with up or down: the whole line an octave, its root moved
          if (drivenOf('root')) return;
          const root = Math.min(127, Math.max(0, reachNow().root + 12 * Math.sign(op.octave)));
          writeOpt('root', root);
          return;
        }
        if (!Number.isInteger(op.step)) return;
        own();
        change(op.step, op.change);
      };
      // The options the head writes: `{ pulses }`, `{ rotate }`, `{ root }`, `{ span }` and
      // `{ mono: false }` (see headOptions).
      const { optionsAt, writeOpt, writeOpts, optOf, handOf, drivenOf, drivenNow, askDriven, reachNow, scaleNow, optionSlider, mountReach, rootSpec, spanSpec, showRoot, showSpan, dragged } = headOptions(w, { kind: 'seq', keys: ['root', 'span', 'pulses', 'rotate'] });
      const monoOf = () => {
        const at = optionsAt();
        return !(at?.opts && /(?:^|[{,\s])mono\s*:\s*false\b/.test(calls.optionsMask(at.opts.text)));
      };
      // The loop's rhythm as it plays: `{ pulses }` (null when not written: the row's own) and
      // `{ rotate }`, the head slider's under the hand, a number, or what a pattern or signal reads
      // now (see askDriven).
      const liveNow = () => {
        const pulses = handOf('pulses') ?? (drivenOf('pulses') ? drivenNow.pulses : optOf('pulses'));
        const rotate = handOf('rotate') ?? (drivenOf('rotate') ? drivenNow.rotate : optOf('rotate'));
        return { pulses: Number.isFinite(pulses) ? Math.max(0, Math.round(pulses)) : null, rotate: Number.isFinite(rotate) ? Math.round(rotate) : 0, pages: pagesNow() };
      };
      // `{ pages }` as the call writes it: 1 when it says none.
      const pagesNow = () => calls.pagesOf(optOf('pages'));
      // The last thing touched owns the rhythm: an edit by hand while `{ pulses }` is written first
      // writes the euclid it plays into the row (see seq.mjs's seqBakePulses) and takes the option
      // out, so what is heard after it is the row and the edit. Rotate stays as written. Evaluated
      // once the edit that follows has landed.
      const own = () => {
        if (!drivenOf('pulses') && optOf('pulses') === null) return;
        const p = liveNow().pulses;
        const s = state();
        const baked = p === null ? s.text : calls.seqBakePulses(s.text, p);
        cm.operation(() => {
          if (baked !== s.text) s.write(baked);
          writeOpt('pulses', null, false);
        });
        push(w, baked);
        setTimeout(() => evaluate?.(), 0);
      };
      // The steps of the scale the heights reach over, told to the host: a grid controller's roll has a
      // row for each note of it (see pattern-core's seqPads).
      let toldSpan = null;
      const tellSpan = (span, scale) => {
        const at = keyOf(w);
        const said = `${at}:${span}:${scale}`;
        if (at == null || said === toldSpan) return;
        toldSpan = said;
        Promise.resolve(api('POST', '/api/widgets/focus', { span: { deck, at, span, scale } })).catch(() => {});
      };
      const pulsesSpec = { key: 'pulses', min: 0, max: 16, step: 1 };
      const rotateSpec = { key: 'rotate', min: 0, max: 15, step: 1 };
      const showPulses = (v) => pulsesEl.show(v, String(stepsOf(state().text).length).length);
      const showRotate = (v) => rotateEl.show(v, String(stepsOf(state().text).length).length);
      const pulsesEl = optionSlider(head, pulsesSpec, { now: () => liveNow().pulses, fallback: () => null, show: showPulses });
      const rotateEl = optionSlider(head, rotateSpec, { now: () => liveNow().rotate, fallback: () => 0, show: showRotate });
      const { rootEl, spanEl } = mountReach(keyHead);
      pulsesEl.box.title = 'the loop plays a euclid of this many hits; an edit by hand writes it into the row';
      rotateEl.box.title = 'turns what the loop plays this many steps later';
      // Pages: the row a page a cycle. Dragged up, the last page is copied onto the row's end once for
      // each page more; down, the last pages come off (see writePages). Written at the let-go.
      const pagesSpec = { key: 'pages', min: 1, max: 8, step: 1 };
      let pagesHeld = null;
      const pagesEl = headSlider(head, pagesSpec, {
        jump: false,
        locked: () => drivenOf('pages'),
        hold: () => (pagesHeld = { from: pagesNow(), value: null }),
        set: (v, d) => {
          d.value = v;
          pagesEl.show(v);
        },
        done: (wasMoved) => {
          const d = pagesHeld;
          pagesHeld = null;
          if (wasMoved && d?.value != null && d.value !== d.from) writePages(w, d.value > d.from ? 'add' : 'remove', Math.abs(d.value - d.from));
          else w.dirty = true;
        },
      });
      pagesEl.box.title = 'the row a page a cycle; more pages copy the last one';
      keyHead.append(mono);
      onDrag(mono, { down: () => { writeOpt('mono', monoOf() ? false : null); return false; } });
      // The tap button, while the deck plays: a press writes a hit on the step it lands on - in
      // mono, the step sounding on the pushed line - over whatever was there, and the let-go makes it
      // as long as it was held (see seq.mjs's seqTapPress). Every other step stays as it was.
      let held = null;
      onDrag(tap, {
        down: () => {
          if (!isPlaying() || keyOf(w) == null) return false;
          own();
          const out = calls.seqTapPress(state().text, cyclePos(), { mono: monoOf(), kept, live: liveNow() });
          held = out.held;
          tap.classList.add('held');
          write(out.text);
          return true;
        },
        up: () => {
          tap.classList.remove('held');
          if (!held) return;
          write(calls.seqTapRelease(state().text, cyclePos(), held));
          held = null;
        },
      });
      // A step's bar: dragged, its height is where the hand is; clicked, the step is turned off, or
      // on at the height it had (else its neighbor's, see seqHeightFor).
      let drag = null;
      const valueAt = (e) => Math.min(1, Math.max(0, 1 - (e.clientY - drag.rect.top) / Math.max(1, drag.rect.height)));
      const toggle = (i) => {
        const steps = stepsOf(state().text);
        const ti = drawnNow().map[i];
        if (steps[ti]?.kind === 'on') change(i, '.');
        else change(i, { value: calls.seqHeightFor(steps, ti, kept), length: 1, repeat: false });
      };
      onDrag(notes, {
        down: (e) => {
          const i = cellIndex(e.target, notes);
          own(); // a hand on a cell while `{ pulses }` is written: the euclid goes into the row first
          if (!drawnNow().steps[i]) return false;
          drag = { i, y: e.clientY, rect: noteEls[i].getBoundingClientRect(), moved: false };
          return true;
        },
        move: (e) => {
          if (!drag) return;
          if (!drag.moved && Math.abs(e.clientY - drag.y) < 3) return;
          drag.moved = true;
          change(drag.i, { value: valueAt(e) });
        },
        up: () => {
          if (drag && !drag.moved) toggle(drag.i);
          drag = null;
        },
      });
      // The length row: each hit's length in steps, written in its cell. Dragged up or down it grows or
      // shrinks a step every LENGTH_PX, as a knob turns; double-clicked it is typed.
      const LENGTH_PX = 8;
      let stretch = null;
      onDrag(lengths, {
        down: (e) => {
          const i = cellIndex(e.target, lengths);
          own();
          const st = drawnNow().steps[i];
          if (st?.kind !== 'on') return false;
          stretch = { i, y: e.clientY, length: st.length };
          lengths.classList.add('dragging');
          return true;
        },
        move: (e) => {
          if (!stretch) return;
          const n = stepsOf(state().text).length;
          const length = Math.max(1, Math.min(n, stretch.length + Math.round((stretch.y - e.clientY) / LENGTH_PX)));
          const st = drawnNow().steps[stretch.i];
          if (st?.kind === 'on' && st.length !== length) change(stretch.i, { length });
        },
        up: () => {
          stretch = null;
          lengths.classList.remove('dragging');
        },
      });
      lengths.addEventListener('dblclick', (e) => {
        const i = cellIndex(e.target, lengths);
        const st = drawnNow().steps[i];
        if (learning || st?.kind !== 'on') return;
        const n = stepsOf(state().text).length;
        openTypeField(lengthEls[i], {
          text: String(st.length),
          doc,
          win,
          parse: (typed) => {
            const r = typedValue ? typedValue(typed, { min: 1, max: n, step: 1 }) : { value: Number(typed) };
            const v = Math.round(Number(r?.value));
            return Number.isFinite(v) ? Math.max(1, Math.min(n, v)) : null;
          },
          commit: (v) => {
            if (w.gone) return;
            own();
            change(i, { length: v });
          },
          onClose: (away) => { if (!away) cm.focus?.(); },
        });
      });
      // The repeat row: a click switches a hit longer than a step between held and struck again; a
      // drag across paints the first cell's new state.
      let paint = null;
      onDrag(repeats, {
        down: (e) => {
          const i = cellIndex(e.target, repeats);
          own();
          const st = drawnNow().steps[i];
          if (st?.kind !== 'on' || st.length < 2) return false;
          paint = !st.repeat;
          change(i, { repeat: paint });
          return true;
        },
        move: (e) => {
          if (paint === null) return;
          const i = cellIndex(doc.elementFromPoint?.(e.clientX, e.clientY), repeats);
          const st = drawnNow().steps[i];
          if (st?.kind === 'on' && st.length > 1 && st.repeat !== paint) change(i, { repeat: paint });
        },
        up: () => { paint = null; },
      });
      // "randomize" on the editor menu: a new height for every hit in the loop, the rhythm as it was
      // (see seq.mjs's randomSeqHeights), one undo step of its own.
      w.randomize = () => asOneStep(() => {
        own();
        write(calls.randomSeqHeights(state().text));
      });
      // The density slider on the editor menu: the row thinned or filled from how it stood when the
      // slider was first moved (see seqDensityRow), written as the hand moves it.
      w.densityStart = () => {
        own();
        const from = state().text;
        cm.changeGeneration(true);
        return {
          set(amount) {
            write(calls.seqDensityRow(from, amount));
          },
          done() { cm.changeGeneration(true); },
        };
      };
      const sizeTo = (b) => root.style.setProperty('--iw-bar-w', `${b.width}px`);
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: sizeTo });
      w.render = () => {
        const s = state();
        // The cells show what plays: with `{ pulses }` written the euclid, its hits on steps that are
        // off drawn as hits, and `{ rotate }` turning it (see seqDrawn).
        const live = liveNow();
        const steps = calls.seqDrawn(s.text, live).steps;
        sizeTo(boxOf(w));
        if (steps.length !== noteEls.length) {
          for (const r of [notes, lengths, repeats]) r.textContent = '';
          ruler.replaceChildren(lr.bar);
          const cell = (parent, i) => {
            const c = el('span', 'iw-cell');
            c.dataset.c = String(i);
            if (M.beatStart(i, steps.length)) c.classList.add('beat');
            parent.append(c);
            return c;
          };
          lr.els = steps.map((_, i) => cell(ruler, i));
          noteEls = steps.map((_, i) => {
            const c = cell(notes, i);
            c.append(el('span', 'iw-acid-fill'));
            return c;
          });
          lengthEls = steps.map((_, i) => cell(lengths, i));
          repeatEls = steps.map((_, i) => cell(repeats, i));
        }
        // The real numbers whether written or not: the root by name and number, the span in steps.
        const reach = reachNow();
        spanSpec.max = Math.max(4 * reach.size, reach.span);
        tellSpan(reach.span, scaleNow());
        // Mid-drag the value under the hand is what shows (see the sliders above).
        const loop = lr.show(s.text);
        // Pulses and rotate reach over the loop's steps; pulses not written shows the hits the loop
        // has. Each is written as wide as the row's count, so the head holds still whatever the loop.
        const span = loop.to - loop.from;
        pulsesSpec.max = span;
        rotateSpec.max = Math.max(0, span - 1);
        const showing = (key) => dragged()?.key !== key || dragged().value == null;
        if (showing('pulses')) showPulses(Math.min(span, live.pulses ?? calls.seqLoopHits(s.text)));
        if (showing('rotate')) showRotate(((live.rotate % Math.max(1, span)) + Math.max(1, span)) % Math.max(1, span));
        if (showing('root')) showRoot(reach.root);
        if (showing('span')) showSpan(reach.span);
        const pages = pagesNow();
        pagesSpec.max = Math.max(8, pages);
        if (!pagesHeld || pagesHeld.value == null) pagesEl.show(pages);
        for (const [key, el] of [['pulses', pulsesEl], ['rotate', rotateEl], ['root', rootEl], ['span', spanEl], ['pages', pagesEl]]) el.box.classList.toggle('disabled', drivenOf(key));
        mono.classList.toggle('on', monoOf());
        steps.forEach((st, i) => {
          const on = st.kind === 'on';
          const inLoop = i >= loop.from && i < loop.to;
          // 0 plays, so it keeps a sliver of bar: an empty step is one that is off.
          noteEls[i].firstChild.style.height = !on ? '0' : st.value === 0 ? '2px' : `${st.value * 100}%`;
          noteEls[i].classList.toggle('on', on);
          // A stack is drawn to its top height, with a mark at each height under it.
          const lows = on && st.values?.length > 1 ? st.values.slice(0, -1) : [];
          if ((noteEls[i].dataset.stack ?? '') !== lows.join(',')) {
            noteEls[i].dataset.stack = lows.join(',');
            for (const m of [...noteEls[i].querySelectorAll('.iw-seq-stack')]) m.remove();
            for (const h of lows) {
              const m = el('span', 'iw-seq-stack');
              m.style.bottom = `${h * 100}%`;
              noteEls[i].append(m);
            }
          }
          lr.els[i].title = `step ${i + 1}${inLoop ? ': loops' : ''}`;
          lr.els[i].classList.toggle('page', pageStart(i, steps.length, pages));
          for (const c of [noteEls[i], lengthEls[i], repeatEls[i]]) c.classList.toggle('out', !inLoop);
          noteEls[i].title = `step ${i + 1}: ${on ? (st.values ?? [st.value]).join(', ') : 'off'}`;
          const len = on ? String(st.length) : '';
          if (lengthEls[i].textContent !== len) lengthEls[i].textContent = len;
          lengthEls[i].classList.toggle('idle', !on);
          lengthEls[i].title = `step ${i + 1}: ${on ? `${st.length} step${st.length === 1 ? '' : 's'}` : 'off'}`;
          repeatEls[i].classList.toggle('idle', !on || st.length < 2);
          repeatEls[i].classList.toggle('on', on && st.repeat);
          repeatEls[i].title = `step ${i + 1}: ${on && st.length > 1 ? (st.repeat ? 'struck on every step' : 'held') : 'one step'}`;
        });
      };
      w.tick = (pos, running) => {
        lr.place();
        // In mono the row plays pushed: the playhead follows the step sounding (see seqPlayStep).
        lr.play(pos, running && keyOf(w) != null, (p) => calls.seqPlayStep(state().text, p, monoOf(), liveNow()), () => {
          const s = state();
          const t = probedCell(w, s.abs, stepsOf(s.text));
          // The cells are drawn where they sound: the text's step is at the drawn step that comes from it.
          return t == null ? t : calls.seqDrawn(s.text, liveNow()).map.indexOf(t);
        });
        askDriven();
        tap.classList.toggle('idle', !running);
        const s = state();
        const drawn = calls.seqDrawn(s.text, liveNow());
        // A row not written out (`seq()`, `seq(16)`) has no text for the sounding notes to point at: the
        // step the playhead is on lights when it holds a hit.
        if (s.abs < 0) {
          const k = running && keyOf(w) != null ? calls.seqPlayStep(s.text, pos, monoOf(), liveNow()) : null;
          return lightCells(w, noteEls, k != null && drawn.steps[k]?.kind === 'on' ? [k] : []);
        }
        const spans = running ? litWithin(w) : [];
        if (!spans.length) return lightCells(w, noteEls, []);
        // The notes point at the steps of the text; the cells are drawn where they sound.
        const lit = M.litCells(spans, s.abs, stepsOf(s.text)).map((t) => drawn.map.indexOf(t)).filter((i) => i >= 0);
        lightCells(w, noteEls, lit);
      };
      w.lit = '';
      return root;
    },

    // ---- displays of sound

    // The level, drawn like the desk's channel meters (client.js mixMeterPaint): segments lit to
    // the RMS, a peak line, and a held peak that waits 1.2s and then falls - left and right side
    // by side. Taller than it is wide it stands up with the desk's dB ticks beside it (when there
    // is room for them); otherwise it lies along the line.
    meter(w) {
      const root = el('span');
      const canvas = el('canvas', 'iw-canvas');
      root.append(canvas);
      const st = { l: { rms: -90, peak: -90, hold: -90, holdAt: 0 }, r: { rms: -90, peak: -90, hold: -90, holdAt: 0 }, ms: 0 };
      let drawnAt = '';
      const fit = (b) => {
        const k = `${b.width}x${b.height}`;
        if (k === drawnAt) return;
        drawnAt = k;
        sizeCanvas(w, canvas, b.width, b.height);
      };
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: (b) => { fit(b); w.draw?.(); } });
      w.render = () => fit(boxOf(w));
      fit(boxOf(w));
      w.draw = () => {
        const ctx = w.ctx;
        if (!ctx) return;
        const c = theme();
        const now = win?.performance?.now?.() ?? Date.now();
        const dt = st.ms ? Math.min(0.25, (now - st.ms) / 1000) : 0;
        st.ms = now;
        const lv = latestLevel(w.entry.target);
        const fall = 36 * dt;
        const follow = (d, peakLin, rmsLin) => {
          const pk = M.toDb(peakLin, -90);
          const rm = M.toDb(rmsLin, -90);
          d.rms = rm > d.rms ? rm : Math.max(rm, d.rms - fall);
          d.peak = pk > d.peak ? pk : Math.max(pk, d.peak - fall);
          if (pk >= d.hold) { d.hold = pk; d.holdAt = now; } else if (now - d.holdAt > 1200) d.hold = Math.max(d.hold - fall, d.peak);
        };
        follow(st.l, lv?.pl ?? 0, lv?.rl ?? 0);
        follow(st.r, lv?.pr ?? 0, lv?.rr ?? 0);
        const W = w.cw;
        const H = w.ch;
        ctx.clearRect(0, 0, W, H);
        const { min, max } = M.METER_DB;
        const vertical = M.meterVertical(W, H);
        const ticks = vertical && W >= 30 ? M.meterTicks(H - 8) : [];
        const pad = ticks.length ? 4 : 0;
        const along = vertical ? H - pad * 2 : W; // the scale's length
        const across = vertical ? W - (ticks.length ? 16 : 0) : H; // room for the two bars
        const barW = Math.max(1, (across - 1) / 2);
        const pos = (db) => ((Math.min(max, Math.max(min, db)) - min) / (max - min)) * along;
        const rect = (bar, from, len, thick = barW) => {
          const off = bar * (barW + 1);
          if (vertical) ctx.fillRect(off, pad + along - from - len, thick, len);
          else ctx.fillRect(from, off, len, thick);
        };
        [st.l, st.r].forEach((d, bar) => {
          for (let p = 0; p < along; p += 4) {
            const segDb = min + (p / along) * (max - min);
            ctx.globalAlpha = segDb <= d.rms ? 1 : 0.14;
            ctx.fillStyle = M.meterColor(segDb);
            rect(bar, p, Math.min(3, along - p));
          }
          ctx.globalAlpha = 1;
          if (d.peak > min) { ctx.fillStyle = M.meterColor(d.peak); rect(bar, pos(d.peak) - 1.5, 1.5); }
          if (d.hold > min) { ctx.fillStyle = M.meterColor(d.hold); rect(bar, pos(d.hold) - 1, 1); }
        });
        if (ticks.length) {
          ctx.font = `8px ${c.mono}`;
          ctx.fillStyle = c.dim;
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          for (const db of ticks) ctx.fillText(db > 0 ? `+${db}` : String(db), across + 3, pad + along - pos(db));
        }
        root.title = over.has(w.entry.target)
          ? 'not drawn: more tracks have displays than the engine taps at once'
          : `meter${st.l.hold > -90 ? `: peak ${Math.max(st.l.hold, st.r.hold).toFixed(1)} dB` : ''}`;
      };
      return root;
    },

    scope(w) {
      return displayBlock(w, (ctx, c, width, height) => {
        const f = frames.get(w.entry.target)?.scope;
        midline(ctx, c, width, height);
        if (!f) return; // nothing to show yet: stopped or not armed
        const windowMs = w.entry.opts?.window ?? 20;
        const span = Math.max(8, Math.min(f.l.length - 1, Math.round((windowMs / 1000) * f.rate)));
        const mono = new Float32Array(f.l.length);
        for (let i = 0; i < mono.length; i++) mono[i] = (f.l[i] + f.r[i]) * 0.5;
        const start = M.scopeTrigger(mono, span);
        const scale = w.entry.opts?.scale ?? 1;
        ctx.strokeStyle = c.accent;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        for (let i = 0; i <= span; i++) {
          const v = mono[start + i] ?? 0;
          const x = (i / span) * width;
          const y = height / 2 - v * scale * (height / 2 - 2);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      });
    },

    // The device windows' frequency axis (100, 1k, 10k along the foot) and the mixer spectrum's
    // level grid (a line every 12 dB), labeled down the left edge. Both are fixed by the size and
    // the range alone: the levels move, the axes never do.
    spectrum(w) {
      return displayBlock(w, (ctx, c, width, height) => {
        const f = frames.get(w.entry.target)?.spec;
        const lo = w.entry.opts?.min ?? -90;
        const hi = w.entry.opts?.max ?? 0;
        const yOf = (db) => height - ((db - lo) / (hi - lo)) * height;
        const ticks = M.spectrumTicks(lo, hi, height);
        ctx.strokeStyle = c.border;
        ctx.lineWidth = 1;
        for (const db of ticks.lines) {
          const y = Math.round(yOf(db)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
        }
        for (const hz of [100, 1000, 10000]) {
          const x = Math.round(M.freqX(hz, width)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
          ctx.stroke();
        }
        if (f) {
          const cols = M.spectrumColumns(f.db, f.binHz, width);
          w.smooth = M.decay(w.smooth, cols, 1.2);
          ctx.beginPath();
          ctx.moveTo(0, height);
          for (let x = 0; x < width; x++) {
            const t = Math.min(1, Math.max(0, (w.smooth[x] - lo) / (hi - lo)));
            ctx.lineTo(x, height - t * height);
          }
          ctx.lineTo(width, height);
          ctx.closePath();
          ctx.globalAlpha = 0.28;
          ctx.fillStyle = c.accent;
          ctx.fill();
          ctx.globalAlpha = 1;
          ctx.strokeStyle = c.accent;
          ctx.lineWidth = 1.25;
          ctx.stroke();
        }
        // The labels last, over the curve, so a loud low end never hides them.
        ctx.font = '8px ui-monospace, monospace';
        ctx.fillStyle = c.dim;
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        for (const hz of [100, 1000, 10000]) ctx.fillText(M.freqLabel(hz), Math.round(M.freqX(hz, width)) + 2, height - 10);
        ctx.textBaseline = 'middle';
        for (const db of ticks.labels) {
          const y = yOf(db);
          if (y > height - 12) continue; // the foot is the frequency labels'
          ctx.fillText(String(db), 2, Math.max(5, y)); // the top line's label just inside the edge
        }
      });
    },

    waveform(w) {
      return displayBlock(w, (ctx, c, width, height, pos) => {
        const cycles = w.entry.opts?.cycles ?? 2;
        const page = Math.floor(pos / cycles) * cycles;
        const hist = levels.get(w.entry.target) ?? [];
        // Beat and cycle lines.
        for (let b = 0; b <= cycles * 4; b++) {
          const x = (b / (cycles * 4)) * width;
          ctx.strokeStyle = b % 4 === 0 ? c.dim : c.border;
          ctx.globalAlpha = b % 4 === 0 ? 0.5 : 1;
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, 0);
          ctx.lineTo(Math.round(x) + 0.5, height);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
        if (!hist.length || !cycleAtMs) return;
        const mid = height / 2;
        const drawPage = (from, alpha, untilPos) => {
          ctx.globalAlpha = alpha;
          ctx.fillStyle = c.accent;
          for (const h of hist) {
            const p = cycleAtMs(h.ms);
            if (p === null || p < from || p >= from + cycles || p > untilPos) continue;
            const x = ((p - from) / cycles) * width;
            const a = Math.min(1, h.pk) * (mid - 1);
            ctx.fillRect(x, mid - a, Math.max(1, width / 240), a * 2);
          }
        };
        // What the page played last time round, dimmed, ahead of the playhead - then this page.
        drawPage(page - cycles, 0.25, Infinity);
        ctx.globalAlpha = 1;
        ctx.fillStyle = c.panel;
        const px = ((pos - page) / cycles) * width;
        ctx.globalAlpha = 0.6;
        ctx.fillRect(0, 0, px, height);
        drawPage(page, 1, pos);
        ctx.globalAlpha = 1;
        playhead(ctx, c, px, height);
      });
    },

    imager(w) {
      return displayBlock(w, (ctx, c, width, height) => {
        const cx = width / 2;
        const bottom = height - 8;
        const radius = Math.min(cx, bottom) - 2;
        // The safe lines: left and right channel alone, and the edge where correlation turns negative.
        ctx.strokeStyle = c.border;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, bottom);
        ctx.lineTo(cx - radius * Math.SQRT1_2, bottom - radius * Math.SQRT1_2);
        ctx.moveTo(cx, bottom);
        ctx.lineTo(cx + radius * Math.SQRT1_2, bottom - radius * Math.SQRT1_2);
        ctx.moveTo(cx, bottom);
        ctx.lineTo(cx, bottom - radius);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(cx, bottom, radius, Math.PI, 2 * Math.PI);
        ctx.stroke();
        const f = frames.get(w.entry.target)?.scope;
        if (!f) return; // nothing to show yet: stopped or not armed
        const { pts, correlation } = M.imagerPoints(f.l, f.r);
        ctx.fillStyle = c.accent;
        ctx.globalAlpha = 0.5;
        for (let i = 0; i < pts.length; i += 2) {
          // Both halves of the field fold onto the upper one: a negative mid is the same image.
          const sgn = pts[i + 1] < 0 ? -1 : 1;
          const x = cx + pts[i] * sgn * radius;
          const y = bottom - Math.abs(pts[i + 1]) * radius;
          ctx.fillRect(x, y, 1.2, 1.2);
        }
        ctx.globalAlpha = 1;
        // The correlation bar: -1 at the left, +1 at the right.
        ctx.fillStyle = c.border;
        ctx.fillRect(4, height - 4, width - 8, 2);
        ctx.fillStyle = correlation < 0 ? c.err : c.ok;
        const x0 = cx;
        const x1 = cx + correlation * (width / 2 - 4);
        ctx.fillRect(Math.min(x0, x1), height - 5, Math.max(2, Math.abs(x1 - x0)), 4);
      });
    },

    // ---- displays of the pattern

    punchcard(w) {
      return displayBlock(w, (ctx, c, width, height, pos) => {
        const cycles = w.entry.opts?.cycles ?? 4;
        const left = pos - cycles / 2;
        const events = (w.data?.events ?? []).filter((e) => e[1] > left && e[0] < left + cycles);
        const { rows: lanes, count } = M.punchcardRows(events);
        for (let k = Math.ceil(left); k < left + cycles; k++) {
          const x = ((k - left) / cycles) * width;
          ctx.strokeStyle = c.border;
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, 0);
          ctx.lineTo(Math.round(x) + 0.5, height);
          ctx.stroke();
        }
        if (!count) return;
        const rowH = height / Math.max(count, 1);
        for (const e of events) {
          const x0 = ((e[0] - left) / cycles) * width;
          const x1 = ((e[1] - left) / cycles) * width;
          const r = lanes.get(e[2]) ?? 0;
          const y = height - (r + 1) * rowH;
          const active = pos >= e[0] && pos < e[1];
          ctx.globalAlpha = active ? 1 : 0.35 + 0.4 * Math.min(1, e[3] ?? 1);
          ctx.fillStyle = active ? c.accent : c.dim;
          ctx.fillRect(x0 + 0.5, y + 1, Math.max(1.5, x1 - x0 - 1), Math.max(1, rowH - 2));
        }
        ctx.globalAlpha = 1;
        // The rows' names, where they fit.
        if (rowH >= 9) {
          ctx.font = `8px ${c.mono}`;
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          for (const [value, r] of lanes) {
            const y = height - (r + 0.5) * rowH;
            const label = M.valueLabel(value, !!w.data?.notes);
            ctx.fillStyle = c.bg;
            ctx.globalAlpha = 0.7;
            ctx.fillRect(1, y - 5, ctx.measureText?.(label).width + 4 || 24, 10);
            ctx.globalAlpha = 1;
            ctx.fillStyle = c.dim;
            ctx.fillText(label, 3, y + 0.5);
          }
        }
        playhead(ctx, c, width / 2, height);
      });
    },

    plot(w) {
      return displayBlock(w, (ctx, c, width, height, pos) => {
        const cycles = w.entry.opts?.cycles ?? 2;
        const left = pos - cycles / 2;
        const d = w.data ?? {};
        const inView = (p) => p >= left - 0.05 && p <= left + cycles + 0.05;
        const runs = (d.runs ?? []).filter((r) => r[1] > left && r[0] < left + cycles);
        const points = (d.points ?? []).filter((p) => inView(p[0]));
        const trace = w.trace ?? [];
        const [lo, hi] = M.plotRange([
          ...runs.map((r) => r[2]), ...points.map((p) => p[1]), ...trace.map((p) => p[1]),
        ], w.entry.opts?.min ?? null, w.entry.opts?.max ?? null);
        const y = (v) => height - 2 - ((v - lo) / (hi - lo)) * (height - 4);
        const x = (p) => ((p - left) / cycles) * width;
        ctx.strokeStyle = c.border;
        for (let k = Math.ceil(left); k < left + cycles; k++) {
          ctx.beginPath();
          ctx.moveTo(Math.round(x(k)) + 0.5, 0);
          ctx.lineTo(Math.round(x(k)) + 0.5, height);
          ctx.stroke();
        }
        ctx.strokeStyle = c.accent;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        if (d.live && trace.length) {
          // A control moved by hand has no future to draw: its trace is what it has been.
          trace.forEach((p, i) => (i ? ctx.lineTo(x(p[0]), y(p[1])) : ctx.moveTo(x(p[0]), y(p[1]))));
        } else if (runs.length) {
          for (const r of runs) {
            ctx.moveTo(x(r[0]), y(r[2]));
            ctx.lineTo(x(r[1]), y(r[2]));
          }
        } else {
          let pen = false;
          for (const p of points) {
            if (p[1] === null) { pen = false; continue; }
            if (pen) ctx.lineTo(x(p[0]), y(p[1]));
            else ctx.moveTo(x(p[0]), y(p[1]));
            pen = true;
          }
        }
        ctx.stroke();
        playhead(ctx, c, width / 2, height);
        // The range, so the line can be read.
        ctx.fillStyle = c.dim;
        ctx.font = `9px ${c.mono}`;
        ctx.textBaseline = 'top';
        ctx.fillText(fmtAxis(hi), 3, 2);
        ctx.textBaseline = 'bottom';
        ctx.fillText(fmtAxis(lo), 3, height - 1);
      });
    },

    chroma(w) {
      return displayBlock(w, (ctx, c, width, height, pos) => {
        const cx = width / 2;
        const cy = height / 2;
        const radius = Math.min(cx, cy) - 10;
        const events = w.data?.events ?? [];
        const lit = new Map(); // pitch class -> brightness
        for (const e of events) {
          if (e[0] > pos || e[1] < pos - 1) continue;
          const pc = M.pitchClassOf(e[2]);
          if (pc === null) continue;
          const sounding = pos >= e[0] && pos < e[1];
          const b = sounding ? 1 : Math.max(0, 0.45 - (pos - e[1]) * 0.45);
          lit.set(pc, Math.max(lit.get(pc) ?? 0, b));
        }
        ctx.font = `9px ${c.mono}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const at = (pc, r) => {
          const a = (pc / 12) * Math.PI * 2 - Math.PI / 2;
          return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
        };
        // The sounding notes joined up, so a chord reads as a shape.
        const on = [...lit.entries()].filter(([, b]) => b >= 1).map(([pc]) => pc).sort((a, b) => a - b);
        if (on.length > 1) {
          ctx.strokeStyle = c.accent;
          ctx.globalAlpha = 0.5;
          ctx.beginPath();
          on.forEach((pc, i) => {
            const [px, py] = at(pc, radius);
            if (i) ctx.lineTo(px, py);
            else ctx.moveTo(px, py);
          });
          ctx.closePath();
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
        for (let pc = 0; pc < 12; pc++) {
          const [px, py] = at(pc, radius);
          const b = lit.get(pc) ?? 0;
          if (b > 0) {
            ctx.fillStyle = c.accent;
            ctx.globalAlpha = 0.25 + 0.75 * b;
            ctx.beginPath();
            ctx.arc(px, py, 7, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalAlpha = 1;
          }
          ctx.fillStyle = b >= 1 ? c.bg : b > 0 ? c.text : c.dim;
          ctx.fillText(M.pitchName(pc), px, py + 0.5);
        }
      });
    },
  };

  // The cell a pointer is over, by its index in the row, or -1.
  function cellIndex(target, within = null) {
    const cell = target?.closest?.('[data-c]');
    if (!cell || (within && !within.contains(cell))) return -1;
    return Number(cell.dataset.c);
  }

  function fmtAxis(v) {
    const a = Math.abs(v);
    return String(a >= 100 ? Math.round(v) : a >= 1 ? Math.round(v * 100) / 100 : Math.round(v * 1000) / 1000);
  }

  // A square display's side: its call's `{ size }`, mid-drag what the hand shows, else the default.
  function displaySize(w) {
    if (w.previewSize != null) return w.previewSize;
    const spec = calls.DISPLAY_SIZES[w.kind];
    const asked = optionOf(w, spec.key) ?? w.entry.opts?.[spec.key];
    const v = Number(asked);
    return Math.round(Math.min(spec.max, Math.max(spec.min, Number.isFinite(v) && asked != null ? v : spec.size)));
  }

  // A display: a canvas in a box under the line. A square one (stereo image, pitch wheel) keeps
  // its one `{ size }`; the rest are `{ width, height }`, a lone `{ height }` as it always was.
  function displayBlock(w, paint) {
    const spec = calls.DISPLAY_SIZES[w.kind];
    const square = SQUARE_DISPLAYS.has(w.kind);
    const root = el('div', 'iw-block');
    const canvas = el('canvas', 'iw-canvas');
    root.append(canvas);
    let drawnAt = '';
    const fit = (b) => {
      const k = `${b.width}x${b.height}`;
      if (k === drawnAt) return;
      drawnAt = k;
      sizeCanvas(w, canvas, b.width, b.height);
      w.drawnStill = false;
    };
    const sizeNow = () => {
      if (!square) return boxOf(w);
      const n = displaySize(w);
      return { width: n, height: n };
    };
    const redraw = (b) => { fit(b); w.draw?.(cyclePos(), isPlaying()); };
    if (square) {
      addGrip(w, root, { axis: 'xy', key: spec.key, range: spec, current: () => displaySize(w), preview: (n) => redraw({ width: n, height: n }) });
    } else {
      addGrip(w, root, { box: true, current: () => boxOf(w), preview: redraw });
    }
    w.render = () => fit(sizeNow());
    fit(sizeNow());
    w.draw = (pos, running) => {
      const ctx = w.ctx;
      if (!ctx) return;
      const base = theme();
      const c = { ...base, accent: traceColor(w, base) };
      ctx.clearRect(0, 0, w.cw, w.ch);
      paint(ctx, c, w.cw, w.ch, pos, running);
      root.title = AUDIO_KINDS.has(w.kind) && over.has(w.entry.target)
        ? 'not drawn: more tracks have displays than the engine taps at once'
        : AUDIO_KINDS.has(w.kind) && !w.entry.target ? 'not drawn: this is not inside a track' : w.kind;
    };
    return root;
  }

  function midline(ctx, c, width, height) {
    ctx.strokeStyle = c.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(height / 2) + 0.5);
    ctx.lineTo(width, Math.round(height / 2) + 0.5);
    ctx.stroke();
  }

  function playhead(ctx, c, x, height) {
    ctx.strokeStyle = c.text;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, height);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  function latestLevel(target) {
    const h = levels.get(target);
    return h?.length ? h[h.length - 1] : null;
  }

  // ---------------------------------------------------------------------------- folds

  /**
   * A folded control: steps(), sliders() or matrix() drawn in place of the call itself. The editor
   * makes one for each such call when it folds the buffer (client.js's foldConfigBlobs, beside the
   * rolls and the arrangement), hands its element to a mark that replaces the call's text, and then
   * `attach`es the mark. The text under it is the control's state: every gesture rewrites it in
   * place, inside the mark, so copy, paste and undo all carry the code - and the control redraws
   * from whatever the text says after any edit. Folds are re-made on every refold; a fold whose
   * mark has gone is dropped.
   */
  function makeFold(kind) {
    if (!FOLDED.has(kind) || !BUILDERS[kind]) return null;
    const f = { kind, at: null, entry: {}, mark: null, input: true, inline: false, folded: true, dirty: true };
    f.el = BUILDERS[kind](f);
    f.el.classList.add('iw', `iw-${kind}`, 'iw-fold');
    // A click on the row focuses it (see focus above), before the click itself does its own work.
    if (FOCUSABLE.has(kind)) f.el.addEventListener('pointerdown', () => { if (!learning) focusTo(f); }, true);
    // While learning, a press on the row picks it to learn (see build's).
    if (HARDWARE.has(kind)) {
      f.el.addEventListener('pointerdown', (e) => {
        if (!learning || e.button !== 0) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        learnControl(f);
      }, true);
    }
    f.el.title = f.el.title || kind;
    f.marker = () => f.mark;
    // Mutation set from the editor menu, so a drawn row never has to be opened onto its text.
    f.mutateWritten = () => mutateWritten(f);
    f.setMutate = (p) => setMutate(f, p);
    f.attach = (mark) => {
      f.mark = mark;
      mark.poptartWidget = f;
      folds.push(f);
      // A fold is drawn anew after each evaluation: its ring, if it is bound, with it.
      queueMicrotask(() => bindingColors());
      try { f.render(); } catch { /* a call half-typed */ }
      f.dirty = false;
      ensureLoop();
    };
    return f;
  }

  function pruneFolds() {
    const before = folds.length;
    folds = folds.filter((f) => f.mark?.find());
    return folds.length !== before;
  }

  // ---------------------------------------------------------------------------- layout

  // Which line a block widget sits under: the one its call closes on, so a chain written over
  // several lines gets its display under the whole of it rather than splitting it.
  function anchorLine(w) {
    const at = locate(w);
    if (!at) return null;
    const closeIdx = at.close >= 0 ? at.base + at.close : at.base;
    return cm.getLineHandle(cm.posFromIndex(closeIdx).line);
  }

  function relayout() {
    pendingRelayout = false;
    const wanted = new Map(); // line handle -> [widgets]
    for (const w of widgets) {
      if (w.inline || w.gone) continue;
      const line = anchorLine(w);
      if (!line) continue;
      if (!wanted.has(line)) wanted.set(line, []);
      wanted.get(line).push(w);
    }
    for (const [line, row] of [...rows]) {
      if (wanted.has(line) && cm.getLineNumber(line) !== null) continue;
      row.lw.clear();
      rows.delete(line);
    }
    for (const [line, list] of wanted) {
      let row = rows.get(line);
      if (!row) {
        const node = el('div', 'iw-row');
        row = { el: node, lw: null };
        rows.set(line, row);
      }
      // Indented to the code it belongs to.
      const text = line.text ?? '';
      const indent = text.length - text.trimStart().length;
      row.el.style.paddingLeft = `${indent * (cm.defaultCharWidth?.() ?? 8)}px`;
      const order = list.map((w) => w.el);
      const same = order.length === row.el.children.length && order.every((n, i) => row.el.children[i] === n);
      if (!same) {
        for (const n of order) row.el.append(n);
        if (row.lw) row.lw.changed();
      }
      if (!row.lw) row.lw = cm.addLineWidget(line, row.el, { coverGutter: false, noHScroll: true });
    }
  }

  function scheduleRelayout() {
    if (pendingRelayout) return;
    pendingRelayout = true;
    Promise.resolve().then(() => {
      if (pendingRelayout) relayout();
    });
  }

  // ---------------------------------------------------------------------------- data

  // Every display that draws: the ones in the code and the ones behind it.
  const allViews = () => (backs.length ? widgets.concat(backs) : widgets);

  function adoptData(report) {
    const byAt = new Map((report?.views ?? []).map((v) => [v.at, v]));
    for (const w of allViews()) {
      const v = byAt.get(w.at);
      if (v && 'data' in v) w.data = v.data ?? null;
    }
    dataWin.from = report?.from ?? 0;
    dataWin.to = (report?.from ?? 0) + (report?.count ?? 0);
    dataWin.fetching = false;
  }

  function topUp(pos) {
    if (dataWin.fetching) return;
    if (!allViews().some((w) => w.data !== undefined && !AUDIO_KINDS.has(w.kind))) return;
    const behind = pos < dataWin.from;
    if (!behind && pos < dataWin.to - WINDOW_PREFETCH) return;
    dataWin.fetching = true;
    const from = behind || pos > dataWin.to ? Math.max(0, Math.floor(pos) - 2) : dataWin.to;
    Promise.resolve(api('GET', `/api/widgets/window?deck=${deck}&from=${from}&count=16`))
      .then((res) => {
        const byAt = new Map((res?.views ?? []).map((v) => [v.at, v.data]));
        const keepFrom = Math.floor(pos) - 8;
        for (const w of allViews()) {
          const add = byAt.get(w.at);
          if (!add) continue;
          if (behind || from !== dataWin.to || !w.data) {
            w.data = add;
            continue;
          }
          if (add.tracks) {
            // Behind the code: each track's events kept on from where they were, by its name.
            const was = new Map((w.data.tracks ?? []).map((t) => [t.label, t]));
            w.data.tracks = add.tracks.map((t) => ({ ...t, events: [...(was.get(t.label)?.events ?? []).filter((e) => e[1] >= keepFrom), ...t.events] }));
            continue;
          }
          if (add.events) w.data.events = [...(w.data.events ?? []).filter((e) => e[1] >= keepFrom), ...add.events];
          if (add.runs) w.data.runs = [...(w.data.runs ?? []).filter((r) => r[1] >= keepFrom), ...add.runs];
          if (add.points) w.data.points = [...(w.data.points ?? []).filter((p) => p[0] >= keepFrom), ...add.points];
        }
        if (behind || from !== dataWin.to) dataWin.from = res.from;
        dataWin.to = res.from + res.count;
      })
      .catch(() => {})
      .finally(() => { dataWin.fetching = false; });
  }

  let recordingAts = new Set(); // the controls with a `.record()` on them, by key (see afterEval)

  function wantsFrames() {
    return allViews().some((w) => AUDIO_KINDS.has(w.kind) && w.entry.target)
      || widgets.some((w) => (w.kind === 'plot' && w.data?.live) || recordingAts.has(w.at));
  }

  // A control with a take on it is drawn where the take is - `w.played`, one value per axis -
  // unless the hand is on it, and where the code says once the take stops being reported.
  function playedOf(w) {
    return w.dragging ? null : w.played ?? null;
  }
  function clearPlayed() {
    for (const w of widgets) if (w.played !== undefined) { w.played = undefined; w.dirty = true; }
  }

  function pollFrames() {
    if (polling) return;
    if (!wantsFrames() || !isPlaying() || doc?.hidden) {
      clearPlayed();
      return;
    }
    polling = true;
    Promise.resolve(api('GET', `/api/widgets/frames?deck=${deck}`))
      .then((res) => {
        if (!res) return;
        over = new Set(res.over ?? []);
        liveNow = res.now ?? {};
        const ms = res.at ?? Date.now();
        for (const [target, f] of Object.entries(res.frames ?? {})) {
          frames.set(target, f);
          if (f.level) {
            const h = levels.get(target) ?? [];
            h.push({ ms, pk: Math.max(f.level.pl, f.level.pr), ...f.level });
            while (h.length && h[0].ms < ms - LEVEL_KEEP_MS) h.shift();
            levels.set(target, h);
          }
        }
        const pos = cyclePos();
        for (const w of widgets) {
          if (!recordingAts.has(w.at)) continue;
          const v = liveNow[w.at];
          const next = Array.isArray(v) && v.every((x) => Number.isFinite(x)) ? v : undefined;
          if (next === undefined && w.played === undefined) continue;
          w.played = next;
          w.dirty = true;
        }
        for (const w of widgets) {
          if (w.kind !== 'plot' || !w.data?.live || !(w.at in liveNow)) continue;
          const v = liveNow[w.at];
          if (v === null || v === undefined) continue;
          w.trace = [...(w.trace ?? []).filter((p) => p[0] > pos - 16), [pos, v]];
        }
      })
      .catch(() => {})
      .finally(() => {
        setTimeout(() => {
          polling = false;
          pollFrames();
        }, FRAME_POLL_MS);
      });
  }

  // ---------------------------------------------------------------------------- behind the code

  // A display written on a line of its own - `punchcard()`, `spectrum()` - is drawn behind the
  // code rather than under its line: on a canvas under the editor's text, filling the pane beside
  // the gutter, standing still while the code scrolls. Several share it in horizontal bands, one
  // each, top to bottom in the order they were written. Each is drawn by the same code as its
  // inline kind, on a canvas of its own the size of its band, and copied onto the background
  // faintly, so the code in front stays as readable as ever. Only while the deck plays - once more
  // when it stops - at the display's own refresh (the frame loop is the browser's).
  const BACKGROUND_ALPHA = 0.22;
  const BACKGROUND_LABEL_ALPHA = 0.55; // a row's name: dim, but there to be read

  function buildBackground(entry) {
    const w = { kind: entry.kind, at: entry.at, entry, input: false, inline: false, background: true, dirty: false };
    const make = BACK_BUILDERS[entry.kind] ?? BUILDERS[entry.kind];
    if (!make) return null;
    w.marker = () => null;
    w.el = make(w);
    w.canvas = w.el.querySelector?.('canvas') ?? null;
    w.render = () => {}; // its size is its band's
    return w.canvas ? w : null;
  }

  function dropBackground() {
    bg?.canvas.remove();
    bg = null;
  }

  function drawBackground(pos, running) {
    if (!backs.length) {
      dropBackground();
      return;
    }
    const wrap = cm.getWrapperElement?.();
    if (!wrap) return;
    const left = cm.getGutterElement?.()?.offsetWidth ?? 0;
    const width = Math.max(0, wrap.clientWidth - left);
    const height = wrap.clientHeight;
    if (!width || !height) return;
    if (!bg) {
      const canvas = el('canvas', 'iw-bg');
      canvas.setAttribute('aria-hidden', 'true');
      wrap.prepend(canvas);
      bg = { canvas, ctx: null, width: 0, height: 0, left: -1, still: false };
    }
    if (bg.width !== width || bg.height !== height || bg.left !== left) {
      const dpr = win?.devicePixelRatio || 1;
      bg.canvas.width = Math.round(width * dpr);
      bg.canvas.height = Math.round(height * dpr);
      bg.canvas.style.width = `${width}px`;
      bg.canvas.style.height = `${height}px`;
      bg.canvas.style.left = `${left}px`;
      bg.ctx = bg.canvas.getContext?.('2d') ?? null;
      bg.ctx?.setTransform?.(dpr, 0, 0, dpr, 0, 0);
      Object.assign(bg, { width, height, left, still: false });
    }
    if (!running && bg.still) return;
    const ctx = bg.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    const bands = M.backgroundBands(backs.length, height);
    const codeRight = codeExtents(wrap, left, height);
    backs.forEach((b, i) => {
      const band = bands[i];
      b.bandY = band.y;
      b.codeRight = codeRight;
      if (b.cw !== width || b.ch !== band.height) sizeCanvas(b, b.canvas, width, band.height);
      try { b.draw?.(pos, running); } catch { /* nothing to draw yet */ }
      ctx.globalAlpha = BACKGROUND_ALPHA;
      ctx.drawImage(b.canvas, 0, band.y, width, band.height);
      ctx.globalAlpha = BACKGROUND_LABEL_ALPHA;
      if (b.labels?.length) {
        const c = theme();
        ctx.font = `11px ${c.mono}`;
        ctx.textBaseline = 'top';
        ctx.textAlign = 'right';
        for (const l of b.labels) {
          ctx.fillStyle = l.color;
          ctx.fillText(l.text, l.x, l.y);
        }
      }
      ctx.globalAlpha = 1;
    });
    bg.still = !running;
  }

  // Where the code's text reaches across the background: `codeRight(y0, y1)` is the furthest right
  // (in the background's pixels) that any line between those heights ends. Measured from the lines
  // on screen at most five times a second - a label behind the code reads it to stay clear of text.
  let extentsAt = 0;
  let extents = [];
  function codeExtents(wrap, left, height) {
    const now = Date.now();
    if (now - extentsAt > 200) {
      extentsAt = now;
      extents = [];
      const box = wrap.getBoundingClientRect();
      const vp = cm.getViewport?.() ?? { from: 0, to: 0 };
      for (let ln = vp.from; ln < vp.to; ln++) {
        const len = (cm.getLine(ln) ?? '').length;
        if (!len) continue;
        const r = cm.charCoords({ line: ln, ch: len }, 'window');
        const top = r.top - box.top;
        const bottom = r.bottom - box.top;
        if (bottom < 0 || top > height) continue;
        extents.push([top, bottom, r.right - box.left - left]);
      }
    }
    return (y0, y1) => extents.reduce((m, [t, b, x]) => (b > y0 && t < y1 ? Math.max(m, x) : m), 0);
  }

  // The two displays of patterns drawn differently behind the code: every track at once, each in
  // its own color. Their data is `{ tracks: [{ label, color, events, notes }] }` (see the host).
  const BACK_BUILDERS = {
    // A row per track, top to bottom in the order written: its events as bars in its color, the
    // values it plays stacked inside the row, and its name at the row's left.
    punchcard(w) {
      return displayBlock(w, (ctx, c, width, height, pos) => {
        const cycles = w.entry.opts?.cycles ?? 4;
        const left = pos - cycles / 2;
        const tracks = w.data?.tracks ?? [];
        for (let k = Math.ceil(left); k < left + cycles; k++) {
          const x = ((k - left) / cycles) * width;
          ctx.strokeStyle = c.border;
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, 0);
          ctx.lineTo(Math.round(x) + 0.5, height);
          ctx.stroke();
        }
        w.labels = [];
        if (!tracks.length) return;
        const rowH = height / tracks.length;
        ctx.font = `11px ${c.mono}`;
        ctx.textBaseline = 'top';
        ctx.textAlign = 'right';
        tracks.forEach((t, i) => {
          const color = colorOfTrack(t, c);
          const events = t.events.filter((e) => e[1] > left && e[0] < left + cycles);
          const { rows: lanes, count } = M.punchcardRows(events);
          const laneH = (rowH - 4) / Math.max(1, count);
          const top = i * rowH + 2;
          ctx.fillStyle = color;
          for (const e of events) {
            const x0 = ((e[0] - left) / cycles) * width;
            const x1 = ((e[1] - left) / cycles) * width;
            const y = top + (rowH - 4) - ((lanes.get(e[2]) ?? 0) + 1) * laneH;
            ctx.globalAlpha = pos >= e[0] && pos < e[1] ? 1 : 0.55;
            ctx.fillRect(x0 + 0.5, y + 1, Math.max(1.5, x1 - x0 - 1), Math.max(1, laneH - 2));
          }
          ctx.globalAlpha = 1;
          // Each row's name at its right edge, where the code's lines run out rather than start -
          // and left out of a frame where a line of code reaches that far, never drawn under text.
          if (rowH >= 14) {
            const y = (w.bandY ?? 0) + top;
            const x = width - 6;
            const room = x - ctx.measureText(t.label).width - 8;
            // Written onto the background by drawBackground, stronger than the faint display.
            if (!w.codeRight || w.codeRight(y, y + 13) < room) w.labels.push({ text: t.label, x, y: y + 1, color });
          }
        });
        playhead(ctx, c, width / 2, height);
      });
    },

    // The pitch wheel, each pitch class lit in the color of the track sounding it loudest.
    chroma(w) {
      return displayBlock(w, (ctx, c, width, height, pos) => {
        const cx = width / 2;
        const cy = height / 2;
        const radius = Math.max(8, Math.min(cx, cy) - 14);
        const lit = new Map(); // pitch class -> { b, color }
        for (const t of w.data?.tracks ?? []) {
          const color = colorOfTrack(t, c);
          for (const e of t.events) {
            if (e[0] > pos || e[1] < pos - 1) continue;
            const pc = M.pitchClassOf(e[2]);
            if (pc === null) continue;
            const b = pos >= e[0] && pos < e[1] ? 1 : Math.max(0, 0.45 - (pos - e[1]) * 0.45);
            if (b > (lit.get(pc)?.b ?? 0)) lit.set(pc, { b, color });
          }
        }
        ctx.font = `11px ${c.mono}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (let pc = 0; pc < 12; pc++) {
          const a = (pc / 12) * Math.PI * 2 - Math.PI / 2;
          const px = cx + Math.cos(a) * radius;
          const py = cy + Math.sin(a) * radius;
          const on = lit.get(pc);
          if (on) {
            ctx.fillStyle = on.color;
            ctx.globalAlpha = 0.25 + 0.75 * on.b;
            ctx.beginPath();
            ctx.arc(px, py, 10, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalAlpha = 1;
          }
          ctx.fillStyle = on && on.b >= 1 ? c.bg : c.dim;
          ctx.fillText(M.pitchName(pc), px, py + 0.5);
        }
      });
    },
  };

  // ---------------------------------------------------------------------------- the frame loop

  // Draws a control again, and tells CodeMirror when that changed its size: the line it sits in is
  // measured again, so the text after it - and the cursor in it - are drawn where they now are. A
  // control in the line that grows or shrinks unannounced leaves the cursor drawn at its old place,
  // among characters it is no longer beside.
  function renderMeasured(w, mark) {
    const before = mark ? [w.el?.offsetWidth, w.el?.offsetHeight] : null;
    try { w.render?.(); } catch { /* a call half-typed */ }
    if (mark && (w.el?.offsetWidth !== before[0] || w.el?.offsetHeight !== before[1])) mark.changed?.();
  }

  function frame() {
    rafId = 0;
    pruneFolds();
    if (!widgets.length && !folds.length && !backs.length) {
      dropBackground();
      return;
    }
    const running = isPlaying();
    const pos = cyclePos();
    if (running) {
      topUp(pos);
      pollFrames();
    }
    for (const w of widgets) {
      if (w.gone) continue;
      if (w.dirty && !w.resizing) {
        w.dirty = false;
        renderMeasured(w, w.widgetMark);
      }
      w.tick?.(pos, running);
      if (w.draw && (running || w.drawnStill !== true)) {
        w.draw(pos, running);
        w.drawnStill = !running;
      }
    }
    drawBackground(pos, running);
    for (const f of folds) {
      if (f.dirty && !f.resizing) {
        f.dirty = false;
        renderMeasured(f, f.mark);
      }
      // A fold's cells light as they sound once the call is playing - evaluated, and its deck running.
      f.tick?.(pos, running && keyOf(f) != null);
      mutateTick(f, running);
    }
    if (switchers.length) dimControls();
    if (!running) {
      // Stopped: nothing moves, so the frames that were drawing go quiet.
      frames.clear();
    }
    rafId = win?.requestAnimationFrame ? win.requestAnimationFrame(frame) : 0;
  }

  // ---------------------------------------------------------------------------- mutation

  // A row whose call asks for it - `{ mutate: 0.05 }`, a shiftreg()'s second argument - changes once
  // a pass while its deck plays: each cell on its own, with that chance (see pattern-core's
  // mutateRow), written into the code and pushed to the host as a click is, so the next pass plays
  // the new row with no evaluation. A pass is a cycle of the deck's clock. The write goes
  // MUTATE_LEAD_SEC before the pass ends: the scheduler reads a step a lookahead before it sounds,
  // so a row that reached the host any later would miss the start of the next pass. Outside the undo
  // history (see writeQuietly).
  function mutateTick(f, running) {
    if (!f.mutate || !running || !cycleAtMs || keyOf(f) == null) {
      f.pass = null;
      return;
    }
    const pass = Math.floor(cycleAtMs(Date.now() + calls.MUTATE_LEAD_SEC * 1000));
    if (!Number.isFinite(pass)) return;
    if (f.pass == null || pass < f.pass) {
      f.pass = pass; // just started, or the clock went back: this pass plays as written
      return;
    }
    if (pass === f.pass) return;
    f.pass = pass;
    // Read as the coming pass begins; asked of the host when it is a signal (see optionAt).
    Promise.resolve(optionAt(f, calls.MUTATE_OPTION, pass))
      .then((p) => { if (p > 0 && !f.gone) return f.mutate(Math.min(1, p), pass); })
      .catch(() => {});
  }

  // A shiftreg() written as a count (or nothing) and just evaluated: the row its evaluation threw,
  // written into the call in place of the count - once per evaluation, outside the undo history.
  function adoptRow(w) {
    const k = keyEntryOf(w);
    const thrown = k?.entry?.value;
    if (!k || k.adopted || typeof thrown !== 'string') return;
    k.adopted = true;
    const src = calls.rowSource(locate(w)?.pos[0]?.text);
    const none = w.kind === 'acid' ? calls.ACID_DEFAULT_STEPS : calls.DEFAULT_CELL_COUNT;
    const count = src.form === 'count' ? src.count : src.form === 'none' ? none : null;
    const thrownCount = w.kind === 'acid' ? calls.parseAcidRow(thrown).length : calls.parseCells(thrown).length;
    if (count === null || thrownCount !== count) return;
    if (!writeQuietly(argEdits(w, [[0, quoteRow(thrown)]]), w)) return;
    if (w.kind === 'acid' && Number.isFinite(k.entry.seed)) {
      acidSeeds.set(thrown, { seed: k.entry.seed, knobs: Object.fromEntries(calls.ACID_KNOBS.map((o) => [o.key, o.default])) });
    }
    push(w, thrown);
    w.dirty = true;
  }

  // A matrix() written as nothing and just evaluated: eight empty rows written into the call, named
  // for samples when it is what an s() plays and for the notes from 36 up otherwise - then heard.
  function adoptMatrix(w) {
    const k = keyEntryOf(w);
    if (!k || k.adopted || !k.entry?.value) return;
    k.adopted = true;
    if (locate(w)?.pos[0]) return; // its rows are written already
    const idx = cm.indexFromPos(startOf(w));
    const before = cm.getRange(cm.posFromIndex(Math.max(0, idx - 40)), cm.posFromIndex(idx));
    const names = /(?:^|[^\w$.])s\(\s*$/.test(before) ? MATRIX_SAMPLE_ROWS : Object.keys(k.entry.value);
    const text = `{ ${names.map((n) => `${keyText(n)}: ${MATRIX_ADD_STEPS}`).join(', ')} }`;
    if (!writeQuietly(argEdits(w, [[0, text]]), w)) return;
    w.dirty = true;
    evaluate?.();
  }

  // A kit() written as nothing and just evaluated: the sounds and groove its evaluation threw,
  // written into the call - once per evaluation, outside the undo history - and evaluated again.
  function adoptKit(w) {
    const k = keyEntryOf(w);
    const thrown = k?.entry?.value;
    if (!k || k.adopted || !thrown || typeof thrown !== 'object') return;
    k.adopted = true;
    if (locate(w)?.pos[0]) return; // its rows are written already
    const names = Object.keys(thrown);
    if (!names.length) return;
    writeQuietly(argEdits(w, [[0, calls.kitRowsText(names, names.map((n) => thrown[n]))]]), w);
    w.dirty = true;
    // Heard again as written: the lines it adds move every call after it, and one of those
    // (another control written as nothing) is drawn again from the new evaluation.
    evaluate?.();
  }

  function ensureLoop() {
    if (!rafId && win?.requestAnimationFrame && (widgets.length || folds.length || backs.length || bg)) rafId = win.requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------------------- hardware
  //
  // A control whose call says `{ cc }` or `{ note }` is moved by a MIDI controller (see
  // pattern-core's widget-hardware.mjs) through the same hand as a drag: the code is rewritten, the
  // value reaches the host, and a .record() on it records. The host sends only the messages a
  // control here or on the other deck is bound to, or every one while learning.

  // What moves a control: what its call said when evaluated, or what was learned since.
  // Bindings learned since the last evaluation, by the call's key: a row's fold is drawn anew when
  // its call changes, so what was learned is kept with the call rather than with what draws it.
  const learned = new Map();
  const bindingOf = (w) => {
    const at = keyOf(w);
    if (at != null && learned.has(at)) return learned.get(at);
    return (w.folded ? keyEntryOf(w)?.entry?.opts?.hardware : w.entry?.opts?.hardware) ?? null;
  };

  const hand = {
    // A row's binding counts its items as the code has them now, cells added or taken since.
    // ...all but the one being traced: its pads are saying where it is, not clicking it.
    controls: () => [...widgets, ...folds, ...switchers]
      .filter((w) => !w.gone && w.hw && HARDWARE.has(w.kind) && bindingOf(w) && !(learning?.tracing != null && learning.tracing === keyOf(w))
        && (!bindingOf(w).performance || inOpenTrack(w)))
      .map((w) => {
        const bind = bindingOf(w);
        return { key: w, kind: w.kind, bind: bind.grid && w.hw.count ? { ...bind, count: w.hw.count() } : bind };
      }),
    position: (w, axis) => w.hw.position?.(axis) ?? 0,
    move: (w, axis, p) => w.hw.move?.(axis, p),
    flip: (w, item) => w.hw.flip(item),
    press: (w) => w.hw.press(),
    release: (w) => w.hw.release(),
    light: (w, pad, on) => w.hw.light?.(pad, on),
  };
  let driver = null; // { midi, sync, destroy } while a control here is bound, with its listening
  let unlistenDriver = null;

  /** After an evaluation or a learn: listen for the hardware while a control here is bound to some. */
  function syncHardware() {
    const bound = hand.controls().length > 0;
    if (bound && !driver && listenHardware && calls.driveHardware) {
      driver = calls.driveHardware(hand);
      unlistenDriver = listenHardware((msg) => driver?.midi(msg));
    }
    if (!bound && driver) {
      unlistenDriver?.();
      unlistenDriver = null;
      driver.destroy();
      driver = null;
    }
    driver?.sync();
    bindingColors();
    syncRings();
  }

  // --- performance mode ----------------------------------------------------------------------------

  // Whether a control is in the track open in performance mode.
  const inOpenTrack = (w) => calls.inOpenTrack(perf, deck, labelOf(w));
  perfRepaints.add(() => syncHardware());

  // While learning in performance mode, only the open track's controls are targets: the others lose
  // learn's outline. Marked again whenever the editor draws, since a redrawn fold is a new element.
  function markLearnScope() {
    const narrow = !!learning && perf.on;
    if (learning) doc?.body.classList.toggle('iw-learn-perf', narrow);
    for (const w of [...widgets, ...folds]) {
      if (w.gone || !w.el) continue;
      w.el.classList.toggle('iw-learn-off', narrow && !inOpenTrack(w));
    }
  }
  perfRepaints.add(markLearnScope);
  cm.on('update', () => { if (learning || perf.on) markLearnScope(); });

  // The ring of each knob mapped for performance shows where its control is: told to the host, which
  // sends it to the knob controller. A knob whose performance control is not live shows the control the
  // rest of the code binds it to, if there is one; otherwise it is left as it is. Followed while one is
  // mapped, and told only when it changes.
  let ringTimer = null;
  let sentRings = '[]';
  const RING_POLL_MS = 100;
  const ringKey = (b) => `${b.channel ?? 0}|${b.cc[0]}`;
  const ringable = (w, b) => (w.kind === 'knob' || w.kind === 'slider') && b?.cc?.length === 1 && w.hw?.position;
  function syncRings() {
    const all = [...widgets, ...folds].filter((w) => !w.gone && w.hw);
    const mapped = new Set(all.filter((w) => bindingOf(w)?.performance && ringable(w, bindingOf(w))).map((w) => ringKey(bindingOf(w))));
    if (mapped.size && ringTimer == null) ringTimer = setInterval(syncRings, RING_POLL_MS);
    if (!mapped.size && ringTimer != null) {
      clearInterval(ringTimer);
      ringTimer = null;
    }
    const rings = [];
    const seen = new Set();
    for (const { key: w, bind } of hand.controls()) {
      if (!ringable(w, bind) || !mapped.has(ringKey(bind)) || seen.has(ringKey(bind))) continue;
      seen.add(ringKey(bind));
      rings.push({ channel: bind.channel ?? null, cc: bind.cc[0], position: Math.round(w.hw.position(0) * 1000) / 1000 });
    }
    const text = JSON.stringify(rings);
    if (text === sentRings) return;
    sentRings = text;
    Promise.resolve(api('POST', '/api/widgets/performance', { deck, rings })).catch(() => {});
  }

  // Each control bound to a controller, in its track's color: ringed so on screen (theme's colors,
  // no size change - see inline-widgets.css), and lit so on the controller - the colors go to the
  // host, which lights the pads (see pattern-core's widget-lights.mjs). A control in no track's
  // block keeps a neutral ring, and its pads light white. Sent only when they change.
  // The focused widget wears the same ring, once, whether or not it is bound too.
  let sentColors = '';
  let sentTracks = '';
  function bindingColors() {
    refocusAfterEval();
    const colors = {};
    const names = {}; // what the controller map calls each bound control: the param it is written into, else its kind
    const tracks = [];
    const seen = new Set();
    const nameAt = (w, start) => {
      const before = start ? cm.getRange({ line: start.line, ch: Math.max(0, start.ch - 60) }, start) : '';
      // .cutoff(knob()) is cutoff; .param("Cutoff", knob()) is Cutoff.
      const m = /\.param\(\s*(["'`])([^"'`]+)\1\s*,\s*$/.exec(before) ?? /\.(\w+)\(\s*$/.exec(before);
      return m ? m[m.length - 1] : w.kind;
    };
    const all = [...widgets, ...folds]
      .filter((w) => !w.gone && w.el)
      .map((w) => ({ w, start: startOf(w) }))
      .sort((a, b) => (a.start && b.start ? cm.indexFromPos(a.start) - cm.indexFromPos(b.start) : 0));
    for (const { w, start } of all) {
      const label = start && trackOfAt ? trackOfAt(cm.indexFromPos(start)) : null;
      const color = label && trackColor ? trackColor(label) : null;
      const at = keyOf(w);
      // The tracks with a widget focus follows, each with its first: the controller's track list.
      if (FOCUSABLE.has(w.kind) && label && at != null && !seen.has(label)) {
        seen.add(label);
        tracks.push({ label, color, at, kind: w.kind });
      }
      const bound = HARDWARE.has(w.kind) && !!bindingOf(w);
      const ringed = bound || (FOCUSABLE.has(w.kind) && isFocused(w));
      w.el.classList.toggle('iw-bound', ringed);
      if (ringed && color) w.el.style.setProperty('--iw-bound', color);
      else w.el.style.removeProperty('--iw-bound');
      if (bound && at != null) {
        colors[at] = color ?? null;
        names[at] = { name: nameAt(w, start), track: label };
      }
    }
    // A switcher has no control drawn to ring; its pads still light in its track's color.
    for (const w of switchers) {
      if (w.gone || !bindingOf(w)) continue;
      const start = startOf(w);
      const label = start && trackOfAt ? trackOfAt(cm.indexFromPos(start)) : null;
      colors[w.at] = (label && trackColor ? trackColor(label) : null) ?? null;
      names[w.at] = { name: 'switcher', track: label };
    }
    syncFocusListening();
    const t = JSON.stringify(tracks);
    if (t !== sentTracks) {
      sentTracks = t;
      Promise.resolve(api('POST', '/api/widgets/focus', { deck, tracks })).catch(() => {});
    }
    const text = JSON.stringify({ colors, names });
    if (text === sentColors) return;
    sentColors = text;
    Promise.resolve(api('POST', '/api/widgets/learn', { deck, colors, names })).catch(() => {});
  }

  // --- focus ---------------------------------------------------------------------------------------
  //
  // The steps(), matrix() or acid() the cursor is in, or the last one clicked, is what a grid
  // controller's free pads show; clicking anywhere else in the code leaves it where it was. The host
  // keeps it (grid-focus.mjs) and lights the pads; a press on one comes back here as a click.

  let focusMark = null; // a bookmark at the focused call's name, in this editor
  const isFocused = (w) => !!focusKey && focusKey.deck === deck && keyOf(w) === focusKey.at;
  const labelOf = (w) => {
    const start = startOf(w);
    return start && trackOfAt ? trackOfAt(cm.indexFromPos(start)) : null;
  };
  const sendFocus = (w, at) => {
    const label = labelOf(w);
    const color = label && trackColor ? trackColor(label) : null;
    Promise.resolve(api('POST', '/api/widgets/focus', { focus: { deck, at, kind: w.kind, color, label } })).catch(() => {});
  };

  function focusTo(w, { tell = true } = {}) {
    const at = keyOf(w);
    if (at == null || !FOCUSABLE.has(w.kind)) return;
    if (focusKey && focusKey.deck === deck && focusKey.at === at) return;
    focusKey = { deck, at };
    focusMark?.clear();
    const start = startOf(w);
    focusMark = start ? cm.setBookmark(start, { insertLeft: false }) : null;
    if (tell) sendFocus(w, at);
    for (const fn of focusRepaints) fn();
  }

  // An evaluation gives every call a new key: the focused one keeps its focus under its new one.
  function refocusAfterEval() {
    if (!focusKey || focusKey.deck !== deck) return;
    const pos = focusMark?.find();
    if (!pos) return;
    const idx = cm.indexFromPos(pos);
    const w = [...folds, ...widgets].find((x) => !x.gone && FOCUSABLE.has(x.kind) && startOf(x) && cm.indexFromPos(startOf(x)) === idx);
    const at = w ? keyOf(w) : null;
    if (at == null || at === focusKey.at) return;
    focusKey = { deck, at };
    sendFocus(w, at);
  }

  focusRepaints.add(() => {
    if (focusKey?.deck !== deck) {
      focusMark?.clear();
      focusMark = null;
    }
    bindingColors();
  });

  cm.on('cursorActivity', () => {
    const idx = cm.indexFromPos(cm.getCursor());
    for (const w of [...folds, ...widgets]) {
      if (w.gone || !FOCUSABLE.has(w.kind)) continue;
      const at = locate(w);
      if (at && at.close >= 0 && idx >= at.base && idx <= at.base + at.close + 1) {
        focusTo(w);
        return;
      }
    }
  });

  // A press on a focused pad, or a track picked on the controller, as the host sends them.
  let focusUnlisten = null;
  function syncFocusListening() {
    const want = !!listenHardware && [...folds, ...widgets].some((w) => !w.gone && FOCUSABLE.has(w.kind));
    if (want && !focusUnlisten) {
      focusUnlisten = listenHardware((msg) => {
        if (msg?.type === 'focusPress' && msg.deck === deck) {
          const w = [...folds, ...widgets].find((x) => !x.gone && keyOf(x) === msg.at);
          w?.hw?.flip?.(msg.item, msg.on);
        } else if (msg?.type === 'performanceOp' && msg.deck === deck) {
          // Performance mode's Randomize and Re-roll pads: what the right-click menu's randomize and the kit's [new] do.
          const w = [...folds, ...widgets].find((x) => !x.gone && keyOf(x) === msg.at);
          if (msg.op === 'randomize') w?.randomize?.();
          else if (msg.op === 'reroll') w?.reroll?.();
        } else if (msg?.type === 'acidEdit' && msg.deck === deck) {
          const w = [...folds, ...widgets].find((x) => !x.gone && keyOf(x) === msg.at);
          w?.acidOp?.(msg.op);
        } else if (msg?.type === 'seqEdit' && msg.deck === deck) {
          const w = [...folds, ...widgets].find((x) => !x.gone && keyOf(x) === msg.at);
          w?.seqOp?.(msg.op);
        } else if (msg?.type === 'pageEdit' && msg.deck === deck) {
          // A grid controller's add page and remove page (see pattern-core's widget-lights.mjs).
          const w = [...folds, ...widgets].find((x) => !x.gone && keyOf(x) === msg.at);
          if (w && (w.kind === 'seq' || w.kind === 'steps')) writePages(w, msg.op === 'remove' ? 'remove' : 'add');
        } else if (msg?.type === 'focused') {
          // Every editor hears it; the one whose code it is keeps the bookmark, whichever hears it first.
          focusKey = { deck: msg.deck, at: msg.at };
          if (msg.deck === deck) {
            const w = [...folds, ...widgets].find((x) => !x.gone && keyOf(x) === msg.at);
            focusMark?.clear();
            const start = w ? startOf(w) : null;
            focusMark = start ? cm.setBookmark(start, { insertLeft: false }) : null;
            // Picked on the controller: the code scrolls to it, with room around it.
            if (start) cm.scrollIntoView(start, Math.round(cm.getScrollInfo().clientHeight / 3));
          }
          for (const fn of focusRepaints) fn();
        }
      });
    }
    if (!want && focusUnlisten) {
      focusUnlisten();
      focusUnlisten = null;
    }
  }

  // `level`: 'prompt' asks for the next thing to do, 'ok' says one went through.
  function learnSay(text, level = 'prompt') {
    learning?.say?.(text, level);
  }

  // Learn: click a control, move the hardware, and the binding is written into the call. It stays
  // on for the next control until it is turned off.
  function startLearn() {
    if (learning || !listenHardware || !calls.learnHardware) return;
    const on = {
      say,
      w: null,
      learner: null,
      unlisten: null,
      stopFor: (said) => stopLearn(said),
    };
    learning = on;
    on.unlisten = listenHardware((msg) => learning?.learner?.midi(msg));
    doc?.body.classList.add('iw-learn');
    win?.addEventListener('keydown', escLearn, true);
    Promise.resolve(api('POST', '/api/widgets/learn', { on: true })).catch(() => {});
    markLearnScope();
    learnSay(perf.on
      ? `learn ${perf.label ?? 'the open track'} - click one of its controls or a knob in its device window, then move the hardware (esc to finish)`
      : 'learn - click a control in the code, then move a knob, fader, key or pad (esc to finish)');
  }

  function stopLearn(said = false) {
    if (!learning) return;
    const was = learning;
    learning = null;
    was.learner?.stop();
    was.unlisten?.();
    was.w?.el?.classList.remove('iw-learning');
    doc?.body.classList.remove('iw-learn', 'iw-learn-perf');
    markLearnScope();
    win?.removeEventListener('keydown', escLearn, true);
    Promise.resolve(api('POST', '/api/widgets/learn', { on: false })).catch(() => {});
    was.say?.(said ? 'learn off' : '', 'done');
  }

  function escLearn(e) {
    if (e.key !== 'Escape' || e.repeat) return;
    // An Escape that closes something open - the right-click menu learn is often started from, a
    // dialog - is that thing's, not the end of learning.
    if (doc?.querySelector('.ctx-menu:not(.hidden), .dir-picker-backdrop:not(.hidden)')) return;
    e.preventDefault();
    e.stopPropagation();
    learning?.stopFor(true);
  }

  // What learn writes: in performance mode, a binding that follows only in performance mode.
  const learnedOpts = (opts) => (perf.on ? { ...opts, performance: true } : opts);

  function learnControl(w) {
    if (!learning) startLearn();
    if (!learning) return;
    // Performance mode learns the controls of the open track, and no others.
    if (perf.on && !inOpenTrack(w)) {
      learning.learner?.stop();
      learning.learner = null;
      learning.w?.el?.classList.remove('iw-learning');
      learning.w = null;
      learnSay(`performance mode learns the controls of ${perf.label ?? 'the open track'} only`, 'warn');
      return;
    }
    learning.learner?.stop();
    learning.w?.el?.classList.remove('iw-learning');
    learning.w = w;
    w.el?.classList.add('iw-learning');
    learnSay(w.kind === 'pads' ? 'learn pads() - hit the first pad'
      : w.kind === 'switcher' ? `learn switcher() - press ${MOVE_WHAT.switcher}`
      : TRACED.has(w.kind) ? `learn ${w.kind}() - ${w.kind === 'sliders' ? 'turn' : 'press'} ${MOVE_WHAT[w.kind]}`
        : `learn ${w.kind}() - move ${MOVE_WHAT[w.kind]}`);
    const mine = learning;
    if (w.kind === 'switcher') {
      learnSwitcher(w, mine);
      return;
    }
    // A row of cells or bars: traced on the controller, each press written as it comes.
    if (TRACED.has(w.kind) && calls.traceHardware) {
      // Each press rewrites the call, and a row's fold is drawn anew when its call changes shape
      // (the cells fold alone once there are options beside them) - so the trace follows the CALL,
      // by a bookmark at its name, and finds whichever control draws it now.
      const start = startOf(w);
      const mark = start ? cm.setBookmark(start, { insertLeft: false }) : null;
      const current = () => {
        const at = mark?.find();
        if (!at) return null;
        const idx = cm.indexFromPos(at);
        return [...widgets, ...folds].find((x) => !x.gone && x.kind === w.kind && startOf(x) && cm.indexFromPos(startOf(x)) === idx) ?? null;
      };
      mine.w = w;
      mine.tracing = keyOf(w);
      const trace = calls.traceHardware(w.kind, w.hw?.count?.() ?? 1, {
        say: learnSay,
        write: (opts, label, device) => {
          const now = current();
          // Its key and its count first: the write redraws the fold, and the one written through is
          // gone after it.
          const at = now ? keyOf(now) : null;
          const count = now?.hw?.count?.();
          opts = learnedOpts(opts);
          if (learning !== mine || !now || !writeBinding(now, opts)) return;
          bindLearned(now, opts, device, at, count, true);
          if (mine.w !== now) {
            mine.w?.el?.classList.remove('iw-learning');
            mine.w = now;
          }
          // the fold drawn for the new text comes a moment later: ring that one
          setTimeout(() => { if (learning === mine && mine.w) current()?.el?.classList.add('iw-learning'); }, 0);
          learnSay(`${w.kind}() follows ${label}`, 'ok');
        },
        done: () => {
          mark?.clear();
          traced(mine.tracing);
          if (learning !== mine) return;
          mine.tracing = null;
          mine.learner = null;
          for (const x of [w, current(), mine.w]) x?.el?.classList.remove('iw-learning');
          mine.w = null;
          learnSay(`${w.kind}() is traced - click another control, or esc to finish`, 'prompt');
        },
      });
      learning.learner = { midi: (msg) => trace.midi(msg), stop: () => { mark?.clear(); traced(mine.tracing); mine.tracing = null; trace.stop(); } };
      return;
    }
    learning.learner = calls.learnHardware(w.kind, {
      step: learnSay,
      done: (opts, label, device) => {
        if (learning !== mine) return;
        mine.learner = null;
        mine.w = null;
        w.el?.classList.remove('iw-learning');
        opts = learnedOpts(opts);
        if (!writeBinding(w, opts)) return;
        bindLearned(w, opts, device);
        learnSay(`${w.kind}() follows ${label} - click another control, or esc to finish`, 'prompt');
      },
    });
  }

  // A learned binding, live at once, here and on the host - with the device it came from, where its
  // lights go back to; the next evaluation reads it from the call.
  // `tracing`: a row learn is tracing, which the controller lights in learn's color until it is done.
  function bindLearned(w, opts, device, at = keyOf(w), count = TRACED.has(w.kind) ? w.hw?.count?.() : w.entry?.value, tracing = false) {
    const b = calls.hardwareBinding(w.kind, opts, { count });
    if (at != null) learned.set(at, b);
    const body = { deck, at, bind: b && { ...b, device } };
    if (tracing) body.tracing = true;
    if (at != null) Promise.resolve(api('POST', '/api/widgets/learn', body)).catch(() => {});
    syncHardware();
    return b;
  }

  // A trace over: the row's own lights again (see bindLearned's `tracing`).
  function traced(at) {
    if (at != null) Promise.resolve(api('POST', '/api/widgets/learn', { deck, at, tracing: false })).catch(() => {});
  }

  // The binding written into the call's options object - the one it had replaced, the rest as
  // written - as one undo step. False when the call is gone.
  function writeBinding(w, opts) {
    const at = locate(w);
    if (!at || at.parsed.close < 0) return false;
    const o = calls.optionsIndex(w.kind, at.parsed.args);
    const obj = o >= 0 ? at.parsed.args[o] : null;
    // A kind whose binding has an object of its own gets that object written whole, and nothing
    // else of its options touched (see pattern-core's MIDI_KEYED).
    const text = calls.MIDI_KEYED?.has(w.kind)
      ? calls.withBinding(obj?.text ?? '{}', { [calls.MIDI_OPTION]: calls.midiObjectText(opts) }, [calls.MIDI_OPTION])
      : calls.withBinding(obj?.text ?? '{}', opts);
    const last = at.parsed.args[at.parsed.args.length - 1];
    // A switcher's patterns may end with a comma, one a line: its new options go after them.
    const fresh = !obj && w.kind === 'switcher' ? calls.switcherOptionsInsert(at.text, at.parsed, text) : null;
    const [from, to, insert] = obj
      ? [obj.from, obj.to, text]
      : fresh ? [fresh.from, fresh.to, fresh.text]
        : last ? [last.to, last.to, `, ${text}`] : [at.parsed.close, at.parsed.close, text];
    asOneStep(() => cm.operation(() => replaceIdx(at.base + from, at.base + to, insert)));
    w.dirty = true;
    return true;
  }

  // ---------------------------------------------------------------------------- switcher()
  //
  // A switcher() draws nothing: its call is its control. The pattern playing is lit (see
  // inline-widgets.css), the others dimmed as a muted track's code is, and a plain click inside a
  // pattern that is not playing plays it - the cursor goes where it was clicked, as ever, and the
  // call's `{ on }` is written and the buffer evaluated at once (the mixer's mute does the same).
  // A click that lands on a control drawn in the pattern (a steps() row) is that control's, a drag
  // that selects text selects text, and a click with a modifier is the editor's.

  function makeSwitcher(entry, mark) {
    const w = { kind: 'switcher', at: entry.at, entry, mark, input: true, folded: false, marks: [], playing: entry.value ?? 1, live: null };
    const count = () => {
      const at = locate(w);
      return at && at.close >= 0 ? calls.switcherBranches(at.parsed).length || 1 : (entry.count ?? 1);
    };
    // A controller's hand: a pad picks its pattern, a knob steps through them.
    w.hw = {
      count,
      position: () => (count() > 1 ? (playingOf(w) - 1) / (count() - 1) : 0),
      move: (_axis, p) => switchTo(w, 1 + Math.round(Math.min(1, Math.max(0, p)) * (count() - 1))),
      flip: (item) => switchTo(w, item + 1),
      press: () => {},
      release: () => {},
    };
    return w;
  }

  function dropSwitcher(w) {
    for (const mk of w.marks) mk.clear();
    w.marks = [];
    w.mark?.clear();
    w.gone = true;
  }

  // The pattern a switcher plays, from 1: what its `on` reads now when that is a pattern or a
  // signal (asked of the host, see pollSwitchers), else what the evaluation found - or the number
  // a click has just written.
  function playingOf(w) {
    if (w.entry?.opts?.onLive && w.live != null) return w.live;
    return w.playing;
  }

  // Each pattern's span in the document, from its call as it stands: `[{ from, to }]`.
  function branchSpans(w) {
    const at = locate(w);
    if (!at || at.close < 0) return [];
    return calls.switcherBranches(at.parsed).map((a) => ({ from: at.base + a.from, to: at.base + a.to }));
  }

  function decorate(w) {
    const spans = branchSpans(w);
    const playing = playingOf(w);
    const want = spans.map((sp, i) => `${sp.from}:${sp.to}:${i + 1 === playing}`).join(' ');
    if (want === w.drawn && w.marks.every((mk) => mk.find())) return;
    w.drawn = want;
    cm.operation(() => {
      for (const mk of w.marks) mk.clear();
      w.marks = spans.map((sp, i) => cm.markText(cm.posFromIndex(sp.from), cm.posFromIndex(sp.to), {
        className: i + 1 === playing ? 'cm-switcher-on' : 'cm-switcher-off',
      }));
    });
  }

  // The controls drawn inside a pattern that is not playing, dimmed with its text: a folded row of
  // cells is all a pattern's text there is to see. Read off the patterns' marks, so it is cheap
  // enough for every frame - a fold is drawn anew when its call changes.
  function dimControls() {
    const off = [];
    for (const w of switchers) {
      if (w.gone) continue;
      w.marks.forEach((mk, i) => {
        const r = mk.find();
        if (r && i + 1 !== playingOf(w)) off.push([cm.indexFromPos(r.from), cm.indexFromPos(r.to)]);
      });
    }
    for (const x of [...widgets, ...folds]) {
      if (x.gone || !x.el) continue;
      const start = startOf(x);
      const idx = start ? cm.indexFromPos(start) : -1;
      const dim = idx >= 0 && off.some(([a, b]) => idx >= a && idx < b);
      if (x.el.classList.contains('iw-switcher-off') !== dim) x.el.classList.toggle('iw-switcher-off', dim);
    }
  }

  function decorateSwitchers() {
    let gone = false;
    for (const w of switchers) {
      if (w.gone) continue;
      if (!alive(w)) {
        dropSwitcher(w);
        gone = true;
        continue;
      }
      decorate(w);
    }
    if (gone) switchers = switchers.filter((w) => !w.gone);
    dimControls();
  }

  /**
   * Makes the switcher play its pattern `n` (from 1): `{ on: n }` written into its call, as one
   * undo step, and the buffer evaluated. Nothing when it already does.
   */
  function switchTo(w, n) {
    if (w.gone || !Number.isFinite(n)) return false;
    const at = locate(w);
    if (!at || at.close < 0) return false;
    const count = calls.switcherBranches(at.parsed).length;
    if (n < 1 || n > count) return false;
    const live = !!w.entry?.opts?.onLive;
    if (!live && playingOf(w) === n) return false;
    const e = calls.switcherOnEdit(at.text, at.parsed, n);
    asOneStep(() => cm.operation(() => replaceIdx(at.base + e.from, at.base + e.to, e.text)));
    w.playing = n;
    w.live = null;
    // Written as a number now: the evaluation that follows says so too.
    if (w.entry?.opts?.onLive) w.entry = { ...w.entry, opts: { ...w.entry.opts, onLive: false } };
    decorate(w);
    dimControls();
    evaluate?.();
    return true;
  }

  // The switchers with a pattern whose place (see pattern-core's switcherSlots) holds document index
  // `index`, innermost first: `[{ w, n }]`.
  function switchersAt(index) {
    const out = [];
    for (const w of switchers) {
      if (w.gone) continue;
      const at = locate(w);
      if (!at || at.close < 0) continue;
      const slots = calls.switcherSlots(at.text, at.parsed, at.open);
      const i = slots.findIndex((sl) => index >= at.base + sl.from && index < at.base + sl.to);
      if (i >= 0) out.push({ w, n: i + 1, size: slots[i].to - slots[i].from });
    }
    return out.sort((a, b) => a.size - b.size);
  }

  // The switcher whose call holds `index`, the innermost: anywhere from its name to its `)`.
  function switcherHolding(index) {
    let best = null;
    let size = Infinity;
    for (const w of switchers) {
      if (w.gone) continue;
      const at = locate(w);
      if (!at || at.close < 0) continue;
      const end = at.base + at.close + 1;
      if (index >= at.base && index < end && end - at.base < size) {
        best = w;
        size = end - at.base;
      }
    }
    return best;
  }

  cm.on('mousedown', (_ed, e) => {
    if (!switchers.length || e.button !== 0 || e.detail !== 1 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || learning) return;
    const t = e.target;
    if (t?.closest?.('.CodeMirror-widget, .CodeMirror-linewidget, .CodeMirror-gutters, .CodeMirror-gutter-wrapper, .iw')) return;
    const pos = cm.coordsChar({ left: e.clientX, top: e.clientY }, 'window');
    // Past the end of a line is its last character's: the comma that closes a pattern's line.
    const end = pos.ch > 0 && pos.ch >= (cm.getLine(pos.line) ?? '').length;
    const index = cm.indexFromPos(pos) - (end ? 1 : 0);
    const hits = switchersAt(index).filter(({ w, n }) => playingOf(w) !== n || w.entry?.opts?.onLive);
    if (!hits.length || !win) return;
    // On the button's release, and only for a click: a press that drags out a selection is text.
    const up = () => {
      win.removeEventListener('mouseup', up, true);
      if (cm.somethingSelected()) return;
      for (const { w, n } of hits) switchTo(w, n);
    };
    win.addEventListener('mouseup', up, true);
  });

  // A switcher whose `on` is a pattern or a signal: what it plays now is read from the host, while
  // the clock runs - once, when stopped - and lit as it moves.
  let switcherPoll = null;
  function pollSwitchers() {
    const live = switchers.filter((w) => !w.gone && w.entry?.opts?.onLive);
    if (!live.length) {
      if (switcherPoll) clearInterval(switcherPoll);
      switcherPoll = null;
      return;
    }
    const ask = () => {
      const running = isPlaying();
      for (const w of switchers) {
        if (w.gone || !w.entry?.opts?.onLive || w.asking || (!running && w.live != null)) continue;
        w.asking = true;
        Promise.resolve(api('GET', `/api/widgets/option?deck=${deck}&at=${w.at}&key=on`))
          .then((res) => {
            const v = calls.switcherBranch(res?.value, w.entry?.count ?? 1);
            if (v != null && !w.gone && w.entry?.opts?.onLive && v !== w.live) {
              w.live = v;
              decorate(w);
            }
          })
          .catch(() => {})
          .finally(() => { w.asking = false; });
      }
    };
    ask();
    if (!switcherPoll) switcherPoll = setInterval(ask, FRAME_POLL_MS);
  }

  // Learn, for a switcher: the first thing pressed or turned says how. A pad is its first
  // pattern's, and the trace goes on as a row of cells does (the last pad of the first row, then
  // the far corner); a knob steps through the patterns, as a knob's learn takes one.
  function learnSwitcher(w, mine) {
    const count = w.hw.count();
    const at = keyOf(w);
    let how = null; // 'pads' once a pad is pressed, 'knob' once a knob has been learned
    const trace = calls.traceHardware('switcher', count, {
      say: learnSay,
      write: (opts, label, device) => {
        if (learning !== mine || !writeBinding(w, opts)) return;
        bindLearned(w, opts, device, at, count, true);
        learnSay(`switcher() follows ${label}`, 'ok');
      },
      done: () => {
        traced(at);
        if (learning !== mine) return;
        mine.tracing = null;
        mine.learner = null;
        mine.w = null;
        // Its pads were left out while they were traced; once this press is through, they play it.
        setTimeout(syncHardware, 0);
        learnSay('switcher() is traced - click another control, or esc to finish', 'prompt');
      },
    });
    const knob = calls.learnHardware('switcher', {
      step: learnSay,
      done: (opts, label, device) => {
        if (learning !== mine || how === 'pads') return;
        how = 'knob';
        trace.stop();
        mine.learner = null;
        mine.w = null;
        if (!writeBinding(w, opts)) return;
        bindLearned(w, opts, device, at, count);
        learnSay(`switcher() follows ${label} - click another control, or esc to finish`, 'prompt');
      },
    });
    mine.w = w;
    mine.learner = {
      midi: (msg) => {
        if (msg?.type === 'note' && how !== 'knob') {
          if (!how) {
            how = 'pads';
            knob.stop();
            mine.tracing = at;
          }
          trace.midi(msg);
        } else if (msg?.type === 'cc' && !how) knob.midi(msg);
      },
      stop: () => {
        trace.stop();
        knob.stop();
        if (how === 'pads') traced(at);
        mine.tracing = null;
        syncHardware();
      },
    };
  }

  // Text edits: drop widgets whose call is gone, redraw the ones whose arguments changed by hand,
  // and move a row of displays when the line its call closes on moved.
  const onChanges = () => {
    let removed = false;
    for (const w of widgets) {
      if (!alive(w)) {
        destroy(w);
        removed = true;
      } else {
        w.dirty = true;
      }
    }
    if (removed) widgets = widgets.filter((w) => !w.gone);
    pruneFolds();
    for (const f of folds) f.dirty = true;
    decorateSwitchers();
    keys = keys.filter((k) => {
      if (k.mark.find()) return true;
      k.mark.clear();
      return false;
    });
    scheduleRelayout();
    ensureLoop();
  };
  cm.on('changes', onChanges);

  // ---------------------------------------------------------------------------- evaluation

  /**
   * Called with the code about to be evaluated, before anything else touches the buffer: a
   * bookmark on every widget call in it, so the answer can be matched to the calls it was about.
   * The bookmark goes with the text typed in front of the call, so it stays at the call's name.
   */
  function beforeEval(code) {
    const found = calls.findWidgetCalls(code);
    const mark = (at) => cm.setBookmark(cm.posFromIndex(at), { insertLeft: false });
    return {
      code,
      marks: found.map((c) => ({ call: c, mark: mark(c.at) })),
      // Every `.record(` too, so a take a control records can be written into its call however
      // the code has moved since (see recordCallAt).
      records: (calls.findRecordCalls?.(code) ?? []).map((c) => ({ at: c.at, mark: mark(c.at) })),
      // ...and every live source - `cc(12)`, `osc("/x")`, `macro1` - so the header's capture can
      // put a `.record()` on one that moved (see sourceCallAt).
      sources: (calls.findSourceCalls?.(code) ?? []).map((c) => ({ at: c.at, mark: mark(c.at) })),
    };
  }

  let sourceMarks = []; // { at, mark } - each live source of the last evaluation, by its key

  /**
   * The live source that was at `at` when its buffer was evaluated: `{ index, end, recording }` -
   * where it is now, just past it, and whether a `.record(` follows. Null once it is gone.
   */
  function sourceCallAt(at) {
    const pos = sourceMarks.find((x) => x.at === at)?.mark.find();
    if (!pos) return null;
    const index = cm.indexFromPos(pos);
    const code = cm.getValue();
    const c = (calls.findSourceCalls?.(code) ?? []).find((x) => x.at === index);
    if (!c) return null;
    return { index, end: c.end, recording: recordFollows(code, c.end) };
  }

  const recordFollows = (code, end) => /^\s*\.\s*record\s*\(/.test(code.slice(end, end + 200));

  let recordMarks = []; // { at, mark } - each `.record(` call of the last evaluation, by its key

  /**
   * The `.record(` call that was at `at` when its buffer was evaluated: `{ index, open, take }` -
   * where its name is now, its `(`, and the take it names (or null). Null once it is gone.
   */
  function recordCallAt(at) {
    const r = recordMarks.find((x) => x.at === at);
    const pos = r?.mark.find();
    if (!pos) return null;
    const index = cm.indexFromPos(pos);
    const code = cm.getValue();
    const m = /^record\s*\(/.exec(code.slice(index));
    if (!m) return null;
    const open = index + m[0].length - 1;
    return { index, open, take: calls.recordTakeName(code, open) };
  }

  /**
   * The `.record(` call whose name starts at document index `index`, when the last evaluation found
   * it recording a control's movement: `{ at, take }`, else null.
   */
  function motionRecordAt(index) {
    const r = recordMarks.find((x) => x.motion && x.mark.find() && cm.indexFromPos(x.mark.find()) === index);
    if (!r) return null;
    return { at: r.at, take: recordCallAt(r.at)?.take ?? null };
  }

  /** Makes the `.record(` call that was at `at` name the take `name`. False when it is gone. */
  function writeTake(at, name) {
    const call = recordCallAt(at);
    if (!call) return false;
    if (call.take === name) return true;
    const e = calls.recordTakeEdit(cm.getValue(), call.open, name);
    if (!e) return false;
    cm.operation(() => replaceIdx(e.from, e.to, e.text));
    return true;
  }

  /**
   * Makes the `.record(` call that was at `at` keep a button's take as the row `row` - `take:
   * steps("...")` (see pattern-core's motion.mjs). 'written' when the call already had a row and
   * only its cells changed, 'added' when the row is new to the call (it is drawn once the buffer is
   * evaluated), false when the call is gone or its take is some other code.
   */
  function writeTakeRow(at, row) {
    const call = recordCallAt(at);
    if (!call) return false;
    const code = cm.getValue();
    const e = calls.recordTakeRowEdit(code, call.open, row);
    if (!e) return false;
    const close = calls.callArgs(code, call.open)?.close ?? call.open;
    const had = /(?:^|[{,\s])take\s*:\s*steps\s*\(/.test(code.slice(call.open + 1, close));
    cm.operation(() => replaceIdx(e.from, e.to, e.text));
    return had ? 'written' : 'added';
  }

  /**
   * Where the drawn control whose key is `at` is now: `{ index, end }`, its name and just past its
   * `)`, with `recording` true when a `.record(` follows it. Null once it is gone.
   */
  function controlCallAt(at, source = false) {
    if (source) return sourceCallAt(at);
    // A folded control (a seq() whose head slider moved) by the key its evaluation gave it.
    const w = widgets.find((x) => x.at === at) ?? folds.find((f) => !f.gone && keyOf(f) === at);
    const loc = w ? locate(w) : null;
    if (!loc || loc.close < 0) return null;
    const end = loc.base + loc.close + 1;
    return { index: loc.base, end, recording: recordFollows(cm.getValue(), end) };
  }

  /**
   * Puts `.record({ cycles, take })` right after the drawn control whose key is `at` - or, with
   * `source`, the live source's - the header's capture, for one that moved. False when it is gone
   * or already records.
   */
  function addRecord(at, cycles, name, source = false, take = JSON.stringify(name)) {
    const call = controlCallAt(at, source);
    if (!call || call.recording) return false;
    replaceIdx(call.end, call.end, `.record({ cycles: ${cycles}, take: ${take} })`);
    return true;
  }

  /**
   * The evaluation answered. `report` is its `widgets` (null when it failed - then every widget
   * stays as it was). Widgets still at the same call are kept, with their new key; the rest are
   * built or taken down. A folded call keeps only its key: its control is the fold's.
   */
  function afterEval(snap, report) {
    if (!snap) return;
    if (!report) {
      for (const { mark } of snap.marks) mark.clear();
      for (const { mark } of snap.records ?? []) mark.clear();
      for (const { mark } of snap.sources ?? []) mark.clear();
      return;
    }
    for (const r of recordMarks) r.mark.clear();
    for (const s of sourceMarks) s.mark.clear();
    sourceMarks = snap.sources ?? [];
    // Which of them record a control's movement rather than a track's sound: only the evaluation
    // can tell, from what each was called on.
    const motion = new Set(report.records ?? []);
    recordMarks = (snap.records ?? []).map((r) => ({ ...r, motion: motion.has(r.at) }));
    recordingAts = new Set(report.recording ?? []);
    const entries = [...(report.inputs ?? []), ...(report.views ?? [])];
    const byAt = new Map(entries.map((e) => [e.at, e]));
    const next = [];
    const nextBacks = [];
    const nextSwitchers = [];
    const keep = new Set();
    for (const k of keys) k.mark.clear();
    keys = [];
    for (const { call, mark } of snap.marks) {
      const entry = byAt.get(call.at);
      const pos = mark.find();
      if (!entry || !pos || entry.kind !== call.kind) {
        mark.clear();
        continue;
      }
      if (FOLDED.has(entry.kind)) {
        keys.push({ kind: entry.kind, at: entry.at, entry, mark });
        continue;
      }
      if (entry.kind === 'switcher') {
        nextSwitchers.push(makeSwitcher(entry, mark));
        continue;
      }
      if (entry.background) {
        mark.clear();
        const b = buildBackground(entry);
        if (b) nextBacks.push(b);
        continue;
      }
      const idx = cm.indexFromPos(pos);
      const old = widgets.find((w) => !keep.has(w) && w.kind === entry.kind && w.mark.find() && cm.indexFromPos(w.mark.find()) === idx);
      if (old) {
        keep.add(old);
        old.mark.clear();
        old.mark = mark;
        old.at = entry.at;
        old.entry = entry;
        old.value = undefined;
        old.dirty = true;
        old.drawnStill = false;
        next.push(old);
      } else {
        const w = build(entry, mark);
        if (w) next.push(w);
        else mark.clear();
      }
    }
    for (const w of widgets) if (!keep.has(w)) destroy(w);
    widgets = next;
    for (const w of switchers) dropSwitcher(w);
    switchers = nextSwitchers;
    decorateSwitchers();
    pollSwitchers();
    learned.clear(); // the call says what moves it now
    backs = nextBacks;
    if (bg) bg.still = false;
    adoptData(report);
    relayout();
    ensureLoop();
    syncHardware();
  }

  /** Takes every widget down - a buffer swapped out wholesale. */
  function clear() {
    for (const w of widgets) destroy(w);
    widgets = [];
    for (const w of switchers) dropSwitcher(w);
    switchers = [];
    pollSwitchers();
    syncHardware();
    backs = [];
    dropBackground();
    for (const k of keys) k.mark.clear();
    keys = [];
    for (const r of recordMarks) r.mark.clear();
    recordMarks = [];
    for (const s of sourceMarks) s.mark.clear();
    sourceMarks = [];
    for (const row of rows.values()) row.lw?.clear();
    rows.clear();
    frames.clear();
    levels.clear();
  }

  return {
    beforeEval,
    afterEval,
    makeFold,
    clear,
    recordCallAt,
    motionRecordAt,
    writeTake,
    writeTakeRow,
    controlCallAt,
    // A capture's take of a seq() head slider, written as that option of the call at `at` (see
    // the seq builder's writeSeqOption): false when there is none, or the code drives it.
    writeSeqOption: (at, key, text) => !!folds.find((f) => !f.gone && (f.kind === 'seq' || f.kind === 'acid') && keyOf(f) === at)?.writeSeqOption?.(key, text),
    addRecord,
    get widgets() { return widgets; },
    /**
     * The take of the pads() under `target`, when its call has one: `{ at, index, recordFrom,
     * recordTo, cycles, cells }` - the call's evaluated key and where its name is, the span of the
     * `.record(...)` that keeps the take, the take's length and its count of cells. Null otherwise.
     */
    padsTakeAt(target) {
      const w = widgets.find((x) => !x.gone && x.kind === 'pads' && x.el?.contains(target));
      const at = w ? locate(w) : null;
      if (!at || at.close < 0) return null;
      const code = cm.getValue();
      const end = at.base + at.close + 1;
      const m = /^\s*\.\s*record\s*\(/.exec(code.slice(end, end + 200));
      if (!m) return null;
      const open = end + m[0].length - 1;
      const close = calls.callArgs(code, open)?.close;
      if (!Number.isFinite(close) || close < 0) return null;
      const inner = code.slice(open + 1, close);
      const row = /(?:^|[{,\s])take\s*:\s*steps\s*\(\s*(["'`])([^"'`]*)\1/.exec(inner)?.[2];
      const cycles = calls.optionNumber(inner, 'cycles');
      const cells = row == null ? 0 : calls.parseCells(row).length;
      if (!cells || !(cycles > 0)) return null;
      return { at: keyOf(w), index: at.base, recordFrom: end, recordTo: close + 1, cycles, cells };
    },
    /** Learn mode on, or off again. */
    toggleLearn() {
      if (learning) stopLearn(true);
      else startLearn();
    },
    /**
     * The control a MIDI controller can move under `target` (an element in this editor): `{ kind,
     * learn }`, `learn()` picking it to learn - turning learn mode on - or null.
     */
    learnableAt(target) {
      const w = [...widgets, ...folds].find((x) => !x.gone && HARDWARE.has(x.kind) && x.hw && x.el?.contains(target));
      return w ? { kind: w.kind, learn: () => learnControl(w) } : null;
    },
    /**
     * Picks the control whose call holds document index `index` (the innermost) to learn: true when
     * there is one - the call may not be drawn yet, right after an evaluation.
     */
    learnAt(index) {
      let best = null;
      for (const w of [...folds, ...widgets]) {
        if (w.gone || !HARDWARE.has(w.kind) || !w.hw) continue;
        const at = locate(w);
        if (!at || at.close < 0 || index < at.base || index > at.base + at.close + 1) continue;
        if (!best || at.base >= best.base) best = { w, base: at.base };
      }
      if (!best) return false;
      learnControl(best.w);
      return true;
    },
    /**
     * The switcher() whose call holds document index `index` (the innermost, when they nest):
     * `{ kind, learn }` as learnableAt gives, or null.
     */
    switcherAt(index) {
      const w = switcherHolding(index);
      return w ? { kind: w.kind, learn: () => learnControl(w) } : null;
    },
    get switchers() { return switchers; },
    get folds() { return folds; },
    /** A track's color changed: the displays drawn once while stopped are drawn again in it. */
    recolor() {
      bindingColors(); // a control's ring and its pads wear the new color too
      for (const w of widgets) w.drawnStill = false;
      if (bg) bg.still = false;
      ensureLoop();
    },
    /** For tests: run one frame now. */
    _frame: frame,
  };
}
