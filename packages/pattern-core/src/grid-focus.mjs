// Focus: a grid controller's pads that no learned binding uses follow the row of cells the editor is
// on - the steps(), matrix(), kit(), acid() or seq() the cursor is in, or the last one clicked - with no setup. Its
// free pad rows, read from the top down, show the focused widget a pad row at a time; a press on one
// is a click on its cell. The controller's own buttons scroll the pads when the widget is longer
// than they are, and list the tracks that have such a widget, to focus one from the controller.
//
// What is here is the shape of it, pure: which lines of a widget go on which pads (a layout per
// kind; acid() has a layout of its own, see acidPads), which pad rows are free, and the focus state
// the hosts keep. The lights draw it (widget-lights.mjs) and the
// presses arrive through widget-midi.mjs.

import { parseCells } from './widget-calls.mjs';
import { parseAcidRow } from './acid.mjs';
import { parseSeqRow, seqHeightOfNote, seqNoteOfHeight } from './seq.mjs';
import { degreeToMidi, scaleAtOctave, scaleParts, scaleSize, DEFAULT_SCALE, DEFAULT_SCALE_OCTAVE } from './notes.mjs';
import { midiDeviceMatches } from './midi.mjs';
import { profileOf } from './controller-modes.mjs';

/** The widgets focus follows. */
export const FOCUS_KINDS = Object.freeze(['steps', 'matrix', 'kit', 'acid', 'seq']);

/** Each kind's rows as on/off cells, in reading order, from its value as the host keeps it. */
export const FOCUS_ROWS = Object.freeze({
  steps: (value) => [parseCells(String(value ?? '')).map((c) => c.on)],
  matrix: (value) => Object.values(value ?? {}).map((t) => parseCells(String(t ?? '')).map((c) => c.on)),
  kit: (value) => Object.values(value ?? {}).map((t) => parseCells(String(t ?? '')).map((c) => c.on)),
  acid: (value) => [parseAcidRow(String(value ?? '')).map((s) => s.kind === 'on')],
  seq: (value) => [parseSeqRow(String(value ?? '')).map((s) => s.kind === 'on')],
});

/**
 * The lines of a kind's rows: a line is one pad row's worth of one of its rows - `{ row, item, len }`,
 * `row` the widget's row, `item` the first cell's reading-order index, `len` up to `cols`. A row of
 * sixteen is two lines, and each of a matrix's rows starts a line of its own.
 */
function linesOf(rows, cols) {
  const out = [];
  let k = 0;
  rows.forEach((cells, row) => {
    for (let i = 0; i < cells.length; i += cols) out.push({ row, item: k + i, len: Math.min(cols, cells.length - i) });
    k += cells.length;
  });
  return out;
}

/** Each kind's layout on the pads: its lines, from its rows. Where a kind with a shape of its own goes. */
export const FOCUS_LAYOUTS = Object.freeze({
  steps: linesOf,
  matrix: linesOf,
  kit: linesOf,
  acid: linesOf, // its steps alone; the whole of its layout is acidPads
  seq: linesOf, // its steps alone; the whole of its layout is seqPads
});

// --- acid() ---------------------------------------------------------------------------------------
//
// An acid() line takes eight rows of pads, from the top: two of its steps (eight a row, in reading
// order), the values it uses, the selected step's flags, two of density, one of gravity and one of
// notes. With fewer free rows, the top ones show and the arrows scroll; with all eight, the arrows
// page a line longer than sixteen steps eight steps at a time.

/** The rows of acid()'s layout, top to bottom. */
export const ACID_PAD_ROWS = Object.freeze(['steps', 'steps', 'values', 'flags', 'density', 'density', 'gravity', 'notes']);

/**
 * The values row: the line's pool, low to high, at most eight - `pool` as its widget throws it (from
 * its seed and notes, see acid.mjs's acidPoolFor), or, for a line no seed threw, the values its steps
 * use, 0 among them.
 */
export function acidPool(steps, pool = null) {
  const vals = new Set([0]);
  if (Array.isArray(pool) && pool.length) for (const v of pool) vals.add(Number(v));
  else for (const st of steps ?? []) if (st.kind === 'on') vals.add(st.value);
  return [...vals].filter(Number.isFinite).sort((a, b) => a - b).slice(0, 8);
}

/**
 * The pads an acid() line takes: `{ cells: [{ padRow, col, role, index }], scroll, stepScroll, canUp,
 * canDown, pool }`. `role` is the row's (ACID_PAD_ROWS); `index` the step for 'steps', the value's
 * place in `pool` for 'values', and the pad's place along its row otherwise (density counted over
 * both its rows, 0 to 15). `scroll` moves the layout over the free rows, `stepScroll` the steps by
 * eight; each is kept in range, and only one is ever in use.
 */
export function acidPads(steps, freeRows, { scroll = 0, stepScroll = 0, cols = 8, pool: thrown = null } = {}) {
  const n = steps.length;
  const pool = acidPool(steps, thrown);
  const layoutMax = Math.max(0, ACID_PAD_ROWS.length - freeRows.length);
  const stepMax = layoutMax ? 0 : Math.max(0, Math.ceil(n / cols) - 2);
  const s = Math.min(layoutMax, Math.max(0, Math.trunc(Number(scroll) || 0)));
  const ss = Math.min(stepMax, Math.max(0, Math.trunc(Number(stepScroll) || 0)));
  const cells = [];
  freeRows.forEach((padRow, i) => {
    const row = s + i;
    const role = ACID_PAD_ROWS[row];
    if (!role) return;
    for (let col = 0; col < cols; col++) {
      let index = col;
      if (role === 'steps') {
        index = (ss + row) * cols + col;
        if (index >= n) continue;
      } else if (role === 'values' && col >= pool.length) continue;
      else if (role === 'density') index = (row - 4) * cols + col;
      cells.push({ padRow, col, role, index });
    }
  });
  const pos = layoutMax ? s : ss;
  const max = layoutMax || stepMax;
  return { cells, scroll: s, stepScroll: ss, canUp: pos > 0, canDown: pos < max, layoutMax, stepMax, pool };
}

// --- seq() ----------------------------------------------------------------------------------------
//
// A seq() line takes every free row, from the top: two rows of its steps, on or off, eight a row
// (sixteen in view), then a piano roll of eight of them - a column a step, a row a note of the
// line's reach, the lowest at the bottom. With three or more free rows the steps stay put and the up
// and down arrows scroll the notes under them; with fewer, they scroll the whole layout. The left and
// right arrows move the roll eight steps; the steps above show the sixteen it is in.

// --- pages (seq() and steps()) ---------------------------------------------------------------------
//
// A seq() or steps() in focus takes "add page" and "remove page" from the controller: two buttons of
// its own where the profile has them free (`buttons.addPage`, `buttons.removePage`), else the last two
// pads of the bottom free row, which the layout then leaves to them.

/** The kinds that take pages from the controller. */
export const PAGE_KINDS = Object.freeze(['steps', 'seq']);

/**
 * The page pads of a controller with no page buttons: `{ rows, cells: [{ padRow, col, role }] }` -
 * `rows` the free rows left to the layout, `role` 'removePage' or 'addPage'. Null when the profile
 * has the buttons, or there is no second free row to leave the layout.
 */
export function pagePads(freeRows, buttons, cols = 8) {
  if (buttons?.addPage != null || freeRows.length < 2) return null;
  const padRow = freeRows[freeRows.length - 1];
  return {
    rows: freeRows.slice(0, -1),
    cells: [{ padRow, col: cols - 2, role: 'removePage' }, { padRow, col: cols - 1, role: 'addPage' }],
  };
}

/** How many pad rows seq()'s steps take. */
export const SEQ_PAD_STEP_ROWS = 2;

/**
 * The pads a seq() line takes: `{ cells: [{ padRow, col, role, index, note }], scroll, page, ... }`.
 * `role` is 'step' (`index` the step) or 'note' (`index` the step of the column, `note` the note of
 * the reach the row is, 0 the lowest to `span`). `page` is the roll's place in steps by eight, and
 * the steps rows show the sixteen that hold it; `scroll` moves the notes (or, with two free rows or
 * fewer, the whole layout) over the free rows. Each is kept in range.
 */
export function seqPads(steps, freeRows, { scroll = 0, page = 0, cols = 8, span = 14 } = {}) {
  const n = steps.length;
  const sp = Math.max(0, Math.round(Number(span) || 0));
  const notes = sp + 1;
  const pinned = freeRows.length > SEQ_PAD_STEP_ROWS;
  const rollRows = freeRows.length - SEQ_PAD_STEP_ROWS;
  const vMax = Math.max(0, pinned ? notes - rollRows : SEQ_PAD_STEP_ROWS + notes - freeRows.length);
  const s = Math.min(vMax, Math.max(0, Math.trunc(Number(scroll) || 0)));
  const pages = Math.max(1, Math.ceil(n / cols));
  const pg = Math.min(pages - 1, Math.max(0, Math.trunc(Number(page) || 0)));
  const first = Math.floor(pg / SEQ_PAD_STEP_ROWS) * SEQ_PAD_STEP_ROWS * cols;
  const cells = [];
  // layout row j (0 and 1 the steps, then the notes from the highest down) on pad row `padRow`
  const put = (padRow, j) => {
    for (let col = 0; col < cols; col++) {
      if (j < SEQ_PAD_STEP_ROWS) {
        const index = first + j * cols + col;
        if (index < n) cells.push({ padRow, col, role: 'step', index });
      } else {
        const index = pg * cols + col;
        const note = sp - (j - SEQ_PAD_STEP_ROWS);
        if (index < n && note >= 0) cells.push({ padRow, col, role: 'note', index, note });
      }
    }
  };
  if (pinned) {
    freeRows.forEach((padRow, i) => put(padRow, i < SEQ_PAD_STEP_ROWS ? i : SEQ_PAD_STEP_ROWS + s + (i - SEQ_PAD_STEP_ROWS)));
  } else {
    freeRows.forEach((padRow, i) => put(padRow, s + i));
  }
  return { cells, scroll: s, page: pg, pages, first, vMax, canUp: s > 0, canDown: s < vMax, canLeft: pg > 0, canRight: pg < pages - 1, span: sp };
}

// --- a playable keyboard ----------------------------------------------------------------------------
//
// A track whose input is midikeys() from a grid controller is picked from the controller's track list
// like a widget's track, and then every pad is a key: the controller's own scale-mode layout. Only
// notes of the scale, no gaps; the bottom-left pad is the root and the notes climb the scale to the
// right; each row up starts KEYS_ROW_STEP steps of the scale above the row below it, so a row's first
// pads repeat the last of the row under it. The up and down arrows move it an octave.

/** How many scale steps each row starts above the row below it. */
export const KEYS_ROW_STEP = 3;
/** The octave the bottom-left root sits in (this module's c3 = 60), when the scale names none: an octave under the scale's, c2 = 48. */
export const KEYS_ROOT_OCTAVE = DEFAULT_SCALE_OCTAVE - 1;
/** How many octaves the arrows move the layout, down and up from where it starts. */
export const KEYS_OCTAVE_RANGE = Object.freeze({ min: -3, max: 4 });

/**
 * The keys on a grid (`{ rows, cols, note(row, col) }`, row 0 the top) for `scale` (a scale name, or
 * none for the song's - see keysScaleOf), moved `octave` octaves from its base: `{ cells: [{ padRow, col,
 * degree, note, root }], scale }`. `degree` counts scale steps from the bottom-left pad; a pad whose
 * note would fall off the keyboard (past MIDI 0 to 127) is left out.
 */
export function keysPads(grid, scale, { octave = 0, rowStep = KEYS_ROW_STEP } = {}) {
  let name = String(scale ?? '').trim() || DEFAULT_SCALE;
  let rooted;
  try {
    rooted = scaleAtOctave(name, (scaleParts(name).octave ?? KEYS_ROOT_OCTAVE) + Math.round(Number(octave) || 0));
    scaleSize(rooted);
  } catch {
    name = DEFAULT_SCALE;
    rooted = scaleAtOctave(name, KEYS_ROOT_OCTAVE + Math.round(Number(octave) || 0));
  }
  const size = scaleSize(rooted);
  const cells = [];
  for (let r = 0; r < grid.rows; r++) {
    for (let col = 0; col < grid.cols; col++) {
      const degree = r * rowStep + col;
      const note = Math.round(degreeToMidi(degree, rooted));
      if (!(note >= 0 && note <= 127)) continue;
      cells.push({ padRow: grid.rows - 1 - r, col, degree, note, root: degree % size === 0 });
    }
  }
  return { cells, scale: name };
}

/** The scale a keys track plays in: its own (`info.scale`), else the song's, else C major. */
export const keysScaleOf = (info, song = null) => info?.scale ?? song ?? DEFAULT_SCALE;

/** The note of seq()'s reach a step's height plays, as the pads and the line agree (see seq.mjs). */
export const seqPadNote = seqNoteOfHeight;
/** The height a pad of note `k` writes. */
export const seqPadHeight = seqHeightOfNote;

/** What a pad of acid()'s layout sets: a knob's value for density, gravity and notes. */
export const ACID_PAD_KNOBS = Object.freeze({
  density: (k) => (k + 1) / 16,
  gravity: (k) => (k + 1) / 8,
  notes: (k) => k + 1,
});

/** Whether a knob's pad `k` is lit: every pad up to the knob's value. */
export function acidKnobLit(role, k, v) {
  return ACID_PAD_KNOBS[role](k) <= Number(v) + 1e-9;
}

/**
 * The pad rows wholly free of learned bindings, top to bottom (0 is the top row): only whole rows
 * show focus, so its reading stays simple. `grid` is a profile's (`{ rows, cols, note(row, col) }`),
 * `used` the notes the bindings on that controller hold.
 */
export function freePadRows(grid, used) {
  const out = [];
  for (let r = 0; r < grid.rows; r++) {
    let free = true;
    for (let c = 0; c < grid.cols && free; c++) if (used.has(grid.note(r, c))) free = false;
    if (free) out.push(r);
  }
  return out;
}

/**
 * The pads a focused widget lights now: `{ cells: [{ padRow, col, item, row }], scroll, canUp,
 * canDown }` - its lines from `scroll` on, one to each free pad row in turn, `scroll` kept in range.
 */
export function focusCells(lines, freeRows, scroll = 0) {
  const max = Math.max(0, lines.length - freeRows.length);
  const s = Math.min(max, Math.max(0, Math.trunc(Number(scroll) || 0)));
  const cells = [];
  freeRows.forEach((padRow, i) => {
    const line = lines[s + i];
    if (!line) return;
    for (let c = 0; c < line.len; c++) cells.push({ padRow, col: c, item: line.item + c, row: line.row });
  });
  return { cells, scroll: s, canUp: s > 0, canDown: s < max };
}

// --- the focus the hosts keep --------------------------------------------------------------------

let focus = null; // { deck, at, kind, color }
const tracks = { a: [], b: [] }; // per deck: [{ deck, label, color, at, kind }], in the order written
let scroll = 0;
let stepScroll = 0; // acid(): its steps, paged by eight
let selected = null; // acid(): the step selected from the pads
const knobs = new Map(); // "deck:at" -> an acid() line's knobs, as its widget has them
const pools = new Map(); // "deck:at" -> the pool its seed gives
const spans = new Map(); // "deck:at" -> how many steps of its scale a seq() line's heights reach over
let seqHeight = null; // seq(): the height last set from the roll's pads, { label, kind, key, h }
let trackPage = 0;
const focusable = { a: false, b: false };
const keysTracks = new Map(); // "deck:label" -> { deck, label, device, scale }: a track playing live from a MIDI input
let keysOctave = 0; // the keys layout's octave shift

let changes = 0; // counts changes, for the lights to send again

/** The widget focused: `{ deck, at, kind, color, label }` (its track's color and name, or null), or null. */
export function setFocus(f) {
  const same = focus && f && (f.kind === 'keys' || focus.kind === 'keys'
    // a keys track has no widget: it is the same one while its deck and name are
    ? f.kind === focus.kind && focus.deck === f.deck && focus.label === (f.label ?? null)
    : focus.deck === f.deck && (focus.at === Number(f.at)
      // an evaluation gives a seq() a new key; it is the same line while its track and kind are
      || (f.kind === 'seq' && focus.kind === 'seq' && f.label != null && focus.label === f.label)));
  focus = f ? { deck: f.deck === 'b' ? 'b' : 'a', at: Number(f.at), kind: f.kind, color: f.color ?? null, label: f.label ?? null } : null;
  if (!same) {
    scroll = 0;
    stepScroll = 0;
    selected = null;
    seqHeight = null;
    keysOctave = 0;
  }
  changes++;
}

export const focusNow = () => focus;

/**
 * How many steps of its scale the heights of the seq() at `at` reach over, told by the editor, and
 * `scale`, the scale the line plays in (overdub's keyboard is in it).
 */
export function setFocusSeqSpan(deck, at, span, scale = null) {
  const k = `${deck === 'b' ? 'b' : 'a'}:${Number(at)}`;
  spans.set(k, Math.max(0, Math.round(Number(span) || 0)));
  if (scale) seqScales.set(k, String(scale));
  changes++;
}
const seqScales = new Map(); // "deck:at" -> the scale a seq() line plays in, as its editor reads it
/** That span, or two octaves of a mode (14) before the editor has said. */
export const focusSeqSpan = (deck, at) => spans.get(`${deck === 'b' ? 'b' : 'a'}:${Number(at)}`) ?? 14;
/** The scale the seq() at `at` plays in, or null before the editor has said. */
export const focusSeqScale = (deck, at) => seqScales.get(`${deck === 'b' ? 'b' : 'a'}:${Number(at)}`) ?? null;

// Overdub: the seq() in focus played from the keys on the pads as it loops - 'overdub', each note
// added to its step, or 'overwrite', each note in place of what the step played; null for neither.
let overdub = null;
/** 'overdub', 'overwrite' or null: what the keys on the pads do to a seq() in focus. */
export const overdubOn = () => overdub;
export function setOverdub(mode) {
  const m = mode === 'overdub' || mode === 'overwrite' ? mode : null;
  if (overdub === m) return;
  overdub = m;
  changes++;
}

// Shift, held down on a controller: "device" -> true while it is.
const shifts = new Set();
/** Whether Shift is held on `device`. */
export const shiftHeld = (device) => shifts.has(device);
export function setShiftHeld(device, on) {
  if (on) shifts.add(device);
  else shifts.delete(device);
  changes++;
}

/**
 * The height last set from the roll's pads for the seq() in focus (null when none): kept while the
 * same line is in focus, and not for another one.
 */
export const focusSeqHeight = () => (focus && seqHeight && seqHeight.deck === focus.deck && seqHeight.label === focus.label && (focus.label != null || seqHeight.at === focus.at) ? seqHeight.h : null);
export function setFocusSeqHeight(h) {
  seqHeight = focus && h != null ? { deck: focus.deck, label: focus.label, at: focus.at, h: Number(h) } : null;
}

/** The tracks of `deck` that have a widget focus follows, each with its first one: `[{ label, color, at, kind }]`. */
export function setFocusTracks(deck, list) {
  const d = deck === 'b' ? 'b' : 'a';
  tracks[d] = (list ?? []).map((t) => ({ deck: d, label: String(t.label), color: t.color ?? null, at: Number(t.at), kind: t.kind }));
  changes++;
}

const labelColors = { a: new Map(), b: new Map() }; // per deck: every track's color, by label

/** The color each track of `deck` is drawn in, `{ [label]: "#rrggbb" }`: what a midikeys() track's pad is lit in. */
export function setFocusTrackColors(deck, map) {
  const d = deck === 'b' ? 'b' : 'a';
  labelColors[d] = new Map(Object.entries(map ?? {}).filter(([, c]) => typeof c === 'string'));
  changes++;
}

/**
 * Every track with such a widget, deck A's then deck B's - and, given the name of a controller, the
 * tracks playing live from that controller (a midikeys() whose device name it answers to), kind
 * 'keys', after them, with no widget (`at` is -1).
 */
export function focusTracks(device = null) {
  const out = [...tracks.a, ...tracks.b];
  if (device == null || !profileOf(device)?.grid) return out;
  for (const d of ['a', 'b']) {
    for (const t of keysTracks.values()) {
      if (t.deck !== d || !midiDeviceMatches(t.device, device)) continue;
      if (out.some((x) => x.deck === d && x.label === t.label)) continue;
      out.push({ deck: d, label: t.label, color: labelColors[d].get(t.label) ?? null, at: -1, kind: 'keys' });
    }
  }
  return out;
}

/**
 * A track playing live from a MIDI input, told by its scheduler (`info` null when it stops):
 * `{ device, scale, trackId }` - the device name as midikeys() was given it, the scale the track names (or null),
 * and the engine's id for the track.
 */
export function setKeysTrack(deck, label, info) {
  const key = `${deck === 'b' ? 'b' : 'a'}:${label}`;
  if (info) keysTracks.set(key, { deck: deck === 'b' ? 'b' : 'a', label: String(label), device: String(info.device ?? ''), scale: info.scale ?? null, trackId: info.trackId ?? null });
  else keysTracks.delete(key);
  changes++;
}
/** Whether a track plays live from a grid controller (a midikeys() naming one): its pads are the keys, so it is taken over. */
export const keysOnGrid = () => [...keysTracks.values()].some((t) => !!profileOf(t.device)?.grid);
export const keysTrackFor = (deck, label) => keysTracks.get(`${deck === 'b' ? 'b' : 'a'}:${label}`) ?? null;

export const focusKeysOctave = () => keysOctave;
/** Moves the keys layout `by` octaves, kept in KEYS_OCTAVE_RANGE. */
export function shiftKeysOctave(by) {
  keysOctave = Math.min(KEYS_OCTAVE_RANGE.max, Math.max(KEYS_OCTAVE_RANGE.min, keysOctave + Math.trunc(by)));
  changes++;
}

/**
 * The keys layout as the engine takes it: 128 entries, the note each pad number plays, -1 for a pad that
 * plays nothing (`cells` as keysPads gives them, `grid` the controller's).
 */
export function keysTable(grid, cells) {
  const table = Array(128).fill(-1);
  for (const c of cells) table[grid.note(c.padRow, c.col)] = c.note;
  return table;
}

/** Whether `deck`'s code has a widget focus follows - which wants a grid controller in its programmer mode. */
export function setFocusable(deck, on) {
  focusable[deck === 'b' ? 'b' : 'a'] = !!on;
}
export const anyFocusable = () => focusable.a || focusable.b;

export const focusScroll = () => scroll;
export function scrollFocus(by, max) {
  scroll = Math.min(Math.max(0, max), Math.max(0, scroll + by));
  changes++;
}

export const focusTrackPage = () => trackPage;
export function pageFocusTracks(by, pages) {
  trackPage = Math.min(Math.max(0, pages - 1), Math.max(0, trackPage + by));
  changes++;
}

export const focusStepScroll = () => stepScroll;
export function scrollFocusSteps(by, max) {
  stepScroll = Math.min(Math.max(0, max), Math.max(0, stepScroll + by));
  changes++;
}

/** The step of the focused acid() selected from the pads, or null. */
export const focusSelected = () => selected;
export function selectFocusStep(i) {
  selected = i == null ? null : Math.max(0, Math.trunc(i));
  changes++;
}

/**
 * An acid() line's knobs as its widget has them (`{ density, gravity, notes }`), and the pool its
 * seed gives (null for a line no seed threw), told by the editor.
 */
export function setFocusKnobs(deck, at, k, pool = null) {
  const key = `${deck === 'b' ? 'b' : 'a'}:${Number(at)}`;
  knobs.set(key, { ...k });
  if (Array.isArray(pool)) pools.set(key, pool.map(Number));
  else pools.delete(key);
  changes++;
}
export const focusKnobs = (deck, at) => knobs.get(`${deck === 'b' ? 'b' : 'a'}:${Number(at)}`) ?? null;
export const focusPool = (deck, at) => pools.get(`${deck === 'b' ? 'b' : 'a'}:${Number(at)}`) ?? null;

export const focusChanges = () => changes;

// --- performance mode -----------------------------------------------------------------------------
//
// Performance mode is on or off for the track in focus: on a grid controller its pads play the focused
// widget (randomize, tap steps in, re-roll a kit), and a knob controller's knobs are learnable to any
// control of that track. Toggled from the controller or the editor; leaving focus empty turns nothing
// off - the mode follows whichever track is focused next.

let performance = false;

/** Whether performance mode is on. */
export const performanceOn = () => performance;

/** Turns performance mode on or off. */
export function setPerformance(on) {
  if (performance === !!on) return;
  performance = !!on;
  changes++;
}

// The pads of performance mode, for a controller's free rows, from the top: the first row holds
// Randomize (its first pad), Re-roll (the second, a kit only) and the four quantizations (the last
// four); the second holds the tap pad. A kit() or a matrix() is played instead: every free row under
// the first is its drums (see drumPads), and the first row holds Record too (its third pad) on a
// controller with no record button of its own (`buttons.record`).

/** The quantizations of a tap, as a fraction of a bar: 1/4, 1/8, 1/16, 1/32. */
export const PERFORMANCE_QUANTS = Object.freeze([4, 8, 16, 32]);
let quant = 16;
/**
 * Step record: the midikeys() track whose keys write steps now, `{ deck, label }`, or null. Each key let
 * go writes the next step - the keys held down together one step, a chord - and timing is ignored (see
 * stepRecordEdge); what a step is written as is the editor's to do (client.js's stepRecordWrite).
 */
let stepRec = null;
const stepHeld = new Set();
let stepChord = [];
export const stepRecordTarget = () => stepRec;
export function setStepRecord(t) {
  stepRec = t ? { deck: t.deck === 'b' ? 'b' : 'a', label: String(t.label) } : null;
  stepHeld.clear();
  stepChord = [];
  changes++;
}

/**
 * A live key on `track` (the host's name for it: the label, `b:`-prefixed on deck B) going down or up,
 * as it sounded. While step record is on for that track: the notes held together are gathered, and when
 * the last of them is let go they come back as one step, `{ notes }`, lowest first. Null otherwise.
 */
export function stepRecordEdge(track, note, isOn) {
  if (!stepRec || !Number.isFinite(Number(note))) return null;
  const key = stepRec.deck === 'b' ? `b:${stepRec.label}` : stepRec.label;
  if (String(track) !== key) return null;
  const n = Math.round(Number(note));
  if (isOn) {
    stepHeld.add(n);
    if (!stepChord.includes(n)) stepChord.push(n);
    return null;
  }
  stepHeld.delete(n);
  if (stepHeld.size || !stepChord.length) return null;
  const notes = stepChord.sort((a, b) => a - b);
  stepChord = [];
  return { notes };
}

/**
 * The header capture's quantize, as the editor has it: the number under 1/, 0 for off. The order a
 * controller's Quantize button steps through them in is CAPTURE_QUANTS.
 */
export const CAPTURE_QUANTS = Object.freeze([0, 16, 8, 4]);
let captureQuant = 16;
export const captureQuantize = () => captureQuant;
export function setCaptureQuantize(q) {
  const n = Number(q) || 0;
  if (n === captureQuant) return;
  captureQuant = n;
  changes++;
}

/** The quantization of a tap now (the number under 1/): 16 until another is chosen. */
export const performanceQuant = () => quant;
export function setPerformanceQuant(q) {
  if (!PERFORMANCE_QUANTS.includes(q) || q === quant) return;
  quant = q;
  changes++;
}

/**
 * The pads of performance mode: `{ cells: [{ padRow, col, role, index }] }`, `role` one of 'randomize',
 * 'reroll', 'quant' (`index` its place in PERFORMANCE_QUANTS), 'tap' (`index` the row of the widget
 * it writes to), and for a kit or a matrix 'record' and 'drum' (`index` the drum, its row). `rows` is
 * how many rows a matrix or a kit has; `buttons` the controller's (a record button of its own leaves
 * the record pad out).
 */
export function performancePads(kind, freeRows, { cols = 8, rows = 1, buttons = null } = {}) {
  const cells = [];
  const top = freeRows[0];
  const drums = DRUM_KINDS.includes(kind);
  if (top != null) {
    cells.push({ padRow: top, col: 0, role: 'randomize', index: 0 });
    if (kind === 'kit') cells.push({ padRow: top, col: 1, role: 'reroll', index: 0 });
    if (drums && buttons?.record == null) cells.push({ padRow: top, col: 2, role: 'record', index: 0 });
    PERFORMANCE_QUANTS.forEach((_, i) => cells.push({ padRow: top, col: cols - PERFORMANCE_QUANTS.length + i, role: 'quant', index: i }));
  }
  if (drums) cells.push(...drumPads(Math.max(1, rows), freeRows.slice(1), cols));
  else if (freeRows[1] != null) cells.push({ padRow: freeRows[1], col: 0, role: 'tap', index: 0 });
  return { cells };
}

// --- drums ----------------------------------------------------------------------------------------
//
// In performance mode a kit() or a matrix() is a drum grid: a block of pads a drum (a row of it), the
// first at the bottom left and on to the right, then up, as pads() numbers its pads. The blocks are as
// large as the rows they have allow: one drum takes them all, two side by side, three or four two by
// two, five to eight two across and four up, nine to sixteen four by four. A block row that does not
// divide the rows leaves the extra rows to the lowest blocks. More than sixteen drums, or too few
// rows for the blocks, is a pad a drum, in the same order.

/** The widgets played as drums in performance mode. */
export const DRUM_KINDS = Object.freeze(['kit', 'matrix']);

/** How the blocks of `n` drums are laid out: `[across, up]`. */
export function drumBlockShape(n) {
  if (n <= 1) return [1, 1];
  if (n <= 2) return [2, 1];
  if (n <= 4) return [2, 2];
  if (n <= 8) return [2, 4];
  if (n <= 16) return [4, 4];
  return null;
}

/**
 * The pads of `n` drums over pad rows `rows` (top to bottom), `cols` wide: `[{ padRow, col, role:
 * 'drum', index }]`, `index` the drum. A drum that does not fit has no pads.
 */
export function drumPads(n, rows, cols = 8) {
  const out = [];
  const R = rows.length;
  if (!R || !(n >= 1)) return out;
  let shape = drumBlockShape(n);
  if (!shape || shape[0] > cols || shape[1] > R) shape = [cols, R]; // a pad a drum
  const [across, up] = shape;
  // block row j from the bottom: its height, the extra rows to the lowest
  const base = Math.floor(R / up);
  const extra = R % up;
  let bottom = R; // the place in `rows` under the block row being laid
  for (let j = 0; j < up; j++) {
    const h = base + (j < extra ? 1 : 0);
    for (let k = 0; k < across; k++) {
      const index = j * across + k;
      if (index >= n) continue;
      const c0 = Math.round((k * cols) / across);
      const c1 = Math.round(((k + 1) * cols) / across);
      for (let r = bottom - h; r < bottom; r++) for (let col = c0; col < c1; col++) out.push({ padRow: rows[r], col, role: 'drum', index });
    }
    bottom -= h;
  }
  return out;
}

/** Whether recording is armed: a drum hit is written into its row, as a tap is. */
let recording = false;
export const performanceRecording = () => recording;
export function setPerformanceRecording(on) {
  if (recording === !!on) return;
  recording = !!on;
  changes++;
}

/**
 * The cell a tap writes: `heard` is where the row is heard - `{ col, frac, len }`, its cell, how far
 * through that cell, and its length - and `len` the length of the row tapped on (a drum's). A page of
 * the row is a bar (the whole row, on one page): the place in it is snapped to the nearest 1/`q` of
 * the bar, then to the nearest cell (a 1/`q` finer than the cells is just the cell).
 */
export function tapCell(heard, len, q = quant, pages = 1) {
  const at = ((heard.col + heard.frac) / heard.len) * len; // in cells of the row tapped on
  const unit = len / Math.max(1, Math.round(Number(pages) || 1)) / q; // a grid finer than the cells is the cells
  return Math.round(unit > 1 ? Math.round(at / unit) * unit : at) % len;
}
