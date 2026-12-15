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
import { degreeToMidi, midiToDegree, scaleSize, scaleParts, scaleAtOctave } from './notes.mjs';

/** How many steps seq() with no row has. */
export const SEQ_DEFAULT_STEPS = 16;

/** A `{ pages }` as a row plays it: a whole number from 1, else 1 (see widgets.mjs's pagesOption). */
export const pagesOf = (pages) => (Number.isInteger(Number(pages)) && Number(pages) >= 1 ? Number(pages) : 1);

/**
 * How a row of `n` steps lies on `pages` pages (seq()'s and steps()' `{ pages }`), each page a
 * cycle: `{ pages, per, len }` - `per` the steps of a page (and of a cycle), `len` the steps the
 * whole row takes, pages times per. A count that does not split evenly has pages of
 * ceil(n / pages) steps and a last page that is shorter, the rest of its cycle silent.
 */
export function rowPages(n, pages = 1) {
  const p = pagesOf(pages);
  const count = Math.max(0, Math.round(Number(n) || 0));
  const per = Math.max(1, Math.ceil(count / p));
  return { pages: p, per, len: p * per };
}

/** Where a row's heights start when its call says no `{ root }`: C3 (60), where a sample plays at its own pitch. */
export const SEQ_ROOT = 60;

/** The octave an acid() line's root sits in (c3 = 60): C1 is MIDI 36, F1 41, B1 47. */
export const ACID_ROOT_OCTAVE = 1;

/** The scale an acid() line picks from: `name`, its root in ACID_ROOT_OCTAVE unless the name says an octave. */
export function acidScale(name) {
  return scaleParts(name).octave == null ? scaleAtOctave(name, ACID_ROOT_OCTAVE) : String(name).trim();
}

/**
 * The note a row's height 0 plays, and how many steps of `scaleName` its height 1 is above it:
 * `{ root, degree, span }` - `root` the note it starts on and `degree` that note's degree of the
 * scale. `root` is a MIDI note; one not in the scale is the scale's next note up (a scale name's
 * own root only says which notes it has). `span` counts steps of the scale - semitones of
 * "chromatic", seven an octave of a mode, a tuning's own steps, each note of a list of notes - and
 * is two octaves of it when not given. A row that gives no root starts on C3 (SEQ_ROOT), or on the
 * scale's own root when `home` (acid()'s). What signal.mjs's seqLine plays, and the head shows.
 */
export function seqReach(scaleName, { root = null, span = null, home = false } = {}) {
  const given = root !== null && Number.isFinite(Number(root));
  // A row that says no root starts on the scale's own root (acid()'s) when `home`, else on C3.
  const r = given ? Number(root) : home ? degreeToMidi(0, scaleName) : SEQ_ROOT;
  let degree = given || !home ? midiToDegree(r, scaleName) : 0;
  while (degreeToMidi(degree, scaleName) < r - 1e-6) degree++;
  while (degreeToMidi(degree - 1, scaleName) >= r - 1e-6) degree--;
  const reach = span !== null && Number.isFinite(Number(span)) ? Math.max(0, Math.round(Number(span))) : 2 * scaleSize(scaleName);
  return { root: degreeToMidi(degree, scaleName), degree, span: reach };
}

const TOKEN = /^(\d*\.?\d+(?:,\d*\.?\d+)*)(?:([:*])(\d+))?$/;

/**
 * The row's steps: `[{ kind, value, values, length, repeat, from, to }]` - `kind` 'on' or 'rest' -
 * with where each token is in the text. A token that is not a height with a mark is a rest. A hit
 * is a height, or a stack of them written with commas (`0.2,0.5`), played together: `values` are
 * its heights from the lowest, and `value` its top one - the height its bar is drawn to.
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
      const values = [...new Set(k[1].split(',').map((v) => Math.min(1, Number(v))))].sort((a, b) => a - b);
      out.push({ kind: 'on', value: values[values.length - 1], values, length, repeat: k[2] === '*' && length > 1, ...at });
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

/** A hit, written as its token: one step bare, a hold `:n`, a repeat `*n`; a stack (`values`) its heights joined by commas. */
export function seqToken({ value = 0, values = null, length = 1, repeat = false }) {
  const n = Math.max(1, Math.round(Number(length) || 1));
  const heights = values?.length > 1 ? [...new Set(values.map(fmt))].sort((a, b) => a - b).join(',') : fmt(value);
  return n === 1 ? heights : `${heights}${repeat ? '*' : ':'}${n}`;
}

/**
 * A hit `s` with its top height moved to `value`: a stack moves whole, each of its heights by as
 * much, kept from 0 to 1 - the way a bar dragged or thrown at random moves its chord.
 */
export function seqMoveTop(s, value) {
  const v = Math.min(1, Math.max(0, Number(value) || 0));
  if (!(s?.values?.length > 1)) return { ...s, value: v, values: [v] };
  const d = v - s.value;
  const values = s.values.map((h) => Math.min(1, Math.max(0, h + d)));
  return { ...s, value: values[values.length - 1], values };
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
    const values = s.values ?? [s.value];
    if (s.repeat) for (let k = 0; k < s.length; k++) out.push({ index: i + k, length: 1, value: s.value, values, at: i });
    else out.push({ index: i, length: s.length, value: s.value, values, at: i });
  });
  return out;
}

/**
 * How a row plays a pass of its loop (the whole row when it has none), step by step: `{ total,
 * per, from, to, span, place, starts, notes }`. A step is 1/`per` of a cycle either way - the whole
 * row's count, or with `live.pages` a page's (see rowPages) - and a pass is `span` of them, over
 * and over from cycle 0. A row with no loop marks on pages that do not split it evenly has its
 * pass padded with silence to the end of its last page.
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
  const { per, len } = rowPages(total, live.pages);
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
    const values = s.values ?? [s.value];
    if (s.repeat) for (let k = 0; k < s.length; k++) notes.push({ index: index + k, length: 1, value: s.value, values, at: s.at });
    else notes.push({ index, length: s.length, value: s.value, values, at: s.at });
  });
  const whole = from === 0 && to === total;
  return { total, per, from, to, span: (place.length || 1) + (whole ? len - total : 0), place, source, starts, notes, probe };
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
      if (!hits[j]) return { ...s, kind: 'rest', value: null, values: undefined, length: 1, repeat: false, at: j };
      if (s.kind === 'on') return { ...s, at: j };
      let near = null;
      for (let k = 1; k < span && !near; k++) {
        const t = loop[(((j - k) % span) + span) % span];
        if (t.kind === 'on') near = t;
      }
      return { ...s, kind: 'on', value: near ? near.value : 0, values: near ? near.values : [0], length: near ? near.length : 1, repeat: near ? near.repeat : false, at: j };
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

/** The row step sounding at cycle position `pos`, as seqTimeline lays the row out (`live` its pulses, rotate and pages): what the loop ruler's playhead marks. Null in the silence after a short last page. */
export function seqPlayStep(text, pos, mono = false, live = {}) {
  const t = seqTimeline(text, mono, live);
  if (!t.place.length) return null;
  const g = Math.floor(Number(pos) * t.per + 1e-9);
  return t.place[((g % t.span) + t.span) % t.span] ?? null;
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
  const was = s.kind === 'on' ? s : { value: 0, values: [0], length: 1, repeat: false };
  // A new height for a stack moves it whole (see seqMoveTop); `values` given is the stack itself.
  const moved = change !== '.' && change?.value !== undefined && change.values === undefined ? seqMoveTop(was, change.value) : was;
  const t = change === '.' ? '.' : seqToken({ ...moved, ...change, values: change.values ?? moved.values });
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
    edits.push({ from: s.from, to: s.to, text: seqToken(seqMoveTop(s, random())) });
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
  const at = Math.round(Number(pos) * t.per);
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
  return { text: setSeqStep(src, step, { value, length: 1, repeat: false }), step, held: { step, pos: Number(pos), pages: live.pages } };
}

/**
 * The tap button let go at cycle position `pos`: the hit its press wrote (`held`, seqTapPress's)
 * is as long as the press was held, in whole steps (at least one).
 */
export function seqTapRelease(text, pos, held) {
  const src = String(text ?? '');
  if (!held) return src;
  const { per } = rowPages(parseSeqRow(src).length || 1, held.pages);
  const length = Math.max(1, Math.round((Number(pos) - held.pos) * per));
  const s = parseSeqRow(src)[held.step];
  return s?.kind === 'on' ? setSeqStep(src, held.step, { length, repeat: false }) : src;
}

/**
 * A note (MIDI) played into step `i` of a seq() row (its steps as parseSeqRow counts them), in
 * `scale`, the row reaching from `root` over `span` steps (seqReach's, as the widget reads them):
 * `'overdub'` adds it to what the step plays, a chord, and `'overwrite'` puts it in place of it,
 * keeping the step's length; on a step that is off it is a step of its own either way. A note out
 * of the row's reach widens it - the root down to the octave of the scale's root at or below it, or
 * the span up to the octave above it - and every height moves with it, so each step plays the note
 * it did: `{ text, root, span }`, root and span null when they stay.
 */
export function seqPlaceNote(text, i, note, { scale = 'c major', root = null, span = null, mode = 'overdub' } = {}) {
  const src = String(text ?? '');
  const steps = parseSeqRow(src);
  if (!steps[i]) return { text: src, root: null, span: null };
  const sc = scale || 'c major';
  const size = scaleSize(sc);
  const r = seqReach(sc, { root, span });
  const d = midiToDegree(note, sc);
  const lo = d < r.degree ? size * Math.floor(d / size) : r.degree;
  const hi = Math.max(r.degree + r.span, d > r.degree + r.span ? lo + size * Math.ceil((d - lo) / size) : 0);
  const sp = hi - lo;
  const heightOf = (deg) => seqHeightOfNote(deg - lo, sp);
  const moved = lo !== r.degree || sp !== r.span;
  // every hit's heights as the notes they play, in the widened reach
  const degOf = (h) => r.degree + Math.round(Math.min(1, Math.max(0, Number(h) || 0)) * r.span);
  const tokens = steps.map((st) => (st.kind === 'on' && moved ? { ...st, values: st.values.map((h) => heightOf(degOf(h))) } : st));
  const h = heightOf(d);
  const cur = tokens[i];
  tokens[i] = cur.kind !== 'on' ? { kind: 'on', values: [h], length: 1, repeat: false }
    : mode === 'overwrite' ? { ...cur, values: [h] }
    : { ...cur, values: [...new Set([...cur.values, h])] };
  let out = '';
  let at = 0;
  steps.forEach((st, j) => {
    const t = tokens[j];
    const changed = j === i || (moved && st.kind === 'on');
    out += src.slice(at, st.from) + (changed ? seqToken({ value: Math.max(...t.values), values: t.values, length: t.length, repeat: t.repeat }) : src.slice(st.from, st.to));
    at = st.to;
  });
  out += src.slice(at);
  return { text: out, root: lo !== r.degree ? degreeToMidi(lo, sc) : null, span: sp !== r.span ? sp : null };
}
