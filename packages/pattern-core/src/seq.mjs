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
// Kept dependency-free like acid.mjs, but for mini's euclid layout: the editor draws and writes the
// row with this same code.

import { euclidHits } from './mini.mjs';
import { acidLoop } from './acid.mjs';

/** How many steps seq() with no row has. */
export const SEQ_DEFAULT_STEPS = 16;

/** `{ octaves }`: how many octaves of the scale the heights reach over, 0 to 1 - whole ones. */
export const SEQ_OCTAVES = Object.freeze({ min: 1, max: 4, default: 2 });

/** The octave a scale that names none has its root in: acid()'s register (signal.mjs's ACID_ROOT_OCTAVE). */
export const SEQ_ROOT_OCTAVE = 1;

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
 * The notes a loop of `span` steps plays as one voice (`{ mono: true }`): a note sounds until the
 * next one begins, round the loop - the next pass's first note cuts off one still ringing at the
 * loop's end. Where two begin together, the hit written on that step wins over a strike of an
 * earlier one struck again, and of two strikes the later-written hit's. `notes` are seqNotes'.
 */
export function seqMonoNotes(notes, span) {
  const n = Math.max(1, span);
  const mod = (x) => ((x % n) + n) % n;
  const won = new Map(); // place in the loop -> the note that sounds there
  for (const nt of notes) {
    const was = won.get(mod(nt.index));
    const own = (x) => x.at === x.index;
    if (!was || (own(nt) && !own(was)) || (own(nt) === own(was) && nt.at > was.at)) won.set(mod(nt.index), nt);
  }
  const places = [...won.keys()];
  return [...won.values()].sort((a, b) => a.index - b.index).map((nt) => {
    const next = Math.min(...places.map((p) => mod(p - nt.index) || n));
    return { ...nt, length: Math.min(nt.length, next) };
  });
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
 * The row with its loop's rhythm written again as the euclid of `pulses` hits over the loop's
 * steps (the whole row when it has no loop), turned `rotate` steps later - mini's euclidHits, the
 * layout .euclid() plays. What was there goes: a step the euclid leaves off is turned off, one it
 * keeps on stays exactly as written, and one it turns on takes seqHeightFor's height, one step
 * long. `{ text, kept }`: the new row, and `kept` with the heights of the steps it turned off.
 */
export function euclidSeqRow(text, pulses, rotate = 0, kept = {}) {
  const src = String(text ?? '');
  const steps = parseSeqRow(src);
  const { from, to } = acidLoop(src);
  const span = to - from;
  const p = Number(pulses);
  const out = { ...kept };
  if (!span || !Number.isFinite(p)) return { text: src, kept: out };
  const r = Number(rotate);
  const hits = euclidHits(Math.max(0, Math.min(span, Math.round(p))), span, Number.isFinite(r) ? Math.round(r) : 0);
  const edits = [];
  for (let j = 0; j < span; j++) {
    const i = from + j;
    const s = steps[i];
    if (!!hits[j] === (s.kind === 'on')) continue;
    if (s.kind === 'on') {
      out[i] = s.value;
      edits.push({ from: s.from, to: s.to, text: '.' });
    } else edits.push({ from: s.from, to: s.to, text: seqToken({ value: seqHeightFor(steps, i, out) }) });
  }
  return { text: applyEdits(src, edits), kept: out };
}

/**
 * The row with what its loop holds (the whole row when it has none) turned `by` steps later,
 * wrapping inside the loop: every step moves as written, a hit with its height, its length and
 * whether it is struck again, whatever wrote it. Negative turns earlier. The steps outside the
 * loop, and the marks, stay where they are.
 */
export function rotateSeqLoop(text, by) {
  const src = String(text ?? '');
  const steps = parseSeqRow(src);
  const { from, to } = acidLoop(src);
  const span = to - from;
  const k = span ? ((Math.round(Number(by) || 0) % span) + span) % span : 0;
  if (!k) return src;
  const edits = [];
  for (let j = 0; j < span; j++) {
    const here = steps[from + j];
    const was = steps[from + ((j - k + span) % span)];
    const token = src.slice(was.from, was.to);
    if (token !== src.slice(here.from, here.to)) edits.push({ from: here.from, to: here.to, text: token });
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
 * The step of the row a press at cycle position `pos` lands on, quantized to the nearest step: the
 * row's steps are each 1/(their count) of a cycle, and only the loop's play, over and over from
 * cycle 0 (see acid.mjs's acidLoop), so a press is always on a step of the loop. `{ step, at }`:
 * the step's index in the row, and the place on the grid it is (in steps from cycle 0).
 */
export function seqStepAt(text, pos) {
  const total = parseSeqRow(text).length;
  const { from, to } = acidLoop(text);
  const span = to - from || 1;
  const at = Math.round(Number(pos) * total);
  return { step: from + (((at % span) + span) % span), at };
}

/**
 * A press of the tap button at cycle position `pos`. `take` is what the button holds between
 * presses (null at first): a press after the button has been still for a whole pass of the loop -
 * or the first, or one from before the clock went back - starts a new take, which turns every hit
 * in the loop off; each press then writes a hit of one step where it lands. Its height is the one
 * that step had before the take, or seqHeightFor's. `{ text, take, step }`.
 */
export function seqTapPress(text, pos, take = null) {
  const src = String(text ?? '');
  const steps = parseSeqRow(src);
  const total = steps.length || 1;
  const { from, to } = acidLoop(src);
  const span = to - from || 1;
  const p = Number(pos);
  const idle = !take || !Number.isFinite(take.last) || p < take.last || (p - take.last) * total >= span;
  let row = src;
  let heights = take?.heights ?? {};
  if (idle) {
    heights = {};
    const edits = [];
    for (let i = from; i < to; i++) {
      if (steps[i].kind !== 'on') continue;
      heights[i] = steps[i].value;
      edits.push({ from: steps[i].from, to: steps[i].to, text: '.' });
    }
    row = applyEdits(src, edits);
  }
  const { step, at } = seqStepAt(row, p);
  const now = parseSeqRow(row);
  const value = now[step].kind === 'on' ? now[step].value : seqHeightFor(now, step, heights);
  row = setSeqStep(row, step, { value, length: 1, repeat: false });
  return { text: row, take: { heights, last: p, held: { step, at, pos: p } }, step };
}

/**
 * The tap button let go at cycle position `pos`: the hit its press wrote is as long as the press
 * was held, in whole steps (at least one). `{ text, take }`.
 */
export function seqTapRelease(text, pos, take) {
  const src = String(text ?? '');
  const held = take?.held;
  const p = Number(pos);
  if (!held) return { text: src, take };
  const total = parseSeqRow(src).length || 1;
  const length = Math.max(1, Math.round((p - held.pos) * total));
  const s = parseSeqRow(src)[held.step];
  const next = s?.kind === 'on' ? setSeqStep(src, held.step, { length, repeat: false }) : src;
  return { text: next, take: { heights: take.heights, last: Math.max(p, take.last ?? p), held: null } };
}
