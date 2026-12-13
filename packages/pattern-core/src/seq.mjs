// seq(): a fixed row of steps, each off or a hit - a height from 0 to 1 and a length in steps.
//
// A token is a height, with at most one mark after it: `0.4` sounds for one step, `0.4:3` holds one
// note over three steps, `0.4*3` strikes it again on each of three steps. `.` is a step that is off.
// Two `|` mark the part of the row that loops, as acid()'s do (see acid.mjs's acidLoop): only those
// steps play, each step 1/(the whole row's count) of a cycle. A hit never moves the steps after it:
// a long one rings over them, whatever they hold.
//
// The heights are notes the way acid()'s are (see signal.mjs's acidLine). The row is what the music
// reads; the widget's euclid and its tap button only rewrite it.
//
// Kept dependency-free like acid.mjs, but for mini's euclid layout and notes.mjs's reading of
// scales: the editor draws and writes the row with this same code.

import { euclidHits } from './mini.mjs';
import { acidLoop } from './acid.mjs';
import { degreeToMidi, midiToDegree, scaleSize } from './notes.mjs';

/** How many steps seq() with no row has. */
export const SEQ_DEFAULT_STEPS = 16;

/** Where a row's heights start when its call says no `{ root }`: C3 (60), where a sample plays at its own pitch. */
export const SEQ_ROOT = 60;

/**
 * The note a row's height 0 plays, and how many steps of `scaleName` its height 1 is above it:
 * `{ root, degree, span }` - `root` the note it starts on and `degree` that note's degree of the
 * scale. `root` is a MIDI note; one not in the scale is the scale's next note up (a scale name's
 * own root only says which notes it has). `span` counts steps of the scale - semitones of
 * "chromatic", seven an octave of a mode, a tuning's own steps, each note of a list of notes - and
 * is two octaves of it when not given. What signal.mjs's seqLine plays, and the head shows.
 */
export function seqReach(scaleName, { root = null, span = null } = {}) {
  const r = root !== null && Number.isFinite(Number(root)) ? Number(root) : SEQ_ROOT;
  let degree = midiToDegree(r, scaleName);
  while (degreeToMidi(degree, scaleName) < r - 1e-6) degree++;
  while (degreeToMidi(degree - 1, scaleName) >= r - 1e-6) degree--;
  const reach = span !== null && Number.isFinite(Number(span)) ? Math.max(0, Math.round(Number(span))) : 2 * scaleSize(scaleName);
  return { root: degreeToMidi(degree, scaleName), degree, span: reach };
}

const TOKEN = /^(\d*\.?\d+)(?:([:*])(\d+))?$/;

/**
 * The row's steps: `[{ kind, value, length, repeat, from, to }]` - `kind` 'on' or 'rest' - with
 * where each token is in the text. A token that is not a height with a mark is a rest.
 */
export function parseSeqRow(text) {
  const src = String(text ?? '');
  const out = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[0] === '|') continue;
    const at = { from: m.index, to: m.index + m[0].length };
    const k = TOKEN.exec(m[0]);
    if (!k) out.push({ kind: 'rest', value: null, length: 1, repeat: false, ...at });
    else {
      const length = Math.max(1, Number(k[3] ?? 1));
      out.push({ kind: 'on', value: Math.min(1, Number(k[1])), length, repeat: k[2] === '*' && length > 1, ...at });
    }
  }
  return out;
}

// A height as the row writes it: two decimals at most, no trailing zeros.
function fmt(v) {
  const n = Math.min(1, Math.max(0, Number(v) || 0));
  return String(Number(n.toFixed(2)));
}

/**
 * The height that plays note `k` of a row's reach (0 the root, `span` the top), as the row writes
 * it - the one seqNoteOfHeight reads back as `k`. A reach of no span has one note, height 0.
 */
export function seqHeightOfNote(k, span) {
  const s = Math.max(0, Math.round(Number(span) || 0));
  return s ? Number(fmt(Math.min(s, Math.max(0, Math.round(Number(k) || 0))) / s)) : 0;
}

/** The note of a row's reach (0 to `span`) a height plays: signal.mjs's seqLine rounds it so. */
export function seqNoteOfHeight(height, span) {
  const s = Math.max(0, Math.round(Number(span) || 0));
  return Math.round(Math.min(1, Math.max(0, Number(height) || 0)) * s);
}

/** A hit, written as its token: one step bare, a hold `:n`, a repeat `*n`. */
export function seqToken({ value = 0, length = 1, repeat = false }) {
  const n = Math.max(1, Math.round(Number(length) || 1));
  return n === 1 ? fmt(value) : `${fmt(value)}${repeat ? '*' : ':'}${n}`;
}

/** A row of `n` steps, every one off: what `seq(16)` stands for. */
export function seqRestRow(n) {
  return Array.from({ length: Math.max(1, Math.round(Number(n) || SEQ_DEFAULT_STEPS)) }, () => '.').join(' ');
}

/**
 * The notes the steps play: `[{ index, length, value }]` in steps. A held hit is one note its
 * length long; a repeated one a note on each step of its length.
 */
export function seqNotes(steps) {
  const out = [];
  steps.forEach((s, i) => {
    if (s.kind !== 'on') return;
    if (s.repeat) for (let k = 0; k < s.length; k++) out.push({ index: i + k, length: 1, value: s.value, at: i });
    else out.push({ index: i, length: s.length, value: s.value, at: i });
  });
  return out;
}

/**
 * How a row plays a pass of its loop (the whole row when it has none), step by step: `{ total,
 * from, to, span, place, starts, notes }`. A step is 1/`total` (the whole row's count) of a cycle
 * either way, and a pass is `span` of them, over and over from cycle 0.
 *
 * Mono - seq()'s own way, unless its call says `{ mono: false }` - plays one note at a time by
 * pushing: a hit takes up as many steps as it is long - a held note sounding through them, a
 * repeated one struck on each - and everything after it comes that much later, so a pass is the
 * rests plus each hit's length and the line drifts across the cycle when that is not the row's
 * count. Nothing is left out. Poly is the row on its grid: a pass is the loop's own steps, each hit
 * on its step, a long one ringing over the steps after it.
 *
 * `live` is `{ pulses, rotate }`, the call's options as they stand for this pass (see
 * seqLoopSteps): the loop's rhythm as a euclid, and turned along the loop, before it is laid out.
 *
 * `place[k]` is the row step sounding `k` steps into a pass, `source[k]` the row step whose hit
 * that is as the row is drawn (before it is turned), and `starts[k]` whether that step of the pass
 * is where it begins; `notes` are the pass's notes, `{ index, length, value, at }` with `index` the
 * step of the pass each begins on and `at` the step its hit is drawn on, counted from the loop's
 * first.
 */
export function seqTimeline(text, mono = false, live = {}) {
  const steps = parseSeqRow(text);
  const { from, to } = acidLoop(text);
  const total = steps.length || 1;
  const loop = seqLoopSteps(steps.slice(from, to), live);
  const place = [];
  const source = [];
  const starts = [];
  const notes = [];
  // Every step of the pass as a one-step hit - or, pushed, a hit as long as it is - on the step it
  // is drawn on: what a ruler's playhead reads the row's place by (see widgets.mjs's seqWidget).
  const probe = [];
  loop.forEach((s, j) => {
    const at = place.length;
    probe.push({ index: mono ? at : j, length: mono && s.kind === 'on' ? s.length : 1, value: s.kind === 'on' ? s.value : 0, at: s.at });
    const len = mono && s.kind === 'on' ? s.length : 1;
    for (let k = 0; k < len; k++) {
      place.push(from + j);
      source.push(from + s.at);
      starts.push(k === 0);
    }
    if (s.kind !== 'on') return;
    // On the grid a hit begins on its own step; pushed, where the pass has got to.
    const index = mono ? at : j;
    if (s.repeat) for (let k = 0; k < s.length; k++) notes.push({ index: index + k, length: 1, value: s.value, at: s.at });
    else notes.push({ index, length: s.length, value: s.value, at: s.at });
  });
  return { total, from, to, span: place.length || 1, place, source, starts, notes, probe };
}

/**
 * The loop's steps as they play this pass: with `pulses` written, its rhythm is the euclid of that
 * many hits over the loop's steps (mini's euclidHits, the layout .euclid() plays) - a hit on a step
 * that holds one is that step's as written, one on a step that is off takes the height, length and
 * repeat of the nearest hit to its left, round the loop, else it is 0 one step long. Then, with
 * `rotate`, all of it turned that many steps later round the loop. Each step keeps `at`: where it
 * is drawn, before it is turned. `pulses` null is the row's own rhythm.
 */
export function seqLoopSteps(loop, { pulses = null, rotate = 0 } = {}) {
  const span = loop.length;
  let out = loop.map((s, j) => ({ ...s, at: j }));
  const p = pulses === null || pulses === undefined ? NaN : Number(pulses);
  if (span && Number.isFinite(p)) {
    const hits = euclidHits(Math.max(0, Math.min(span, Math.round(p))), span, 0);
    out = loop.map((s, j) => {
      if (!hits[j]) return { ...s, kind: 'rest', value: null, length: 1, repeat: false, at: j };
      if (s.kind === 'on') return { ...s, at: j };
      let near = null;
      for (let k = 1; k < span && !near; k++) {
        const t = loop[(((j - k) % span) + span) % span];
        if (t.kind === 'on') near = t;
      }
      return { ...s, kind: 'on', value: near ? near.value : 0, length: near ? near.length : 1, repeat: near ? near.repeat : false, at: j };
    });
  }
  const r = Number(rotate);
  const k = span && Number.isFinite(r) ? ((Math.round(r) % span) + span) % span : 0;
  if (k) out = out.map((_, j) => out[(((j - k) % span) + span) % span]);
  return out;
}

/**
 * The row as it is drawn while it plays under `live` (`{ pulses, rotate }`, see seqLoopSteps): `{
 * steps, map, euclid }`. `steps` are the row's steps with the loop's replaced by what plays - each
 * euclid hit on a step that is off drawn as a hit, at the height, length and repeat it plays - and
 * turned by `rotate`, so a cell is drawn where its note sounds; the steps outside the loop stay as
 * written. `map[i]` is the step of the row's text that drawn step `i` comes from (what an edit of
 * it rewrites), and `euclid[i]` whether the euclid made it a hit where the text has none.
 */
export function seqDrawn(text, live = {}) {
  const row = parseSeqRow(text);
  const { from, to } = acidLoop(text);
  const loop = seqLoopSteps(row.slice(from, to), live);
  const steps = row.map((s) => ({ ...s }));
  const map = row.map((_, i) => i);
  const euclid = row.map(() => false);
  loop.forEach((b, j) => {
    const own = row[from + b.at];
    steps[from + j] = { ...b, from: row[from + j].from, to: row[from + j].to };
    delete steps[from + j].at;
    map[from + j] = from + b.at;
    euclid[from + j] = b.kind === 'on' && own.kind !== 'on';
  });
  return { steps, map, euclid };
}

/**
 * The row with `pulses`' euclid written into its loop (see seqLoopSteps), as its own rhythm: what
 * an edit by hand starts from while the call says `{ pulses }` - the last thing touched owns the
 * rhythm. Only the steps the euclid changes are rewritten; `rotate` is the call's still, so the
 * row is not turned.
 */
export function seqBakePulses(text, pulses) {
  const src = String(text ?? '');
  const steps = parseSeqRow(src);
  const { from, to } = acidLoop(src);
  const baked = seqLoopSteps(steps.slice(from, to), { pulses });
  const edits = [];
  baked.forEach((b, j) => {
    const s = steps[from + j];
    const token = b.kind === 'on' ? seqToken(b) : '.';
    if (token !== src.slice(s.from, s.to)) edits.push({ from: s.from, to: s.to, text: token });
  });
  return applyEdits(src, edits);
}

/** The row step sounding at cycle position `pos`, as seqTimeline lays the row out (`live` its pulses and rotate): what the loop ruler's playhead marks. */
export function seqPlayStep(text, pos, mono = false, live = {}) {
  const t = seqTimeline(text, mono, live);
  if (!t.place.length) return null;
  const g = Math.floor(Number(pos) * t.total + 1e-9);
  return t.place[((g % t.span) + t.span) % t.span];
}

// `edits` ({ from, to, text }, in order, not overlapping) applied to `src`.
function applyEdits(src, edits) {
  let out = '';
  let at = 0;
  for (const e of [...edits].sort((a, b) => a.from - b.from)) {
    out += src.slice(at, e.from) + e.text;
    at = e.to;
  }
  return out + src.slice(at);
}

/**
 * The row with step `index` changed: `'.'` turns it off, an object (`{ value, length, repeat }`,
 * any of them) changes what it says - a step that is off is turned on at 0 to carry it. Every other
 * step, and the loop marks, stay as written.
 */
export function setSeqStep(text, index, change) {
  const src = String(text ?? '');
  const s = parseSeqRow(src)[index];
  if (!s) return src;
  const was = s.kind === 'on' ? s : { value: 0, length: 1, repeat: false };
  const t = change === '.' ? '.' : seqToken({ ...was, ...change });
  return src.slice(0, s.from) + t + src.slice(s.to);
}

/**
 * The height a step that is switched on takes: the height it had, when `kept` has one for it (a
 * `{ [index]: height }` of steps since turned off), else the nearest hit's to its left, else the
 * first hit's, else 0 - the way a steps() cell switched on takes the token beside it.
 */
export function seqHeightFor(steps, index, kept = null) {
  const k = kept?.[index];
  if (Number.isFinite(k)) return k;
  for (let i = index - 1; i >= 0; i--) if (steps[i]?.kind === 'on') return steps[i].value;
  return steps.find((s) => s.kind === 'on')?.value ?? 0;
}

/**
 * The row with a new height for every hit in its loop (the whole row when it has none), thrown at
 * random from 0 to 1: each hit's length and repeat, the steps that are off, the steps outside the
 * loop and the marks stay as written. `random` is the generator, for tests.
 */
export function randomSeqHeights(text, random = Math.random) {
  const src = String(text ?? '');
  const steps = parseSeqRow(src);
  const { from, to } = acidLoop(src);
  const edits = [];
  for (let i = from; i < to; i++) {
    const s = steps[i];
    if (s?.kind !== 'on') continue;
    edits.push({ from: s.from, to: s.to, text: seqToken({ ...s, value: random() }) });
  }
  return applyEdits(src, edits);
}

/** The hits in the loop (the whole row when it has none): what the euclid's pulses read as. */
export function seqLoopHits(text) {
  const steps = parseSeqRow(text);
  const { from, to } = acidLoop(text);
  return steps.slice(from, to).filter((s) => s.kind === 'on').length;
}

// How strongly a step sits on the beat: 0 on the downbeat, 1 on the half, 2 on the quarters, and so
// on down - the fewest halvings of the row that land on it (see widget-calls' densityRow).
function beatDepth(i, n) {
  for (let k = 0; k <= 12; k++) if (((i * 2 ** k) % n) === 0) return k;
  return 13;
}

/**
 * The row at another density, from the row as it stood when the drag began, as widget-calls'
 * densityRow does a row of cells: `amount` 1 is that row, below it hits go - the weakest first -
 * until none are left at 0, and above it the steps that are off come on, the strongest first,
 * until every step plays at 2. A step that comes on takes seqHeightFor's height, one step long.
 * The order is the row's own and fixed, so dragging back puts back the very hits that went. The
 * loop marks stay where they are.
 */
export function seqDensityRow(text, amount) {
  const src = String(text ?? '');
  const steps = parseSeqRow(src);
  const n = steps.length;
  const a = Math.min(2, Math.max(0, Number(amount)));
  if (!n || !Number.isFinite(a) || a === 1) return src;
  let h = 2166136261;
  for (const ch of src) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const tie = (i) => {
    let x = Math.imul((h ^ (i + 1)) >>> 0, 2654435761) >>> 0;
    x ^= x >>> 15;
    return x / 4294967296;
  };
  const rank = (i) => beatDepth(i, n) + tie(i);
  const edits = [];
  if (a < 1) {
    const hits = steps.map((s, i) => (s.kind === 'on' ? i : -1)).filter((i) => i >= 0).sort((x, y) => rank(y) - rank(x));
    for (const i of hits.slice(0, Math.round(hits.length * (1 - a)))) edits.push({ from: steps[i].from, to: steps[i].to, text: '.' });
  } else {
    const rests = steps.map((s, i) => (s.kind === 'on' ? -1 : i)).filter((i) => i >= 0).sort((x, y) => rank(x) - rank(y));
    for (const i of rests.slice(0, Math.round(rests.length * (a - 1)))) {
      edits.push({ from: steps[i].from, to: steps[i].to, text: seqToken({ value: seqHeightFor(steps, i) }) });
    }
  }
  return applyEdits(src, edits);
}

// ---------------------------------------------------------------------------- the tap button

/**
 * The step of the row a press at cycle position `pos` lands on, quantized to the nearest step of
 * the row as it plays (see seqTimeline), so a press is always on a step of the loop. In mono, a
 * press that lands while a held note still sounds is on the row step after that note. `{ step, at }`:
 * the step's index in the row, and the place on the grid it is (in steps from cycle 0).
 */
export function seqStepAt(text, pos, mono = false, live = {}) {
  const t = seqTimeline(text, mono, live);
  const at = Math.round(Number(pos) * t.total);
  const k = ((at % t.span) + t.span) % t.span;
  // The step sounding there as it is drawn, before the loop is turned; in a held note, the one
  // that comes after it, round the loop.
  let n = k;
  while (!t.starts[n % t.span] && n < k + t.span) n++;
  return { step: t.source[n % t.span], at };
}

/**
 * A press of the tap button at cycle position `pos`: a hit of one step where it lands (see
 * seqStepAt), over whatever that step held - every other step is left as it was. Its height is the
 * one the step has, else the one `kept` has for it (`{ [index]: height }` of steps turned off),
 * else seqHeightFor's. `{ text, step, held }`: `held` is what seqTapRelease reads.
 */
export function seqTapPress(text, pos, { mono = false, kept = null, live = {} } = {}) {
  const src = String(text ?? '');
  const { step } = seqStepAt(src, pos, mono, live);
  const steps = parseSeqRow(src);
  const value = steps[step]?.kind === 'on' ? steps[step].value : seqHeightFor(steps, step, kept);
  return { text: setSeqStep(src, step, { value, length: 1, repeat: false }), step, held: { step, pos: Number(pos) } };
}

/**
 * The tap button let go at cycle position `pos`: the hit its press wrote (`held`, seqTapPress's)
 * is as long as the press was held, in whole steps (at least one).
 */
export function seqTapRelease(text, pos, held) {
  const src = String(text ?? '');
  if (!held) return src;
  const total = parseSeqRow(src).length || 1;
  const length = Math.max(1, Math.round((Number(pos) - held.pos) * total));
  const s = parseSeqRow(src)[held.step];
  return s?.kind === 'on' ? setSeqStep(src, held.step, { length, repeat: false }) : src;
}
