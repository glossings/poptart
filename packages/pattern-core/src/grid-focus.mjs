// Focus: a grid controller's pads that no learned binding uses follow the row of cells the editor is
// on - the steps(), matrix() or acid() the cursor is in, or the last one clicked - with no setup. Its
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

/** The widgets focus follows. */
export const FOCUS_KINDS = Object.freeze(['steps', 'matrix', 'kit', 'acid']);

/** Each kind's rows as on/off cells, in reading order, from its value as the host keeps it. */
export const FOCUS_ROWS = Object.freeze({
  steps: (value) => [parseCells(String(value ?? '')).map((c) => c.on)],
  matrix: (value) => Object.values(value ?? {}).map((t) => parseCells(String(t ?? '')).map((c) => c.on)),
  kit: (value) => Object.values(value ?? {}).map((t) => parseCells(String(t ?? '')).map((c) => c.on)),
  acid: (value) => [parseAcidRow(String(value ?? '')).map((s) => s.kind === 'on')],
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
let trackPage = 0;
const focusable = { a: false, b: false };
let changes = 0; // counts changes, for the lights to send again

/** The widget focused: `{ deck, at, kind, color, label }` (its track's color and name, or null), or null. */
export function setFocus(f) {
  const same = focus && f && focus.deck === f.deck && focus.at === Number(f.at);
  focus = f ? { deck: f.deck === 'b' ? 'b' : 'a', at: Number(f.at), kind: f.kind, color: f.color ?? null, label: f.label ?? null } : null;
  if (!same) {
    scroll = 0;
    stepScroll = 0;
    selected = null;
  }
  changes++;
}

export const focusNow = () => focus;

/** The tracks of `deck` that have a widget focus follows, each with its first one: `[{ label, color, at, kind }]`. */
export function setFocusTracks(deck, list) {
  const d = deck === 'b' ? 'b' : 'a';
  tracks[d] = (list ?? []).map((t) => ({ deck: d, label: String(t.label), color: t.color ?? null, at: Number(t.at), kind: t.kind }));
  changes++;
}

/** Every track with such a widget, deck A's then deck B's. */
export const focusTracks = () => [...tracks.a, ...tracks.b];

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
