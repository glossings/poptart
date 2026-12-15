// Lights sent back to the controller a control is bound to: every control bound to NOTES shows its
// state on the pads it listens to, on the same device, the way a grid controller shows a sequencer.
//
//   steps(), matrix()   a cell that is on is lit ON_COLOR, one that is off is dark; the cell playing
//                       is PLAYHEAD_COLOR, rests included, from the moment it is heard; while learn
//                       traces it, every pad of its shape so far is LEARNING_COLOR
//   toggle()            lit while on
//   button(), pads()    lit while held, and a pad for a moment after a hit
//   switcher()          the pad of the pattern playing lit, the rest dark
//   a track's M or S    lit while the track is muted or soloed (see widget-midi.mjs's setTrackFlags)
//
// A light is a note-on on the binding's channel, its velocity the color: on a grid controller the
// velocity picks from a palette of 128 colors, and channel 1 is a steady one. Only what changed is
// sent - a playhead moving a step is two messages - and a control that goes away (its binding
// removed, an evaluation without it) has its lights turned off. When the bindings change, every
// light is sent once more, so a controller plugged in late, or one that lost its state, catches up.
//
// The playhead follows the row as its track plays it - slowed, reversed, picked by `<…>` or
// `.when()` (see row-probe.mjs): each scheduler says which cell plays when, at the time its notes
// are given, and the light changes at that time plus the host's output latency, when the step is
// HEARD. A row no track plays has no playhead.
//
// Which device: the one the binding was last moved from (widget-midi.mjs keeps it) - a binding
// nothing has moved yet has nowhere to send. The host turns a device's input name into its output
// (see the hosts' `send`); this module only says what to light.

import { noteBindings, bindingsGeneration, padsHeldOn, onUnboundMessage, toEditors, trackFlagOn, trackColorOf, widgetLearning } from './widget-midi.mjs';
import {
  FOCUS_ROWS, FOCUS_LAYOUTS, freePadRows, focusCells, focusNow, focusTracks, focusScroll, scrollFocus,
  focusTrackPage, pageFocusTracks, setFocus, acidPads, acidKnobLit, ACID_PAD_KNOBS, focusStepScroll,
  scrollFocusSteps, focusSelected, selectFocusStep, focusKnobs, focusPool, seqPads, focusSeqSpan, focusSeqHeight,
  setFocusSeqHeight, keysPads, keysScaleOf, keysTrackFor, focusKeysOctave, shiftKeysOctave, KEYS_OCTAVE_RANGE,
  keysTable, performanceOn, setPerformance, performanceQuant, setPerformanceQuant, performancePads, tapCell,
  PERFORMANCE_QUANTS, FOCUS_KINDS, PAGE_KINDS, pagePads, DRUM_KINDS, performanceRecording, setPerformanceRecording,
  captureQuantize, stepRecordTarget, setStepRecord, stepRecordEdge, overdubOn, setOverdub, focusSeqScale,
  shiftHeld, setShiftHeld,
} from './grid-focus.mjs';
import { globalScale, midiNoteName } from './notes.mjs';
import { parseAcidRow, acidKnob, ACID_KNOBS } from './acid.mjs';
import { parseSeqRow, seqDrawn, seqHeightFor, seqHeightOfNote, seqNoteOfHeight } from './seq.mjs';
import { gridNumber } from './widget-hardware.mjs';
import { widgetValue, rowCellSpans, switcherPlaying, seqLiveOptions, widgetPages, drumHit, seqHit } from './widgets.mjs';
import { pressPosition } from './triggers.mjs';
import { parseCells } from './widget-calls.mjs';
import { padsStruck } from './pads.mjs';
import { setProbedRows, onRowStep } from './row-probe.mjs';
import { profileOf, lightingOf } from './controller-modes.mjs';
import { hexToRgb127, dim, shades, nearestVelocity, PALETTE, WHITE, BLACK } from './light-colors.mjs';

/** A step that is on: green in the common grid palette. */
export const ON_COLOR = 21;
/** The step playing now: white in the common grid palette. */
export const PLAYHEAD_COLOR = 3;
/** Every pad of a row being traced by learn, the shape as it stands: purple, as learn's ring in the editor. */
export const LEARNING_COLOR = 53;
/** How long a pad stays lit after a hit with no release to wait for (a click, a key). */
export const PAD_LIGHT_MS = 120;
/** How often the lights' state is looked at, in milliseconds - for what is not timed (a click). */
export const LIGHTS_TICK_MS = 10;

const isRow = (kind) => kind === 'steps' || kind === 'matrix' || kind === 'kit';

// The rows the schedulers follow: those a controller can show - bound ones, and the one in focus.
setProbedRows(() => {
  const rows = noteBindings()
    .filter((b) => b.device && isRow(b.bind.kind))
    .map((b) => ({ key: `${b.deck}:${b.at}`, deck: b.deck, spans: rowCellSpans(b.deck, b.at) }));
  const f = focusNow();
  if (f && (isRow(f.kind) || f.kind === 'acid' || f.kind === 'seq') && !rows.some((x) => x.key === `${f.deck}:${f.at}`)) {
    rows.push({ key: `${f.deck}:${f.at}`, deck: f.deck, spans: rowCellSpans(f.deck, f.at) });
  }
  return rows.filter((x) => x.spans.length);
});

// --- focus (see grid-focus.mjs) -------------------------------------------------------------------

// The notes learned bindings hold, which focus leaves alone.
function usedNotes() {
  const used = new Set();
  for (const { bind } of noteBindings()) {
    if (bind.grid) for (let k = 0; k < (bind.count ?? 0); k++) used.add(gridNumber(bind, k));
    else if (bind.count) for (let i = 0; i < bind.count; i++) used.add(bind.note + i);
    else if (bind.note != null) used.add(bind.note);
  }
  return used;
}

// Where a deck's clock is, as desiredLights was last given it: the cycle a pulses or rotate pattern is read at.
let cyclePos = () => null;
const cycleOf = (deck) => cyclePos(deck) ?? 0;

/**
 * What the focused widget shows on a controller of profile `p` now: its editing layout, or - in
 * performance mode - `perf`, the pads that play it (see grid-focus.mjs's performancePads), with the
 * widget's rows and steps kept for a tap to read.
 */
export function focusView(p) {
  const v = editingView(p);
  if (overdubOn() && v.f?.kind === 'seq') {
    // overdub: every pad a key, as a midikeys() track's, in the line's scale, the line looping on (see overdubPress)
    const keys = keysPads(p.grid, overdubScale(v.f), { octave: focusKeysOctave() });
    const oct = focusKeysOctave();
    return { ...v, seq: undefined, pages: undefined, overdub: keys, view: { cells: keys.cells, canUp: oct < KEYS_OCTAVE_RANGE.max, canDown: oct > KEYS_OCTAVE_RANGE.min } };
  }
  if (!performanceOn() || !v.f || !FOCUS_KINDS.includes(v.f.kind)) return v;
  const rows = v.f.kind === 'matrix' || v.f.kind === 'kit' ? v.rows.length : 1;
  const perf = performancePads(v.f.kind, v.free, { cols: p.grid.cols, rows, buttons: p.buttons });
  return { ...v, acid: undefined, seq: undefined, pages: undefined, perf, view: { cells: perf.cells, canUp: false, canDown: false } };
}

// The scale a seq() line in focus plays in: a midikeys() track's own (see keysScaleOf), else what its
// editor reads, else the song's.
function overdubScale(f) {
  const info = keysTrackFor(f.deck, f.label);
  if (info) return keysScaleOf(info, globalScale());
  return focusSeqScale(f.deck, f.at) ?? globalScale() ?? 'c minor';
}

function editingView(p) {
  const f = focusNow();
  const free = freePadRows(p.grid, usedNotes());
  if (!f) return { f: null, free, rows: [], lines: [], view: focusCells([], free, 0) };
  const value = f.kind === 'keys' ? undefined : widgetValue(f.deck, f.at);
  // A seq() or steps() on a controller with no page buttons leaves two pads to them (see pagePads).
  const pages = PAGE_KINDS.includes(f.kind) ? pagePads(free, p.buttons, p.grid.cols) : null;
  const room = pages ? pages.rows : free;
  if (f.kind === 'acid') {
    const steps = parseAcidRow(String(value ?? ''));
    const acid = acidPads(steps, free, { scroll: focusScroll(), stepScroll: focusStepScroll(), cols: p.grid.cols, pool: focusPool(f.deck, f.at) });
    return { f, free, rows: [], lines: [], steps, acid, view: { cells: acid.cells, canUp: acid.canUp, canDown: acid.canDown } };
  }
  if (f.kind === 'seq') {
    // The steps as they play under the call's pulses and rotate: a euclid hit is a lit step, drawn where it sounds.
    const drawn = seqDrawn(String(value ?? ''), seqLiveOptions(f.deck, f.at, cycleOf(f.deck)));
    const steps = drawn.steps;
    const seq = seqPads(steps, room, { scroll: focusScroll(), page: focusStepScroll(), cols: p.grid.cols, span: focusSeqSpan(f.deck, f.at) });
    return { f, free, rows: [], lines: [], steps, drawn, seq, pages, view: { cells: seq.cells, canUp: seq.canUp, canDown: seq.canDown } };
  }
  if (f.kind === 'keys') {
    // every pad of the grid, not the free rows: the whole controller is the keyboard
    const info = keysTrackFor(f.deck, f.label);
    const keys = info ? keysPads(p.grid, keysScaleOf(info, globalScale()), { octave: focusKeysOctave() }) : { cells: [] };
    const oct = focusKeysOctave();
    return { f, free, rows: [], lines: [], keys, view: { cells: keys.cells, canUp: !!info && oct < KEYS_OCTAVE_RANGE.max, canDown: !!info && oct > KEYS_OCTAVE_RANGE.min } };
  }
  const rows = value === undefined ? [] : FOCUS_ROWS[f.kind]?.(value) ?? [];
  const lines = FOCUS_LAYOUTS[f.kind]?.(rows, p.grid.cols) ?? [];
  const names = (f.kind === 'matrix' || f.kind === 'kit') && value && typeof value === 'object' ? Object.keys(value) : [];
  return { f, free, room: room.length, rows, lines, names, pages, view: focusCells(lines, room, focusScroll()) };
}

// "add page" or "remove page" for the seq() or steps() in focus: the editor writes it, the widget's own way.
function pageEdit(f, role) {
  if (!f || !PAGE_KINDS.includes(f.kind)) return;
  if (role === 'removePage' && widgetPages(f.deck, f.at) <= 1) return;
  toEditors({ type: 'pageEdit', deck: f.deck, at: f.at, op: role === 'addPage' ? 'add' : 'remove' });
}

// A press on a pad or a button of a controller focus uses, that no binding takes.
const focusDown = new Set(); // "device|channel|num" of the pads down now: a press is one going down
onUnboundMessage((msg) => {
  const p = profileOf(msg.device);
  if (!p?.grid) return;
  if (msg.type === 'note') {
    const key = `${msg.device}|${msg.channel}|${msg.num}`;
    if (!(msg.value > 0)) {
      focusDown.delete(key);
      stepsHeld.delete(key);
      seqRelease(key);
      keysRelease(key);
      overdubHeld.delete(key);
      drumsHeld.delete(key);
      return;
    }
    if (focusDown.has(key)) return;
    const { f, view, steps, drawn, rows, acid, seq, keys, perf, pages, overdub } = focusView(p);
    if (overdub) {
      overdubPress(f, steps, drawn, overdub, overdub.cells.find((c) => p.grid.note(c.padRow, c.col) === msg.num), key, msg);
      focusDown.add(key);
      return;
    }
    const pagePad = pages?.cells.find((c) => p.grid.note(c.padRow, c.col) === msg.num);
    if (pagePad) {
      pageEdit(f, pagePad.role);
      focusDown.add(key);
      return;
    }
    if (perf) {
      performancePress(f, p, perf, perf.cells.find((c) => p.grid.note(c.padRow, c.col) === msg.num), { rows, steps, drawn }, key, msg);
      focusDown.add(key);
      return;
    }
    if (f?.kind === 'keys') {
      keysPress(f, keys.cells.find((c) => p.grid.note(c.padRow, c.col) === msg.num), key, msg);
      focusDown.add(key);
      return;
    }
    if (f?.kind === 'seq') {
      seqPress(f, steps, seq, seq.cells.find((c) => p.grid.note(c.padRow, c.col) === msg.num), key);
      focusDown.add(key);
      return;
    }
    if (f?.kind === 'acid') {
      acidPress(f, steps, acid, acid.cells.find((c) => p.grid.note(c.padRow, c.col) === msg.num), key);
      focusDown.add(key);
      return;
    }
    focusDown.add(key);
    if (!f) return;
    const cell = view.cells.find((c) => p.grid.note(c.padRow, c.col) === msg.num);
    if (cell) toEditors({ type: 'focusPress', deck: f.deck, at: f.at, item: cell.item });
    return;
  }
  if (msg.type === 'cc' && p.buttons?.capture === msg.num) captureHeld = msg.value > 0;
  if (msg.type === 'cc' && p.buttons?.shift != null && p.buttons.shift === msg.num) {
    setShiftHeld(msg.device, msg.value > 0);
    return;
  }
  if (msg.type !== 'cc' || !(msg.value > 0) || !p.buttons) return;
  const b = p.buttons;
  if (b.overdub != null && msg.num === b.overdub) {
    // a seq() in focus: its pads a keyboard to play over it, and back
    // with Shift, overwrite: each note in place of what its step plays
    const mode = shiftHeld(msg.device) ? 'overwrite' : 'overdub';
    if (focusNow()?.kind === 'seq') setOverdub(overdubOn() === mode ? null : mode);
    return;
  }
  if (msg.num === b.capture) {
    // the header's Capture: the client does what its button does (see client.js's captureAll)
    toEditors({ type: 'capture' });
    return;
  }
  if (b.record != null && msg.num === b.record) {
    // a kit() or a matrix() played as drums: arms and disarms recording (see performancePress)
    if (drumsShown()) setPerformanceRecording(!performanceRecording());
    // a midikeys() track: step record on and off for it
    else if (focusNow()?.kind === 'keys') toggleStepRecord(focusNow());
    return;
  }
  if ((b.rest != null && msg.num === b.rest) || (b.tie != null && msg.num === b.tie)) {
    // step record's rest and tie: a step of their own, for the editor to write
    const t = stepRecordTarget();
    if (t && stepRecordShown()) toEditors({ type: 'stepRecord', deck: t.deck, label: t.label, step: msg.num === b.rest ? { rest: true } : { tie: true } });
    return;
  }
  if (b.addPage != null && (msg.num === b.addPage || msg.num === b.removePage)) {
    pageEdit(focusNow(), msg.num === b.addPage ? 'addPage' : 'removePage');
    return;
  }
  if (msg.num === b.up || msg.num === b.down) {
    const { lines, free, room, acid, seq, f } = focusView(p);
    const by = msg.num === b.up ? -1 : 1;
    // Shift held: a seq() in focus moves whole, an octave (its root)
    if (f?.kind === 'seq' && shiftHeld(msg.device)) return toEditors({ type: 'seqEdit', deck: f.deck, at: f.at, op: { octave: -by } });
    if (f?.kind === 'keys' || (f?.kind === 'seq' && overdubOn())) shiftKeysOctave(-by); // up is higher
    else if (seq) scrollFocus(by, seq.vMax);
    else if (!acid) scrollFocus(by, lines.length - (room ?? free.length));
    else if (acid.layoutMax) scrollFocus(by, acid.layoutMax);
    else scrollFocusSteps(by, acid.stepMax);
    return;
  }
  const list = focusTracks(msg.device);
  const pages = Math.ceil(list.length / b.tracks.length);
  if (msg.num === b.back || msg.num === b.on) {
    // A seq() longer than eight steps takes these two to move its roll; the track list keeps them otherwise.
    const { seq } = focusView(p);
    if (seq && seq.pages > 1) {
      scrollFocusSteps(msg.num === b.back ? -1 : 1, seq.pages - 1);
      return;
    }
    pageFocusTracks(msg.num === b.back ? -1 : 1, pages);
    return;
  }
  const i = b.tracks.indexOf(msg.num);
  const t = i >= 0 ? list[focusTrackPage() * b.tracks.length + i] : null;
  if (!t) return;
  // the track in focus pressed again: performance mode on or off
  if (isFocusTrack(t, focusNow())) {
    setPerformance(!performanceOn());
    toEditors({ type: 'performance', on: performanceOn() });
    return;
  }
  setFocus({ deck: t.deck, at: t.at, kind: t.kind, color: t.color ?? trackColorOf(t.deck, t.label), label: t.label });
  toEditors({ type: 'focused', deck: t.deck, at: t.at });
});

// Whether `t`, an entry of the track list, is the track `f` (the focus) is in.
const isFocusTrack = (t, f) => !!f && t.deck === f.deck && (t.kind === 'keys' || f.kind === 'keys'
  ? t.kind === f.kind && t.label === f.label
  : t.at === f.at || (f.label != null && t.label === f.label));

let captureHeld = false; // the Capture button is down: its light is full while it is

// Step record (see grid-focus.mjs's stepRecordEdge): on for `f`'s track, or off if it was on for it.
function toggleStepRecord(f) {
  const t = stepRecordTarget();
  const on = !(t && t.deck === f.deck && t.label === f.label);
  if (t) toEditors({ type: 'stepRecord', deck: t.deck, label: t.label, on: false });
  setStepRecord(on ? f : null);
  if (on) toEditors({ type: 'stepRecord', deck: f.deck, label: f.label, on: true });
}

// The midikeys() track in focus is the one step record is on for.
function stepRecordShown() {
  const t = stepRecordTarget();
  const f = focusNow();
  return !!t && f?.kind === 'keys' && f.deck === t.deck && f.label === t.label;
}

/**
 * A live key on `track` (the hosts' name for it) going down or up, as it sounded - every host hands
 * its live note edges here. A step finished while step record is on for the track goes to the editor.
 */
export function stepRecordNote(track, note, isOn) {
  const step = stepRecordEdge(track, note, isOn);
  const t = stepRecordTarget();
  if (step && t) toEditors({ type: 'stepRecord', deck: t.deck, label: t.label, step, scale: keysScaleOf(keysTrackFor(t.deck, t.label)) });
}
// Where the row at `key` is heard now, `{ item, frac }`, or null: set by the lights that follow the schedulers.
let heardHook = () => null;

// Performance mode (see grid-focus.mjs's performancePads): what a pad does. A tap writes a hit on the
// step nearest the place the row is heard at, snapped to the quantization; what changes in the row is
// the editor's to do, the widget's own way (see inline-widgets.mjs). A drum (a kit's or a matrix's)
// plays its row now, at the pad's velocity, and while recording is armed is written in as a tap is.
const drumsHeld = new Map(); // "device|channel|num" -> { device, index } for a drum pad held down
/** Whether the focused widget is played as drums now: a kit() or a matrix(), in performance mode. */
const drumsShown = () => performanceOn() && DRUM_KINDS.includes(focusNow()?.kind);
function performancePress(f, p, perf, cell, { rows, steps, drawn }, key = null, msg = null) {
  if (!cell) return;
  if (cell.role === 'randomize') return toEditors({ type: 'performanceOp', deck: f.deck, at: f.at, op: 'randomize' });
  if (cell.role === 'reroll') return toEditors({ type: 'performanceOp', deck: f.deck, at: f.at, op: 'reroll' });
  if (cell.role === 'quant') return setPerformanceQuant(PERFORMANCE_QUANTS[cell.index]);
  if (cell.role === 'record') return setPerformanceRecording(!performanceRecording());
  if (cell.role === 'drum') {
    if (key != null) drumsHeld.set(key, { device: msg?.device ?? null, index: cell.index });
    drumHit(f.deck, f.at, cell.index, msg?.value ?? 1);
    if (performanceRecording()) tapRow(f, rows, cell.index);
    return;
  }
  const heard = heardHook(`${f.deck}:${f.at}`);
  if (!heard) return; // the row is not playing: there is no place to tap at
  const q = performanceQuant();
  if (f.kind === 'acid' || f.kind === 'seq') {
    // seq(): the playhead names a step of the text, the pads and the editor count them as drawn
    const col = f.kind === 'seq' ? drawn.map.indexOf(heard.item) : heard.item;
    const row = f.kind === 'seq' ? drawn.steps : steps;
    if (col < 0 || col >= row.length) return;
    const at = tapCell({ col, frac: heard.frac, len: row.length }, row.length, q, f.kind === 'seq' ? widgetPages(f.deck, f.at) : 1);
    if (row[at].kind === 'on') return; // a hit is there already
    if (f.kind === 'acid') return toEditors({ type: 'acidEdit', deck: f.deck, at: f.at, op: { step: at, rest: true } });
    return seqEdit(f, at, { value: focusSeqHeight() ?? seqHeightFor(row, at), length: 1, repeat: false });
  }
  tapRow(f, rows, cell.index);
}

// A hit written into row `target` of a steps(), a matrix() or a kit() (`rows` its cells, on or off), on
// the cell nearest where the row is heard, snapped to the quantization - an overdub: a cell on stays on.
function tapRow(f, rows, target) {
  const heard = heardHook(`${f.deck}:${f.at}`);
  if (!heard) return; // the row is not playing: there is no place to tap at
  const lens = rows.map((r) => r.length);
  let start = 0;
  const from = lens.findIndex((n) => {
    if (heard.item < start + n) return true;
    start += n;
    return false;
  });
  if (from < 0) return;
  const t = Math.min(target, lens.length - 1);
  const at = tapCell({ col: heard.item - start, frac: heard.frac, len: lens[from] }, lens[t], performanceQuant(), f.kind === 'steps' ? widgetPages(f.deck, f.at) : 1);
  const item = lens.slice(0, t).reduce((a, n) => a + n, 0) + at;
  toEditors({ type: 'focusPress', deck: f.deck, at: f.at, item, on: true });
}

// A press on overdub's keys (see focusView): the note plays now through the line (see widgets.mjs's
// seqHit) and is written on the step nearest where the line is heard - beside what the step plays, a
// chord, or in place of it on overwrite; a step of its own on one that is off (see seq.mjs's seqPlaceNote).
const overdubHeld = new Map(); // "device|channel|num" -> { device, num } for a pad held down
function overdubPress(f, steps, drawn, keys, cell, key, msg) {
  if (!cell) return;
  overdubHeld.set(key, { device: msg.device, num: msg.num });
  seqHit(f.deck, f.at, cell.note, msg.value ?? 1);
  const heard = heardHook(`${f.deck}:${f.at}`);
  if (!heard || !drawn) return; // the line is not playing: there is no step to write it on
  const col = drawn.map.indexOf(heard.item);
  if (col < 0 || col >= steps.length) return;
  // the nearest step, whatever the quantization (a grid finer than the steps is the steps)
  const at = tapCell({ col, frac: heard.frac, len: steps.length }, steps.length, Infinity, widgetPages(f.deck, f.at));
  toEditors({ type: 'seqEdit', deck: f.deck, at: f.at, op: { place: { step: at, note: cell.note, mode: overdubOn(), scale: keys.scale } } });
}
function overdubLights(name, p, f, cells, put) {
  const own = hexToRgb127(f.color ?? trackColorOf(f.deck, f.label)) ?? WHITE;
  const held = new Set([...overdubHeld.values()].filter((h) => h.device === name).map((h) => h.num));
  for (const c of cells) {
    const n = p.grid.note(c.padRow, c.col);
    const tag = midiNoteName(c.note);
    if (held.has(n)) put(n, PLAYHEAD_COLOR, WHITE, tag);
    else if (c.root) put(n, ON_COLOR, own, tag);
    else put(n, 0, dim(own, 0.25), tag);
  }
}

// A press on the keys layout (see grid-focus.mjs's keysPads). The engine plays it - its own MIDI input
// maps the pad to the layout's note on the focused track's route (see padKeysFor) - so all that is
// kept here is the pad held, for its light.
const keysHeld = new Map(); // "device|channel|num" -> { device, num } for a pad held down
function keysPress(f, cell, key, msg) {
  if (cell) keysHeld.set(key, { device: msg.device, num: msg.num });
}
function keysRelease(key) {
  keysHeld.delete(key);
}

/**
 * What the engine's MIDI input is told for a controller poptart drives: `{ track, table }` - the engine's id of
 * the keys track in focus (or '' for none: every midikeys() on the device is then deaf to its pads) and
 * the 128 notes its pads play (-1 for none). A pad is a key of that one track, and nothing else's.
 */
export function padKeysFor(p) {
  const { f, keys } = focusView(p);
  if (f?.kind !== 'keys' || !keys.cells.length) return { track: '', table: keysTable(p.grid, []) };
  const info = keysTrackFor(f.deck, f.label);
  return { track: info?.trackId ?? '', table: keysTable(p.grid, keys.cells) };
}

// A press on acid()'s layout. A step is selected; one pressed while another is held sets the loop
// from one to the other. The rest edit the selected step, or the knobs, or throw a new line: what
// they do is the editor's to do, the widget's own way (see inline-widgets.mjs's acid).
const stepsHeld = new Map(); // "device|channel|num" -> the step a pad held down is
function acidPress(f, steps, acid, cell, key) {
  if (!cell) return;
  const edit = (op) => toEditors({ type: 'acidEdit', deck: f.deck, at: f.at, op });
  if (cell.role === 'steps') {
    const other = [...stepsHeld.values()].find((i) => i !== cell.index);
    stepsHeld.set(key, cell.index);
    if (other != null) edit({ loop: [Math.min(other, cell.index), Math.max(other, cell.index) + 1] });
    else selectFocusStep(cell.index);
    return;
  }
  if (cell.role in ACID_PAD_KNOBS) {
    edit({ knob: cell.role, value: acidKnob(cell.role, ACID_PAD_KNOBS[cell.role](cell.index)) });
    return;
  }
  if (cell.role === 'flags' && cell.index === 7) {
    edit({ new: true });
    return;
  }
  const i = focusSelected();
  const st = i == null ? null : steps[i];
  if (!st) return;
  if (cell.role === 'values') edit({ step: i, change: { value: acid.pool[cell.index] } });
  else if (cell.index === 0) edit({ step: i, rest: true });
  else if (cell.index === 1) edit({ step: i, change: { accent: !(st.kind === 'on' && st.accent) } });
  else if (cell.index === 2) edit({ step: i, change: { long: !(st.kind === 'on' && st.long) } });
  else if (cell.index === 3) edit({ step: i, change: { octave: Math.max(-1, (st.kind === 'on' ? st.octave : 0) - 1) } });
  else if (cell.index === 4) edit({ step: i, change: { octave: Math.min(2, (st.kind === 'on' ? st.octave : 0) + 1) } });
}

// A press on seq()'s layout (see grid-focus.mjs's seqPads). A step of the top rows flips on or off. A
// pad of the roll plays its step on that note, or - the note it already plays - takes it off when let go,
// unless a later pad in its row was pressed meanwhile: that holds the note over the steps between.
// What changes in the row is the editor's to do, the widget's own way (see inline-widgets.mjs's seq).
// A step held down, meanwhile, shows its note on every roll row: a press on a roll row then sets that note.
// A step pressed while another is held sets the loop: from the one to the other, both in.
const seqHeld = new Map(); // "device|channel|num" -> { step, note, off, extended } for a roll pad held down
const seqStepHeld = new Map(); // "device|channel|num" -> { step, off, turnedOn, f } for a step pad held down
/** The step of the seq() in focus held down on the pads, or null: the roll's rows pick its note. */
const heldSeqStep = () => [...seqStepHeld.values()].at(-1)?.step ?? null;
function seqEdit(f, step, change) {
  toEditors({ type: 'seqEdit', deck: f.deck, at: f.at, op: { step, change } });
}
function seqPress(f, steps, seq, cell, key) {
  if (!cell) return;
  const cur = steps[cell.index];
  if (!cur) return;
  if (cell.role === 'step') {
    // another step held: the two are the loop's first and last step, and neither is turned on or off
    const other = [...seqStepHeld.values()].find((x) => x.f.deck === f.deck && x.f.at === f.at && x.step !== cell.index);
    if (other) {
      other.off = false;
      if (other.turnedOn) seqEdit(f, other.step, '.');
      other.turnedOn = false;
      seqStepHeld.set(key, { step: cell.index, off: false, f });
      return toEditors({ type: 'seqEdit', deck: f.deck, at: f.at, op: { loop: [Math.min(other.step, cell.index), Math.max(other.step, cell.index) + 1] } });
    }
    // a lit step goes off when let go, unless a note was picked from the roll meanwhile
    if (cur.kind === 'on') {
      seqStepHeld.set(key, { step: cell.index, off: true, f });
      return;
    }
    seqStepHeld.set(key, { step: cell.index, off: false, turnedOn: true, f });
    // the height last set from the pads, else the nearest hit before it, the first hit, 0
    const h = focusSeqHeight() ?? seqHeightFor(steps, cell.index);
    return seqEdit(f, cell.index, { value: h, length: 1, repeat: false });
  }
  const holding = [...seqStepHeld.values()].at(-1);
  if (holding) {
    // a step is held: any pad of a roll row is that row's note for it
    const h = seqHeightOfNote(cell.note, seq.span);
    holding.off = false;
    setFocusSeqHeight(h);
    return seqEdit(f, holding.step, { value: h });
  }
  const h = seqHeightOfNote(cell.note, seq.span);
  const before = [...seqHeld.values()].find((x) => x.note === cell.note && x.step < cell.index);
  if (before) {
    // held over the steps between: the first pad's note from there to this one
    before.extended = true;
    seqHeld.set(key, { step: cell.index, note: cell.note, off: false, extended: false });
    setFocusSeqHeight(h);
    return seqEdit(f, before.step, { value: h, length: cell.index - before.step + 1, repeat: false });
  }
  const lit = cur.kind === 'on' && seqNoteOfHeight(cur.value, seq.span) === cell.note;
  seqHeld.set(key, { step: cell.index, note: cell.note, off: lit, extended: false, f });
  if (lit) return;
  setFocusSeqHeight(h);
  seqEdit(f, cell.index, cur.kind === 'on' ? { value: h } : { value: h, length: 1, repeat: false });
}
function seqRelease(key) {
  const step = seqStepHeld.get(key);
  seqStepHeld.delete(key);
  if (step?.off) seqEdit(step.f, step.step, '.');
  const held = seqHeld.get(key);
  seqHeld.delete(key);
  if (held?.off && !held.extended) seqEdit(held.f, held.step, '.');
}

// acid()'s colors: a step plays in its track's color, an accent full and a plain step lower, a
// long gate a little whiter; a rest is dim; the selected step a color of its own.
const ACID_PLAIN = 0.45;
const ACID_LONG = 0.3;
const SELECTED = Object.freeze([127, 90, 0]);
const SELECTED_ELSE = Object.freeze([0, 90, 127]);
const scale = (rgb, f) => rgb.map((c) => Math.round(c * f));
const whiter = (rgb, f) => rgb.map((c) => Math.round(c + (127 - c) * f));
const near = (a, b) => a.reduce((d, c, i) => d + Math.abs(c - b[i]), 0) < 90;
/** The color of the selected step on a line of this color: one that is not the line's. */
export const selectedColor = (rgb) => (rgb && near(rgb, SELECTED) ? SELECTED_ELSE : SELECTED);

const ACID_FLAG_NAMES = Object.freeze(['rest', 'accent', 'long', 'octave down', 'octave up']);
/** What a pad of acid()'s layout is called on the controller map. */
function acidLabel(cell, acid) {
  if (cell.role === 'steps') return `step ${cell.index + 1}`;
  if (cell.role === 'values') return `value ${acid.pool[cell.index]}`;
  if (cell.role === 'flags') return cell.index === 7 ? 'new line' : ACID_FLAG_NAMES[cell.index] ?? null;
  return cell.role === 'notes' ? 'notes' : cell.role;
}

function acidLights(name, p, f, steps, acid, playhead, put) {
  const own = hexToRgb127(f.color) ?? WHITE;
  const playing = playhead(`${f.deck}:${f.at}`);
  const sel = focusSelected();
  const chosen = sel == null ? null : steps[sel];
  const k = { ...Object.fromEntries(ACID_KNOBS.map((o) => [o.key, o.default])), ...(focusKnobs(f.deck, f.at) ?? {}) };
  const lit = (n, on, rgb = own) => put(n, on ? ON_COLOR : 0, on ? rgb : dim(rgb, 0.25), tag);
  let tag = null;
  for (const cell of acid.cells) {
    const n = p.grid.note(cell.padRow, cell.col);
    tag = acidLabel(cell, acid);
    if (cell.role === 'steps') {
      const st = steps[cell.index];
      if (cell.index === playing) put(n, PLAYHEAD_COLOR, WHITE, tag);
      else if (cell.index === sel) put(n, ON_COLOR, selectedColor(own), tag);
      else if (st.kind !== 'on') put(n, 0, dim(own), tag);
      else {
        const c = st.accent ? own : scale(own, ACID_PLAIN);
        put(n, ON_COLOR, st.long ? whiter(c, ACID_LONG) : c, tag);
      }
    } else if (cell.role === 'values') {
      lit(n, chosen?.kind === 'on' && chosen.value === acid.pool[cell.index]);
    } else if (cell.role === 'flags') {
      if (cell.index === 7) put(n, 2, dim(WHITE, 0.4), tag);
      else if (!chosen || cell.index > 4) put(n, 0, BLACK, tag);
      else {
        const on = chosen.kind === 'on';
        lit(n, [!on, on && chosen.accent, on && chosen.long, on && chosen.octave < 0, on && chosen.octave > 0][cell.index]);
      }
    } else lit(n, acidKnobLit(cell.role, cell.index, k[cell.role]));
  }
}

// seq()'s lights: a step in its track's color, off dim, the playhead white; in the roll, a step's note
// lit in the color, the pads of the step playing a dim white behind it, and a step of the roll's page a
// shade brighter in the rows above than the rest.
function seqLights(p, f, steps, drawn, seq, playhead, put) {
  const own = hexToRgb127(f.color) ?? WHITE;
  // the playhead names a step of the text; the pads are drawn where the step sounds
  const said = playhead(`${f.deck}:${f.at}`);
  const playing = said == null ? null : drawn.map.indexOf(said);
  const held = heldSeqStep();
  for (const cell of seq.cells) {
    const tag = cell.role === 'step' ? `step ${cell.index + 1}` : `note ${cell.note}`;
    if (held != null && cell.role === 'note') {
      // a step is held: the roll's rows are its note, in every column
      const st = steps[held];
      const n = p.grid.note(cell.padRow, cell.col);
      if (st?.kind === 'on' && seqNoteOfHeight(st.value, seq.span) === cell.note) put(n, ON_COLOR, own, tag);
      else put(n, 0, dim(own), tag);
      continue;
    }
    const n = p.grid.note(cell.padRow, cell.col);
    const st = steps[cell.index];
    const on = st.kind === 'on';
    if (cell.role === 'step') {
      const inRoll = cell.index >= seq.page * p.grid.cols && cell.index < (seq.page + 1) * p.grid.cols;
      if (cell.index === playing) put(n, PLAYHEAD_COLOR, WHITE, tag);
      else if (on) put(n, ON_COLOR, own, tag);
      else put(n, 0, dim(own, inRoll ? 0.25 : 0.1), tag);
    } else if (cell.index === playing) {
      if (on && seqNoteOfHeight(st.value, seq.span) === cell.note) put(n, PLAYHEAD_COLOR, WHITE, tag);
      else put(n, PLAYHEAD_COLOR, dim(WHITE, 0.25), tag);
    } else if (on && seqNoteOfHeight(st.value, seq.span) === cell.note) put(n, ON_COLOR, own, tag);
    else put(n, 0, dim(own), tag);
  }
}

// The keys' lights: the root pads in the track's color, the other notes of the scale a dim one, a pad
// held white.
function keysLights(name, p, f, keys, put) {
  const own = hexToRgb127(f.color ?? trackColorOf(f.deck, f.label)) ?? WHITE;
  const held = new Set([...keysHeld.values()].filter((h) => h.device === name).map((h) => h.num));
  for (const cell of keys.cells) {
    const n = p.grid.note(cell.padRow, cell.col);
    const tag = midiNoteName(cell.note);
    if (held.has(n)) put(n, PLAYHEAD_COLOR, WHITE, tag);
    else if (cell.root) put(n, ON_COLOR, own, tag);
    else put(n, 0, dim(own, 0.25), tag);
  }
}

// Performance mode's lights: randomize, re-roll and the tap pads in the track color (a matrix's or
// a kit's drums each a shade of it, a block white while one of its pads is down), the quantization in
// force lit and the others dim, the record pad red while armed.
const RECORD_RGB = Object.freeze([127, 0, 0]);
function performanceLights(name, p, f, rows, names, perf, put) {
  const own = hexToRgb127(f.color ?? trackColorOf(f.deck, f.label)) ?? WHITE;
  const tints = rows.length > 1 ? shades(own, rows.length) : [own];
  const struck = new Set([...drumsHeld.values()].filter((h) => h.device == null || h.device === name).map((h) => h.index));
  for (const cell of perf.cells) {
    const n = p.grid.note(cell.padRow, cell.col);
    if (cell.role === 'quant') {
      const lit = PERFORMANCE_QUANTS[cell.index] === performanceQuant();
      put(n, lit ? ON_COLOR : 0, lit ? own : dim(own, 0.25), `1/${PERFORMANCE_QUANTS[cell.index]}`);
    } else if (cell.role === 'drum') {
      const label = names[cell.index] ?? `drum ${cell.index + 1}`;
      if (struck.has(cell.index)) put(n, PLAYHEAD_COLOR, WHITE, label);
      else put(n, ON_COLOR, tints[cell.index] ?? own, label);
    } else if (cell.role === 'record') recordLight(put, n);
    else if (cell.role === 'tap') put(n, ON_COLOR, tints[cell.index] ?? own, rows.length > 1 ? `tap ${names[cell.index] ?? cell.index + 1}` : 'tap');
    else put(n, ON_COLOR, own, cell.role === 'reroll' ? 're-roll' : 'randomize');
  }
}
// Record, a pad or a button: red while armed, a dim red while not.
function recordLight(put, n) {
  const on = performanceRecording();
  put(n, on ? 5 : 0, on ? RECORD_RGB : dim(RECORD_RGB, 0.25), 'record');
}

// The lights of focus on one controller: its free pads, its track list and its arrows.
function focusLights(name, p, playhead, put) {
  const { f, free, rows, names, view, steps, drawn, acid, seq, keys, perf, pages: pageCells, overdub } = focusView(p);
  // every free pad dark first: what the focused widget does not reach is off
  for (const r of free) for (let c = 0; c < p.grid.cols; c++) put(p.grid.note(r, c), 0, BLACK);
  if (overdub) overdubLights(name, p, f, overdub.cells, put);
  else if (keys) keysLights(name, p, f, keys, put);
  else if (perf) performanceLights(name, p, f, rows, names, perf, put);
  else if (acid) acidLights(name, p, f, steps, acid, playhead, put);
  else if (seq) seqLights(p, f, steps, drawn, seq, playhead, put);
  else if (f) {
    const own = hexToRgb127(f.color);
    const tints = own ? (rows.length > 1 ? shades(own, rows.length) : [own]) : rows.map(() => null);
    const playing = playhead(`${f.deck}:${f.at}`);
    for (const cell of view.cells) {
      const n = p.grid.note(cell.padRow, cell.col);
      const on = rows[cell.row]?.[cell.item - rows.slice(0, cell.row).reduce((a, x) => a + x.length, 0)];
      const first = rows.slice(0, cell.row).reduce((a, x) => a + x.length, 0);
      const tag = `${rows.length > 1 ? `${names[cell.row] ?? `row ${cell.row + 1}`} ` : 'step '}${cell.item - first + 1}`;
      if (cell.item === playing) put(n, PLAYHEAD_COLOR, WHITE, tag);
      else if (on) put(n, ON_COLOR, tints[cell.row] ?? WHITE, tag);
      else put(n, 0, tints[cell.row] ? dim(tints[cell.row]) : BLACK, tag);
    }
  }
  const b = p.buttons;
  if (!b) return;
  const list = focusTracks(name);
  const page = focusTrackPage();
  b.tracks.forEach((cc, i) => {
    const t = list[page * b.tracks.length + i];
    if (!t) return put(cc, 0, BLACK, null);
    const rgb = hexToRgb127(t.color ?? trackColorOf(t.deck, t.label)) ?? WHITE;
    // the track in focus: full in performance mode, half otherwise; the rest dim
    const mine = isFocusTrack(t, f);
    const perfOn = mine && performanceOn();
    put(cc, mine ? ON_COLOR : 0, perfOn ? rgb : dim(rgb, mine ? 0.5 : 0.25), perfOn ? `${t.label} (performance)` : t.label);
  });
  if (b.capture != null) put(b.capture, captureHeld ? ON_COLOR : 0, captureHeld ? WHITE : dim(WHITE, 0.25), 'capture');
  if (b.map != null) put(b.map, 0, dim(WHITE, 0.25), 'map');
  // the capture's quantize: lit while it is on, its setting on the map
  if (b.quantize != null) {
    const q = captureQuantize();
    put(b.quantize, q ? ON_COLOR : 0, q ? WHITE : dim(WHITE, 0.25), q ? `quantize 1/${q}` : 'quantize off');
  }
  if (b.learn != null) put(b.learn, widgetLearning() ? LEARNING_COLOR : 0, widgetLearning() ? PALETTE[LEARNING_COLOR] : dim(WHITE, 0.25), 'learn');
  // Overdub: lit in the track's color while on, dim while a seq() is in focus to take it
  if (b.overdub != null) {
    // overdub in the track's color, overwrite red
    const can = f?.kind === 'seq';
    const mode = can ? overdubOn() : null;
    const own = hexToRgb127(f?.color ?? (f ? trackColorOf(f.deck, f.label) : null)) ?? WHITE;
    if (mode === 'overwrite') put(b.overdub, 5, RECORD_RGB, 'overwrite on');
    else put(b.overdub, mode ? ON_COLOR : 0, mode ? own : can ? dim(WHITE, 0.25) : BLACK, can ? (mode ? 'overdub on' : 'overdub') : null);
  }
  if (b.shift != null) put(b.shift, shiftHeld(name) ? ON_COLOR : 0, shiftHeld(name) ? WHITE : dim(WHITE, 0.25), 'shift');
  if (b.record != null) {
    // a kit() or a matrix() played as drums: arms recording; dark otherwise
    if (perf && DRUM_KINDS.includes(f?.kind)) recordLight(put, b.record);
    else if (f?.kind === 'keys') {
      // a midikeys() track: step record, red while it is on for this track
      const on = stepRecordShown();
      put(b.record, on ? 5 : 0, on ? RECORD_RGB : dim(RECORD_RGB, 0.25), on ? 'step record on' : 'step record');
    } else put(b.record, 0, BLACK, null);
  }
  // step record's rest and tie, while it is on for the track in focus
  for (const [cc, label] of [[b.rest, 'rest'], [b.tie, 'tie']]) {
    if (cc == null) continue;
    if (stepRecordShown()) put(cc, 2, dim(WHITE, 0.4), label);
    else put(cc, 0, BLACK, null);
  }
  const arrow = (cc, lit, label) => put(cc, lit ? 2 : 0, lit ? dim(WHITE, 0.4) : BLACK, label);
  // add page and remove page: buttons of their own, or two pads (see grid-focus.mjs's pagePads)
  const pageable = !!f && PAGE_KINDS.includes(f.kind);
  const canRemove = pageable && widgetPages(f.deck, f.at) > 1;
  if (b.addPage != null) {
    arrow(b.addPage, pageable, pageable ? 'add page' : null);
    arrow(b.removePage, canRemove, pageable ? 'remove page' : null);
  }
  for (const c of pageCells?.cells ?? []) {
    const lit = c.role === 'addPage' || canRemove;
    put(p.grid.note(c.padRow, c.col), lit ? 2 : 0, lit ? dim(WHITE, 0.4) : dim(WHITE, 0.1), c.role === 'addPage' ? 'add page' : 'remove page');
  }
  const keysOn = f?.kind === 'keys';
  arrow(b.up, view.canUp, keysOn ? 'octave up' : 'scroll up');
  arrow(b.down, view.canDown, keysOn ? 'octave down' : 'scroll down');
  const pages = Math.ceil(list.length / b.tracks.length);
  // a seq() of more than eight steps has taken these two to move its roll
  const rolls = !!seq && seq.pages > 1;
  arrow(b.back, rolls ? seq.canLeft : page > 0, rolls ? 'roll left' : 'tracks back');
  arrow(b.on, rolls ? seq.canRight : page < pages - 1, rolls ? 'roll right' : 'tracks on');
}

/**
 * What every bound control wants lit now: `Map("device|channel|num" -> { vel, rgb })`, every number
 * it owns in it, so the whole state can be sent. `vel` is what a plain controller is sent (ON_COLOR,
 * PLAYHEAD_COLOR, LEARNING_COLOR or 0); `rgb` (0..127 a channel) what one that takes colors shows:
 * the control's track color full for on, dim for off - its ground showing even where nothing is
 * on - white for the playhead; a control no track plays is white on and dark off. A matrix's rows
 * each take a shade of the color. `playhead(key)` is the item of the row at `key` heard now, or null.
 */
export function desiredLights({ playhead = () => null, nowMs = Date.now(), focusDevices = [], pos = () => null, labels = null } = {}) {
  cyclePos = pos;
  const out = new Map();
  const learnRgb = PALETTE[LEARNING_COLOR];
  // Focus, on every controller that takes it (in its programmer mode now): drawn first, so a
  // binding's own lights - on pads focus never uses - are not touched by it.
  for (const name of focusDevices) {
    const p = profileOf(name);
    if (p?.grid) {
      focusLights(name, p, playhead, (num, vel, rgb, label = null) => {
        const k = `${name}|1|${num}`;
        out.set(k, { vel, rgb });
        // What the controller map says each pad is: set by what drew it last, so a later light over it replaces it.
        if (label != null) labels?.set(k, label);
        else labels?.delete(k);
      });
    }
  }
  for (const { deck, at, bind, device, tracing, color, track, name: ctl } of noteBindings()) {
    if (!device) continue;
    const ch = bind.channel ?? 1;
    const put = (num, vel, rgb, label = null) => {
      if (!(Number.isInteger(num) && num >= 0 && num <= 127)) return;
      out.set(`${device}|${ch}|${num}`, { vel, rgb });
      if (label != null) labels?.set(`${device}|${ch}|${num}`, label);
      else labels?.delete(`${device}|${ch}|${num}`);
    };
    if (track) {
      const own = hexToRgb127(color);
      const lit = trackFlagOn(deck, track.label, track.ctl === 'mute' ? 'muted' : 'soloed');
      put(bind.note, lit ? ON_COLOR : 0, lit ? own ?? WHITE : own ? dim(own) : BLACK, `${track.label} ${track.ctl}`);
      continue;
    }
    const value = widgetValue(deck, at);
    if (value === undefined) continue;
    const key = `${deck}:${at}`;
    const own = hexToRgb127(color); // null: no track plays it
    const on = (rgb) => rgb ?? WHITE;
    const off = (rgb) => (rgb ? dim(rgb) : BLACK);
    if ((isRow(bind.kind) || bind.kind === 'switcher') && tracing) {
      // Being traced: where its items land under the binding so far, the far corner and all.
      for (let k = 0; k < (bind.count ?? 0); k++) put(gridNumber(bind, k), LEARNING_COLOR, learnRgb, `${ctl} ${k + 1}`);
    } else if (isRow(bind.kind)) {
      // Reading order: a matrix's rows top to bottom, each left to right.
      const rows = bind.kind === 'steps' ? [String(value)] : Object.values(value ?? {}).map(String);
      const tints = own ? shades(own, rows.length) : rows.map(() => null);
      if (bind.kind === 'steps' && own) tints[0] = own; // one row: the color itself
      const playing = playhead(key);
      let k = 0;
      rows.forEach((text, r) => {
        for (const c of parseCells(text)) {
          const tag = `${ctl} ${k + 1}`;
          if (k === playing) put(gridNumber(bind, k), PLAYHEAD_COLOR, WHITE, tag);
          else if (c.on) put(gridNumber(bind, k), ON_COLOR, on(tints[r]), tag);
          else put(gridNumber(bind, k), 0, off(tints[r]), tag);
          k++;
        }
      });
    } else if (bind.kind === 'toggle' || bind.kind === 'button') {
      if (Number(value) >= 0.5) put(bind.note, ON_COLOR, on(own), ctl);
      else put(bind.note, 0, off(own), ctl);
    } else if (bind.kind === 'pads') {
      const held = padsHeldOn(key);
      const struck = padsStruck(key);
      for (let pad = 0; pad < (bind.count ?? 1); pad++) {
        const lit = held.has(pad) || nowMs - (struck.get(pad) ?? -Infinity) < PAD_LIGHT_MS;
        if (lit) put(bind.note + pad, ON_COLOR, on(own), `${ctl} ${pad + 1}`);
        else put(bind.note + pad, 0, off(own), `${ctl} ${pad + 1}`);
      }
    } else if (bind.kind === 'switcher' && bind.grid) {
      // A pad a pattern: the one playing lit, the rest dark.
      const playing = switcherPlaying(deck, at, pos(deck));
      for (let k = 0; k < (bind.count ?? 0); k++) {
        if (k + 1 === playing) put(gridNumber(bind, k), ON_COLOR, on(own), `${ctl} ${k + 1}`);
        else put(gridNumber(bind, k), 0, off(own), `${ctl} ${k + 1}`);
      }
    }
  }
  return out;
}

/**
 * What the lights are on `devices` (the names of the controllers connected), without the playhead, and what each pad
 * and button is called: `{ lights, labels }`, both keyed `"device|channel|num"` - the controller map's (see
 * controller-map.mjs). It is the lights' own computation, asked for its labels too.
 */
export function describeLights(devices) {
  const keep = cyclePos; // the lights' own clock is the ticking one's to set
  try {
    const labels = new Map();
    const lights = desiredLights({ focusDevices: devices.filter((d) => profileOf(d)?.grid), labels });
    return { lights, labels };
  } finally {
    cyclePos = keep;
  }
}

/**
 * The lights, kept in step: `send(device, [[channel, num, velocity], ...])` and `sendSysex(device,
 * bytes)` are the host's, given only what changed - as a controller takes it (see controller-modes'
 * profiles): exact colors in its own RGB message, all of a redraw in one; the nearest palette entry
 * for one that takes a palette; a velocity for on and 0 for off for a plain one. `now()` is the engine's clock in seconds - the one the schedulers give notes
 * their times by - and `latency()` the seconds from a note's time to it being heard. A playhead
 * change is made by a timer at its step's time plus that latency; everything else is looked at
 * every LIGHTS_TICK_MS by `setTimer` (null for tests, which call `tick()`). `pos(deck)` is where a
 * deck's clock is, null while it is stopped - a stopped deck has no playhead.
 */
export function createWidgetLights(send, {
  sendSysex = () => {},
  focusDevices = () => [],
  setTimer = setInterval, clearTimer = clearInterval,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  now = () => Date.now() / 1000, latency = () => 0,
  pos = (deck) => pressPosition(deck), nowMs = () => Date.now(),
  padKeys = () => {},
} = {}) {
  const sent = new Map(); // "device|channel|num" -> velocity last sent
  const playheads = new Map(); // row key -> { item, until }
  let queue = []; // playhead changes to come: { key, item, at, until }, in time order
  let timer = null;
  let seen = -1;

  const deckOf = (key) => key.slice(0, key.indexOf(':'));

  // Where the row at `key` is heard at this moment - the cell, and how far through it - as the track
  // reads it (a .rib or a .slow is in it), for a tap in performance mode.
  heardHook = (key) => {
    const t = now();
    advance(t);
    const h = playheads.get(key);
    if (!h) return null;
    const span = h.until - h.at;
    return { item: h.item, frac: span > 0 ? Math.min(1, Math.max(0, (t - h.at) / span)) : 0 };
  };

  // Playhead changes due by `t`, and playheads past their step's end.
  function advance(t) {
    while (queue.length && queue[0].at <= t + 1e-4) {
      const e = queue.shift();
      playheads.set(e.key, { item: e.item, until: e.until, at: e.at });
    }
    for (const [key, p] of playheads) if (p.until <= t || pos(deckOf(key)) === null) playheads.delete(key);
  }

  function arm() {
    if (timer !== null) clearTimeoutFn(timer);
    timer = null;
    if (!queue.length) return;
    const wait = Math.max(0, (queue[0].at - now()) * 1000);
    timer = setTimeoutFn(() => {
      timer = null;
      tick();
    }, wait);
    timer?.unref?.();
  }

  onRowStep((key, item, startSec, endSec) => {
    const lat = Number(latency()) || 0;
    const e = { key, item, at: startSec + lat, until: endSec + lat };
    // A window sent again over the same steps (a re-evaluation) replaces what it had said.
    queue = queue.filter((q) => !(q.key === key && Math.abs(q.at - e.at) < 1e-6));
    let i = queue.length;
    while (i > 0 && queue[i - 1].at > e.at) i--;
    queue.splice(i, 0, e);
    if (i === 0) arm();
  });

  // `padKeys(device, state)` is the host's: it tells the engine's MIDI input what a driven controller's pads
  // are (state `{ track, table }`, see padKeysFor), and, null, that the device is its own again.
  const padState = new Map(); // device -> JSON last told
  function tellPadKeys(driven) {
    for (const name of driven) {
      const p = profileOf(name);
      if (!p?.grid) continue;
      const st = padKeysFor(p);
      const text = JSON.stringify(st);
      if (padState.get(name) === text) continue;
      padState.set(name, text);
      try { padKeys(name, st); } catch { /* an engine between restarts: the next change tells it */ }
    }
    for (const name of [...padState.keys()]) {
      if (driven.includes(name)) continue;
      padState.delete(name);
      try { padKeys(name, null); } catch { /* as above */ }
    }
  }

  function tick() {
    const t = now();
    advance(t);
    // A stopped deck's queued changes will never be heard.
    queue = queue.filter((q) => pos(deckOf(q.key)) !== null);
    const driven = focusDevices();
    tellPadKeys(driven);
    const want = desiredLights({ playhead: (key) => playheads.get(key)?.item ?? null, nowMs: nowMs(), focusDevices: driven, pos });
    const gen = bindingsGeneration();
    const full = gen !== seen;
    seen = gen;
    const byDevice = new Map();
    const add = (k, light) => {
      const [device, ch, num] = k.split('|');
      let list = byDevice.get(device);
      if (!list) byDevice.set(device, (list = []));
      list.push([Number(ch), Number(num), light]);
    };
    const same = (a, b) => !!a && !!b && a.vel === b.vel && a.rgb.join() === b.rgb.join();
    for (const [k, light] of want) {
      if (!full && same(sent.get(k), light)) continue;
      sent.set(k, light);
      add(k, light);
    }
    // What nothing wants any more: dark, and forgotten.
    for (const [k, light] of sent) {
      if (want.has(k)) continue;
      if (light.vel || light.rgb.some(Boolean)) add(k, { vel: 0, rgb: BLACK });
      sent.delete(k);
    }
    for (const [device, list] of byDevice) {
      try {
        const how = lightingOf(device);
        if (how === 'rgb') {
          for (const bytes of profileOf(device).rgbMessages(list.map(([, num, l]) => [num, ...l.rgb]))) sendSysex(device, bytes);
        } else {
          send(device, list.map(([ch, num, l]) => [ch, num, how === 'palette' ? nearestVelocity(l.rgb) : l.vel]));
        }
      } catch {
        // a device unplugged between ticks: the next change tries again
      }
    }
    arm();
  }
  const interval = setTimer ? setTimer(tick, LIGHTS_TICK_MS) : null;
  interval?.unref?.();
  return {
    tick,
    stop() {
      if (interval) clearTimer(interval);
      if (timer !== null) clearTimeoutFn(timer);
      timer = null;
      heardHook = () => null;
      onRowStep(null);
    },
  };
}
