// The editor's inline widgets, as the language sees them.
//
// An INPUT widget is a call that is drawn as a control: `slider(0.5, 0, 1)` shows a slider in the
// code, and moving it does two things - the editor rewrites the call's first argument, so the
// buffer keeps saying what you hear, and the host is handed the new value under the call's key, so
// the signal the call returned follows the hand without an evaluation. The buffer stays the truth:
// every evaluation seeds the value from what the code says.
//
// A DISPLAY widget is a method that draws what a pattern is doing under its line - `.scope()` the
// track's sound, `.punchcard()` its events - and is the identity on the pattern it is called on.
// What it shows is the host's to supply: the sound from an engine tap, the events from the pattern.
//
// The key is the call's document position, which the evaluation's transpile writes into the call
// (see widget-calls.mjs and locations.mjs): `slider(0.5)` is evaluated as `_input([AT, LIT],
// 'slider', 0.5)`. Called without one - in prebake, or in a test - a widget is simply its value.
//
// Like macros.mjs this keeps its own store, apart from signal.mjs: the host writes it (POST
// /api/widgets/set) and every widget signal reads it when it is sampled.

import { seqLine, readEvent, Sig, GROUP_OWN_METHODS, mini, toSignal, selectorJoin, channelAt, soundingEnd, timeShift, warnPattern, noteLiveRead, clipsOwnerNow, withTrackGate, acidLine, acidSongScale, seq as joinSeq } from './signal.mjs';
import { CURVES } from './curves.mjs';
import { songSteps } from './arrange.mjs';
import { notePress, forgetPresses, pressPosition, schedulingWindow } from './triggers.mjs';
import { HARDWARE_OPTIONS, OLD_BINDING_KEYS, MIDI_OPTION, hardwareBinding, bindingOptions } from './widget-hardware.mjs';
import { setWidgetBindings } from './widget-midi.mjs';
import { setFocusable, FOCUS_KINDS } from './grid-focus.mjs';
import { configurePads, forgetPads, isPads, padHit, padSteps } from './pads.mjs';
import { rowProbed } from './row-probe.mjs';
import { KIT_SOUNDS, KIT_STEPS, kitNoteOf, newKitSeed, throwKitSounds, throwKitGroove, parseKitSound, kitSoundsList } from './kit.mjs';
import { ACID_KNOBS, ACID_DEFAULT_STEPS, ACID_ACCENT_VEL, ACID_PLAIN_VEL, throwAcidRow, newAcidSeed, parseAcidRow, acidNotes, acidLoop } from './acid.mjs';
import { SEQ_DEFAULT_STEPS, parseSeqRow, seqTimeline, seqRestRow, rowPages } from './seq.mjs';
import { noteToMidi } from './notes.mjs';
import {
  INPUT_WIDGETS, DISPLAY_WIDGETS, AUDIO_DISPLAYS, INPUT_SIZES, DISPLAY_SIZES, WIDGET_BOXES,
  parseCells, cellLoop, cellCount, restRow, middleRow, randomRow, DEFAULT_CELL_COUNT, MUTATE_OPTION, DEVIATION_OPTION,
  switcherBranch,
} from './widget-calls.mjs';

export { INPUT_WIDGETS, DISPLAY_WIDGETS, AUDIO_DISPLAYS };

const values = new Map(); // `${deck}:${at}` -> the live value (a number, a row's text, ...)
// `${deck}:${at}` -> where a row widget's text starts in the document: a number for steps() and
// sliders(), `{ [row]: offset }` for a matrix. Seeded by the evaluation from the transpile's tag,
// moved by a set that says where the text is now (the editor writing a count out as cells), so a
// row's cells carry the spans the highlighter lights without waiting for the next evaluation.
const lits = new Map();
const acidKeys = new Set(); // the keys acid() lines have had
const seqKeys = new Set(); // ...and seq() rows
// `${deck}:${at}` -> { [option]: Sig, block } - a row option written as a signal or a pattern, which
// the editor asks the host for at each pass of the row (see widgetOption), and the block it is in.
const optionSigs = new Map();
// The keys that are button()s: a change of their value is a press or a release (see triggers.mjs).
const buttonKeys = new Set();
// `${deck}:${at}` -> a shiftreg()'s register: the texts its row has had, each with where it took
// over (see shiftregWidget).
const registers = new Map();
// `${deck}:${at}` -> `(pos) => branch` for a switcher() whose `on` is a pattern or a signal: the
// branch it plays at cycle `pos`, from 1, or null (see switcherPlaying).
const switcherReads = new Map();

let currentDeck = 'a';
let registry = null; // { inputs, views } for the evaluation in progress, else null
let generation = 0; // counts evaluations, so what one built can tell itself from the last one's

const keyOf = (deck, at) => `${deck}:${at}`;

/** Start collecting the widgets an evaluation of `deck`'s buffer builds. */
export function beginWidgets(deck = 'a') {
  currentDeck = deck === 'b' ? 'b' : 'a';
  registry = { inputs: [], views: [], seen: new Set(), records: new Set(), recording: new Set(), sources: [], learns: [] };
  generation++;
}

/** The deck whose buffer is being evaluated (or was last), and which evaluation of it this is. */
export function evaluatingDeck() {
  return currentDeck;
}
export function widgetGeneration() {
  return generation;
}

const built = { a: 0, b: 0 }; // each deck's last evaluation that went through: its generation

/** The generation of `deck`'s last evaluation that went through (an abandoned one does not count). */
export function builtGeneration(deck) {
  return built[deck === 'b' ? 'b' : 'a'];
}

/**
 * What the evaluation built: `{ inputs, views }`, each in document order. Values of this deck's
 * widgets that the evaluation no longer has are forgotten, so a deleted slider's key can't be set.
 */
export function takeWidgets() {
  const r = registry ?? { inputs: [], views: [], seen: new Set(), records: new Set(), recording: new Set(), sources: [], learns: [] };
  if (registry) {
    built[currentDeck] = generation;
    lastSources[currentDeck] = r.sources;
    lastLearns[currentDeck] = r.learns.sort((a, b) => a.at - b.at);
    // The controls a MIDI controller moves: the host forwards their messages (see widget-midi.mjs).
    setWidgetBindings(currentDeck, r.inputs.map((w) => ({ at: w.at, bind: w.opts?.hardware ?? null })));
    // ...and whether it has a widget a grid controller's free pads can follow (see grid-focus.mjs).
    setFocusable(currentDeck, r.inputs.some((w) => FOCUS_KINDS.includes(w.kind)));
  }
  registry = null;
  const live = new Set(r.inputs.map((w) => keyOf(currentDeck, w.at)));
  for (const w of r.inputs) if (w.kind === 'kit' || w.kind === 'matrix' || w.kind === 'seq') live.add(drumPadsKey(keyOf(currentDeck, w.at))); // its drums' hits, a seq()'s overdub
  for (const k of [...values.keys()]) if (k.startsWith(`${currentDeck}:`) && !live.has(k)) values.delete(k);
  for (const k of [...lits.keys()]) if (k.startsWith(`${currentDeck}:`) && !live.has(k)) lits.delete(k);
  for (const k of [...optionSigs.keys()]) if (k.startsWith(`${currentDeck}:`) && !live.has(k)) optionSigs.delete(k);
  for (const k of [...buttonKeys]) if (k.startsWith(`${currentDeck}:`) && !live.has(k)) buttonKeys.delete(k);
  for (const k of [...registers.keys()]) if (k.startsWith(`${currentDeck}:`) && !live.has(k)) registers.delete(k);
  for (const k of [...switcherReads.keys()]) if (k.startsWith(`${currentDeck}:`) && !live.has(k)) switcherReads.delete(k);
  forgetPresses(currentDeck, live);
  forgetPads(currentDeck, live);
  r.inputs.sort((a, b) => a.at - b.at);
  r.views.sort((a, b) => a.at - b.at);
  return { inputs: r.inputs, views: r.views, records: [...r.records].sort((a, b) => a - b), recording: [...r.recording].sort((a, b) => a - b) };
}

/** An evaluation that threw built nothing: stop collecting, and keep every control as it was. */
export function abandonWidgets() {
  registry = null;
}

/**
 * The host's side: a control moved. `value` is what the widget is now set to - a number for a
 * slider/knob/toggle/button, `[x, y]` for a pad, the row's text for steps()/sliders(), and
 * `{ row, text }` for one of a matrix's rows, or `{ [row]: text, ... }` for several of them at
 * once (what randomizing a grid sends). False when no widget has that key. `lit` is where the
 * row's text now starts in the document, when the host knows: a number, or `{ [row]: offset }`
 * for a matrix's rows (see `lits`). `agoSec` is how long ago the hand did it, when the host knows: a
 * button's press is stamped then (see triggers.mjs).
 */
export function setWidgetValue(deck, at, value, lit = undefined, agoSec = 0) {
  const d = deck === 'b' ? 'b' : 'a';
  const key = keyOf(d, Number(at));
  if (!values.has(key)) return false;
  // A kit()'s chip clicked: a hit of that sound, played now through the kit's own pads.
  if (value && typeof value === 'object' && 'pad' in value && isPads(drumPadsKey(key))) {
    return padHit(drumPadsKey(key), value.pad, value.vel ?? 1, agoSec);
  }
  // A pad hit: `{ pad, vel }`, played now or on its grid (see pads.mjs). Its value is the last pad hit.
  if (isPads(key)) {
    if (!value || typeof value !== 'object' || !padHit(key, value.pad, value.vel ?? 1, agoSec)) return false;
    values.set(key, Number(value.pad));
    return true;
  }
  if (buttonKeys.has(key)) {
    const was = Number(values.get(key)) >= 0.5;
    const now = Number(value) >= 0.5;
    if (Number.isFinite(Number(value)) && was !== now) notePress(key, d, now, agoSec);
  }
  if (typeof lit === 'number' && Number.isFinite(lit)) lits.set(key, lit);
  else if (lit && typeof lit === 'object' && !Array.isArray(lit)) {
    const was = lits.get(key);
    const rows = was && typeof was === 'object' ? { ...was } : {};
    for (const [r, v] of Object.entries(lit)) if (Number.isFinite(Number(v))) rows[r] = Number(v);
    lits.set(key, rows);
  }
  const was = values.get(key);
  if (was && typeof was === 'object' && !Array.isArray(was) && value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 2 && typeof value.row === 'string' && typeof value.text === 'string' && value.row in was) {
      values.set(key, { ...was, [value.row]: value.text });
      return true;
    }
    if (!keys.length || !keys.every((r) => r in was && typeof value[r] === 'string')) return false;
    values.set(key, { ...was, ...value });
    return true;
  }
  if (Array.isArray(was)) {
    if (!Array.isArray(value) || value.length !== was.length) return false;
    values.set(key, value.map((v, i) => finiteOr(v, was[i])));
    return true;
  }
  if (typeof was === 'string') {
    if (typeof value !== 'string') return false;
    values.set(key, value);
    if (registers.has(key)) noteRegisterText(registers.get(key), value);
    return true;
  }
  const v = Number(value);
  if (!Number.isFinite(v)) return false;
  values.set(key, v);
  return true;
}

/**
 * Where each cell of the steps() or matrix() at `at` on `deck` is written in the document, as the
 * spans its steps carry: `[[from, to, item], ...]`, `item` in reading order (a matrix's rows in
 * turn). Empty when the call's text has no place there (a row written as a count, not yet written out).
 */
export function rowCellSpans(deck, at) {
  const key = keyOf(deck === 'b' ? 'b' : 'a', Number(at));
  const value = values.get(key);
  const lit = lits.get(key);
  const out = [];
  const add = (text, base, k0) => {
    if (!(base >= 0)) return;
    parseCells(String(text ?? '')).forEach((c, i) => out.push([base + c.from, base + c.to, k0 + i]));
  };
  // an acid() line's steps are its tokens, its loop marks none of them
  if (acidKeys.has(key)) {
    if (lit >= 0) parseAcidRow(String(value ?? '')).forEach((st, i) => out.push([lit + st.from, lit + st.to, i]));
  } else if (seqKeys.has(key)) {
    if (lit >= 0) parseSeqRow(String(value ?? '')).forEach((st, i) => out.push([lit + st.from, lit + st.to, i]));
  } else if (typeof value === 'string') add(value, lit, 0);
  else if (value && typeof value === 'object' && !Array.isArray(value)) {
    let k = 0;
    for (const [row, text] of Object.entries(value)) {
      add(text, lit?.[row], k);
      k += parseCells(String(text ?? '')).length;
    }
  }
  return out;
}

/**
 * The drawn rows of `deck` whose cells are written inside `[start, end]` of its document: `[{ key,
 * spans }]`, each as rowCellSpans gives it, spans absolute. What a track follows for the ruler
 * playhead of the rows in its block (see probed-grid.mjs).
 */
export function rowsInBlock(deck, start, end) {
  const d = deck === 'b' ? 'b' : 'a';
  const out = [];
  for (const key of values.keys()) {
    if (!key.startsWith(`${d}:`)) continue;
    const spans = rowCellSpans(d, Number(key.slice(2))).filter(([a, b]) => a >= start && b <= end);
    if (spans.length) out.push({ key, spans });
  }
  return out;
}

/** A widget's current value, or undefined. For the host's reports and for tests. */
export function widgetValue(deck, at) {
  return values.get(keyOf(deck === 'b' ? 'b' : 'a', Number(at)));
}

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// What an argument is worth as a plain number: a number, a constant signal, a mini string's first
// value, or a numeric string. Widget arguments are read once, when the control is built - they are
// what the code SAYS, and the control is drawn from them.
function numberOf(x, fallback) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : fallback;
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (x instanceof Sig) {
    if (typeof x.constVal === 'number') return x.constVal;
    try {
      const v = Number(x.sample(0, 0.5, 0));
      return Number.isFinite(v) ? v : fallback;
    } catch {
      return fallback;
    }
  }
  if (typeof x === 'string' && x.trim() !== '') {
    const v = Number(x);
    return Number.isFinite(v) ? v : fallback;
  }
  return fallback;
}

// The text an argument says: a plain string, or the source of a mini string (a buffer written
// before these calls kept their text raw would hand one over).
function textOf(x) {
  if (typeof x === 'string') return x;
  if (x instanceof Sig && typeof x.miniText === 'string') return x.miniText;
  return null;
}

// Told about every read of a drawn control, with where it was read - motion.mjs keeps the recent
// movement of each control from it, for the header's capture (see captureMotion).
let controlReadHook = null;

/** `fn(control, pos)` on every read of a drawn control: `control` is `{ key, deck, at, kind, ranges, axes, read }`. */
export function onControlRead(fn) {
  controlReadHook = fn;
}

// A signal whose value is read from the store at every sample - polled by the scheduler like a
// macro knob, so a moved control is heard within a poll and a lookahead. `control` says which
// drawn control it is, for the read hook.
function liveSig(read, control = null) {
  const sig = new Sig((t, cps, pos) => {
    noteLiveRead();
    // A pattern reading its argument at a moment names no position: it is t * cps.
    if (control && controlReadHook) controlReadHook(control, Number.isFinite(pos) ? pos : t * cps);
    return read();
  });
  sig.widgetLive = true;
  return sig;
}

// What the read hook is told about a drawn control: its key, where its call is, its value now as
// one number per axis, the curve each axis turns on (null for linear), and the step each moves by
// (null for none).
function controlOf(key, at, kind, ranges, read, curves = ranges.map(() => null), steps = ranges.map(() => null)) {
  return { key, deck: currentDeck, at, kind, ranges, curves, steps, axes: ranges.length > 1 ? ['-x', '-y'] : [''], read };
}

// Each deck's live sources, as its last evaluation that went through wrote them (see _at).
const lastSources = { a: [], b: [] };
// ...and its bare cc() calls still waiting for a knob, in document order: `{ at, device }`.
const lastLearns = { a: [], b: [] };

/**
 * The transpiled form of every live source written in a buffer: `_at(AT, cc(12, 1))`,
 * `_at(AT, osc("/x"))`, `_at(AT, macro1)`. The source itself, unchanged - this only notes where it
 * is and what it reads, so the header's capture can put a `.record()` on the one that moved (see
 * motion.mjs's captureMotion). Anything else wrapped by mistake passes straight through.
 */
export function _at(at, sig) {
  if (!registry || !Number.isFinite(at) || !(sig instanceof Sig)) return sig;
  if (sig.ccLearn) {
    // Once each: a block that copy()s another builds that block's calls again.
    if (!registry.learns.some((l) => l.at === at)) registry.learns.push({ at, device: sig.ccLearn.device });
    return sig;
  }
  const ir = sig.ccIR;
  if (ir?.osc) registry.sources.push({ at, kind: 'osc', address: ir.osc, index: ir.index ?? 0 });
  else if (ir) registry.sources.push({ at, kind: 'cc', device: ir.device, cc: ir.cc, channel: ir.channel ?? null });
  else if (Number.isFinite(sig.macroIndex)) registry.sources.push({ at, kind: 'macro', index: sig.macroIndex });
  return sig;
}

/** `deck`'s live sources as of its last evaluation: `[{ at, kind, ... }]` (see _at). */
export function sourceCalls(deck) {
  return lastSources[deck === 'b' ? 'b' : 'a'];
}

/** `deck`'s bare cc() calls still waiting for a knob, in document order: `[{ at, device }]`. */
export function learnCalls(deck) {
  return lastLearns[deck === 'b' ? 'b' : 'a'];
}

/** The bare cc() at `at` has been given its knob: the next one turned goes to the call after it. */
export function learnFilled(deck, at) {
  const d = deck === 'b' ? 'b' : 'a';
  lastLearns[d] = lastLearns[d].filter((l) => l.at !== at);
}

/**
 * A `.record(` call at `at` that records a control's movement rather than a track's sound (see
 * motion.mjs) - which the editor cannot tell from the text, and opens a different panel for.
 */
export function registerMotionRecord(at) {
  if (registry && Number.isFinite(at)) registry.records.add(at);
}

/** A drawn control at `at` with a `.record()` on it: the editor draws it where its take is playing. */
export function registerRecordingControl(at) {
  if (registry && Number.isFinite(at)) registry.recording.add(at);
}

function register(entry) {
  if (!registry) return;
  // A block that copy()s another builds that block again; its widgets are the same widgets.
  const id = `${entry.kind}@${entry.at}`;
  if (registry.seen.has(id)) return;
  registry.seen.add(id);
  (entry.input ? registry.inputs : registry.views).push(entry);
}

// The key a transpiled call carries: [at, lit] for an input (a matrix adds where each row's text
// starts, by row name), at for a display.
function locOf(loc) {
  if (Array.isArray(loc)) return { at: Number(loc[0]), lit: Number(loc[1] ?? -1), rows: loc[2] ?? null };
  if (typeof loc === 'number') return { at: loc, lit: -1 };
  return null;
}

// Seeds the store from what the code says. The buffer is the truth: an evaluation replaces whatever
// a control had been moved to with the value written in the call, which is the same number unless
// the code was edited by hand since.
function seed(at, value, lit = undefined) {
  const key = keyOf(currentDeck, at);
  values.set(key, value);
  if (lit !== undefined) lits.set(key, lit);
  return key;
}

// Where a row widget's text starts now (see `lits`): a number, a matrix's `{ [row]: offset }`, or -1.
const litOf = (key) => lits.get(key) ?? -1;

// ---------------------------------------------------------------------------------------------
// Input widgets
// ---------------------------------------------------------------------------------------------

/**
 * The transpiled form of every input widget: `_input([AT, LIT], 'slider', ...args)`. Users never
 * write it; the editor's transpile does (see widget-calls.mjs).
 */
export function _input(loc, kind, ...all) {
  const where = locOf(loc);
  const { args, opts } = splitArgs(kind, all);
  if (where) where.opts = inputOpts(kind, opts, where.at, itemCount(kind, args));
  switch (kind) {
    case 'slider': return rangedWidget('slider', where, args);
    case 'knob': return rangedWidget('knob', where, args);
    case 'toggle': return toggleWidget(where, args);
    case 'button': return buttonWidget(where);
    case 'xy': return xyWidget(where, args);
    case 'pads': return padsWidget(where, args);
    case 'steps': return stepsWidget(where, args);
    case 'sliders': return slidersWidget(where, args);
    case 'matrix': return matrixWidget(where, args);
    case 'kit': return kitWidget(where, args);
    case 'shiftreg': return shiftregWidget(where, args);
    case 'acid': return acidWidget(where, args);
    case 'seq': return seqWidget(where, args);
    case 'switcher': return switcherWidget(where, args, opts);
    default: throw new Error(`[widgets] no input widget called ${kind}`);
  }
}

// An input's options object - `knob(0.8, { size: 48 })` - is how the drawn control is drawn, not
// one of its values, so it comes out of the argument list wherever it was written. A matrix's
// rows are an object as well; its options are the object after them.
const isOptions = (a) => !!a && typeof a === 'object' && !Array.isArray(a) && !(a instanceof Sig);

function splitArgs(kind, all) {
  if (kind === 'matrix' || kind === 'kit') return { args: all.slice(0, 1), opts: isOptions(all[1]) ? all[1] : undefined };
  // A switcher's options are its last argument; everything before it is a pattern to choose from.
  if (kind === 'switcher') return isOptions(all[all.length - 1]) ? { args: all.slice(0, -1), opts: all[all.length - 1] } : { args: all, opts: undefined };
  let opts;
  const args = [];
  for (const a of all) {
    if (isOptions(a)) opts = a;
    else args.push(a);
  }
  return { args, opts };
}

// The options an input reads - its `size`, or its `width` and `height` for a kind drawn as a box
// (see WIDGET_BOXES), and a knob's or slider's `curve` (with `curveExp` for pow and sym) - checked
// like a display's: anything else is said once and ignored, and a size past the range is drawn at
// the nearest end of it.
const CURVED = new Set(['slider', 'knob']);

// The options a row of cells takes besides its size: how much it changes each pass, and - for
// sliders() - how far a value thrown again lands from the one it had. The editor does the
// changing (see inline-widgets.mjs); these are read here so a wrong one is said once.
const ROW_OPTIONS = {
  steps: [MUTATE_OPTION, 'pages'],
  matrix: [MUTATE_OPTION],
  kit: [MUTATE_OPTION, 'spread', 'drift', 'pitch', 'decay'],
  seq: ['root', 'span', 'pulses', 'rotate', 'mono', 'pages'],
  shiftreg: [MUTATE_OPTION],
  acid: [MUTATE_OPTION, ...ACID_KNOBS.map((k) => k.key)],
  sliders: [MUTATE_OPTION, DEVIATION_OPTION],
};

function inputOpts(kind, opts, at = null, count = null) {
  const out = {};
  if (at !== null) optionSigs.delete(keyOf(currentDeck, at)); // what this evaluation says replaces the last one's
  if (opts === undefined) return out;
  const ranges = { ...(INPUT_SIZES[kind] ? { size: INPUT_SIZES[kind] } : {}) };
  if (WIDGET_BOXES[kind]) Object.assign(ranges, { width: WIDGET_BOXES[kind].width, height: WIDGET_BOXES[kind].height });
  const hardware = HARDWARE_OPTIONS[kind] ?? [];
  const names = [...Object.keys(ranges), ...(CURVED.has(kind) ? ['curve', 'curveExp'] : []), ...(ROW_OPTIONS[kind] ?? []), ...(kind === 'acid' ? ['root', 'span'] : []), ...hardware, ...(kind === 'pads' ? ['grid'] : []), ...(kind === 'switcher' ? ['on'] : [])];
  const wired = {}; // the hardware options, read together once the rest are (see widget-hardware.mjs)
  for (const [k, raw] of Object.entries(opts)) {
    if (hardware.includes(k)) {
      wired[k] = raw;
      continue;
    }
    // A binding written straight in the options, as it once was: said, pointing at { midi }.
    if (hardware.length && OLD_BINDING_KEYS.includes(k)) {
      warnPattern(`[widgets] ${kind}({ ${k} }) is written under ${MIDI_OPTION} now: { ${MIDI_OPTION}: { ${k}: ${JSON.stringify(raw)} } }`);
      continue;
    }
    // A kit's spread and drift are the Kit's own controls, and its pitch and decay move every sound
    // in the list it sends: a number or a pattern, played as written.
    if (kind === 'kit' && (k === 'spread' || k === 'drift' || k === 'pitch' || k === 'decay')) {
      out[k] = raw;
      continue;
    }
    if (kind === 'acid' && (k === 'root' || k === 'span')) {
      seqOption(k, raw, out, at, 'acid');
      continue;
    }
    if (kind === 'seq' && (k === 'root' || k === 'span' || k === 'pulses' || k === 'rotate' || k === 'mono' || k === 'octaves')) {
      seqOption(k, raw, out, at);
      continue;
    }
    if ((kind === 'seq' || kind === 'steps') && k === 'pages') {
      pagesOption(kind, raw, out);
      continue;
    }
    if (ROW_OPTIONS[kind]?.includes(k)) {
      rowOption(kind, k, raw, out, at);
      continue;
    }
    if (kind === 'switcher' && k === 'on') continue; // read by switcherWidget, which plays it
    if (kind === 'pads' && k === 'grid') {
      const g = numberOf(raw, NaN);
      if (!(Number.isInteger(g) && g >= 1)) warnPattern(`[widgets] pads({ grid }) is a whole number of steps a cycle, like { grid: 16 } - got ${JSON.stringify(textOf(raw) ?? raw)}, playing hits now`);
      else out.grid = g;
      continue;
    }
    if (CURVED.has(kind) && k === 'curve') {
      const c = textOf(raw);
      if (c === null || !CURVES.includes(c)) warnPattern(`[widgets] ${kind}({ curve }) is one of ${CURVES.map((x) => `"${x}"`).join(', ')} - got ${JSON.stringify(c ?? raw)}, turning linear`);
      else out.curve = c;
      continue;
    }
    if (CURVED.has(kind) && k === 'curveExp') {
      const v = numberOf(raw, NaN);
      if (!(v > 0)) warnPattern(`[widgets] ${kind}({ curveExp }) is a number above 0 - got ${JSON.stringify(raw)}`);
      else out.curveExp = v;
      continue;
    }
    const range = ranges[k];
    if (!range) {
      warnPattern(`[widgets] ${kind}() has no option ${JSON.stringify(k)}${names.length ? ` (it has ${names.join(', ')})` : ''}`);
      continue;
    }
    const v = numberOf(raw, NaN);
    if (!Number.isFinite(v)) {
      warnPattern(`[widgets] ${kind}({ ${k} }) takes a number of pixels`);
      continue;
    }
    out[k] = Math.round(Math.min(range.max, Math.max(range.min, v)));
  }
  // What moves it from a MIDI controller: `{ cc, note, channel, pickup }`, checked.
  const bind = hardwareBinding(kind, bindingOptions(kind, wired), { num: (v) => numberOf(v, NaN), warn: warnPattern, count });
  if (bind) out.hardware = bind;
  return out;
}

// What seq({ octaves }) was is span's now: said once.
let seqOctavesSaid = false;

// The patterns and signals seq()'s root and span are written as, kept beside its options (where the
// host's copy of them, which is plain data, does not carry them).
const SEQ_DRIVEN = Symbol('seq options written as patterns');

// seq()'s own options into `out` (acid() takes `root` and `span` as seq() does, `kind` naming the call in what is said): `root`, the MIDI note its heights start from (0 to 127; a note's
// name too, "c2"), `span`, how many steps of the scale they reach over (a whole number from 0: 0 plays every hit at the root), and
// `mono`, true to play one note at a time (the default; false plays poly). A root or a span written
// as a pattern or a signal - "<36 41>", sine.range(4, 14), a knob() - is read at each note's onset
// (see signal.mjs's seqLine): kept under SEQ_DRIVEN, with `<key>Live` said for the editor, and a
// knob's or slider's call as `<key>From`, as a row option is.
function seqOption(key, raw, out, at = null, kind = 'seq') {
  if (key === 'octaves') {
    if (!seqOctavesSaid) warnPattern('[widgets] seq({ octaves }) is gone - { span } says how many steps of the scale the heights reach over (two octaves of it when left out)');
    seqOctavesSaid = true;
    return;
  }
  if (key === 'mono') {
    const v = raw instanceof Sig ? raw.constVal : raw;
    if (typeof v === 'boolean') out.mono = v;
    else warnPattern(`[widgets] ${kind}({ mono }) is true or false - got ${JSON.stringify(textOf(raw) ?? raw)}`);
    return;
  }
  const said = textOf(raw) ?? raw;
  // A pattern or a signal: a Sig that is no one number, or a string written in mini notation.
  const text = typeof said === 'string' ? said.trim() : null;
  const patterned = text !== null ? /[<>[\]{}*!|?@,~\s]/.test(text) : raw instanceof Sig && typeof raw.constVal !== 'number';
  let v = numberOf(raw, NaN);
  if (key === 'root' && !Number.isFinite(v) && text !== null) v = noteToMidi(text) ?? NaN;
  if (patterned) {
    const sig = raw instanceof Sig ? raw : mini(text);
    out[SEQ_DRIVEN] = { ...out[SEQ_DRIVEN], [key]: sig };
    out[`${key}Live`] = true;
    if (Number.isFinite(sig.widgetAt)) out[`${key}From`] = sig.widgetAt;
    // The editor asks the host what it reads now, to show it (see widgetOption).
    if (at !== null) optionSigs.set(keyOf(currentDeck, at), { ...optionSigs.get(keyOf(currentDeck, at)), [key]: sig, block: clipsOwnerNow().label });
    return;
  }
  if (key === 'root') {
    const kept = Math.min(127, Math.max(0, Math.round(v)));
    if (!Number.isFinite(v)) warnPattern(`[widgets] ${kind}({ root }) is a MIDI note from 0 to 127, or a note's name - got ${JSON.stringify(said)}`);
    else {
      if (kept !== v) warnPattern(`[widgets] ${kind}({ root }) is a MIDI note from 0 to 127 - got ${v}, using ${kept}`);
      out.root = kept;
    }
    return;
  }
  if (key === 'pulses' || key === 'rotate') {
    const kept = key === 'pulses' ? Math.max(0, Math.round(v)) : Math.round(v);
    const wants = key === 'pulses' ? 'a whole number of hits, from 0' : 'a whole number of steps';
    if (!Number.isFinite(v)) warnPattern(`[widgets] ${kind}({ ${key} }) is ${wants} - got ${JSON.stringify(said)}`);
    else {
      if (kept !== v) warnPattern(`[widgets] ${kind}({ ${key} }) is ${wants} - got ${v}, using ${kept}`);
      out[key] = kept;
    }
    return;
  }
  const kept = Math.max(0, Math.round(v));
  if (!Number.isFinite(v)) warnPattern(`[widgets] ${kind}({ span }) is a whole number of the scale's steps, from 0 - got ${JSON.stringify(said)}`);
  else {
    if (kept !== v) warnPattern(`[widgets] ${kind}({ span }) is a whole number of the scale's steps, from 0 - got ${v}, using ${kept}`);
    out.span = kept;
  }
}

// seq()'s and steps()' `{ pages }` into `out`: how many cycles the row is spread over, a page each
// (see seq.mjs's rowPages) - a whole number from 1. Anything else is said, and the row plays on one page.
function pagesOption(kind, raw, out) {
  const v = raw instanceof Sig ? raw.constVal : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
  if (typeof v === 'number' && Number.isInteger(v) && v >= 1) {
    out.pages = v;
    return;
  }
  warnPattern(`[widgets] ${kind}({ pages }) is a whole number from 1 - got ${JSON.stringify(textOf(raw) ?? (raw instanceof Sig ? 'a pattern' : raw))}, playing one page`);
}

// A row of `n` steps on `pages` pages that do not split it evenly: said, with what plays.
function pagesUneven(kind, n, pages) {
  if (pages <= 1 || n % pages === 0) return;
  const { per } = rowPages(n, pages);
  const last = Math.max(0, n - (pages - 1) * per);
  warnPattern(`[widgets] ${kind}({ pages: ${pages} }): ${n} steps do not split into ${pages} equal pages - each page is ${per} steps and the last ${last}, the rest of its cycle silent`);
}

// The range a row option's value is kept in.
// acid()'s density, gravity and notes are the throwing knobs (see acid.mjs's ACID_KNOBS), each in its own range.
const ACID_KNOB_BY_KEY = Object.fromEntries(ACID_KNOBS.map((k) => [k.key, k]));
const optionRange = (key) => (ACID_KNOB_BY_KEY[key] ? [ACID_KNOB_BY_KEY[key].min, ACID_KNOB_BY_KEY[key].max] : key === 'rotate' ? [-Infinity, Infinity] : [0, key === MUTATE_OPTION ? 1 : Infinity]);

// A row option's value into `out`. A number is that number. A knob() or slider() puts its call's
// position with it as `<key>From`, so the editor reads where the control is set now. Any other
// signal or pattern - a midicc(), an lfo, "<0 0.1>" - is kept here, marked `<key>Live`, and the
// editor asks the host for its value at each pass of the row (see widgetOption). `at` is the
// row's call, null outside an evaluation.
function rowOption(kind, key, raw, out, at = null) {
  const numeric = (t) => typeof t === 'string' && /^\s*[-+]?(?:\d+\.?\d*|\.\d+)\s*$/.test(t);
  const [lo, hi] = optionRange(key);
  const wants = key === MUTATE_OPTION ? 'a chance from 0 to 1' : ACID_KNOB_BY_KEY[key] ? `a number from ${lo} to ${hi}` : 'a number from 0 up';
  let sig = raw instanceof Sig ? raw : null;
  if (typeof raw === 'string' && !numeric(raw)) {
    try {
      sig = mini(raw); // a pattern written in an options object stays a plain string
    } catch {
      sig = null;
    }
  }
  const control = sig && Number.isFinite(sig.widgetAt) ? sig.widgetAt : null;
  const fixed = typeof raw === 'number' || numeric(raw) || (sig && typeof sig.constVal === 'number');
  if (sig && control === null && !fixed) {
    const first = numberOf(sig, 0);
    out[key] = Math.min(hi, Math.max(lo, Number.isFinite(first) ? first : 0));
    out[`${key}Live`] = true;
    // Filed with the block it is in, so a signal that reads its track's notes (`vel`) reads them.
    if (at !== null) optionSigs.set(keyOf(currentDeck, at), { ...optionSigs.get(keyOf(currentDeck, at)), [key]: sig, block: clipsOwnerNow().label });
    return;
  }
  const v = numberOf(sig ?? raw, NaN);
  if (!Number.isFinite(v)) {
    warnPattern(`[widgets] ${kind}({ ${key} }) is ${wants}, a signal or a pattern - got ${JSON.stringify(textOf(raw) ?? raw)}`);
    return;
  }
  if (v < lo || v > hi) warnPattern(`[widgets] ${kind}({ ${key} }) is ${wants} - got ${v}, using ${Math.min(hi, Math.max(lo, v))}`);
  out[key] = Math.min(hi, Math.max(lo, v));
  if (control !== null) out[`${key}From`] = control;
}

const seqLives = new Map(); // seq() key -> (cycle) => { pulses, rotate } as the call says them then
const rowPagesAt = new Map(); // seq() or steps() key -> its `{ pages }` as the evaluation read it

/** The `{ pages }` of the seq() or steps() at `at` on `deck` (see seq.mjs's rowPages): 1 when it says none. */
export function widgetPages(deck, at) {
  return rowPagesAt.get(keyOf(deck === 'b' ? 'b' : 'a', Number(at))) ?? 1;
}
// seq() or acid() key -> { pulses, rotate, root, span }: a head slider under the hand, played ahead of the
// evaluation that writes it into the call at the let-go (see setSeqHand).
const seqHands = new Map();
const SEQ_HAND_KEYS = new Set(['pulses', 'rotate', 'root', 'span']);

/**
 * A seq() or acid() head slider at `value` while the hand drags it: the row at `at` on `deck` plays it now -
 * its `pulses`, `rotate`, `root` or `span` (acid(): the last two) - over what the call says, until the next evaluation
 * builds the row again from the code. Null lets the call's own value play again. False when there
 * is no such row or option.
 */
export function setSeqHand(deck, at, option, value) {
  const key = keyOf(deck === 'b' ? 'b' : 'a', Number(at));
  if (!(seqKeys.has(key) || (acidKeys.has(key) && (option === 'root' || option === 'span'))) || !SEQ_HAND_KEYS.has(option)) return false;
  const v = value === null || value === undefined ? null : Math.round(Number(value));
  if (v !== null && !Number.isFinite(v)) return false;
  const was = { ...seqHands.get(key) };
  if (v === null) delete was[option];
  else was[option] = v;
  seqHands.set(key, was);
  return true;
}

/**
 * The `{ pulses, rotate }` the seq() at `at` on `deck` plays in cycle `cycle`: a number as written, or
 * what a pattern or signal reads as the cycle begins (see seq.mjs's seqLoopSteps); pulses null when
 * the call does not write it. What a controller's pads need to show the steps that play.
 */
export function seqLiveOptions(deck, at, cycle = 0) {
  const read = seqLives.get(keyOf(deck === 'b' ? 'b' : 'a', Number(at)));
  return read ? read(Math.floor(Number(cycle) || 0)) : { pulses: null, rotate: 0 };
}

/**
 * What a row option written as a signal or a pattern (see rowOption) is at cycle `pos`: the
 * `mutate` of the row whose call is at `at` on `deck` as its pass begins, kept in its range. Null
 * when that row has no such option, or it reads nothing there.
 */
export function widgetOption(deck, at, key, pos, cps = 0.5) {
  const which = deck === 'b' ? 'b' : 'a';
  const entry = optionSigs.get(keyOf(which, Number(at)));
  const sig = entry?.[key];
  if (!sig) return null;
  const p = Number(pos);
  let v;
  try {
    v = Number(withTrackGate(which, entry.block, p, () => sig.sample(p / cps, cps, p)));
  } catch {
    return null;
  }
  if (!Number.isFinite(v)) return null;
  const [lo, hi] = optionRange(key);
  return Math.min(hi, Math.max(lo, v));
}

// The row a steps() or sliders() argument says: its text, a count of cells (`steps(8)`, which
// `fill` makes into that many cells), or - when nothing is written - the default count. Anything
// else is said once and drawn as the default, so the control is there to click into.
function rowOf(kind, cells, fill, example) {
  if (cells === undefined) return fill(DEFAULT_CELL_COUNT);
  const text = textOf(cells);
  if (text !== null) return text;
  if (typeof cells === 'number') {
    const n = cellCount(cells);
    if (n !== null) return fill(n);
    warnPattern(`[widgets] ${kind}(${cells}): a count of cells is a whole number from 1 - drawing ${DEFAULT_CELL_COUNT}`);
    return fill(DEFAULT_CELL_COUNT);
  }
  warnPattern(`[widgets] ${kind}() takes its cells as text or a count, e.g. ${example} - drawing ${DEFAULT_CELL_COUNT} empty`);
  return fill(DEFAULT_CELL_COUNT);
}

function rangedWidget(kind, where, [value, min, max, step]) {
  const lo = numberOf(min, 0);
  const hi = numberOf(max, 1);
  const v = numberOf(value, lo);
  const st = step === undefined ? null : numberOf(step, null);
  if (!where) return new Sig(() => v);
  const opts = { ...(where.opts ?? {}) };
  // An exp curve maps a ratio: a range that reaches zero or crosses it has none.
  if (opts.curve === 'exp' && !(lo > 0 && hi > 0)) {
    warnPattern(`[widgets] ${kind}({ curve: "exp" }) needs a range above zero - got ${lo} to ${hi}, turning linear`);
    delete opts.curve;
  }
  const curve = opts.curve && opts.curve !== 'lin' ? { curve: opts.curve, curveExp: opts.curveExp ?? 2 } : null;
  const key = seed(where.at, v);
  const entry = { input: true, kind, at: where.at, value: v, min: lo, max: hi, step: st, opts };
  register(entry);
  const by = st > 0 ? st : null;
  const sig = liveSig(() => values.get(key) ?? v, controlOf(key, where.at, kind, [[lo, hi]], () => [Number(values.get(key) ?? v)], [curve], [by]));
  sig.motionSource = { key, range: [lo, hi], curve, step: by }; // what .record() records (see motion.mjs)
  sig.widgetAt = where.at; // which call it is, for an option that reads it (see rowOption)
  // A range of its own is in the units of the control it drives; 0 to 1 is a position, as a bare number is.
  if (lo !== 0 || hi !== 1) sig.ownUnits = true;
  // Handed straight to a control that picks from a list, its value is an option's index: the
  // control's options travel with it, so the editor can say "ladder" rather than "10" (Sig#param).
  sig.widgetOptions = (options) => { entry.options = options.map(String); };
  return sig;
}

/** `slider(value, min, max, step)` - a slider drawn in the code; the signal of where it is set. */
export function slider(...all) {
  return rangedWidget('slider', null, splitArgs('slider', all).args);
}

/** `knob(value, min, max, step)` - a knob drawn in the code; the signal of where it is set. */
export function knob(...all) {
  return rangedWidget('knob', null, splitArgs('knob', all).args);
}

function toggleWidget(where, [on]) {
  const v = numberOf(on, 0) ? 1 : 0;
  if (!where) return new Sig(() => v);
  const key = seed(where.at, v);
  register({ input: true, kind: 'toggle', at: where.at, value: v, opts: where.opts ?? {} });
  const sig = liveSig(() => (values.get(key) ? 1 : 0), controlOf(key, where.at, 'toggle', [[0, 1]], () => [values.get(key) ? 1 : 0]));
  sig.motionSource = { key, range: [0, 1] };
  return sig;
}

/** `toggle(on)` - a switch drawn in the code: 1 while on, 0 while off. */
export function toggle(...all) {
  return toggleWidget(null, splitArgs('toggle', all).args);
}

function buttonWidget(where) {
  if (!where) return new Sig(() => 0);
  const key = seed(where.at, 0);
  buttonKeys.add(key);
  register({ input: true, kind: 'button', at: where.at, value: 0, opts: where.opts ?? {} });
  const sig = liveSig(() => (values.get(key) ? 1 : 0), controlOf(key, where.at, 'button', [[0, 1]], () => [values.get(key) ? 1 : 0]));
  sig.motionSource = { key, range: [0, 1], button: true };
  // As a rhythm (.struct(), .advance()) it is its presses, not its value (see triggers.mjs).
  sig.pressKey = key;
  return sig;
}

/** `button()` - a button drawn in the code: 1 while it is held down, 0 otherwise. */
export function button() {
  return buttonWidget(null);
}

function xyWidget(where, [x, y]) {
  const vx = numberOf(x, 0.5);
  const vy = numberOf(y, 0.5);
  let readX = () => vx;
  let readY = () => vy;
  let key = null;
  if (where) {
    key = seed(where.at, [vx, vy]);
    register({ input: true, kind: 'xy', at: where.at, value: [vx, vy], opts: where.opts ?? {} });
    readX = () => values.get(key)?.[0] ?? vx;
    readY = () => values.get(key)?.[1] ?? vy;
  }
  // Both axes report the whole pad, so a read of either one keeps its movement.
  const control = where ? controlOf(key, where.at, 'xy', [[0, 1], [0, 1]], () => [readX(), readY()].map(Number)) : null;
  const sx = where ? liveSig(readX, control) : new Sig(readX);
  const sy = where ? liveSig(readY, control) : new Sig(readY);
  // The pad IS its x axis, so `xy()` goes anywhere a value does; `.x` and `.y` name the two axes.
  sx.x = sx;
  sx.y = sy;
  if (where) {
    // .record() on the pad records both axes; on .y alone, that axis (see motion.mjs).
    sx.motionSource = { key, range: [0, 1], pad: [sx, sy] };
    sy.motionSource = { key, range: [0, 1] };
  }
  return sx;
}

// How many items a control a controller's grid can move has, as its call writes them: pads, a
// row's cells or bars, a matrix's cells in reading order (see widget-hardware.mjs's GRID_KINDS).
function itemCount(kind, args) {
  if (kind === 'pads') return padsCount(args[0]);
  const cellsOf = (x) => {
    if (x === undefined) return DEFAULT_CELL_COUNT;
    const text = textOf(x);
    if (text !== null) return parseCells(text).length;
    return typeof x === 'number' ? cellCount(x) ?? DEFAULT_CELL_COUNT : DEFAULT_CELL_COUNT;
  };
  if (kind === 'steps' || kind === 'sliders') return cellsOf(args[0]);
  if (kind === 'seq') return args[0] === undefined ? SEQ_DEFAULT_STEPS : textOf(args[0]) !== null ? parseSeqRow(textOf(args[0])).length : cellCount(args[0]) ?? SEQ_DEFAULT_STEPS;
  if (kind === 'switcher') return args.length;
  if (kind === 'matrix' || kind === 'kit') {
    const rows = args[0];
    if (!isOptions(rows)) return null;
    return Object.values(rows).reduce((sum, r) => sum + cellsOf(r), 0);
  }
  return null;
}

// How many pads a pads() call draws: a whole number from 1, PADS_DEFAULT when it says none.
const PADS_DEFAULT = 16;
function padsCount(n) {
  if (n === undefined) return PADS_DEFAULT;
  const v = numberOf(n, NaN);
  return Number.isInteger(v) && v >= 1 ? v : null;
}

// pads(count): a grid of drum pads, four to a row, pad 0 at the bottom left (see pads.mjs). A
// pattern of the hits - each the index of the pad hit, for the length of a step - and nothing between.
function padsWidget(where, [count]) {
  let n = padsCount(count);
  if (n === null) {
    warnPattern(`[widgets] pads(${JSON.stringify(textOf(count) ?? count)}): the count of pads is a whole number from 1 - drawing ${PADS_DEFAULT}`);
    n = PADS_DEFAULT;
  }
  if (!where) return new Sig(() => null, { stepsForCycle: () => [] });
  const key = seed(where.at, 0);
  const opts = where.opts ?? {};
  configurePads(key, currentDeck, { count: n, grid: opts.grid ?? null });
  register({ input: true, kind: 'pads', at: where.at, value: n, opts });
  const sig = new Sig(() => null, { stepsForCycle: (cycle) => padSteps(key, cycle) });
  sig.widgetLive = true;
  // What .record() keeps of it: its hits, as a row of the pads' indices (see motion.mjs).
  sig.motionSource = { key, range: [0, n - 1], pads: true };
  sig.padsKey = key;
  return sig;
}

/** `pads(count)` - a grid of drum pads drawn in the code; a pattern of the pads hit, each its index. */
export function pads(...all) {
  return padsWidget(null, splitArgs('pads', all).args);
}

/** `xy(x, y)` - a two-axis pad drawn under the line: the signal of x, with `.x` and `.y` for each axis. */
export function xy(...all) {
  return xyWidget(null, splitArgs('xy', all).args);
}

// A cell token's value: `x` is a plain hit (1), a number is that number, anything else the word.
function tokenValue(token) {
  if (token === 'x' || token === 'X') return 1;
  const n = Number(token);
  return Number.isNaN(n) ? token : n;
}

// A step pattern read off text that can change under it: every cycle is the same one cycle of
// cells, parsed once per distinct text and position. `litAt()` is the document offset of the text,
// so each cell carries the span the highlighter lights; -1 for text that isn't in the buffer as
// written.
// `rests` keeps a step for every rest as well, valued null: what .bits() reads a register's
// zeros, and the spans of the cells they light, from.
// `probeKey`: the row's key, for a controller's playhead - while it is probed every cell is a hit,
// rests too, each with its span, so a track's reading says where each cell plays (see row-probe.mjs).
// `pages`: steps()' `{ pages }` - the row spread over that many cycles, a page each (see seq.mjs's rowPages).
function cellPattern(readText, litAt, valueOf = tokenValue, { rests = false, probeKey = null, loop = null, pages = 1 } = {}) {
  let lastText = null;
  let lastBase = null;
  let steps = [];
  let count = 0;
  const probed = () => {
    const cells = parseCells(readText() ?? '');
    count = cells.length;
    const litBase = litAt();
    const w = cells.length ? 1 / cells.length : 1;
    return cells.map((c, i) => {
      const step = { start: i * w, end: (i + 1) * w, value: valueOf(c.on ? c.token : 'x') ?? 1, cell: i };
      if (litBase >= 0) step.loc = [litBase + c.from, litBase + c.to];
      return step;
    });
  };
  const current = () => {
    if (probeKey !== null && rowProbed(probeKey)) return probed();
    const text = readText();
    const litBase = litAt();
    if (text !== lastText || litBase !== lastBase) {
      lastText = text;
      lastBase = litBase;
      const cells = parseCells(text ?? '');
      count = cells.length;
      const w = cells.length ? 1 / cells.length : 1;
      steps = cells.map((c, i) => {
        const value = c.on ? valueOf(c.token) : null;
        const step = { start: i * w, end: (i + 1) * w, value, cell: i };
        if (litBase >= 0) step.loc = [litBase + c.from, litBase + c.to];
        return step;
      }).filter((s) => rests || s.value != null);
    }
    return steps;
  };
  // The steps the row loops, `{ from, to }`, when `loop` says it has a part of it that loops - the
  // row's own count of cells, as `loop()` gives them, kept inside the row.
  const loopOf = () => {
    const l = loop?.();
    if (!l) return null;
    const from = Math.min(l.from, count);
    const to = Math.min(l.to, count);
    return to > from && !(from === 0 && to === count) ? { from, to } : null;
  };
  // A step is 1/(the row's cells) of a cycle, loop or not - on pages, 1/(a page's cells) - and the
  // cells of the loop play over and over, counted from cycle 0 (as acid()'s do), so a loop that does
  // not divide the row drifts across it. With no loop, a row on pages plays a page a cycle, the
  // silence after a short last page in its pass.
  const stepsForCycle = (cycle = 0) => {
    const base = current();
    const lp = loop ? loopOf() : null;
    if (!lp && pages <= 1) return base.map(({ cell, ...s }) => s);
    const { per, len } = rowPages(count, pages);
    const from = lp ? lp.from : 0;
    const to = lp ? lp.to : count;
    const span = lp ? lp.to - lp.from : len;
    const g0 = Math.floor(cycle) * per;
    const out = [];
    for (const { cell, ...s } of base) {
      if (cell < from || cell >= to) continue;
      const at = cell - from;
      for (let k = Math.ceil((g0 - at) / span); k * span + at < g0 + per; k++) {
        const g = k * span + at;
        out.push({ ...s, start: (g - g0) / per, end: (g - g0 + 1) / per });
      }
    }
    return out.sort((a, b) => a.start - b.start);
  };
  const sample = (t, cps, pos) => {
    const p = pos ?? t * cps;
    const phase = p - Math.floor(p);
    const hit = stepsForCycle(Math.floor(p)).find((s) => s.value != null && phase >= s.start && phase < s.end);
    return hit ? hit.value : null;
  };
  // Its count of steps is its cells, rests and all, read as it stands - a row edited as it plays
  // changes it (see Sig#pace). On pages, a page's.
  let countText = null;
  let countCells = 0;
  const stepCount = new Sig(() => {
    const text = readText() ?? '';
    if (text !== countText) {
      countText = text;
      countCells = parseCells(text).length;
      if (pages > 1) countCells = rowPages(countCells, pages).per;
    }
    return countCells;
  });
  const sig = new Sig(sample, { stepsForCycle, stepCount });
  // How many cells the row has, rests and all: its step grid (see Sig#bits) - a page's, on pages.
  sig.gridSize = () => {
    current();
    return pages > 1 ? rowPages(count, pages).per : count;
  };
  // One cycle of cells, every cycle (see .advance()'s counting) - unless a loop that does not divide
  // the row goes round it, or the row is on pages.
  Object.defineProperty(sig, 'sameEveryCycle', { get: () => {
    current();
    const lp = loop ? loopOf() : null;
    if (!lp) return pages <= 1;
    return rowPages(count, pages).per % (lp.to - lp.from) === 0;
  } });
  return sig;
}

function stepsWidget(where, [cells], plainOpts = {}) {
  const text = rowOf('steps', cells, restRow, 'steps("x . x . x . . x") or steps(8)');
  const pages = (where ? where.opts?.pages : plainOpts.pages) ?? 1;
  pagesUneven('steps', parseCells(text).length, pages);
  if (where) rowPagesAt.set(keyOf(currentDeck, where.at), pages);
  if (!where) {
    const sig = cellPattern(() => text, () => -1, tokenValue, { pages });
    sig.stepCount = pages > 1 ? rowPages(parseCells(text).length, pages).per : parseCells(text).length;
    sig.hitRow = true;
    sig.rowText = () => text;
    return sig;
  }
  const key = seed(where.at, text, where.lit);
  register({ input: true, kind: 'steps', at: where.at, value: text, opts: where.opts ?? {} });
  const sig = cellPattern(() => values.get(key) ?? text, () => litOf(key), tokenValue, { probeKey: key, pages });
  sig.widgetLive = true;
  sig.hitRow = true;
  // Its text as it stands, and its key: what a button's take written as a row reads and writes.
  sig.rowText = () => values.get(key) ?? text;
  sig.rowKey = key;
  return sig;
}

/** `steps("x . x .")` or `steps(8)` (that many rests) - a row of cells drawn in the code, one per step; a pattern of the hits. `{ pages: n }` spreads it over n cycles. */
export function steps(...all) {
  const { args, opts } = splitArgs('steps', all);
  const plain = {};
  if (opts && 'pages' in opts) pagesOption('steps', opts.pages, plain);
  return stepsWidget(null, args, plain);
}

function slidersWidget(where, [cells, min, max]) {
  const lo = numberOf(min, 0);
  const hi = numberOf(max, 1);
  const text = rowOf('sliders', cells, (n) => middleRow(n, lo, hi), 'sliders("0.2 0.5 0.8 0.3") or sliders(8)');
  const valueOf = (token) => {
    const n = Number(token);
    return Number.isNaN(n) ? null : n;
  };
  if (!where) {
    const sig = cellPattern(() => text, () => -1, valueOf);
    sig.stepCount = parseCells(text).length;
    return sig;
  }
  const key = seed(where.at, text, where.lit);
  register({ input: true, kind: 'sliders', at: where.at, value: text, min: lo, max: hi, opts: where.opts ?? {} });
  const sig = cellPattern(() => values.get(key) ?? text, () => litOf(key), valueOf);
  sig.widgetLive = true;
  return sig;
}

/** `sliders("0.2 0.5 0.8", min, max)` or `sliders(8)` (that many bars, halfway up) - a bar per step drawn in the code; a pattern of their values. */
export function sliders(...all) {
  return slidersWidget(null, splitArgs('sliders', all).args);
}

// A row key as a value: a number when it reads as one (`60`), otherwise the word (`bd`, `c3`).
function rowValue(key) {
  const n = Number(key);
  return key.trim() !== '' && !Number.isNaN(n) ? n : key;
}

/** How many rows a matrix() written as nothing starts with, and the note the first is named for. */
export const MATRIX_ROWS = 8;
export const MATRIX_FIRST_NOTE = 36;
export const MATRIX_STEPS = 16;

function matrixWidget(where, [rows]) {
  const initial = {};
  if (rows === undefined) {
    // Nothing written: eight empty rows, named for the notes from 36 up - the editor writes them in,
    // named for samples instead when the matrix is in an s() (see inline-widgets.mjs's adoptMatrix).
    for (let i = 0; i < MATRIX_ROWS; i++) initial[String(MATRIX_FIRST_NOTE + i)] = restRow(MATRIX_STEPS);
  } else if (isOptions(rows) && !Object.keys(rows).length) {
    warnPattern('[widgets] matrix() needs at least one row, like matrix({ bd: 8 }) - it plays nothing');
  } else if (!rows || typeof rows !== 'object' || Array.isArray(rows) || rows instanceof Sig) {
    warnPattern('[widgets] matrix() takes one row of cells per sound, like matrix({ bd: "x . . . x . . .", sd: 8 }) - it plays nothing');
  } else {
    for (const [k, v] of Object.entries(rows)) {
      const text = textOf(v);
      if (text !== null) initial[k] = text;
      else if (typeof v === 'number') {
        const n = cellCount(v);
        if (n === null) warnPattern(`[widgets] matrix(): the row ${JSON.stringify(k)} is ${v} - a count of cells is a whole number from 1, drawing ${DEFAULT_CELL_COUNT}`);
        initial[k] = restRow(n ?? DEFAULT_CELL_COUNT);
      } else {
        warnPattern(`[widgets] matrix(): the row ${JSON.stringify(k)} has to be text or a count, like "x . . x" or 8 - leaving it out`);
      }
    }
  }
  let read = () => initial;
  let litOfRow = () => -1;
  const names = Object.keys(initial);
  let padsSig = null;
  if (where) {
    const key = seed(where.at, { ...initial }, where.rows ?? {});
    register({ input: true, kind: 'matrix', at: where.at, value: { ...initial }, opts: where.opts ?? {} });
    read = () => values.get(key) ?? initial;
    litOfRow = (k) => litOf(key)?.[k] ?? -1;
    // Pads of its own, a row each, as a kit's: a hit plays its row's name now (see drumHit).
    const pk = drumPadsKey(key);
    configurePads(pk, currentDeck, { count: Math.max(1, names.length), grid: null });
    padsSig = new Sig(() => null, { stepsForCycle: (cycle) => padSteps(pk, cycle).map((st) => ({ ...st, value: rowValue(names[Number(st.value)] ?? '') })) });
  }
  const probeKey = where ? keyOf(currentDeck, where.at) : null;
  const lanes = names.map((k) => cellPattern(() => read()[k] ?? '', () => litOfRow(k), () => rowValue(k), { probeKey }));
  const stepsForCycle = (cycle) => [...lanes.flatMap((l) => l.stepsForCycle(cycle)), ...(padsSig ? padsSig.stepsForCycle(cycle) : [])]
    .sort((a, b) => a.start - b.start);
  const sample = (t, cps, pos) => {
    for (const l of lanes) {
      const v = l.sample(t, cps, pos);
      if (v != null) return v;
    }
    return null;
  };
  const sig = new Sig(sample, { stepsForCycle });
  sig.sameEveryCycle = true;
  if (where) sig.widgetLive = true;
  return sig;
}

// kit(): eight sounds and their groove (see kit.mjs), a row a sound, played by the Kit instrument -
// each row's hits the note of its place (36 the first), so the Kit strikes that row's sound. A row
// is named for its sound, and the names are what the Kit's Sounds list is made of. With no rows the
// kit is thrown - its sounds and a groove for them - and the editor writes them into the call. Its
// chips are pads of its own (see pads.mjs): a click plays that sound now. `{ spread, drift }` are
// the Kit's own controls: every hit a little different, and every sound wandering as it plays.
// A kit()'s and a matrix()'s own pads, a pad a row: a chip's click or a controller's drum pad plays
// that row now (see pads.mjs).
const drumPadsKey = (key) => `${key}|pads`;

/**
 * Row `row` of the kit() or matrix() at `at` on `deck` hit at velocity `vel` (0..1): played now, through
 * its track's whole chain. False when it has no such row.
 */
export function drumHit(deck, at, row, vel = 1) {
  return padHit(drumPadsKey(keyOf(deck === 'b' ? 'b' : 'a', Number(at))), row, vel);
}

// A kit option's value at a cycle's start: a number as it is, a pattern (or a mini-notation string)
// read there; `fallback` when it says nothing.
function kitOptionAt(opt, fallback) {
  if (opt === undefined || opt === null) return () => fallback;
  if (typeof opt === 'number') return () => opt;
  const sig = opt instanceof Sig ? opt : toSignal(String(opt));
  return (cycle) => {
    const st = sig.stepsForCycle?.(cycle)?.find((x) => x.value != null && x.start <= 0);
    const v = st ? st.value : sig.sample(0, 1, cycle);
    return Number.isFinite(Number(v)) ? Number(v) : fallback;
  };
}
const KIT_SPREAD = 0.2;
const KIT_DRIFT = 0.2;

function kitWidget(where, [rows]) {
  let initial = {};
  const overrides = {}; // row name -> the settings written beside it: a number, or a reader by the cycle
  if (rows === undefined || (isOptions(rows) && !Object.keys(rows).length)) {
    const thrown = newKitSeed();
    const names = throwKitSounds(thrown);
    const groove = throwKitGroove(thrown, KIT_STEPS);
    names.forEach((n, i) => { initial[n] = groove[i]; });
  } else if (!isOptions(rows)) {
    warnPattern('[widgets] kit() takes one row of cells per sound, like kit({ rim: "x . . x", boom: 16 }) - or nothing, to throw one');
  } else {
    for (let [k, v] of Object.entries(rows)) {
      if (Object.keys(initial).length >= KIT_SOUNDS) {
        warnPattern(`[widgets] kit() plays ${KIT_SOUNDS} sounds - the row ${JSON.stringify(k)} and after are left out`);
        break;
      }
      // `[cells, { settings }]`: the row's own settings for its sound, beside its cells.
      if (Array.isArray(v)) {
        // A number as it is; a pattern or a recorded take read at each cycle's start, as the kit's
        // own pitch and decay are (kitOptionAt).
        const set = v[1] && typeof v[1] === 'object' && !(v[1] instanceof Sig) ? v[1] : {};
        overrides[k] = Object.fromEntries(Object.entries(set)
          .filter(([, x]) => x instanceof Sig || typeof x === 'string' || Number.isFinite(Number(x)))
          .map(([f, x]) => [f, x instanceof Sig || typeof x === 'string' ? kitOptionAt(x, NaN) : Number(x)]));
        v = v[0];
      }
      if (!parseKitSound(k)) warnPattern(`[widgets] kit(): ${JSON.stringify(k)} is no sound - it plays the Drum as it starts. A sound is a type, like rim or boom, and a seed: rim_2c9`);
      const text = textOf(v);
      if (text !== null) initial[k] = text;
      else if (typeof v === 'number') initial[k] = restRow(cellCount(v) ?? DEFAULT_CELL_COUNT);
      else warnPattern(`[widgets] kit(): the row ${JSON.stringify(k)} has to be text or a count, like "x . . x" or 16 - leaving it out`);
    }
  }
  const opts = where?.opts ?? {};
  let read = () => initial;
  let litOfRow = () => -1;
  let padsSig = null;
  if (where) {
    const key = seed(where.at, { ...initial }, where.rows ?? {});
    register({ input: true, kind: 'kit', at: where.at, value: { ...initial }, opts });
    read = () => values.get(key) ?? initial;
    litOfRow = (k) => litOf(key)?.[k] ?? -1;
    const pk = drumPadsKey(key);
    configurePads(pk, currentDeck, { count: KIT_SOUNDS, grid: null });
    padsSig = new Sig(() => null, { stepsForCycle: (cycle) => padSteps(pk, cycle).map((st) => ({ ...st, value: kitNoteOf(Number(st.value)) })) });
  }
  const names = Object.keys(initial);
  const probeKey = where ? keyOf(currentDeck, where.at) : null;
  // One loop for the whole kit: the first row's marks, as steps of every row (see cellLoop).
  let loopText = null;
  let loopNow = null;
  const kitLoop = () => {
    const t = read()[names[0]] ?? '';
    if (t !== loopText) {
      loopText = t;
      const l = cellLoop(t);
      loopNow = l.marked ? l : null;
    }
    return loopNow;
  };
  const lanes = names.map((k, i) => cellPattern(() => read()[k] ?? '', () => litOfRow(k), () => kitNoteOf(i), { probeKey, loop: kitLoop }));
  const stepsForCycle = (cycle) => [...lanes.flatMap((l) => l.stepsForCycle(cycle)), ...(padsSig ? padsSig.stepsForCycle(cycle) : [])]
    .sort((a, b) => a.start - b.start);
  const sample = (t, cps, pos) => {
    for (const l of lanes) {
      const v = l.sample(t, cps, pos);
      if (v != null) return v;
    }
    return null;
  };
  const sig = new Sig(sample, { stepsForCycle });
  Object.defineProperty(sig, 'sameEveryCycle', { get: () => !padsSig && lanes.every((l) => l.sameEveryCycle) });
  if (where) sig.widgetLive = true;
  // The eight sounds, as the Kit reads them: one cycle of their values, one step each - the kit's
  // pitch and decay read at the cycle's start, so a pattern on either moves the sounds cycle by cycle.
  const pitchAt = kitOptionAt(opts.pitch, 0);
  const decayAt = kitOptionAt(opts.decay, 1);
  const rowSettings = (cycle) => names.map((n) => {
    if (!overrides[n]) return null;
    const out = {};
    for (const [f, x] of Object.entries(overrides[n])) {
      const v = typeof x === 'function' ? x(cycle) : x;
      if (Number.isFinite(v)) out[f] = v;
    }
    return out;
  });
  const soundsSig = new Sig(() => null, {
    stepsForCycle: (cycle) => {
      const list = kitSoundsList(names, { overrides: rowSettings(cycle), pitch: pitchAt(cycle), decay: decayAt(cycle) });
      return list.map((v, i) => ({ start: i / list.length, end: (i + 1) / list.length, value: v }));
    },
  });
  const rowsMove = Object.values(overrides).some((o) => Object.values(o).some((x) => typeof x === 'function'));
  soundsSig.sameEveryCycle = !rowsMove && !(opts.pitch instanceof Sig || typeof opts.pitch === 'string' || opts.decay instanceof Sig || typeof opts.decay === 'string');
  const knob = (v, d) => (v === undefined ? d : v);
  return sig.synth('Kit')
    .param('Sounds', soundsSig)
    .param('Spread', knob(opts.spread, KIT_SPREAD))
    .param('Drift', knob(opts.drift, KIT_DRIFT));
}

/** `kit()` or `kit({ rim_2c9: "x . . x", boom: 16 })` - eight small drum sounds and a groove drawn in the code, played by the Kit. */
export function kit(...all) {
  return kitWidget(null, splitArgs('kit', all).args);
}

/** `matrix({ bd: "x...", sd: 8 })` - a grid of cells drawn in the code, a row per name (text, or a count of rests); a pattern of the rows' names. */
export function matrix(rows) {
  return matrixWidget(null, [rows]);
}

/** How many steps a shiftreg() reads as one value: the width of its register (see Sig#bits). */
export const SHIFTREG_BITS = 8;

// A row of cells read as a looping shift register: its pattern is the row through .bits(), a
// value for every step. Written as a count, the row is thrown at random - half its cells hits -
// and the editor writes what was thrown into the call, so the code says what plays. The second
// argument is how much it changes each pass, as steps()'s `mutate` option.
function shiftregWidget(where, [cells, mutate]) {
  const text = rowOf('shiftreg', cells, (n) => randomRow(restRow(n)), 'shiftreg("x . x x . . x .") or shiftreg(16)');
  if (!where) return cellPattern(() => text, () => -1, tokenValue, { rests: true }).bits(SHIFTREG_BITS);
  const opts = { ...(where.opts ?? {}) };
  if (mutate !== undefined) {
    delete opts[`${MUTATE_OPTION}From`];
    delete opts[`${MUTATE_OPTION}Live`];
    rowOption('shiftreg', MUTATE_OPTION, mutate, opts, where.at);
  }
  const key = seed(where.at, text, where.lit);
  register({ input: true, kind: 'shiftreg', at: where.at, value: text, opts });
  // One register per call, kept across evaluations so a pattern still playing hears the rows
  // the editor sends; an evaluation starts it over from what the code says.
  let reg = registers.get(key);
  if (!reg) registers.set(key, (reg = { deck: currentDeck, versions: [] }));
  reg.versions = [{ text, bits: rowBits(text), from: -Infinity }];
  const sig = registerPattern(reg, () => values.get(key) ?? text, () => litOf(key));
  sig.widgetLive = true;
  return sig;
}

// A row's cells as the register's bits: 1 for a hit, 0 for a rest.
function rowBits(text) {
  return parseCells(text ?? '').map((c) => (c.on && tokenValue(c.token) !== 0 ? 1 : 0));
}

// How many rows a register keeps: enough for any lookahead and any edit made in the meantime.
const KEEP_ROWS = 32;

// The row of a register has changed (a click, a pass of mutation, a take written in): kept as the
// next text, to take over where the first scheduler read after it puts it (see registerPattern).
// While its deck is stopped there is nowhere to put it, and it takes over at once.
function noteRegisterText(reg, text) {
  const newest = reg.versions[reg.versions.length - 1];
  if (newest && newest.text === text) return;
  const on = pressPosition(reg.deck);
  if (on === null) {
    reg.versions = [{ text, bits: rowBits(text), from: -Infinity }];
    return;
  }
  reg.versions.push({ text, bits: rowBits(text), from: null, on });
  while (reg.versions.length > KEEP_ROWS) {
    reg.versions.shift();
    reg.versions[0].from = -Infinity;
  }
}

// A shiftreg()'s pattern: a value every cell, from 0 to 1 - the cell it is on and the
// SHIFTREG_BITS - 1 cells before it read as a binary number, as Sig#bits reads a row - except that
// a changed row does not land all at once. Each cell takes its new bit when the register reaches
// it: the first scheduler read after the change places it at the first position that read has
// not sent (as a live button's press is placed), and from there each cell is its new self from
// its own step on, so a change enters at the top of the register and shifts down one step at a
// time. Reads before any scheduler has placed a change hear the row as it was.
function registerPattern(reg, readText, litAt) {
  const placed = () => {
    const win = schedulingWindow();
    if (!win || win.deck !== reg.deck) return;
    for (const v of reg.versions) {
      if (v.from === null) v.from = win.posAt(Math.max(v.on, win.from));
    }
  };
  const versionAt = (pos) => {
    let found = reg.versions[0];
    for (const v of reg.versions) if (v.from !== null && v.from <= pos + 1e-9) found = v;
    return found;
  };
  // The bit cell `i` holds in pass `pass` of the loop, and how many cells that pass has.
  const cellsIn = (pass) => versionAt(pass).bits.length;
  const bitAt = (pass, i) => {
    const n = cellsIn(pass);
    if (!n) return 0;
    return versionAt(pass + i / n).bits[i] ?? 0;
  };
  const top = 2 ** SHIFTREG_BITS - 1;
  const stepsForCycle = (cycle) => {
    placed();
    const n = cellsIn(cycle);
    if (!n) return [];
    const text = readText() ?? '';
    const cells = parseCells(text);
    const lit = litAt();
    const out = [];
    for (let j = 0; j < n; j++) {
      let word = 0;
      for (let k = 0; k < SHIFTREG_BITS; k++) {
        const idx = j - k;
        const pass = cycle + Math.floor(idx / n);
        const i = ((idx % n) + n) % n;
        const pn = cellsIn(pass);
        word = word * 2 + (pn ? bitAt(pass, i % pn) : 0);
      }
      const step = { start: j / n, end: (j + 1) / n, value: word / top };
      if (lit >= 0 && cells[j]) step.locs = [[lit + cells[j].from, lit + cells[j].to]];
      out.push(step);
    }
    return out;
  };
  const sample = (t, cps, pos) => {
    const p = pos ?? t * cps;
    const cycle = Math.floor(p);
    const phase = p - cycle;
    const hit = stepsForCycle(cycle).find((s) => phase >= s.start && phase < s.end);
    return hit ? hit.value : null;
  };
  const stepCount = new Sig(() => parseCells(readText() ?? '').length);
  return new Sig(sample, { stepsForCycle, stepCount });
}

/** `shiftreg("x . x x . . x .", mutate)` or `shiftreg(16, mutate)` - a row of cells drawn in the code, read as a looping shift register: a value from 0 to 1 every step. */
export function shiftreg(...all) {
  return shiftregWidget(null, splitArgs('shiftreg', all).args);
}

// A line of steps (see acid.mjs): each a value from 0 to 1, with an octave, an accent and a gate -
// played as notes, each value a degree of the song's scale (see signal.mjs's acidLine), and read
// as the values themselves by .range() and by a control. Its `{ root, span }` are seq()'s (see seqOption): where height 0 plays and how many steps of the scale height 1 reaches above it; left out, the scale's own root and two octaves. The rest rides on each
// note as its note controls: the accent as vel, the gate as clip, a slide as slide and the octave
// as octave, which a transform of the values leaves alone. Written as a count (or nothing), the row
// is thrown and the editor writes it into the call. Its other options are mutate, sliders()'s, and the
// knobs the line is thrown by - `density`, `gravity` and `notes` (see acid.mjs's ACID_KNOBS): the editor
// throws the line again from its seed when one changes; the row's text is what plays.
function acidWidget(where, [cells], plainOpts = {}) {
  const opts = where ? where.opts ?? {} : plainOpts;
  const driven = opts[SEQ_DRIVEN] ?? {};
  const pick = { root: driven.root ?? opts.root ?? null, span: driven.span ?? opts.span ?? null, home: true };
  // The seed a row written as a count is thrown from goes to the editor, so its knobs move that row.
  const thrownSeed = newAcidSeed();
  const text = cells === undefined ? throwAcidRow(ACID_DEFAULT_STEPS, {}, thrownSeed) : rowOf('acid', cells, (n) => throwAcidRow(n, {}, thrownSeed), 'acid("0 0! . 0.25 0~ 0.5") or acid(16)');
  let read = () => text;
  let litAt = () => -1;
  let probed = () => false; // whether a controller or the editor's ruler follows this row now (see row-probe.mjs)
  if (where) {
    const key = seed(where.at, text, where.lit);
    probed = () => rowProbed(key);
    acidKeys.add(key);
    seqHands.delete(key); // the code says what the hand wrote now
    register({ input: true, kind: 'acid', at: where.at, value: text, seed: thrownSeed, opts: where.opts ?? {} });
    read = () => values.get(key) ?? text;
    litAt = () => litOf(key);
    // Read at each note, so a root or span under the hand is heard as it moves.
    for (const k of ['root', 'span']) {
      const said = pick[k];
      pick[k] = () => seqHands.get(key)?.[k] ?? said;
    }
  }
  let lastText = null;
  let lastBase = null;
  // A step is a cycle over the whole row's count of steps, loop marks or not; the steps between the
  // marks play over and over, counted from cycle 0, so a loop shorter than the row comes round
  // inside the cycle and drifts across it.
  let shape = { total: 1, span: 1, notes: [] };
  const current = () => {
    const t = read();
    const base = litAt();
    // Followed by a ruler: every step of the loop is a one-step hit carrying its own span - a rest, a
    // held step too - so the track's reading says where the row is at each step. Not cached, and
    // read by no one else (see probeSafe).
    if (probed()) {
      const row = parseAcidRow(t);
      const { from, to } = acidLoop(t);
      const notes = row.slice(from, to).map((st, i) => {
        const step = { value: st.kind === 'on' ? st.value : 0 };
        if (base >= 0) step.loc = [base + st.from, base + st.to];
        return { index: i, length: 1, step };
      });
      return { total: row.length || 1, span: to - from || 1, notes };
    }
    if (t !== lastText || base !== lastBase) {
      lastText = t;
      lastBase = base;
      const row = parseAcidRow(t);
      const { from, to } = acidLoop(t);
      const notes = acidNotes(row.slice(from, to)).map((nt) => {
        const step = { value: nt.value };
        if (nt.slide) step.slide = 1; // see Sig#slide
        // Every note says how hard it is played and how long it sounds for.
        step.vel = nt.accent ? ACID_ACCENT_VEL : ACID_PLAIN_VEL;
        step.clip = nt.gate;
        if (nt.octave) step.octave = nt.octave; // see Sig#octave
        if (base >= 0) step.loc = [base + row[nt.index + from].from, base + row[nt.index + from].to];
        return { index: nt.index, length: nt.length, step };
      });
      shape = { total: row.length || 1, span: to - from || 1, notes };
    }
    return shape;
  };
  return loopedLine(where, current, (sig) => seqLine(sig, acidSongScale(), pick));
}

// A row of steps that loops (acid(), seq()), as the notes it plays: `current()` is `{ total, span,
// notes }` - the whole row's count of steps, the loop's, and each note's `{ index, length, step }`,
// its place in the loop and its length in steps, and the step it plays. A step is a cycle over the
// whole row's count; the loop's steps play over and over, counted from cycle 0, so a loop shorter
// than the row comes round inside the cycle and drifts across it. Played as notes, each height a
// degree of the song's scale (`line`: acidLine's picking, or seq()'s); .range() and a control still
// read the heights.
// `extra(cycle)`: steps played over the loop's, a seq()'s overdub hits (see seqHit).
function loopedLine(where, current, line = (sig) => acidLine(sig, acidSongScale()), extra = null) {
  const stepsForCycle = (cycle = 0) => {
    const c = Math.floor(cycle);
    // `per`: the steps of a cycle - the whole row's, or a page's for a seq() on pages (see seq.mjs's seqTimeline)
    const { total: whole, per, span, notes } = current(c);
    const total = per ?? whole;
    const g0 = c * total;
    const g1 = g0 + total;
    const out = [];
    for (const nt of notes) {
      // Every pass of the loop whose note sounds inside this cycle; one begun in the cycle before
      // carries in as a tail.
      const first = Math.floor((g0 - nt.length - nt.index) / span);
      const last = Math.floor((g1 - 1 - nt.index) / span);
      for (let k = first; k <= last; k++) {
        const s = k * span + nt.index;
        const e = s + nt.length;
        if (e <= g0 || s >= g1) continue;
        out.push(s >= g0
          ? { ...nt.step, start: (s - g0) / total, end: (e - g0) / total }
          : { ...nt.step, start: 0, end: (e - g0) / total, cont: true });
      }
    }
    if (extra) out.push(...extra(cycle));
    return out.sort((a, b) => a.start - b.start);
  };
  const sample = (t, cps, pos) => {
    const p = pos ?? t * cps;
    const phase = p - Math.floor(p);
    const hit = stepsForCycle(Math.floor(p)).find((st) => phase >= st.start && phase < st.end);
    return hit ? hit.value : null;
  };
  // Its count of steps is the whole row's, loop marks or not (see Sig#pace) - a page's, on pages.
  const rowLength = () => current().per ?? current().total;
  const stepCount = where ? new Sig(rowLength) : rowLength();
  const sig = new Sig(sample, { stepsForCycle, stepCount });
  // The same every cycle when the loop goes into the row a whole number of times.
  // A line whose shape a pattern moves (seq()'s pulses and rotate) is not.
  Object.defineProperty(sig, 'sameEveryCycle', { get: () => { const { total, per, span, varies } = current(0); return !varies && (per ?? total) % span === 0; } });
  if (where) sig.widgetLive = true;
  return line(sig);
}

// A fixed row of steps (see seq.mjs): each off, or a hit with a height and a length in steps, held
// or struck again on every step of it - played as notes, each height a step of the song's scale (or
// the one a .scale() after it says) from `{ root }` to `{ span }` steps above it (see signal.mjs's
// seqLine). Written as a count (or nothing), the row is that many steps off. It plays one note at a
// time: each hit takes up its length and pushes the steps after it later; `{ mono: false }` plays
// the row on its grid instead, a long hit ringing on under the hits after it.
function seqWidget(where, [cells], plainOpts = {}) {
  const opts = where ? where.opts ?? {} : plainOpts;
  const driven = opts[SEQ_DRIVEN] ?? {};
  const pick = { root: driven.root ?? opts.root ?? null, span: driven.span ?? opts.span ?? null };
  const text = cells === undefined ? seqRestRow(SEQ_DEFAULT_STEPS) : rowOf('seq', cells, seqRestRow, 'seq("0 . 0.4:3 . 0.7*2") or seq(16)');
  const pages = opts.pages ?? 1;
  pagesUneven('seq', parseSeqRow(text).length, pages);
  if (where) rowPagesAt.set(keyOf(currentDeck, where.at), pages);
  let read = () => text;
  let litAt = () => -1;
  // A head slider the hand is on (see setSeqHand): its value, or undefined.
  let hand = () => undefined;
  let probed = () => false; // whether a controller or the editor's ruler follows this row now (see row-probe.mjs)
  let overdubbed = null;
  if (where) {
    const key = seed(where.at, text, where.lit);
    probed = () => rowProbed(key);
    seqKeys.add(key);
    seqHands.delete(key); // the code says what the hand wrote now
    register({ input: true, kind: 'seq', at: where.at, value: text, opts: where.opts ?? {} });
    read = () => values.get(key) ?? text;
    litAt = () => litOf(key);
    hand = (k) => seqHands.get(key)?.[k];
    // Its own pads, a MIDI note each: overdub's keyboard plays that note through the line now (see seqHit).
    const pk = drumPadsKey(key);
    configurePads(pk, currentDeck, { count: 128, grid: null });
    overdubbed = (cycle) => padSteps(pk, cycle).map((st) => ({ ...st, value: 0, liveNote: Number(st.value) }));
    // Read at each note, so a root or span under the hand is heard as it moves.
    for (const k of ['root', 'span']) {
      const said = pick[k];
      pick[k] = () => hand(k) ?? said;
    }
  }
  // `{ pulses }` and `{ rotate }` as they stand at cycle `c`: the hand's, a number, or a pattern or
  // signal read where the cycle begins (see seq.mjs's seqLoopSteps).
  const liveAt = (key, c) => {
    const held = hand(key);
    if (held !== undefined) return held;
    const sig = driven[key];
    if (!sig) return opts[key] ?? null;
    const v = Number(readEvent(sig, c).value);
    return Number.isFinite(v) ? Math.round(v) : null;
  };
  const varies = !!(driven.pulses || driven.rotate);
  if (where) seqLives.set(keyOf(currentDeck, where.at), (c) => ({ pulses: liveAt('pulses', c), rotate: liveAt('rotate', c) ?? 0 }));
  const shapes = new Map(); // `${text}|${base}|${pulses}|${rotate}` -> the line's shape then
  const current = (c = 0) => {
    const t = read();
    const base = litAt();
    const live = { pulses: liveAt('pulses', c), rotate: liveAt('rotate', c) ?? 0, pages };
    // Followed by a ruler: every step of the pass is a hit - a rest a one-step one - carrying the span
    // of the token it is drawn on, so the track's reading says where the row is at each step. A
    // hit keeps its length when the row plays pushed, and is one step on the grid (poly) so the steps
    // under a long one are heard too. Not cached (see probeSafe).
    if (probed()) {
      const row = parseSeqRow(t);
      const { total, per, from, span, probe } = seqTimeline(t, opts.mono !== false, live);
      const notes = probe.map((nt) => {
        const step = { value: nt.value };
        if (base >= 0) step.loc = [base + row[nt.at + from].from, base + row[nt.at + from].to];
        return { index: nt.index, length: nt.length, step };
      });
      return { total, per, span, notes, varies };
    }
    const id = `${t}|${base}|${live.pulses}|${live.rotate}`;
    let shape = shapes.get(id);
    if (!shape) {
      if (shapes.size > 64) shapes.clear();
      const row = parseSeqRow(t);
      // A pass as the row plays it - each hit pushing the steps after it later unless it is poly (see
      // seqTimeline). Every note carries the span of the token of the step it is drawn on, a
      // struck-again one too.
      const { total, per, from, span, notes: played } = seqTimeline(t, opts.mono !== false, live);
      // A stack is a note for each of its heights, all on the one step.
      const notes = played.flatMap((nt) => (nt.values ?? [nt.value]).map((value) => {
        const step = { value };
        if (base >= 0) step.loc = [base + row[nt.at + from].from, base + row[nt.at + from].to];
        return { index: nt.index, length: nt.length, step };
      }));
      shape = { total, per, span, notes, varies };
      shapes.set(id, shape);
    }
    return shape;
  };
  return loopedLine(where, current, (sig) => seqLine(sig, acidSongScale(), pick), overdubbed);
}

/**
 * MIDI note `note` played now through the seq() at `at` on `deck`, at velocity `vel` (0..1), as the
 * line's own notes are - whatever the line's reach: overdub's keyboard.
 */
export function seqHit(deck, at, note, vel = 1) {
  const n = Math.round(Number(note));
  if (!(n >= 0 && n <= 127)) return false;
  return padHit(drumPadsKey(keyOf(deck === 'b' ? 'b' : 'a', Number(at))), n, vel);
}

/**
 * `seq("0 . 0.4:3 . 0.7*2")` or `seq(16)` - a step sequencer drawn in the code: each step off, or a
 * note held or struck again over a length of steps, in the song's scale. Called with patterns,
 * `seq(a, b)` is the join that splits each cycle between them (see signal.mjs's seq).
 */
export function seq(...all) {
  // The same reading as the editor's (see widget-calls' isSeqWidgetCall): nothing, a count, or one
  // row of steps, with options or not.
  // An options value left undefined (`seq(16, opts)` with no opts) is no argument at all.
  while (all.length > 1 && all[all.length - 1] === undefined) all.pop();
  const { args, opts } = splitArgs('seq', all);
  const widget = args.length === 0 || (args.length === 1 && (typeof args[0] === 'number' || typeof args[0] === 'string'));
  if (!widget) return joinSeq(...all);
  const plain = {};
  for (const [k, v] of Object.entries(opts ?? {})) if (['root', 'span', 'pulses', 'rotate', 'mono', 'octaves'].includes(k)) seqOption(k, v, plain);
    else if (k === 'pages') pagesOption('seq', v, plain);
  return seqWidget(null, args, plain);
}

/** `acid("0 0! . 0.25 0~ 0.5'")` or `acid()` - an acid line drawn in the code: notes in the song's scale, with accents, long gates, slides and octaves. `acid(row, { root: "e2", span: 10 })` moves where its heights start and how far they reach, as seq()'s do. */
export function acid(...all) {
  const { args, opts } = splitArgs('acid', all);
  const plain = {};
  for (const [k, v] of Object.entries(opts ?? {})) if (k === 'root' || k === 'span') seqOption(k, v, plain, null, 'acid');
    else if (ACID_KNOB_BY_KEY[k]) rowOption('acid', k, v, plain);
  return acidWidget(null, args, plain);
}

// ---------------------------------------------------------------------------------------------
// switcher()
// ---------------------------------------------------------------------------------------------

const NUMERIC_TEXT = /^\s*[-+]?(?:\d+\.?\d*|\.\d+)\s*$/;

// What a switcher's `on` says: `{ fixed }`, a number, or `{ sig }`, a pattern or a signal that
// picks as it plays. Not written is the first pattern.
function switcherOn(raw) {
  if (raw === undefined || raw === null) return { fixed: 1 };
  if (typeof raw === 'number') return { fixed: raw };
  if (typeof raw === 'string') {
    if (NUMERIC_TEXT.test(raw)) return { fixed: Number(raw) };
    try {
      return { sig: mini(raw) }; // a pattern written in an options object stays a plain string
    } catch (err) {
      warnPattern(`[widgets] switcher({ on }) could not read ${JSON.stringify(raw)} - playing the first pattern`, err);
      return { fixed: 1 };
    }
  }
  if (raw instanceof Sig) return typeof raw.constVal === 'number' ? { fixed: raw.constVal } : { sig: raw };
  warnPattern(`[widgets] switcher({ on }) is which pattern plays, from 1: a number, a pattern or a signal - got ${JSON.stringify(raw)}, playing the first`);
  return { fixed: 1 };
}

// The patterns a switcher plays by turns, as cat() plays its options: rows of hits (steps()) stay
// rows when every pattern is one; when only some are, those play their default note already, so a
// later .s() or .synth() - which reads the whole switcher one way - doesn't turn the hits into
// MIDI note 1.
function switcherParts(sigs) {
  if (!sigs.some((sg) => sg.hitRow) || sigs.every((sg) => sg.hitRow)) return sigs;
  return sigs.map((sg) => (sg.hitRow ? sg._hitsAsNotes() : sg));
}

// What a switcher playing its patterns by turns keeps of their metadata: what they all share - the
// kind of pitch, being rows of hits, the count of steps (a signal of the playing pattern's count
// when they differ) - and the first chain one carries, said, as cat() does.
function carrySwitcherMeta(joined, sigs, pick) {
  const kinds = new Set(sigs.map((sg) => sg.pitchKind));
  if (kinds.size === 1) joined.pitchKind = [...kinds][0];
  if (sigs.every((sg) => sg.hitRow)) joined.hitRow = true;
  const counts = sigs.map((sg) => sg.stepCount);
  if (!counts.some((c) => c == null)) {
    if (counts.every((c) => typeof c === 'number' && c === counts[0])) joined.stepCount = counts[0];
    else {
      joined.stepCount = new Sig((t, cps, pos) => {
        const b = pick(pos ?? t * cps);
        const c = b == null ? null : counts[b - 1];
        return c == null || typeof c === 'number' ? c : Number(c.sample(t, cps, pos));
      });
    }
  }
  const chained = sigs.find((sg) => sg.instrument || sg.fxChain.length);
  if (chained) {
    warnPattern('[widgets] switcher() patterns carrying their own synth()/fx() aren\'t switched by a patterned { on } yet - every one plays through the first one\'s chain. Put the chain after switcher(...) instead.');
    joined.instrument = chained.instrument;
    joined.fxChain = chained.fxChain;
    joined.fxRoute = chained.fxRoute;
    joined.slotStates = chained.slotStates;
    joined.presetPatterns = chained.presetPatterns;
    joined.slotLabels = chained.slotLabels;
  }
  return joined;
}

// A switcher whose `on` is a pattern or a signal: the pattern it names plays. A pattern of numbers
// (`"<1 2>"`) picks by its own steps, as cat() switches at the cycle line; a signal (a knob, an
// lfo) is read at each onset, so the next hit after it moves plays from the pattern it names now.
function switchedBy(onSig, sigs) {
  const n = sigs.length;
  const parts = switcherParts(sigs);
  const pick = (pos) => switcherBranch(onSig.sample(pos, 1, pos), n);
  let joined;
  if (onSig.stepsForCycle) {
    joined = selectorJoin(
      (cycle) => onSig.stepsForCycle(cycle).map((s) => ({ ...s, value: switcherBranch(s.value, n) })),
      (b) => parts[b - 1] ?? null,
    );
  } else {
    const sample = (t, cps, pos) => {
      const p = pos ?? t * cps;
      const b = pick(p);
      return b == null ? null : parts[b - 1].sample(t, cps, p);
    };
    const grid = parts.every((sg) => sg.stepsForCycle);
    const stepsForCycle = (cycle) => parts
      .flatMap((sg, i) => sg.stepsForCycle(cycle).filter((s) => s.value != null && pick(cycle + s.start) === i + 1))
      .sort((a, b) => a.start - b.start);
    joined = new Sig(sample, grid ? { stepsForCycle } : {});
  }
  return { sig: carrySwitcherMeta(joined, parts, pick), pick };
}

function switcherWidget(where, branches, opts) {
  if (!branches.length) throw new Error('[widgets] switcher() needs at least one pattern to choose from, like switcher("bd*4", "bd*8")');
  const sigs = branches.map(toSignal);
  const n = sigs.length;
  const on = switcherOn(isOptions(opts) ? opts.on : undefined);
  let sig;
  let pick = null;
  let playing;
  if (on.sig) {
    ({ sig, pick } = switchedBy(on.sig, sigs));
    playing = pick(0) ?? 1;
  } else {
    const asked = Math.round(Number(on.fixed));
    playing = switcherBranch(Number.isFinite(asked) ? asked : 1, n);
    if (!Number.isFinite(asked) || asked !== playing) {
      warnPattern(`[widgets] switcher({ on: ${on.fixed} }) is which of its ${n} pattern${n === 1 ? '' : 's'} plays, 1 to ${n} - playing ${playing}`);
    }
    // The pattern itself, everything it carries with it: a steps() row is still a row of hits.
    sig = sigs[playing - 1];
  }
  if (!where) return sig;
  const key = seed(where.at, playing);
  const entry = { input: true, kind: 'switcher', at: where.at, value: playing, count: n, opts: { ...(where.opts ?? {}) } };
  if (pick) {
    entry.opts.onLive = true;
    switcherReads.set(key, pick);
    // Asked for by the editor, which lights the pattern playing now (see widgetOption).
    optionSigs.set(key, { ...optionSigs.get(key), on: new Sig((t, cps, pos) => pick(pos ?? t * cps)), block: clipsOwnerNow().label });
  } else switcherReads.delete(key);
  register(entry);
  return sig;
}

/**
 * The pattern the switcher() at `at` on `deck` plays at cycle `pos`, from 1 - what its `on` says,
 * or for one written as a pattern or a signal, what that reads there (its first when `pos` is not
 * known). Null when there is no such switcher.
 */
export function switcherPlaying(deck, at, pos = null) {
  const key = keyOf(deck === 'b' ? 'b' : 'a', Number(at));
  const read = switcherReads.get(key);
  if (read && pos != null && Number.isFinite(Number(pos))) {
    try {
      const b = read(Number(pos));
      if (b != null) return b;
    } catch {
      // read as written below
    }
  }
  const v = values.get(key);
  return Number.isFinite(v) ? v : null;
}

/** `switcher(a, b, c, { on: 2 })` - several patterns written in the code, of which the one `on` names (from 1) plays; click one to play it. */
export function switcher(...all) {
  const { args, opts } = splitArgs('switcher', all);
  return switcherWidget(null, args, opts);
}

// ---------------------------------------------------------------------------------------------
// Display widgets
// ---------------------------------------------------------------------------------------------

// The options each display reads, and their ranges. Anything else is said once and ignored - an
// option misspelled is a display drawn its default way, which is no reason to stop the music.
const sizeRange = (kind) => [DISPLAY_SIZES[kind].min, DISPLAY_SIZES[kind].max];
const widthRange = [WIDGET_BOXES.scope.width.min, WIDGET_BOXES.scope.width.max];
const DISPLAY_OPTS = {
  scope: { width: widthRange, height: sizeRange('scope'), scale: [0.1, 16], window: [2, 40] },
  spectrum: { width: widthRange, height: sizeRange('spectrum'), min: [-140, 0], max: [-100, 24] },
  waveform: { width: widthRange, height: sizeRange('waveform'), cycles: [1, 16] },
  imager: { size: sizeRange('imager') },
  meter: { width: [WIDGET_BOXES.meter.width.min, WIDGET_BOXES.meter.width.max], height: [WIDGET_BOXES.meter.height.min, WIDGET_BOXES.meter.height.max] },
  punchcard: { width: widthRange, height: sizeRange('punchcard'), cycles: [1, 16] },
  plot: { width: widthRange, height: sizeRange('plot'), cycles: [1, 16], min: [-1e9, 1e9], max: [-1e9, 1e9] },
  chroma: { size: sizeRange('chroma') },
};

function displayOpts(kind, opts) {
  const out = {};
  if (opts === undefined || opts === null) return out;
  if (typeof opts !== 'object' || Array.isArray(opts) || opts instanceof Sig) {
    warnPattern(`[widgets] .${kind}() takes an options object, like .${kind}({ height: 80 }) - drawing it the default way`);
    return out;
  }
  const known = DISPLAY_OPTS[kind] ?? {};
  for (const [k, raw] of Object.entries(opts)) {
    const range = known[k];
    if (!range) {
      warnPattern(`[widgets] .${kind}() has no option ${JSON.stringify(k)}${Object.keys(known).length ? ` (it has ${Object.keys(known).join(', ')})` : ''}`);
      continue;
    }
    const v = numberOf(raw, NaN);
    if (!Number.isFinite(v)) {
      warnPattern(`[widgets] .${kind}({ ${k} }) takes a number`);
      continue;
    }
    out[k] = Math.min(range[1], Math.max(range[0], v));
  }
  return out;
}

function displayOf(sig, at, kind, opts) {
  if (!DISPLAY_WIDGETS.includes(kind)) throw new Error(`[widgets] no display called ${kind}`);
  const o = displayOpts(kind, opts);
  if (typeof at === 'number' && Number.isFinite(at)) {
    register({ input: false, kind, at, opts: o, sig, audio: AUDIO_DISPLAYS.includes(kind) });
  }
  return sig;
}

/**
 * The displays that can stand on their own line - `punchcard()`, `spectrum()` - and are drawn
 * behind the code, filling the editor: the master output for the displays of sound, every track
 * for punchcard and chroma.
 */
export const BACKGROUND_DISPLAYS = Object.freeze(['punchcard', 'spectrum', 'scope', 'waveform', 'meter', 'imager', 'chroma']);

/**
 * The transpiled form of a display: `x._display(AT, 'scope', opts)` on a pattern, drawn under its
 * line, and the bare builder `_display(AT, 'scope', opts)` on a line of its own, drawn behind the
 * code (see BACKGROUND_DISPLAYS). Users write `.scope()` and `scope()`.
 */
export function _display(at, kind, opts) {
  if (!BACKGROUND_DISPLAYS.includes(kind)) {
    warnPattern(`[widgets] ${kind}() draws a pattern - call it on one, like note("c3 e3").${kind}()`);
    return undefined;
  }
  if (!DISPLAY_WIDGETS.includes(kind)) throw new Error(`[widgets] no display called ${kind}`);
  const o = displayOpts(kind, opts);
  if (typeof at === 'number' && Number.isFinite(at)) {
    register({ input: false, kind, at, opts: o, sig: null, audio: AUDIO_DISPLAYS.includes(kind), background: true });
  }
  return undefined;
}

Sig.prototype._display = function _displayMethod(at, kind, opts) {
  return displayOf(this, at, kind, opts);
};

for (const kind of DISPLAY_WIDGETS) {
  GROUP_OWN_METHODS.add(kind); // a display on a group shows the group's own track
  Object.defineProperty(Sig.prototype, kind, {
    configurable: true,
    writable: true,
    enumerable: false,
    value: function display(opts) {
      return displayOf(this, null, kind, opts);
    },
  });
}

/** `scope()` on its own line - an oscilloscope of the master output, behind the code. */
export function scope(opts) {
  return _display(null, 'scope', opts);
}
/** `spectrum()` on its own line - the master output's spectrum, behind the code. */
export function spectrum(opts) {
  return _display(null, 'spectrum', opts);
}
/** `waveform()` on its own line - the master output's level over the last few cycles, behind the code. */
export function waveform(opts) {
  return _display(null, 'waveform', opts);
}
/** `imager()` on its own line - the master output's stereo image, behind the code. */
export function imager(opts) {
  return _display(null, 'imager', opts);
}
/** `meter()` on its own line - the master output's level, behind the code. */
export function meter(opts) {
  return _display(null, 'meter', opts);
}
/** `punchcard()` on its own line - every track's events, behind the code. */
export function punchcard(opts) {
  return _display(null, 'punchcard', opts);
}
/** `chroma()` on its own line - the pitch classes every track is sounding, behind the code. */
export function chroma(opts) {
  return _display(null, 'chroma', opts);
}

// ---------------------------------------------------------------------------------------------
// What the host ships for the displays it works out from the pattern
// ---------------------------------------------------------------------------------------------

/** How finely plot() reads a signal with no steps of its own, per cycle. */
export const PLOT_POINTS_PER_CYCLE = 48;

const round = (x) => (typeof x === 'number' ? Math.round(x * 1e4) / 1e4 : x);

/**
 * The data a pattern display draws for transport cycles [from, from + count): for punchcard() and
 * chroma(), every event as `[start, end, value, vel]` in cycles (start and end where they are
 * HEARD - nudge, swing and clip applied, as the scheduler places them); for plot(), the signal's
 * value as `[start, end, value]` runs for a step pattern or `[pos, value]` points for a continuous
 * one. `clock` is the song clock the pattern is read by (see arrange.mjs), or null.
 */
export function displayWindow(view, from, count, { clock = null, cps = 0.5 } = {}) {
  const sig = view.sig;
  if (!sig) return null;
  const base = Math.max(0, Math.floor(from));
  if (view.kind === 'punchcard' || view.kind === 'chroma') {
    // `notes`: the values are MIDI notes, so the rows can be labeled with their names.
    return { events: eventsIn(sig, base, count, clock), notes: sig.pitchKind === 'note' };
  }
  if (view.kind === 'plot') return plotIn(sig, base, count, clock, cps);
  return null;
}

function eventsIn(sig, from, count, clock) {
  if (!sig.stepsForCycle) return [];
  const out = [];
  for (let c = from; c < from + count; c++) {
    let entries;
    try {
      entries = songSteps(sig.stepsForCycle, c, c + 1, clock);
    } catch {
      continue;
    }
    for (const { step: s, cycle, delta } of entries) {
      if (s.value == null || s.cont) continue;
      const at = cycle + s.start;
      const offset = cycle - delta;
      const start = offset + s.start + timeShift(s, sig.noteChannels, at, 1, at, sig.groove);
      const end = offset + soundingEnd(s, sig.noteChannels, at, 1, at);
      const vel = Number(channelAt('vel', s, sig.noteChannels, at, 1, at));
      // A note moved by whole octaves (see Sig#octave) is drawn where it plays.
      const shift = 12 * (Math.round(Number(channelAt('octave', s, sig.noteChannels, at, 1, at))) || 0);
      const values = Array.isArray(s.value) ? s.value : [s.value];
      for (const v of values) {
        if (v == null || (typeof v !== 'number' && typeof v !== 'string')) continue;
        out.push([round(start), round(Math.max(start, end)), round(typeof v === 'number' ? v + shift : v), Number.isFinite(vel) ? round(vel) : 1]);
      }
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function plotIn(sig, from, count, clock, cps) {
  if (sig.stepsForCycle) {
    const runs = [];
    for (let c = from; c < from + count; c++) {
      let entries;
      try {
        entries = songSteps(sig.stepsForCycle, c, c + 1, clock);
      } catch {
        continue;
      }
      for (const { step: s, cycle, delta } of entries) {
        const v = Number(Array.isArray(s.value) ? s.value[0] : s.value);
        if (s.value == null || !Number.isFinite(v)) continue;
        const offset = cycle - delta;
        runs.push([round(offset + s.start), round(offset + s.end), round(v)]);
      }
    }
    return { runs: runs.sort((a, b) => a[0] - b[0]), live: !!sig.widgetLive };
  }
  const points = [];
  const n = PLOT_POINTS_PER_CYCLE;
  for (let c = from; c < from + count; c++) {
    for (let k = 0; k < n; k++) {
      const pos = c + k / n;
      let v;
      try {
        v = Number(sig.sample(pos / cps, cps, pos));
      } catch {
        v = NaN;
      }
      points.push([round(pos), Number.isFinite(v) ? round(v) : null]);
    }
  }
  return { points, live: !!sig.widgetLive || !!sig.ccIR };
}

/** The value a live signal has right now, for plot()'s trace of a control moved by hand. */
export function displayNow(view, pos, cps = 0.5) {
  const sig = view.sig;
  if (!sig) return null;
  try {
    const v = Number(sig.sample(pos / cps, cps, pos));
    return Number.isFinite(v) ? round(v) : null;
  } catch {
    return null;
  }
}
