// Finding the editor's inline widgets in a buffer.
//
// An inline widget is a call written in the code that the editor also draws: `slider(0.5)` shows
// a slider before its name, `.scope()` an oscilloscope under its line. Two sides have to agree on
// where each one is - the evaluation, which keys a widget's live value by the call's position in
// the document, and the editor, which draws the control at that position and sends the value back
// under that key. Both find the calls with the scan below, run over the same text, so they agree
// by construction rather than by keeping two parsers in step.
//
// Kept dependency-free (like labels.mjs and locations.mjs) because the browser imports it as a
// plain module, and so locations.mjs can call it from inside its own transpile.

/** Calls that are drawn as a control and return a signal of what the control is set to. */
// The curve a knob() or slider() turns on, shared with the editor that draws it.
export { CURVES, positionOnCurve, valueOnCurve } from './curves.mjs';
// A MIDI controller moving the controls, and learning which one does: the editor drives them.
export { HARDWARE_KINDS, HARDWARE_OPTIONS, BINDING_KEYS, HARDWARE_RELEASE_MS, GRID_KINDS, MIDI_OPTION, MIDI_KEYED, MIDI_KEYS, OLD_BINDING_KEYS, bindingOptions, midiObjectText, hardwareBinding, hardwareMatches, gridNumber, gridItem, driveHardware, learnHardware, traceHardware, withBinding, inOpenTrack } from './widget-hardware.mjs';
// acid()'s row and the randomize that throws it, which the editor runs with the same code.
// kit()'s sounds and grooves, thrown by the editor with the same code (see kit.mjs).
export { KIT_SOUNDS, KIT_STEPS, KIT_FIELDS, kitNoteOf, KIT_TYPES, parseKitSound, throwKitSounds, throwKitGroove, kitRowsText, newKitSeed, kitPartOf, kitSound, KIT_PRESETS } from './kit.mjs';
export { ACID_KNOBS, ACID_DEFAULT_STEPS, acidLoop, setAcidLoop, acidKnob, throwAcidRow, newAcidSeed, parseAcidRow, acidNotes, mutateAcidRow, setAcidStep, acidToken, acidPoolFor } from './acid.mjs';
// seq()'s row, its euclid, its density and its tap button, which the editor runs with the same code.
// Its head reads the scale in force, and names notes, with notes.mjs's own reading of them.
export { parseScaleName, noteToMidi, midiNoteName } from './notes.mjs';
export { SEQ_DEFAULT_STEPS, SEQ_ROOT, ACID_ROOT_OCTAVE, pagesOf, rowPages, acidScale, seqReach, seqTimeline, seqPlayStep, parseSeqRow, seqToken, seqRestRow, seqNotes, setSeqStep, seqHeightFor, seqLoopSteps, seqDrawn, seqBakePulses, randomSeqHeights, seqLoopHits, seqDensityRow, seqStepAt, seqTapPress, seqTapRelease, seqHeightOfNote, seqNoteOfHeight, seqPlaceNote } from './seq.mjs';
import { KIT_SOUNDS } from './kit.mjs';
import { SEQ_DEFAULT_STEPS as SEQ_STEPS, rowPages } from './seq.mjs';

export const INPUT_WIDGETS = Object.freeze(['slider', 'knob', 'toggle', 'button', 'xy', 'pads', 'steps', 'sliders', 'matrix', 'kit', 'shiftreg', 'acid', 'seq', 'switcher']);

/** Calls that draw what a pattern is doing - its sound, or its events and values. */
export const DISPLAY_WIDGETS = Object.freeze(['scope', 'spectrum', 'waveform', 'imager', 'meter', 'punchcard', 'plot', 'chroma']);

/** The displays fed by a track's audio, which the engine has to tap. The rest are worked out from the pattern. */
export const AUDIO_DISPLAYS = Object.freeze(['scope', 'spectrum', 'waveform', 'imager', 'meter']);

/** Input widgets whose first argument is the control's DATA, written out as plain text rather than mini notation. */
export const RAW_TEXT_WIDGETS = Object.freeze(['steps', 'sliders', 'matrix', 'kit', 'shiftreg', 'acid']);

/**
 * The input widgets the editor draws IN PLACE of their call: the text folds away under the control
 * (it stays in the buffer, and is still what is evaluated), and right-clicking the control opens it.
 */
export const FOLDED_WIDGETS = Object.freeze(['steps', 'sliders', 'matrix', 'kit', 'shiftreg', 'acid', 'seq']);

/**
 * Every input widget's size, in CSS pixels: what it is drawn at unless its call says `{ size }`,
 * and the range a drag on its corner can take it over. Each default is the matching control
 * elsewhere in the app - the desk's and the device windows' knob, a device window's switch, the
 * piano roll's box slider, row height and value lane, the stereo image's square - so one written
 * into the code looks like the rest of the instrument. What `size` measures, per kind: a knob's
 * diameter, a slider's or a switch's width, a pad's side (one of pads()' pads), a step's cell, a
 * bar's height.
 */
export const INPUT_SIZES = Object.freeze({
  slider: Object.freeze({ size: 92, min: 40, max: 480 }),
  knob: Object.freeze({ size: 28, min: 16, max: 160 }),
  toggle: Object.freeze({ size: 64, min: 28, max: 200 }),
  button: Object.freeze({ size: 64, min: 28, max: 200 }),
  xy: Object.freeze({ size: 96, min: 48, max: 320 }),
  pads: Object.freeze({ size: 28, min: 16, max: 96 }),
  steps: Object.freeze({ size: 16, min: 8, max: 48 }),
  sliders: Object.freeze({ size: 64, min: 24, max: 240 }),
  matrix: Object.freeze({ size: 16, min: 8, max: 48 }),
  kit: Object.freeze({ size: 16, min: 8, max: 48 }),
  shiftreg: Object.freeze({ size: 16, min: 8, max: 48 }),
  acid: Object.freeze({ size: 64, min: 24, max: 240 }),
  seq: Object.freeze({ size: 64, min: 24, max: 240 }),
});

/**
 * How tall a display is drawn (`{ height }`), or how big a square one is (`{ size }`, the stereo
 * image and the pitch wheel), unless its call says otherwise: the default and the range a drag
 * on its corner, or the call, can take it over.
 */
export const DISPLAY_SIZES = Object.freeze({
  scope: Object.freeze({ key: 'height', size: 48, min: 24, max: 240 }),
  spectrum: Object.freeze({ key: 'height', size: 64, min: 32, max: 240 }),
  waveform: Object.freeze({ key: 'height', size: 48, min: 24, max: 240 }),
  plot: Object.freeze({ key: 'height', size: 48, min: 24, max: 240 }),
  punchcard: Object.freeze({ key: 'height', size: 64, min: 24, max: 240 }),
  imager: Object.freeze({ key: 'size', size: 96, min: 48, max: 240 }),
  chroma: Object.freeze({ key: 'size', size: 96, min: 48, max: 240 }),
});

const side = (size, min, max) => Object.freeze({ size, min, max });
const displayHeight = (kind) => side(DISPLAY_SIZES[kind].size, DISPLAY_SIZES[kind].min, DISPLAY_SIZES[kind].max);
const DISPLAY_WIDTH = side(320, 96, 1200);

/**
 * The kinds whose width and height are set apart, as `{ width, height }` in the call: each side's
 * default and the range a corner drag can take it over, and which side(s) a lone `{ size }` - or a
 * display's lone `{ height }` - still sets. A default of null is the control's own height as the
 * app draws it. What the sides measure: a slider's, switch's, meter's or display's whole box, a
 * step's or matrix cell's, or one bar of sliders(). The square kinds (knob, xy, imager, chroma)
 * are not here: one `{ size }` is their side.
 */
export const WIDGET_BOXES = Object.freeze({
  slider: Object.freeze({ width: INPUT_SIZES.slider, height: side(null, 14, 96), lone: 'width' }),
  toggle: Object.freeze({ width: INPUT_SIZES.toggle, height: side(null, 14, 96), lone: 'width' }),
  button: Object.freeze({ width: INPUT_SIZES.button, height: side(null, 14, 96), lone: 'width' }),
  steps: Object.freeze({ width: INPUT_SIZES.steps, height: INPUT_SIZES.steps, lone: 'both' }),
  matrix: Object.freeze({ width: INPUT_SIZES.matrix, height: INPUT_SIZES.matrix, lone: 'both' }),
  kit: Object.freeze({ width: INPUT_SIZES.kit, height: INPUT_SIZES.kit, lone: 'both' }),
  shiftreg: Object.freeze({ width: INPUT_SIZES.shiftreg, height: INPUT_SIZES.shiftreg, lone: 'both' }),
  // A bar's width and height, as sliders()'s.
  acid: Object.freeze({ width: side(16, 6, 48), height: INPUT_SIZES.acid, lone: 'height' }),
  seq: Object.freeze({ width: side(16, 6, 48), height: INPUT_SIZES.seq, lone: 'height' }),
  sliders: Object.freeze({ width: side(16, 6, 48), height: INPUT_SIZES.sliders, lone: 'height' }),
  meter: Object.freeze({ width: side(48, 6, 480), height: side(12, 6, 240), lone: null }),
  scope: Object.freeze({ width: DISPLAY_WIDTH, height: displayHeight('scope'), lone: 'height' }),
  spectrum: Object.freeze({ width: DISPLAY_WIDTH, height: displayHeight('spectrum'), lone: 'height' }),
  waveform: Object.freeze({ width: DISPLAY_WIDTH, height: displayHeight('waveform'), lone: 'height' }),
  plot: Object.freeze({ width: DISPLAY_WIDTH, height: displayHeight('plot'), lone: 'height' }),
  punchcard: Object.freeze({ width: DISPLAY_WIDTH, height: displayHeight('punchcard'), lone: 'height' }),
});

const clampTo = (r, v) => Math.round(Math.min(r.max, Math.max(r.min, v)));

/**
 * The `{ width, height }` a box kind is drawn at, from `read(key)` - the number its call gives a
 * key, or null. An explicit width or height wins; a lone `{ size }` sets the side(s) the kind says;
 * the rest take the default (null for a height the app's own CSS draws). Every number is clamped
 * to its side's range. Null for a kind that is not a box.
 */
export function widgetBox(kind, read) {
  const spec = WIDGET_BOXES[kind];
  if (!spec) return null;
  const num = (k) => {
    const v = read(k);
    return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
  };
  const size = INPUT_SIZES[kind] ? num('size') : null; // a display's lone `{ height }` is its height already
  const pick = (dim) => {
    const asked = num(dim) ?? (spec.lone === dim || spec.lone === 'both' ? size : null);
    return asked === null ? spec[dim].size : clampTo(spec[dim], asked);
  };
  return { width: pick('width'), height: pick('height') };
}

/** The keys a corner drag writes for a kind - `['width', 'height']` or `['size']` - and the ones it clears. */
export function sizeKeys(kind) {
  if (WIDGET_BOXES[kind]) return { write: ['width', 'height'], drop: INPUT_SIZES[kind] ? ['size'] : [] };
  if (DISPLAY_SIZES[kind]) return { write: [DISPLAY_SIZES[kind].key], drop: [] };
  return { write: ['size'], drop: [] };
}

/** A widget's size, as its call's `{ size }` asks (clamped to its range), else its default. */
export function widgetSize(kind, asked) {
  const s = INPUT_SIZES[kind];
  if (!s) return null;
  const v = Number(asked);
  if (asked === null || asked === undefined || !Number.isFinite(v)) return s.size;
  return Math.round(Math.min(s.max, Math.max(s.min, v)));
}

const INPUT_SET = new Set(INPUT_WIDGETS);
const DISPLAY_SET = new Set(DISPLAY_WIDGETS);
const NAME_RE = new RegExp(`(${[...INPUT_WIDGETS, ...DISPLAY_WIDGETS].join('|')})\\s*\\(`, 'g');

/**
 * The code with every string's and comment's contents blanked to spaces (newlines kept, so every
 * offset still lines up), plus where each string literal is. A call written inside a string or a
 * comment is not a call.
 */
export function maskCode(code) {
  const src = String(code);
  const mask = src.split('');
  const lits = [];
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (mask[k] !== '\n') mask[k] = ' ';
  };
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      const from = i;
      while (i < n && src[i] !== '\n') i++;
      blank(from, i);
      continue;
    }
    if (c === '/' && d === '*') {
      const from = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(i + 2, n);
      blank(from, i);
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const from = i;
      i++;
      while (i < n && src[i] !== c && (c === '`' || src[i] !== '\n')) {
        if (src[i] === '\\') i++;
        i++;
      }
      if (src[i] === c) {
        lits.push({ fullStart: from, contentStart: from + 1, fullEnd: i + 1, quote: c });
        blank(from + 1, i);
        i++;
      }
      continue;
    }
    i++;
  }
  return { masked: mask.join(''), lits };
}

/**
 * Every widget call in `code`, in document order:
 *
 *   { kind, name, at, open, method, input, lit }
 *
 * `at` is where the name starts and is the call's identity; `open` is the index of its `(`.
 * `method` says it was written after a dot (`.scope()`), `input` that it is one of the controls.
 * `lit` is where the content of a string literal written as the first argument starts, or -1.
 *
 * Input widgets are builders, so a dotted `x.slider()` is somebody else's method and is skipped.
 * Displays come in both spellings: on a pattern they show that pattern, bare they show the master.
 * A name declared as a function (`function plot(...)`) or preceded by an identifier character
 * (`myslider(`) is not one of these.
 */
export function findWidgetCalls(code, masking = null) {
  const src = String(code);
  const { masked, lits } = masking ?? maskCode(src);
  const litAt = new Map(lits.map((l) => [l.fullStart, l]));
  const out = [];
  NAME_RE.lastIndex = 0;
  let m;
  while ((m = NAME_RE.exec(masked))) {
    const name = m[1];
    const at = m.index;
    const before = at > 0 ? masked[at - 1] : '';
    if (/[\w$]/.test(before)) continue;
    let j = at;
    while (j > 0 && /\s/.test(masked[j - 1])) j--;
    const method = j > 0 && masked[j - 1] === '.';
    if (!method && /\bfunction\s*\*?\s*$/.test(masked.slice(Math.max(0, j - 12), j))) continue;
    const input = INPUT_SET.has(name);
    // `.seq("…")` on a track is its seq() (see Sig#seq); every other input dotted is somebody else's.
    if (input && method && name !== 'seq') continue;
    if (!input && !DISPLAY_SET.has(name)) continue;
    const open = at + m[0].length - 1;
    let k = open + 1;
    while (k < src.length && /\s/.test(src[k])) k++;
    // seq(a, b) with patterns is the join (signal.mjs's seq); only the step sequencer is a control.
    if (name === 'seq' && !isSeqWidgetCall(callArgs(src, open, masked)?.args ?? null)) continue;
    const lit = litAt.get(k);
    const call = { kind: name, name, at, open, method, input, lit: lit ? lit.contentStart : -1 };
    // A matrix's rows are each their own literal, inside the object: where each one's text starts,
    // by row name, so a row's cells can carry the spans the highlighter lights, as steps() cells do.
    if ((name === 'matrix' || name === 'kit') && src[k] === '{') {
      const rows = {};
      for (const r of matrixRows(src, k)) if (r.form === 'text' && !(r.key in rows)) rows[r.key] = r.from;
      if (Object.keys(rows).length) call.rows = rows;
    }
    out.push(call);
  }
  return out;
}

/**
 * Whether a seq() call - its arguments as callArgs gives them - is the step sequencer: nothing, a
 * count, or one string of steps, with an options object after it or not. Anything else is the join
 * of patterns that splits each cycle between them, as it always was. A call not yet closed (null)
 * is read as the sequencer while it is being typed.
 */
export function isSeqWidgetCall(args) {
  if (!args) return true;
  const pos = args.length && args[args.length - 1].text[0] === '{' ? args.slice(0, -1) : args;
  if (pos.length > 1) return false;
  if (!pos.length) return true;
  const t = pos[0].text.trim();
  return /^\d+$/.test(t) || !!wholeLiteral(t);
}

/**
 * The rewrites that tag each widget call with where it is, for the evaluation's transpile: `[from,
 * to, text]` triples over `code`, with document offsets made absolute by `base`.
 *
 *   slider(0.5, 0, 1)   ->  _input([AT, LIT], 'slider', 0.5, 0, 1)
 *   matrix({ bd: "x" })  ->  _input([AT, -1, { bd: ROW }], 'matrix', { bd: "x" })
 *   x.scope()           ->  x._display(AT, 'scope', )
 *   scope()             ->  _display(AT, 'scope', )
 *
 * An empty argument list leaves a trailing comma, which a call accepts.
 */
export function widgetCallEdits(code, base = 0, masking = null) {
  const edits = [];
  for (const c of findWidgetCalls(code, masking)) {
    const at = base + c.at;
    const lit = c.lit >= 0 ? base + c.lit : -1;
    const rows = c.rows ? `, ${JSON.stringify(Object.fromEntries(Object.entries(c.rows).map(([k, v]) => [k, base + v])))}` : '';
    const text = c.input
      ? `_input([${at}, ${lit}${rows}], '${c.kind}', `
      : `_display(${at}, '${c.kind}', `;
    // A dotted seq() is the track's method given the control: `.seq(_input(…))`.
    if (c.input && c.method) {
      const close = callArgs(code, c.open, masking?.masked)?.close;
      if (close == null) continue;
      edits.push([c.at, c.open + 1, `seq(${text}`], [close, close, ')']);
      continue;
    }
    edits.push([c.at, c.open + 1, text]);
  }
  return edits;
}

/**
 * The argument list of the call whose `(` is at `open`: where it closes and the span of each
 * top-level argument, trimmed - `{ close, args: [{ from, to, text }] }`, or null when the call is
 * not closed. Brackets, strings and comments nest; an empty list has no arguments. `masked` is
 * maskCode's text for `code`, for a caller that already has it.
 */
export function callArgs(code, open, masked = maskCode(String(code)).masked) {
  const src = String(code);
  if (src[open] !== '(') return null;
  const args = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        pushArg(src, args, from, i);
        return { close: i, args };
      }
    } else if (ch === ',' && depth === 1) {
      pushArg(src, args, from, i);
      from = i + 1;
    }
  }
  return null;
}

function pushArg(src, args, from, to) {
  let a = from;
  let b = to;
  while (a < b && /\s/.test(src[a])) a++;
  while (b > a && /\s/.test(src[b - 1])) b--;
  if (a === b && args.length === 0 && /^\s*$/.test(src.slice(from, to))) return; // f() has no arguments
  if (a === b && args.length > 0 && src[to] === ')') return; // f(a, b,) - a trailing comma is not an argument
  args.push({ from: a, to: b, text: src.slice(a, b) });
}

/**
 * The steps a row of cells is written as: whitespace-separated tokens when there is any
 * whitespace, otherwise one character per step - `"x . x ."` and `"x.x."` are the same row. Each
 * cell is `{ token, from, to, on }` with offsets into the text; `.`, `~`, `-` and `_` are rests.
 */
export function parseCells(text) {
  return scanRow(text).cells;
}

// A row's cells and its loop marks (`|`, as acid()'s and seq()'s rows have them): a mark is no cell,
// and sits before the cell `step`. Spaced rows keep a mark as a word of its own; a one-character-a-step
// row has it as a character.
function scanRow(text) {
  const src = String(text ?? '');
  const cells = [];
  const marks = [];
  const add = (token, from) => {
    if (token === '|') marks.push({ from, to: from + 1, step: cells.length });
    else cells.push(cellOf(token, from));
  };
  if (/\s/.test(src.trim())) {
    const re = /\S+/g;
    let m;
    while ((m = re.exec(src))) add(m[0], m.index);
  } else {
    const lead = src.length - src.trimStart().length;
    const body = src.trim();
    for (let i = 0; i < body.length; i++) add(body[i], lead + i);
  }
  return { cells, marks };
}

/**
 * The steps a row of cells loops, `{ from, to, n, marked }` (to exclusive): between its two `|`
 * marks, or the whole row when it has fewer than two (a lone mark loops from it to the end), as
 * acid.mjs's acidLoop reads them. `marked` is whether the row has any mark.
 */
export function cellLoop(text) {
  const { cells, marks } = scanRow(text);
  const n = cells.length;
  const from = Math.min(marks[0]?.step ?? 0, n);
  const to = marks.length >= 2 ? Math.max(from, Math.min(marks[1].step, n)) : n;
  return to > from ? { from, to, n, marked: marks.length > 0 } : { from: 0, to: n, n, marked: marks.length > 0 };
}

/**
 * The row with its loop marks around steps `from` to `to` (exclusive), put in the way the row is
 * written - a word of their own in a spaced row, a character in a one-character-a-step row - and
 * the rest of it as it was. No marks when that is all of the row.
 */
export function setCellLoop(text, from, to) {
  const src = String(text ?? '');
  const { marks } = scanRow(src);
  const compact = !/\s/.test(src.trim());
  let clean = src;
  for (const m of [...marks].reverse()) {
    if (compact) {
      clean = clean.slice(0, m.from) + clean.slice(m.to);
      continue;
    }
    const after = clean.slice(m.to).search(/\S/);
    if (after >= 0) clean = clean.slice(0, m.from) + clean.slice(m.to + after);
    else {
      const before = clean.slice(0, m.from).length - clean.slice(0, m.from).trimEnd().length;
      clean = clean.slice(0, m.from - before) + clean.slice(m.to);
    }
  }
  const { cells } = scanRow(clean);
  const n = cells.length;
  const a = Math.max(0, Math.min(n, Math.round(from)));
  const b = Math.max(a, Math.min(n, Math.round(to)));
  if (!n || (a === 0 && b === n) || a === b) return clean;
  const mark = compact ? '|' : '| ';
  const closed = b < n ? clean.slice(0, cells[b].from) + mark + clean.slice(cells[b].from)
    : clean.slice(0, cells[n - 1].to) + (compact ? '|' : ' |') + clean.slice(cells[n - 1].to);
  return closed.slice(0, cells[a].from) + mark + closed.slice(cells[a].from);
}

// `next` (a rewrite of the row `was`) with the loop marks `was` had, around the same steps (`map`
// moves them when the rewrite changed the count of steps).
function keepLoop(was, next, map = (from, to) => [from, to]) {
  const loop = cellLoop(was);
  if (!loop.marked) return next;
  const [from, to] = map(loop.from, loop.to);
  return setCellLoop(next, from, to);
}

const REST_TOKENS = new Set(['.', '~', '-', '_']);

function cellOf(token, from) {
  return { token, from, to: from + token.length, on: !REST_TOKENS.has(token) };
}

/**
 * The row text with cell `index` switched on or off, written so nothing else in the row moves:
 * a one-character row stays one character per step, and a token row keeps its spacing - an
 * off cell becomes `.` padded to the width the hit had, a cell switched on takes the nearest
 * hit's token to its left (else "x") when it fits the width the rest had.
 */
export function toggleCell(text, index) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  const cell = cells[index];
  if (!cell) return src;
  const compact = !/\s/.test(src.trim());
  let token;
  if (cell.on) token = '.';
  else {
    const left = cells.slice(0, index).reverse().find((c) => c.on) ?? cells.find((c) => c.on);
    token = left ? left.token : 'x';
    if (compact && token.length > 1) token = 'x';
  }
  if (!compact) {
    // Keep the column: pad the shorter of the two with spaces after it, when the gap allows.
    const width = cell.to - cell.from;
    if (token.length < width) token = token.padEnd(width, ' ');
  }
  return src.slice(0, cell.from) + token + src.slice(cell.to);
}

/**
 * The text of a row of values with value `index` set to `value` - for sliders(), whose cells are
 * numbers. Written with `decimals` places, and the rest of the row left exactly as it was.
 */
export function setCellValue(text, index, value, decimals = 2) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  const cell = cells[index];
  if (!cell) return src;
  return src.slice(0, cell.from) + formatNumber(value, decimals) + src.slice(cell.to);
}

/**
 * The row thrown again at random: as many hits as it has now, in new places, each spelled with
 * one of the row's own hit tokens (x when it has none). A row with no hits, or nothing but, gets
 * half its cells. Written the way the row was - one character per step, or spaced - and any
 * space around it kept, so the grid redraws in place. `random` is the generator, for tests.
 */
export function randomRow(text, random = Math.random) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  const n = cells.length;
  if (!n) return src;
  const compact = !/\s/.test(src.trim());
  const hits = cells.filter((c) => c.on).map((c) => c.token);
  const pool = hits.length ? [...new Set(hits)] : ['x'];
  let k = hits.length;
  if (k === 0 || k === n) k = Math.ceil(n / 2);
  const pick = (count) => Math.min(count - 1, Math.floor(random() * count));
  const order = cells.map((_, i) => i);
  for (let i = 0; i < k; i++) { // a partial shuffle: the first k places are the hits
    const j = i + pick(n - i);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const on = new Set(order.slice(0, k));
  const row = cells.map((_, i) => (on.has(i) ? pool[pick(pool.length)] : '.'));
  const lead = src.length - src.trimStart().length;
  const trail = src.length - src.trimEnd().length;
  return keepLoop(src, src.slice(0, lead) + row.join(compact ? '' : ' ') + src.slice(src.length - trail));
}

// A row's cells written back the way the row was - one character a step, or spaced - with any
// space around it kept, so the grid redraws in place.
function writeRow(src, tokens, map) {
  const compact = !/\s/.test(src.trim());
  const lead = src.length - src.trimStart().length;
  const trail = src.length - src.trimEnd().length;
  const body = compact ? tokens.map((t) => (t.length > 1 ? 'x' : t)).join('') : tokens.join(' ');
  return keepLoop(src, src.slice(0, lead) + body + src.slice(src.length - trail), map);
}

/** How far a density drag reaches: 0 every hit gone, 1 the row as written, 2 every cell a hit. */
export const DENSITY_MAX = 2;

// How strongly a cell sits on the beat: 0 on the downbeat, 1 on the half, 2 on the quarters, and
// so on down to the odd sixteenths - the fewest halvings of the cycle that land on it.
function beatDepth(i, n) {
  for (let k = 0; k <= 12; k++) if (((i * 2 ** k) % n) === 0) return k;
  return 13;
}

/**
 * The row at another density, from the row as it stood when the drag began: `amount` 1 is that
 * row, below it hits go - the weakest first (the odd sixteenths, then the eighths' offbeats, the
 * downbeat last) until none are left at 0 - and above it the rests fill, the strongest first,
 * until every cell plays at DENSITY_MAX. The order is the row's own and fixed (ties broken by a
 * hash of the row), so dragging back puts back the very hits that went. Written as toggleCell
 * writes a cell, so the row keeps its spacing and a hit takes the token beside it.
 */
export function densityRow(text, amount) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  const n = cells.length;
  const a = Math.min(DENSITY_MAX, Math.max(0, Number(amount)));
  if (!n || !Number.isFinite(a) || a === 1) return src;
  let h = 2166136261;
  for (const ch of src) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const tie = (i) => {
    let x = Math.imul((h ^ (i + 1)) >>> 0, 2654435761) >>> 0;
    x ^= x >>> 15;
    return x / 4294967296;
  };
  const rank = (i) => beatDepth(i, n) + tie(i);
  let picks;
  if (a < 1) {
    const hits = cells.map((c, i) => (c.on ? i : -1)).filter((i) => i >= 0).sort((x, y) => rank(y) - rank(x));
    picks = hits.slice(0, Math.round(hits.length * (1 - a)));
  } else {
    const rests = cells.map((c, i) => (c.on ? -1 : i)).filter((i) => i >= 0).sort((x, y) => rank(x) - rank(y));
    picks = rests.slice(0, Math.round(rests.length * (a - 1)));
  }
  let out = src;
  for (const i of picks) out = toggleCell(out, i);
  return out;
}

/**
 * The row at half its resolution: each pair of cells one cell, a hit when either was (spelled
 * with the first hit's token), so nothing played is dropped - a hit moves earlier by at most one
 * of the old steps. An odd last cell stands alone. A row of one cell, or none, is as it was.
 */
export function coarserRow(text) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  if (cells.length < 2) return src;
  const tokens = [];
  for (let i = 0; i < cells.length; i += 2) {
    const hit = [cells[i], cells[i + 1]].find((c) => c?.on);
    tokens.push(hit ? hit.token : '.');
  }
  return writeRow(src, tokens, (from, to) => [Math.floor(from / 2), Math.ceil(to / 2)]);
}

/** The row at twice its resolution: each cell itself followed by a rest. Undone by coarserRow. */
export function finerRow(text) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  if (!cells.length) return src;
  return writeRow(src, cells.flatMap((c) => [c.on ? c.token : '.', '.']), (from, to) => [from * 2, to * 2]);
}

/**
 * The row of values thrown again at random: as many as now, each anywhere from `min` to `max`,
 * written with `decimals` places. With a `deviation`, each one is thrown near the value it had
 * instead (see rerollValue). `random` is the generator, for tests.
 */
export function randomValues(text, min = 0, max = 1, decimals = 2, random = Math.random, deviation = null) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  if (!cells.length) return src;
  const lo = Number.isFinite(Number(min)) ? Number(min) : 0;
  const hi = Number.isFinite(Number(max)) ? Number(max) : 1;
  const row = deviation == null
    ? cells.map(() => formatNumber(lo + (hi - lo) * random(), decimals))
    : cells.map((c) => formatNumber(rerollValue(Number(c.token), { min: lo, max: hi, deviation, random }), decimals));
  const lead = src.length - src.trimStart().length;
  const trail = src.length - src.trimEnd().length;
  return src.slice(0, lead) + row.join(' ') + src.slice(src.length - trail);
}

// ---------------------------------------------------------------------------- mutation

/** The option that makes a row change a little every time it comes round: `{ mutate: 0.05 }`. */
export const MUTATE_OPTION = 'mutate';

/** The option that keeps a re-thrown value of sliders() near the one it had: `{ deviation: 1 }`. */
export const DEVIATION_OPTION = 'deviation';

/**
 * How long before a pass of a row ends its mutation is written, in seconds: the scheduler's
 * lookahead (150 ms, see scheduler.mjs) plus a frame and the trip to the host, so the new row is
 * in the host before the scheduler reads the first step of the next pass.
 */
export const MUTATE_LEAD_SEC = 0.2;

const probability = (p) => {
  const v = Number(p);
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
};

// `edits` ({ from, to, text }, in order, not overlapping) applied to `src`.
function applyEdits(src, edits) {
  let out = '';
  let at = 0;
  for (const e of edits) {
    out += src.slice(at, e.from) + e.text;
    at = e.to;
  }
  return out + src.slice(at);
}

/**
 * A row of cells after one pass of mutation: each cell on its own switches - a hit to a rest, a
 * rest to a hit - with probability `p`. 0 leaves the row as it is, 0.5 throws every cell again,
 * and 1 turns the row into its inverse, so it alternates with it. A cell switched on takes the
 * nearest hit's token to its left in the row as it was (x when it had none); one switched off
 * becomes `.`, written so the columns stay as toggleCell keeps them. `{ text, edits }`: the new
 * row, and the edits over the old one that make it (`{ from, to, text }`, one per switched cell,
 * in order). `random` is the generator - one draw per cell, in order - for tests.
 */
export function mutateRow(text, p, random = Math.random) {
  const src = String(text ?? '');
  const cells = parseCells(src);
  const prob = probability(p);
  const compact = !/\s/.test(src.trim());
  const edits = [];
  cells.forEach((cell, i) => {
    if (!(random() < prob)) return;
    let token;
    if (cell.on) token = '.';
    else {
      const left = cells.slice(0, i).reverse().find((c) => c.on) ?? cells.find((c) => c.on);
      token = left ? left.token : 'x';
      if (compact && token.length > 1) token = 'x';
    }
    if (!compact && token.length < cell.to - cell.from) token = token.padEnd(cell.to - cell.from, ' ');
    edits.push({ from: cell.from, to: cell.to, text: token });
  });
  return { text: applyEdits(src, edits), edits };
}

// A standard normal draw from two uniform ones.
function normal(random) {
  const u = 1 - random(); // (0, 1], so the log is finite
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * A value thrown again: anywhere from `min` to `max` alike, or - with a `deviation` - `old` plus a
 * bell-curve step with that standard deviation, in the value's own units, so about two thirds
 * land within one deviation of where they were. Kept inside min..max either way. A cell with no
 * number to start from is thrown anywhere.
 */
export function rerollValue(old, { min = 0, max = 1, deviation = null, random = Math.random } = {}) {
  const lo = Math.min(Number(min), Number(max));
  const hi = Math.max(Number(min), Number(max));
  const s = deviation == null ? NaN : Number(deviation);
  const v = Number.isFinite(s) && s >= 0 && Number.isFinite(Number(old))
    ? Number(old) + normal(random) * s
    : Number(min) + (Number(max) - Number(min)) * random();
  return Math.min(hi, Math.max(lo, v));
}

/**
 * A row of values after one pass of mutation: each value on its own is thrown again (see
 * rerollValue) with probability `p`, and written with `decimals` places. `{ text, edits }` as
 * mutateRow gives them. `random` is the generator, for tests: one draw per cell for the choice,
 * then what the throw takes.
 */
export function mutateValues(text, p, { min = 0, max = 1, decimals = 2, deviation = null, random = Math.random } = {}) {
  const src = String(text ?? '');
  const prob = probability(p);
  const edits = [];
  for (const cell of parseCells(src)) {
    if (!(random() < prob)) continue;
    const next = formatNumber(rerollValue(Number(cell.token), { min, max, deviation, random }), decimals);
    if (next !== cell.token) edits.push({ from: cell.from, to: cell.to, text: next });
  }
  return { text: applyEdits(src, edits), edits };
}

/** A number as a widget writes it into the code: fixed decimals, no trailing zeros past one. */
export function formatNumber(value, decimals = 2) {
  const v = Number(value);
  if (!Number.isFinite(v)) return '0';
  let s = v.toFixed(Math.max(0, decimals));
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return s;
}

/** How many cells steps(), sliders() or a matrix row has when the call gives none it can read. */
export const DEFAULT_CELL_COUNT = 8;

/** A whole number of cells from a count: `8` -> 8; anything but a whole number from 1 up -> null. */
export function cellCount(n) {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 ? n : null;
}

/** A row of `n` rests: what `steps(8)` and a matrix row of `8` stand for. */
export function restRow(n) {
  return Array.from({ length: n }, () => '.').join(' ');
}

/** A row of `n` values, every one halfway from `min` to `max`: what `sliders(8)` stands for. */
export function middleRow(n, min = 0, max = 1) {
  const lo = Number.isFinite(Number(min)) ? Number(min) : 0;
  const hi = Number.isFinite(Number(max)) ? Number(max) : 1;
  return Array.from({ length: n }, () => formatNumber((lo + hi) / 2, 3)).join(' ');
}

// A string literal that is the whole of `text`, as `{ from, to }` of its content, or null. A
// template with a `${}` in it is code, not a row.
function wholeLiteral(text) {
  const t = String(text ?? '');
  const lit = maskCode(t).lits[0];
  if (!lit || lit.fullStart !== 0 || lit.fullEnd !== t.length) return null;
  const content = t.slice(lit.contentStart, lit.fullEnd - 1);
  if (lit.quote === '`' && content.includes('${')) return null;
  return { from: lit.contentStart, to: lit.fullEnd - 1, text: content };
}

/**
 * What the code written as a row of cells says, for the editor to draw: the cells argument of
 * steps() or sliders(), or a matrix row's value. `text` is the argument's source, or null when
 * there is none.
 *
 *   { form: 'text', text, from, to }   a string literal: its content, and where that is in `text`
 *   { form: 'count', count, valid }    a number: that many cells (`valid` false past a whole number from 1)
 *   { form: 'none' }                   nothing written
 *   { form: 'code' }                   anything else - an expression only an evaluation can read
 */
export function rowSource(text) {
  if (text === null || text === undefined || !String(text).trim()) return { form: 'none' };
  const t = String(text).trim();
  const lit = wholeLiteral(t);
  if (lit) return { form: 'text', ...lit };
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(t)) {
    const count = cellCount(Number(t));
    return { form: 'count', count: count ?? DEFAULT_CELL_COUNT, valid: count !== null };
  }
  return { form: 'code' };
}

/**
 * The rows of a matrix() written as an object literal, one per entry:
 *
 *   { key, keyFrom, keyTo, form, from, to, text, count? }
 *
 * `form` is rowSource's: 'text' for `bd: "x . . ."`, where from/to span the string's CONTENT and
 * `text` is it; 'count' for `bd: 8`, where from/to span the number and `text` is that many rests;
 * 'code' for any other value, which only an evaluation can read (`text` is empty). Keys may be
 * plain words, numbers or quoted. `open` is the index of the object's `{`.
 *
 * A kit()'s row can carry its sound's settings after its cells - `rim: ["x . x .", { pitch: 3 }]` -
 * read as the cells (text or count, from/to inside the brackets) with `overrides`: `{ from, to,
 * text }` spanning the settings' object. `valueFrom`/`valueTo` span the whole value either way.
 */
export function matrixRows(code, open) {
  const src = String(code);
  if (src[open] !== '{') return [];
  const { masked, lits } = maskCode(src);
  const spans = [];
  let depth = 0;
  let from = open + 1;
  let close = -1;
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      depth--;
      if (depth === 0) {
        spans.push([from, i]);
        close = i;
        break;
      }
    } else if (ch === ',' && depth === 1) {
      spans.push([from, i]);
      from = i + 1;
    }
  }
  if (close < 0) return [];
  const rows = [];
  for (let [a, b] of spans) {
    while (a < b && /\s/.test(src[a])) a++;
    while (b > a && /\s/.test(src[b - 1])) b--;
    if (a === b) continue;
    const colon = masked.indexOf(':', a);
    if (colon < 0 || colon >= b) continue;
    let ke = colon;
    while (ke > a && /\s/.test(src[ke - 1])) ke--;
    let key;
    let keyFrom;
    const quoted = lits.find((l) => l.fullStart === a && l.fullEnd === ke);
    if (quoted) {
      key = src.slice(quoted.contentStart, quoted.fullEnd - 1);
      keyFrom = quoted.contentStart;
    } else {
      key = src.slice(a, ke);
      keyFrom = a;
      if (!/^[\w$#]+$/.test(key)) continue;
    }
    if (!key) continue;
    let vs = colon + 1;
    while (vs < b && /\s/.test(src[vs])) vs++;
    // `[cells, { settings }]`: the cells read as any row's are, the settings kept beside them.
    let cs = vs;
    let ce = b;
    let overrides = null;
    if (src[vs] === '[' && src[b - 1] === ']') {
      let d = 0;
      let comma = -1;
      for (let i = vs; i < b; i++) {
        const ch = masked[i];
        if ('([{'.includes(ch)) d++;
        else if (')]}'.includes(ch)) d--;
        else if (ch === ',' && d === 1) { comma = i; break; }
      }
      if (comma > 0) {
        cs = vs + 1;
        ce = comma;
        let os = comma + 1;
        let oe = b - 1;
        while (os < oe && /\s/.test(src[os])) os++;
        while (oe > os && /\s/.test(src[oe - 1])) oe--;
        if (src[os] === '{' && src[oe - 1] === '}') overrides = { from: os, to: oe, text: src.slice(os, oe) };
        while (cs < ce && /\s/.test(src[cs])) cs++;
        while (ce > cs && /\s/.test(src[ce - 1])) ce--;
      }
    }
    const value = rowSource(src.slice(cs, ce));
    const row = { key, keyFrom, keyTo: keyFrom + key.length, form: value.form, from: cs, to: ce, text: '', valueFrom: vs, valueTo: b };
    if (value.form === 'text') Object.assign(row, { from: cs + value.from, to: cs + value.to, text: value.text });
    else if (value.form === 'count') Object.assign(row, { text: restRow(value.count), count: value.count, valid: value.valid });
    else row.form = 'code';
    if (overrides && row.form !== 'code') row.overrides = overrides;
    else if (cs !== vs) row.form = 'code'; // brackets that are not [cells, { settings }]
    rows.push(row);
  }
  return rows;
}

/**
 * Whether the editor can draw a steps(), sliders() or matrix() call in place of its text: every
 * row it would draw is written as text or a count, or - for steps() and sliders() - not written at
 * all (drawn as the default count). A row written as an expression stays text - folding it would
 * hide code the control can't show - and so does a matrix whose object has no rows. A matrix()
 * written as nothing folds: its evaluation gives it rows, which the editor writes in.
 */
export function foldable(kind, args) {
  const pos = positionalArgs(kind, args);
  // A kit() with nothing written folds too: its evaluation throws its rows, and they are written in.
  if (kind === 'kit' && !pos[0]) return true;
  if (kind === 'matrix' || kind === 'kit') {
    const a = pos[0];
    if (!a) return true; // written as nothing: its rows are thrown empty and written in
    if (a.text[0] !== '{') return false;
    const rows = matrixRows(a.text, 0);
    // A sound's settings beside a row are a kit()'s; a matrix's row written so is code to read.
    return rows.length > 0 && rows.every((r) => r.form !== 'code' && (kind === 'kit' || !r.overrides));
  }
  return rowSource(pos[0]?.text).form !== 'code';
}

/**
 * The span a drawn row of cells folds over, as `{ from, to, whole }` offsets into the code `call`
 * (findWidgetCalls's) and `parsed` (callArgs's) were measured on. A call with nothing but its cells
 * folds whole, name to closing paren. With anything else written - `{ mutate }`, sliders()'s
 * range, shiftreg()'s chance - only the cells fold, and the rest stays code to read and edit:
 * `steps(▮▮▯▮, { mutate: 0.05 })`. With no cells written, the name and its paren fold.
 */
export function foldRange(kind, call, parsed) {
  const cells = positionalArgs(kind, parsed.args)[0] ?? null;
  if (parsed.args.length === (cells ? 1 : 0)) return { from: call.at, to: parsed.close + 1, whole: true };
  if (cells) return { from: cells.from, to: cells.to, whole: false };
  return { from: call.at, to: call.open + 1, whole: false };
}

/**
 * Which of a call's arguments (callArgs's `args`) is its options object, or -1. A display takes
 * one as its only argument; an input takes one after its values - `knob(0.8, { size: 48 })` - and
 * a matrix after its rows, which are an object too.
 */
export function optionsIndex(kind, args) {
  const isObj = (a) => !!a && a.text[0] === '{';
  if (kind === 'matrix' || kind === 'kit') return isObj(args[1]) ? 1 : -1;
  for (let i = args.length - 1; i >= 0; i--) if (isObj(args[i])) return i;
  return -1;
}

/**
 * A call's parsed arguments (callArgs's answer) and the text they were read from: `{ parsed, text }`.
 * Read from a folded call's own text (`foldText`, null when the call is not folded) when that holds
 * the whole call - true of one folded whole - else from `reachText()`, the text read on to where the
 * call can close: `seq({ pulses: 7 })` folds just its `seq(`, and its options object stays written
 * beside the control. `parsed` is null while the call has not closed.
 */
export function callParsedFolded(foldText, reachText, open) {
  if (foldText != null) {
    const parsed = callArgs(foldText, open);
    if (parsed) return { parsed, text: foldText };
  }
  const text = reachText();
  return { parsed: callArgs(text, open), text };
}

/** The arguments that are not the options object, in order: the ones a position names. */
export function positionalArgs(kind, args) {
  const o = optionsIndex(kind, args);
  return o < 0 ? args : args.filter((_, i) => i !== o);
}

/**
 * An options object's text with its strings, comments and everything nested in it blanked out,
 * keeping its length: only its own keys are left to find. The `width` of `{ midi: { width: 8 } }`
 * is the binding's, not the drawn width.
 */
export function optionsMask(text) {
  const masked = maskCode(String(text ?? '')).masked;
  let depth = 0;
  let out = '';
  for (const ch of masked) {
    const opens = ch === '{' || ch === '[' || ch === '(';
    const closes = ch === '}' || ch === ']' || ch === ')';
    if (closes) depth--;
    out += depth > 1 ? ' ' : ch;
    if (opens) depth++;
  }
  return out;
}

/** The number an options object's text gives `key` (`{ size: 48 }` -> 48), or null. Its own keys only. */
export function optionNumber(text, key) {
  const m = new RegExp(`(?:^|[{,\\s])${key}\\s*:\\s*([-+]?(?:\\d+\\.?\\d*|\\.\\d+))`).exec(optionsMask(text));
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

// An option's value as optionEdit and optionDrop find it written: a number, or true or false.
const OPTION_VALUE = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)|true\\b|false\\b';

/**
 * The one edit that sets option `key` to `value` in a call - `{ from, to, text }` over the same
 * code `parsed` (callArgs's answer) was measured on. Everything else in the call stays as written:
 * a number already there is replaced in place, a key is added to an options object that lacks it,
 * and a call with no options object gets one after its last argument.
 */
export function optionEdit(kind, parsed, key, value) {
  const text = String(value);
  const o = optionsIndex(kind, parsed.args);
  if (o >= 0) {
    const arg = parsed.args[o];
    const masked = optionsMask(arg.text);
    const m = new RegExp(`((?:^|[{,\\s])${key}\\s*:\\s*)(${OPTION_VALUE})`).exec(masked);
    if (m) {
      const from = arg.from + m.index + m[1].length;
      return { from, to: from + m[2].length, text };
    }
    // The key is new: before the closing brace, after whatever the object holds.
    const close = arg.text.lastIndexOf('}');
    const inner = arg.text.slice(1, close);
    if (!inner.trim()) return { from: arg.from, to: arg.from + arg.text.length, text: `{ ${key}: ${text} }` };
    let end = close;
    while (end > 1 && /\s/.test(arg.text[end - 1])) end--;
    const comma = arg.text[end - 1] === ',' ? ' ' : ', ';
    const at = arg.from + end;
    return { from: at, to: at, text: `${comma}${key}: ${text}` };
  }
  const last = parsed.args[parsed.args.length - 1];
  if (!last) {
    // Nothing between the parens: the options object is the call's first argument.
    return { from: parsed.close, to: parsed.close, text: `{ ${key}: ${text} }` };
  }
  return { from: last.to, to: last.to, text: `, { ${key}: ${text} }` };
}

/**
 * The one edit that takes option `key` (a number) out of a call's options object - `{ from, to,
 * text }` like optionEdit's - with the comma that went with it, or null when it is not there.
 */
export function optionDrop(kind, parsed, key) {
  const o = optionsIndex(kind, parsed.args);
  if (o < 0) return null;
  const arg = parsed.args[o];
  const masked = optionsMask(arg.text);
  const m = new RegExp(`(^|[{,\\s])(${key}\\s*:\\s*(?:${OPTION_VALUE}))`).exec(masked);
  if (!m) return null;
  let from = m.index + m[1].length;
  let to = from + m[2].length;
  const after = /^\s*,\s*/.exec(masked.slice(to));
  if (after) to += after[0].length;
  else {
    const before = /,\s*$/.exec(masked.slice(0, from));
    if (before) from -= before[0].length;
  }
  return { from: arg.from + from, to: arg.from + to, text: '' };
}


const NUMBER_TEXT = /^\s*[-+]?(?:\d+\.?\d*|\.\d+)\s*$/;

/**
 * What a row's call says of MUTATE_OPTION: `{ value }`, a number or null where it says nothing, or
 * `{ driven: true }` where it is written as a signal or a pattern. A shiftreg()'s is its second
 * argument.
 */
export function mutateWritten(kind, parsed) {
  if (kind === 'shiftreg') {
    const a = positionalArgs(kind, parsed.args)[1];
    if (!a) return { value: null };
    return NUMBER_TEXT.test(a.text) ? { value: Number(a.text) } : { driven: true };
  }
  const o = optionsIndex(kind, parsed.args);
  const text = o >= 0 ? parsed.args[o].text : null;
  if (!text || !new RegExp(`(?:^|[{,\\s])${MUTATE_OPTION}\\s*:`).test(optionsMask(text))) return { value: null };
  const v = optionNumber(text, MUTATE_OPTION);
  return v === null ? { driven: true } : { value: v };
}

/**
 * The one edit that sets a row's MUTATE_OPTION to `p`, or takes it out for null - `{ from, to,
 * text }` like optionEdit's, or null when there is nothing to do. An options object left empty goes
 * with it; a shiftreg()'s is its second argument, and null there is 0.
 */
export function mutateEdit(kind, parsed, p) {
  if (kind === 'shiftreg') {
    const pos = positionalArgs(kind, parsed.args);
    const text = String(p ?? 0);
    if (pos[1]) return { from: pos[1].from, to: pos[1].to, text };
    return pos[0] ? { from: pos[0].to, to: pos[0].to, text: `, ${text}` } : null;
  }
  return optionWrite(kind, parsed, MUTATE_OPTION, p);
}

/**
 * The one edit that sets option `key` to `value` (a number, true or false), or takes it out for
 * null - `{ from, to, text }` like optionEdit's, or null when there is nothing to do. An options
 * object left empty goes with it, and the comma before it.
 */
export function optionWrite(kind, parsed, key, value) {
  if (value != null) return optionEdit(kind, parsed, key, value);
  const o = optionsIndex(kind, parsed.args);
  if (o < 0) return null;
  const opts = parsed.args[o];
  const only = new RegExp(`^\\{\\s*${key}\\s*:\\s*(?:${OPTION_VALUE})\\s*,?\\s*\\}$`).test(maskCode(opts.text).masked);
  if (!only) return optionDrop(kind, parsed, key);
  const prev = parsed.args[o - 1];
  return { from: prev ? prev.to : opts.from, to: opts.to, text: '' };
}

/**
 * A page added to a seq() or steps() call, or its last one taken off (`op` 'add' or 'remove'), as
 * the edits that write it: `{ edits: [{ from, to, text }], pages }` over the same code `parsed`
 * (callArgs's answer) was measured on, not overlapping, and the pages the call says after them - or
 * null when there is nothing to do. A page is a copy of the last one (see seq.mjs's rowPages),
 * appended to the row - its loop marks left out - and `{ pages }` goes up by one; taking one off
 * drops the last page and `{ pages }` goes down, never below 1. `{ pages }` is written into the
 * call's options, an options object made for it, and taken out again at 1. A row written as a
 * count stays a count; a call with no row is its default count.
 */
export function pageEdits(kind, code, parsed, op) {
  if (!parsed || (op !== 'add' && op !== 'remove')) return null;
  const src = String(code);
  const o = optionsIndex(kind, parsed.args);
  const optsText = o >= 0 ? parsed.args[o].text : null;
  // pages written as anything but a number is the code's own: not rewritten here
  if (optsText && /(?:^|[{,\s])pages\s*:/.test(optionsMask(optsText)) && optionNumber(optsText, 'pages') === null) return null;
  const said = optsText ? optionNumber(optsText, 'pages') : null;
  const pages = Number.isInteger(said) && said >= 1 ? said : 1;
  if (op === 'remove' && pages <= 1) return null;
  const next = op === 'add' ? pages + 1 : pages - 1;
  const row = positionalArgs(kind, parsed.args)[0] ?? null;
  const form = row ? rowSource(row.text) : { form: 'none' };
  const edits = [];
  // A count's new count: the last page's steps more, or fewer.
  const counted = (n) => {
    const { per } = rowPages(n, pages);
    const last = Math.max(0, n - (pages - 1) * per);
    return op === 'add' ? n + last : n - last;
  };
  if (form.form === 'text') {
    const content = form.text;
    const at = row.from + form.from;
    const cells = parseCells(content);
    const n = cells.length;
    if (!n) return null;
    const { per } = rowPages(n, pages);
    const first = Math.min(n, (pages - 1) * per); // the last page's first step
    const compact = !/\s/.test(content.trim());
    if (op === 'add' && first < n) {
      const page = content.slice(cells[first].from, cells[n - 1].to);
      const copy = compact ? page.replace(/\|/g, '') : page.replace(/(^|\s+)\|(?=\s|$)/g, '').trimStart();
      const gap = first > 0 ? content.slice(cells[first - 1].to, cells[first].from) : '';
      const sep = compact ? '' : /^\s+$/.test(gap) ? gap : ' ';
      edits.push({ from: at + cells[n - 1].to, to: at + cells[n - 1].to, text: sep + copy });
    } else if (op === 'remove' && first > 0 && first < n) {
      edits.push({ from: at + cells[first - 1].to, to: at + cells[n - 1].to, text: '' });
    }
  } else if (form.form === 'count') {
    edits.push({ from: row.from, to: row.to, text: String(Math.max(1, counted(form.count))) });
  } else if (form.form === 'none') {
    const n = counted(kind === 'seq' ? SEQ_STEPS : DEFAULT_CELL_COUNT);
    // `seq()`: the count and the options written together
    if (o < 0) return { edits: [{ from: parsed.close, to: parsed.close, text: `${n}, { pages: ${next} }` }], pages: next };
    edits.push({ from: parsed.args[o].from, to: parsed.args[o].from, text: `${n}, ` });
  } else return null;
  const opt = optionWrite(kind, parsed, 'pages', next > 1 ? next : null);
  if (opt) edits.push(opt);
  return { edits: edits.sort((a, b) => b.from - a.from), pages: next };
}

/** `edits` (pageEdits', back to front and not overlapping) applied to `code`. */
export function applyCallEdits(code, edits) {
  let out = String(code);
  for (const e of [...edits].sort((a, b) => b.from - a.from)) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return out;
}

/**
 * The `.scale(...)` written straight after a call that closes at `close` in `code` (spaces and
 * line breaks between them allowed): `{ from, to, arg }` - the span of `.scale(...)` itself, and
 * its argument (callArgs's, null when it has none) - or null when the next thing is not one.
 */
export function trailingScale(code, close) {
  const src = String(code);
  const masked = maskCode(src).masked;
  const m = /^\s*\.\s*scale\s*\(/.exec(masked.slice(close + 1));
  if (!m) return null;
  const open = close + m[0].length;
  const parsed = callArgs(src, open, masked);
  if (!parsed) return null;
  let from = close + 1;
  while (/\s/.test(src[from])) from++;
  return { from, to: parsed.close + 1, arg: parsed.args[0] ?? null };
}

// ---------------------------------------------------------------------------- switcher()

/**
 * Which of a switcher's `count` patterns a value of its `on` names, from 1: the nearest whole
 * number, kept to 1..count. Null for a rest or something that is not a number.
 */
export function switcherBranch(value, count) {
  if (value === null || value === undefined || value === '') return null;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.min(Math.max(1, Number(count) || 1), Math.max(1, n));
}

/**
 * A switcher's patterns as written: the spans (callArgs's `{ from, to, text }`) of its arguments
 * but the options object, and the empty one a trailing comma leaves.
 */
export function switcherBranches(parsed) {
  if (!parsed) return [];
  return positionalArgs('switcher', parsed.args).filter((a) => a.text !== '');
}

/**
 * Where a click picks each of a switcher's patterns: `[{ from, to }]` over the code `parsed` was
 * measured on (`open` its `(`), one a pattern. A pattern's place runs from just after the `(` or the comma before
 * it - the indentation of its line with it - through the comma after it, so a pattern drawn as a
 * control (a steps() row folded into its cells) still has text around it to click.
 */
export function switcherSlots(code, parsed, open) {
  const src = String(code);
  const branches = switcherBranches(parsed);
  let from = open + 1;
  return branches.map((b) => {
    const comma = /^\s*,/.exec(src.slice(b.to, parsed.close));
    const to = comma ? b.to + comma[0].length : b.to;
    const slot = { from, to };
    from = to;
    return slot;
  });
}

/**
 * The span of the value a switcher's options object gives `on` - `{ from, to, text }`, offsets into
 * the code `parsed` was measured on - whatever it is written as (a number, a string, a knob()), or
 * null when it does not say.
 */
export function switcherOnSpan(parsed) {
  const o = parsed ? optionsIndex('switcher', parsed.args) : -1;
  if (o < 0) return null;
  const arg = parsed.args[o];
  const masked = optionsMask(arg.text);
  const m = /(?:^|[{,\s])on\s*:\s*/.exec(masked);
  if (!m) return null;
  let from = m.index + m[0].length;
  let depth = 0;
  let to = from;
  for (; to < masked.length; to++) {
    const ch = masked[to];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) break;
      depth--;
    } else if (ch === ',' && depth === 0) break;
  }
  while (to > from && /\s/.test(arg.text[to - 1])) to--;
  return { from: arg.from + from, to: arg.from + to, text: arg.text.slice(from, to) };
}

/**
 * The edit that gives a switcher call with no options object the object `objText`: `{ from, to,
 * text }` over the code `parsed` was measured on. It goes after the last pattern - on a line of its
 * own, indented as that pattern is, when the patterns are one a line and end with a comma.
 */
export function switcherOptionsInsert(code, parsed, objText) {
  const branches = switcherBranches(parsed);
  const last = branches[branches.length - 1];
  if (!last) return { from: parsed.close, to: parsed.close, text: objText };
  const src = String(code);
  const after = /^\s*,/.exec(src.slice(last.to, parsed.close));
  if (!after) return { from: last.to, to: last.to, text: `, ${objText}` };
  const comma = last.to + after[0].length;
  const lineStart = src.lastIndexOf('\n', last.from - 1) + 1;
  const indent = /^[ \t]*/.exec(src.slice(lineStart))[0];
  const ownLine = /^[ \t]*$/.test(src.slice(lineStart, last.from)) && src.slice(comma, parsed.close).includes('\n');
  return { from: comma, to: comma, text: ownLine ? `\n${indent}${objText},` : ` ${objText},` };
}

/**
 * The one edit that makes a switcher play its pattern `n` (from 1): `{ from, to, text }` like
 * optionEdit's. An `on` already written - a number, a pattern, a knob() - is replaced whole by the
 * number; an options object without one gets it; a call without one gets `{ on: n }` (see
 * switcherOptionsInsert).
 */
export function switcherOnEdit(code, parsed, n) {
  const text = String(n);
  const span = switcherOnSpan(parsed);
  if (span) return { from: span.from, to: span.to, text };
  if (optionsIndex('switcher', parsed.args) >= 0) return optionEdit('switcher', parsed, 'on', text);
  return switcherOptionsInsert(code, parsed, `{ on: ${text} }`);
}

// ---------------------------------------------------------------------------- .record()

/**
 * Every `.record(...)` written on a pattern in `code`, in document order: `{ at, open, close }`,
 * `at` where the name starts and `open`/`close` the call's parentheses. Only the dotted spelling
 * counts, and nothing inside a string or a comment. An unclosed call has `close` -1.
 */
export function findRecordCalls(code, masking = null) {
  const src = String(code);
  const { masked } = masking ?? maskCode(src);
  const out = [];
  const re = /record\s*\(/g;
  let m;
  while ((m = re.exec(masked))) {
    const at = m.index;
    if (at > 0 && /[\w$]/.test(masked[at - 1])) continue;
    let j = at;
    while (j > 0 && /\s/.test(masked[j - 1])) j--;
    if (j === 0 || masked[j - 1] !== '.') continue;
    const open = at + m[0].length - 1;
    out.push({ at, open, close: callArgs(src, open, masked)?.close ?? -1 });
  }
  return out;
}

// A name's occurrences in `masked` as a builder call or a bare reference: not after `.` (a method),
// not inside another word, and not a function's own name.
function* nameSites(masked, name) {
  const re = new RegExp(`${name.replace(/\$/g, '\\$')}\\b`, 'g');
  let m;
  while ((m = re.exec(masked))) {
    const at = m.index;
    if (at > 0 && /[\w$]/.test(masked[at - 1])) continue;
    let j = at;
    while (j > 0 && /\s/.test(masked[j - 1])) j--;
    if (j > 0 && masked[j - 1] === '.') continue;
    if (/\bfunction\s*\*?\s*$/.test(masked.slice(Math.max(0, j - 12), j))) continue;
    yield at;
  }
}

// Just past the `)` of the call whose name ends at `after` (skipping spaces to its `(`), or -1
// when what follows is not a closed call.
function callEnd(src, masked, after) {
  let k = after;
  while (k < masked.length && /\s/.test(masked[k])) k++;
  if (masked[k] !== '(') return -1;
  const close = callArgs(src, k, masked)?.close ?? -1;
  return close < 0 ? -1 : close + 1;
}

/**
 * Every live source written in `code`, in document order: `{ at, end, kind }` - where it starts,
 * just past it, and `cc`, `osc` or `macro`. A source is `osc(...)`, `macro(...)`, a bare
 * `macro1`..`macro8`, `midicc(...)(...)`, or a call of a name bound to a `midicc(...)` -
 * `const cc = midicc("Twister")` then `cc(12, 1)`. Nothing inside a string or a comment. The
 * binding is usually at the top of the buffer and the call in a track's block, so `doc` - the
 * whole buffer, when `code` is one block of it - is where the bound names are looked for too.
 */
export function findSourceCalls(code, masking = null, { doc = null } = {}) {
  const src = String(code);
  const { masked } = masking ?? maskCode(src);
  const out = [];
  const bound = new Set(doc ? midiccBindings(maskCode(String(doc)).masked) : []);
  for (const name of ['osc', 'macro']) {
    for (const at of nameSites(masked, name)) {
      const end = callEnd(src, masked, at + name.length);
      if (end > 0) out.push({ at, end, kind: name });
    }
  }
  for (const at of nameSites(masked, 'macro[1-8]')) {
    const end = at + 6;
    let k = end;
    while (k < masked.length && /\s/.test(masked[k])) k++;
    if (masked[k] === '(' || masked[k] === ':' || masked[k] === '=' && masked[k + 1] !== '=') continue; // a call, a key, an assignment
    out.push({ at, end, kind: 'macro' });
  }
  // The device functions: a `midicc(...)` called at once, or bound to a name and called by it.
  for (const at of nameSites(masked, 'midicc')) {
    const inner = callEnd(src, masked, at + 6);
    if (inner < 0) continue;
    const end = callEnd(src, masked, inner);
    if (end > 0) out.push({ at, end, kind: 'cc' });
  }
  for (const name of midiccBindings(masked)) bound.add(name);
  for (const name of bound) {
    for (const at of nameSites(masked, name)) {
      const end = callEnd(src, masked, at + name.length);
      if (end > 0) out.push({ at, end, kind: 'cc' });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

// The names `masked` binds to a device function: `const cc = midicc(...)`.
function midiccBindings(masked) {
  const names = [];
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*midicc\s*\(/g;
  let m;
  while ((m = re.exec(masked))) names.push(m[1]);
  return names;
}

/**
 * The transpile's tag on each live source, so the header's capture can find where it is written:
 * `cc(12, 1)` -> `_at(AT, cc(12, 1))`, `macro1` -> `_at(AT, macro1)`. `[from, to, text]` triples
 * like widgetCallEdits's - two per source, one at each end, inserting and replacing nothing.
 */
export function sourceCallEdits(code, base = 0, masking = null, opts = {}) {
  return findSourceCalls(code, masking, opts).flatMap((c) => [[c.at, c.at, `_at(${base + c.at}, `], [c.end, c.end, ')']]);
}

/**
 * The transpile's tag on each `.record(` call, so a take recorded by a control can find the call
 * that made it: `x.record({ cycles: 2 })` -> `x._record(AT, { cycles: 2 })`. `[from, to, text]`
 * triples like widgetCallEdits's.
 */
export function recordCallEdits(code, base = 0, masking = null) {
  return findRecordCalls(code, masking).map((c) => [c.at, c.open + 1, `_record(${base + c.at}, `]);
}

// The `take: "..."` entry of a `.record()` call's options object, as offsets into `code`.
function takeEntry(code, open) {
  const parsed = callArgs(code, open);
  if (!parsed) return null;
  const arg = parsed.args[0] ?? null;
  if (!arg || arg.text[0] !== '{') return { parsed, arg, lit: null };
  const { masked } = maskCode(arg.text);
  const m = /(?:^|[{,\s])take\s*:\s*/.exec(masked);
  if (!m) return { parsed, arg, lit: null };
  const vs = m.index + m[0].length;
  const q = arg.text[vs];
  if (q !== '"' && q !== "'" && q !== '`') return { parsed, arg, lit: null, code: true, value: arg.from + vs };
  const end = arg.text.indexOf(q, vs + 1);
  if (end < 0) return { parsed, arg, lit: null };
  return { parsed, arg, lit: { from: arg.from + vs + 1, to: arg.from + end, text: arg.text.slice(vs + 1, end) } };
}

/** The take a `.record(` call whose `(` is at `open` names - its `take: "..."` - or null. */
export function recordTakeName(code, open) {
  return takeEntry(String(code), open)?.lit?.text ?? null;
}

/**
 * The one edit that makes the `.record(` call whose `(` is at `open` name the take `name`:
 * `{ from, to, text }` over `code`, or null when the call is not closed. A `take` already written is
 * renamed in place; otherwise the entry is added to the options object (made when there is none,
 * and from a bare length - `.record(2)` - when that is what is written).
 */
export function recordTakeEdit(code, open, name) {
  const src = String(code);
  const e = takeEntry(src, open);
  if (!e) return null;
  if (e.lit) return { from: e.lit.from, to: e.lit.to, text: String(name) };
  return addTakeEdit(e, open, JSON.stringify(String(name)));
}

/**
 * The one edit that makes the `.record(` call whose `(` is at `open` keep a button's take as the
 * row `row`: `take: steps("x . . x ...")`. A row already written has its text replaced; a take
 * named as a shape (the older form) is replaced by the row; otherwise the entry is added, as
 * recordTakeEdit adds a name. `{ from, to, text }`, or null when the call is not closed or its take
 * is some other code.
 */
export function recordTakeRowEdit(code, open, row) {
  const src = String(code);
  const e = takeEntry(src, open);
  if (!e) return null;
  const value = `steps(${JSON.stringify(String(row))})`;
  if (e.lit) return { from: e.lit.from - 1, to: e.lit.to + 1, text: value };
  if (e.code) {
    const m = /^steps\s*\(/.exec(src.slice(e.value));
    if (!m) return null;
    const inner = callArgs(src, e.value + m[0].length - 1);
    const first = inner?.args[0];
    const lit = first ? /^(["'`])([^"'`]*)\1$/.exec(first.text) : null;
    if (!lit) return null;
    return { from: first.from + 1, to: first.to - 1, text: String(row) };
  }
  return addTakeEdit(e, open, value);
}

// The `take: <value>` entry added to a `.record(` call that has none.
function addTakeEdit(e, open, lit) {
  const { parsed, arg } = e;
  if (!arg) return { from: open + 1, to: parsed.close, text: `{ take: ${lit} }` };
  if (arg.text[0] === '{') {
    const close = arg.text.lastIndexOf('}');
    const inner = arg.text.slice(1, close);
    if (!inner.trim()) return { from: arg.from, to: arg.to, text: `{ take: ${lit} }` };
    let end = close;
    while (end > 1 && /\s/.test(arg.text[end - 1])) end--;
    const comma = arg.text[end - 1] === ',' ? ' ' : ', ';
    return { from: arg.from + end, to: arg.from + end, text: `${comma}take: ${lit}` };
  }
  return { from: arg.from, to: arg.to, text: `{ cycles: ${arg.text}, take: ${lit} }` };
}

// ---------------------------------------------------------------------------- .color()

/**
 * Every `.color(...)` written on a pattern in `code`, in document order:
 *
 *   { at, open, close, arg, lit }
 *
 * `at` is where the name starts, `open` and `close` the call's parentheses. `arg` is the first
 * argument (`{ from, to, text }`), or null for a bare `.color()`; `lit` is that argument's content
 * span (`{ from, to, text }`) when it is a plain string literal, else null. Only the dotted
 * spelling counts - a `color(` of its own, or `.colors(`, is somebody else's - and nothing inside a
 * string or a comment. An unclosed call is left out.
 */
export function findColorCalls(code, masking = null) {
  const src = String(code);
  const { masked } = masking ?? maskCode(src);
  const out = [];
  const re = /color\s*\(/g;
  let m;
  while ((m = re.exec(masked))) {
    const at = m.index;
    if (at > 0 && /[\w$]/.test(masked[at - 1])) continue;
    let j = at;
    while (j > 0 && /\s/.test(masked[j - 1])) j--;
    if (j === 0 || masked[j - 1] !== '.') continue;
    const open = at + m[0].length - 1;
    const parsed = callArgs(src, open, masked);
    if (!parsed) continue;
    const arg = parsed.args[0] ?? null;
    let lit = null;
    if (arg) {
      const q = arg.text[0];
      const plain = arg.text.length >= 2 && (q === '"' || q === "'" || q === '`') && arg.text[arg.text.length - 1] === q
        && !arg.text.slice(1, -1).includes(q) && !(q === '`' && arg.text.includes('${'));
      if (plain) lit = { from: arg.from + 1, to: arg.to - 1, text: arg.text.slice(1, -1) };
    }
    out.push({ at, open, close: parsed.close, arg, lit });
  }
  return out;
}

/**
 * The `.color(...)` call `idx` is in - on its name or anywhere up to its closing parenthesis - as
 * findColorCalls gives it, with `onName` saying the index is on the name itself. Null elsewhere.
 */
export function findColorCallAt(code, idx) {
  for (const c of findColorCalls(code)) {
    if (idx >= c.at && idx <= c.close) return { ...c, onName: idx >= c.at && idx <= c.at + 'color'.length };
  }
  return null;
}

/**
 * The one edit that makes `call` say `hex`: `{ from, to, text }` over the code it was found in.
 * A string literal keeps its quotes and only its content changes; a bare call gets the color as a
 * double-quoted string; any other first argument is replaced by one. Whatever else the call holds -
 * further arguments, the spacing and comments around them - is left as written.
 */
export function colorCallEdit(call, hex) {
  if (call.lit) return { from: call.lit.from, to: call.lit.to, text: hex };
  if (call.arg) return { from: call.arg.from, to: call.arg.to, text: JSON.stringify(hex) };
  return { from: call.open + 1, to: call.close, text: JSON.stringify(hex) };
}

/**
 * A kit() row's settings as written, `[{ key, text }]` in order, from matrixRows' `overrides`: each
 * of the object's own entries with the code of its value - a number, or anything else (a pattern, a
 * recorded take). What is inside a value is its own: the `cycles` of a `.record({ cycles })` is no
 * setting.
 */
export function kitRowSettings(row) {
  const text = row?.overrides?.text ?? '';
  if (text[0] !== '{') return [];
  const masked = maskCode(text).masked;
  const out = [];
  const entry = (a, b) => {
    const colon = masked.indexOf(':', a);
    if (colon < 0 || colon >= b) return;
    const key = text.slice(a, colon).trim();
    if (/^[A-Za-z_$][\w$]*$/.test(key)) out.push({ key, text: text.slice(colon + 1, b).trim() });
  };
  let depth = 0;
  let from = 1;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      depth--;
      if (depth === 0) {
        entry(from, i);
        break;
      }
    } else if (ch === ',' && depth === 1) {
      entry(from, i);
      from = i + 1;
    }
  }
  return out;
}

const KIT_NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/;

/** A kit() row's settings written as numbers, `{ field: value }`, from matrixRows' `overrides`. */
export function kitRowOverrides(row) {
  const out = {};
  for (const { key, text } of kitRowSettings(row)) if (KIT_NUMBER.test(text)) out[key] = Number(text);
  return out;
}

/**
 * The one edit that sets a kit() row's setting `field` to `value` - a number, written with up to
 * three places, or text, written as it is (a recorded take: `knob(3, -48, 48).record({ ... })`) -
 * or takes it away (null): `{ from, to, text }` over `code`, where `open` is the rows' `{`. A row
 * with no settings is wrapped - `rim: ["x . x .", { pitch: 3 }]` - and one left with none is
 * written plain again. The other settings stay as they are written. Null when the row is not there.
 */
export function kitRowEdit(code, open, key, field, value) {
  const src = String(code);
  const row = matrixRows(src, open).find((r) => r.key === key);
  if (!row || row.form === 'code') return null;
  const now = new Map(kitRowSettings(row).map((s) => [s.key, s.text]));
  if (value === null || value === undefined) now.delete(field);
  else now.set(field, typeof value === 'string' ? value : String(Math.round(Number(value) * 1000) / 1000));
  const cells = src.slice(row.overrides ? row.valueFrom + 1 : row.valueFrom, row.overrides ? src.lastIndexOf(',', row.overrides.from) : row.valueTo).trim();
  const entries = [...now];
  const text = entries.length ? `[${cells}, { ${entries.map(([k, v]) => `${k}: ${v}`).join(', ')} }]` : cells;
  return { from: row.valueFrom, to: row.valueTo, text };
}

/** The kit() options that shape its sounds - over every sound at once - and so travel with them. */
export const KIT_SOUND_OPTIONS = Object.freeze(['pitch', 'decay', 'spread', 'drift']);

// A setting or option as a kit's sounds hold it: a number as a number, anything else (a pattern,
// a recorded take) as the code it is written as.
const kitValueOf = (text) => (KIT_NUMBER.test(text) ? Number(text) : text);
// ...and back into code: a number with up to three places, as kitRowEdit writes one.
const kitValueText = (v) => (typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v));

// Where option `key` is written in a call's options object, whatever its value is: `{ arg, from,
// valueFrom, valueTo }`, offsets into `arg.text` - the entry from its key, and its value - or null.
function optionEntry(kind, parsed, key) {
  const o = optionsIndex(kind, parsed.args);
  if (o < 0) return null;
  const arg = parsed.args[o];
  const masked = optionsMask(arg.text);
  const m = new RegExp(`(^|[{,\\s])(${key}\\s*:\\s*)`).exec(masked);
  if (!m) return null;
  const from = m.index + m[1].length;
  const valueFrom = from + m[2].length;
  // The value runs to the next comma of the object's own, or to its closing brace.
  let end = masked.length;
  let depth = 0;
  for (let i = valueFrom; i < masked.length; i++) {
    const ch = masked[i];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) {
      if (depth === 0) { end = i; break; }
      depth--;
    } else if (ch === ',' && depth === 0) { end = i; break; }
  }
  let valueTo = end;
  while (valueTo > valueFrom && /\s/.test(arg.text[valueTo - 1])) valueTo--;
  return { arg, from, valueFrom, valueTo };
}

// The edit that sets option `key` to the code `text` whatever it is written as now, or (text null)
// takes it out with the comma that went with it. Null when there is nothing to do.
function kitOptionWrite(kind, parsed, key, text) {
  const e = optionEntry(kind, parsed, key);
  if (text == null) {
    if (!e) return null;
    const masked = optionsMask(e.arg.text);
    let from = e.from;
    let to = e.valueTo;
    const after = /^\s*,\s*/.exec(masked.slice(to));
    if (after) to += after[0].length;
    else {
      const before = /,\s*$/.exec(masked.slice(0, from));
      if (before) from -= before[0].length;
    }
    return { from: e.arg.from + from, to: e.arg.from + to, text: '' };
  }
  if (e) return { from: e.arg.from + e.valueFrom, to: e.arg.from + e.valueTo, text };
  return optionEdit(kind, parsed, key, text);
}

/**
 * What a kit() call's sounds are, as a preset holds them - `{ sounds: [{ name, settings }],
 * options }`: each row's name and its settings (`{ field: value }`, in the order written), in row
 * order, and the kit-wide pitch, decay, spread and drift that are written. Not the groove. A value
 * is a number, or the code it is written as when it is anything else. `open` is the call's `(`;
 * null when the rows are not written as an object.
 */
export function kitSoundsOf(code, open) {
  const src = String(code);
  const parsed = callArgs(src, open);
  if (!parsed) return null;
  const rowsArg = positionalArgs('kit', parsed.args)[0];
  if (!rowsArg || rowsArg.text[0] !== '{') return null;
  const sounds = matrixRows(src, rowsArg.from).slice(0, KIT_SOUNDS).map((row) => ({
    name: row.key,
    settings: Object.fromEntries(kitRowSettings(row).map(({ key, text }) => [key, kitValueOf(text)])),
  }));
  const options = {};
  for (const key of KIT_SOUND_OPTIONS) {
    const e = optionEntry('kit', parsed, key);
    if (e) options[key] = kitValueOf(e.arg.text.slice(e.valueFrom, e.valueTo));
  }
  return { sounds, options };
}

/** Whether two kits' sounds (kitSoundsOf's) are the same: names in order, settings and options. */
export function sameKitSounds(a, b) {
  if (!a || !b || a.sounds.length !== b.sounds.length) return false;
  const same = (x, y) => {
    const kx = Object.keys(x ?? {});
    return kx.length === Object.keys(y ?? {}).length && kx.every((k) => k in y && x[k] === y[k]);
  };
  return a.sounds.every((s, i) => s.name === b.sounds[i].name && same(s.settings, b.sounds[i].settings))
    && same(a.options, b.options);
}

/**
 * The one edit that gives a kit() call the sounds `kit` describes (kitSoundsOf's shape) - `{ from,
 * to, text }` over `code`, spanning the call's parentheses, or null when its rows are not an
 * object. Row i takes sound i's name and settings and keeps its own cells; rows past the last
 * sound stay as they are, and sounds past the last row are dropped. A row written as code keeps
 * its value and takes the name only. The kit-wide options are set where `kit.options` has them
 * and taken out where it does not; every other option, and the groove, stay as written.
 */
export function kitSoundsEdit(code, open, kit) {
  let src = String(code);
  let parsed = callArgs(src, open);
  if (!parsed) return null;
  const rowsArg = positionalArgs('kit', parsed.args)[0];
  if (!rowsArg || rowsArg.text[0] !== '{') return null;
  const oldClose = parsed.close;
  const apply = (e) => { if (e) src = src.slice(0, e.from) + e.text + src.slice(e.to); };
  // The options first: they come after the rows, so the rows' offsets still hold once they are
  // written. One at a time, measured again after each.
  for (const key of KIT_SOUND_OPTIONS) {
    const v = kit?.options?.[key];
    apply(kitOptionWrite('kit', parsed, key, v == null ? null : kitValueText(v)));
    parsed = callArgs(src, open);
  }
  // An options object left empty by that goes with them.
  const o = optionsIndex('kit', parsed.args);
  if (o >= 0 && !parsed.args[o].text.slice(1, -1).trim()) {
    apply({ from: parsed.args[o - 1].to, to: parsed.args[o].to, text: '' });
    parsed = callArgs(src, open);
  }
  // Then the rows, last first, each value before its name.
  const rows = matrixRows(src, rowsArg.from).slice(0, KIT_SOUNDS);
  const sounds = kit?.sounds ?? [];
  for (let i = Math.min(rows.length, sounds.length) - 1; i >= 0; i--) {
    const row = rows[i];
    const sound = sounds[i];
    if (row.form !== 'code') {
      const cells = src.slice(row.overrides ? row.valueFrom + 1 : row.valueFrom, row.overrides ? src.lastIndexOf(',', row.overrides.from) : row.valueTo).trim();
      const entries = Object.entries(sound.settings ?? {});
      const text = entries.length ? `[${cells}, { ${entries.map(([k, v]) => `${k}: ${kitValueText(v)}`).join(', ')} }]` : cells;
      apply({ from: row.valueFrom, to: row.valueTo, text });
    }
    apply({ from: row.keyFrom, to: row.keyTo, text: String(sound.name) });
  }
  const close = callArgs(src, open)?.close;
  if (close == null) return null;
  return { from: open, to: oldClose + 1, text: src.slice(open, close + 1) };
}
