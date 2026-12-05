// Focus: a grid controller's free pads follow the steps(), matrix() or acid() being edited (see
// src/grid-focus.mjs), its presses, buttons and lights (src/widget-lights.mjs), and the smaller
// grid's profile (src/controller-modes.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, bindWidget, feedMidiNote, feedMidiCC, onWidgetMidi,
  FOCUS_LAYOUTS, freePadRows, focusCells, setFocus, setFocusTracks, focusNow, focusTracks, focusScroll,
  focusTrackPage, focusView, desiredLights, profileOf, setControllerPlatform, programmerModeWanted,
  hexToRgb127, shades, dim, ON_COLOR, PLAYHEAD_COLOR,
} = core;

const MINI = 'LPMiniMK3 MIDI';
const PRO = 'LPProMK3 MIDI';

function evalLines(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets(deck);
  for (const l of out.split('\n').filter((x) => x.trim())) new Function(...names, `return ${l}`)(...names.map((n) => core[n]));
  return takeWidgets();
}

// Nothing in focus, no tracks, the first page: each test starts from there.
function reset() {
  evalLines('', 'a');
  evalLines('', 'b');
  setFocus(null);
  setFocusTracks('a', []);
  setFocusTracks('b', []);
  feedMidiCC(MINI, 1, 93, 1); // page back, as far as it goes
}

// What the editors are told while `fn` runs.
function told(fn) {
  const got = [];
  const off = onWidgetMidi((m) => { if (m.type === 'focusPress' || m.type === 'focused') got.push(m); });
  try { fn(); } finally { off(); }
  return got;
}

const line = (row, item, len) => ({ row, item, len });
const on = (n) => Array.from({ length: n }, () => true);
const GRID = profileOf(MINI).grid;
const MINI_PROFILE = profileOf(MINI);
const pad = (row, col) => GRID.note(row, col);

// -------------------------------------------------------------------------------------- layout

test('steps take a pad row for every eight steps, a short last row as long as it is', () => {
  assert.deepEqual(FOCUS_LAYOUTS.steps([on(8)], 8), [line(0, 0, 8)]);
  assert.deepEqual(FOCUS_LAYOUTS.steps([on(16)], 8), [line(0, 0, 8), line(0, 8, 8)]);
  assert.deepEqual(FOCUS_LAYOUTS.steps([on(32)], 8).map((l) => l.item), [0, 8, 16, 24]);
  assert.deepEqual(FOCUS_LAYOUTS.steps([on(5)], 8), [line(0, 0, 5)]);
  assert.deepEqual(FOCUS_LAYOUTS.steps([on(12)], 8), [line(0, 0, 8), line(0, 8, 4)]);
});

test('each of a matrix\'s rows starts a pad row of its own, items counted in reading order', () => {
  assert.deepEqual(FOCUS_LAYOUTS.matrix([on(8), on(8), on(8)], 8), [line(0, 0, 8), line(1, 8, 8), line(2, 16, 8)]);
  assert.deepEqual(FOCUS_LAYOUTS.matrix([on(16), on(16)], 8), [line(0, 0, 8), line(0, 8, 8), line(1, 16, 8), line(1, 24, 8)]);
  assert.deepEqual(FOCUS_LAYOUTS.matrix([on(4), on(4)], 8), [line(0, 0, 4), line(1, 4, 4)], 'a short row is not run on into the next');
});

test('only whole rows free of bindings show focus, from the top down', () => {
  assert.deepEqual(freePadRows(GRID, new Set()), [0, 1, 2, 3, 4, 5, 6, 7]);
  // a binding on one pad of the second row from the top, and on the whole bottom row
  const used = new Set([pad(1, 3), ...Array.from({ length: 8 }, (_, c) => pad(7, c))]);
  assert.deepEqual(freePadRows(GRID, used), [0, 2, 3, 4, 5, 6]);
});

test('lines go on the free rows in turn; scrolling is kept in range and says which way it can go', () => {
  const lines = FOCUS_LAYOUTS.steps([on(32)], 8); // four lines
  const two = focusCells(lines, [0, 5]);
  assert.deepEqual([...new Set(two.cells.map((c) => c.padRow))], [0, 5], 'a taken row is skipped');
  assert.deepEqual(two.cells.filter((c) => c.padRow === 5).map((c) => c.item), [8, 9, 10, 11, 12, 13, 14, 15]);
  assert.equal(two.canUp, false);
  assert.equal(two.canDown, true);
  const last = focusCells(lines, [0, 5], 9);
  assert.equal(last.scroll, 2, 'no further than the last line on the last row');
  assert.deepEqual(last.cells.map((c) => c.item)[0], 16);
  assert.equal(last.canDown, false);
  assert.equal(last.canUp, true);
  assert.equal(focusCells(lines, [0, 5], -3).scroll, 0);
  const all = focusCells(lines, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual([...new Set(all.cells.map((c) => c.padRow))], [0, 1, 2, 3], 'fewer lines than rows: the rows below stay dark');
  assert.equal(all.canUp || all.canDown, false);
  assert.deepEqual(focusCells(FOCUS_LAYOUTS.steps([on(5)], 8), [0]).cells.map((c) => c.col), [0, 1, 2, 3, 4], 'a partial row');
});

// -------------------------------------------------------------------------------- focus state

test('focus is one widget; a new one scrolls back to its top, the same one keeps its place', () => {
  reset();
  const cells = Array.from({ length: 80 }, () => 'x').join(' '); // ten lines on eight rows
  const at = evalLines(`steps("${cells}")`).inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps', color: '#ff0000', label: 'kick' });
  assert.deepEqual(focusNow(), { deck: 'a', at, kind: 'steps', color: '#ff0000', label: 'kick' });
  feedMidiCC(MINI, 1, 92, 1); // down
  assert.equal(focusScroll(), 1);
  setFocus({ deck: 'a', at, kind: 'steps', color: '#00ff00', label: 'kick' });
  assert.equal(focusScroll(), 1, 'the same widget, its color changed');
  setFocus({ deck: 'b', at, kind: 'steps' });
  assert.equal(focusScroll(), 0);
  reset();
});

test('the track list is deck A\'s then deck B\'s', () => {
  reset();
  setFocusTracks('b', [{ label: 'bass', color: '#0000ff', at: 3, kind: 'acid' }]);
  setFocusTracks('a', [{ label: 'kick', color: '#ff0000', at: 7, kind: 'steps' }, { label: 'hats', at: 40, kind: 'matrix' }]);
  assert.deepEqual(focusTracks().map((t) => `${t.deck}:${t.label}:${t.at}`), ['a:kick:7', 'a:hats:40', 'b:bass:3']);
  reset();
});

test('programmer mode is wanted while either deck has a widget focus follows', () => {
  reset();
  assert.equal(programmerModeWanted(), false);
  evalLines('matrix({ a: "x . x ." })', 'b');
  assert.equal(programmerModeWanted(), true);
  evalLines('', 'b');
  evalLines('acid("c2 . e2 .")', 'a');
  assert.equal(programmerModeWanted(), true);
  evalLines('slider(0.5)', 'a');
  assert.equal(programmerModeWanted(), false);
  reset();
});

// ------------------------------------------------------------------------------------- presses

test('a free pad going down is a click on its cell: not its release, not a note-on again while held', () => {
  reset();
  const w = evalLines('steps("x . . . x . . . x . . . x . . .")');
  const at = w.inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps' });
  const got = told(() => {
    feedMidiNote(MINI, 1, pad(0, 2), 0.8);
    feedMidiNote(MINI, 1, pad(0, 2), 0.5); // pressure, sent as a note-on again
    feedMidiNote(MINI, 1, pad(0, 2), 0);
    feedMidiNote(MINI, 1, pad(1, 0), 1);
    feedMidiNote(MINI, 1, pad(1, 0), 0);
    feedMidiNote(MINI, 1, pad(2, 0), 1); // nothing there: sixteen steps are two rows
    feedMidiNote(MINI, 1, pad(2, 0), 0);
  });
  assert.deepEqual(got, [{ type: 'focusPress', deck: 'a', at, item: 2 }, { type: 'focusPress', deck: 'a', at, item: 8 }]);
  assert.deepEqual(told(() => { feedMidiNote('Some Keyboard', 1, pad(0, 0), 1); feedMidiNote('Some Keyboard', 1, pad(0, 0), 0); }), [], 'a controller with no profile has no focus');
  reset();
});

test('a pad a binding holds is the binding\'s, and its row is left out of focus', () => {
  reset();
  const w = evalLines('steps("x . x .", { midi: { note: 81 } })\nsteps("x . . . x . . . x . . . x . . .")');
  bindWidget('a', w.inputs[0].at, { ...w.inputs[0].opts.hardware, device: MINI });
  const at = w.inputs[1].at;
  setFocus({ deck: 'a', at, kind: 'steps' });
  const got = told(() => {
    feedMidiNote(MINI, 1, 81, 1);
    feedMidiNote(MINI, 1, 81, 0);
    feedMidiNote(MINI, 1, pad(1, 1), 1); // the top row is taken: focus starts on the second
    feedMidiNote(MINI, 1, pad(1, 1), 0);
  });
  assert.deepEqual(got.filter((m) => m.type === 'focusPress'), [{ type: 'focusPress', deck: 'a', at, item: 1 }]);
  reset();
});

test('the arrows scroll a widget longer than the free rows; a press then means the cell shown', () => {
  reset();
  const cells = Array.from({ length: 80 }, (_, i) => (i % 4 ? '.' : 'x')).join(' '); // ten lines, eight rows
  const at = evalLines(`steps("${cells}")`).inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps' });
  feedMidiCC(MINI, 1, 91, 1); // up, at the top already
  assert.equal(focusScroll(), 0);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 0); // its release is not another
  assert.equal(focusScroll(), 1);
  for (let i = 0; i < 5; i++) feedMidiCC(MINI, 1, 92, 1);
  assert.equal(focusScroll(), 2, 'ten lines on eight rows scroll by two at most');
  const got = told(() => { feedMidiNote(MINI, 1, pad(0, 3), 1); feedMidiNote(MINI, 1, pad(0, 3), 0); });
  assert.deepEqual(got, [{ type: 'focusPress', deck: 'a', at, item: 19 }]);
  // the larger grid's arrows are its left column's
  setFocus({ deck: 'a', at: at + 1, kind: 'steps' });
  setFocus({ deck: 'a', at, kind: 'steps' });
  feedMidiCC(PRO, 1, 70, 1);
  assert.equal(focusScroll(), 1);
  feedMidiCC(PRO, 1, 80, 1);
  assert.equal(focusScroll(), 0);
  reset();
});

test('the right column lists the tracks, eight to a page; a press focuses that track\'s widget', () => {
  reset();
  const list = Array.from({ length: 10 }, (_, i) => ({ label: `t${i}`, color: '#ff0000', at: 100 + i, kind: 'steps' }));
  setFocusTracks('a', list.slice(0, 6));
  setFocusTracks('b', list.slice(6));
  const col = profileOf(MINI).buttons.tracks;
  let got = told(() => feedMidiCC(MINI, 1, col[7], 1));
  assert.deepEqual(got, [{ type: 'focused', deck: 'b', at: 107 }]);
  assert.equal(focusNow().at, 107);
  assert.equal(focusNow().label, 't7');
  feedMidiCC(MINI, 1, 94, 1); // the next page
  assert.equal(focusTrackPage(), 1);
  feedMidiCC(MINI, 1, 94, 1);
  assert.equal(focusTrackPage(), 1, 'two pages of ten');
  got = told(() => { feedMidiCC(MINI, 1, col[1], 1); feedMidiCC(MINI, 1, col[2], 1); });
  assert.deepEqual(got, [{ type: 'focused', deck: 'b', at: 109 }], 'the second page holds two; past them is nothing');
  feedMidiCC(MINI, 1, 93, 1);
  assert.equal(focusTrackPage(), 0);
  reset();
});

// -------------------------------------------------------------------------------------- lights

test('focus lights: its track color on, dim off, playhead white, the rest of the free pads dark', () => {
  reset();
  const at = evalLines('steps("x . . x . . . . x x")').inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps', color: '#ff0000', label: 'kick' });
  const red = hexToRgb127('#ff0000');
  const want = desiredLights({ focusDevices: [MINI], playhead: (key) => (key === `a:${at}` ? 3 : null) });
  const lit = (r, c) => want.get(`${MINI}|1|${pad(r, c)}`);
  assert.deepEqual(lit(0, 0), { vel: ON_COLOR, rgb: red });
  assert.deepEqual(lit(0, 1), { vel: 0, rgb: dim(red) });
  assert.deepEqual(lit(0, 3), { vel: PLAYHEAD_COLOR, rgb: [127, 127, 127] });
  assert.deepEqual(lit(1, 1), { vel: ON_COLOR, rgb: red });
  assert.deepEqual(lit(1, 2), { vel: 0, rgb: [0, 0, 0] }, 'past its ten steps');
  assert.deepEqual(lit(7, 7), { vel: 0, rgb: [0, 0, 0] });
  assert.equal(desiredLights({ focusDevices: [] }).size, 0, 'not in programmer mode: no focus lights');
  reset();
});

test('a matrix\'s rows take shades of the color', () => {
  reset();
  const at = evalLines('matrix({ a: "x .", b: "x ." })').inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'matrix', color: '#00ff00' });
  const want = desiredLights({ focusDevices: [MINI] });
  const tints = shades(hexToRgb127('#00ff00'), 2);
  assert.deepEqual(want.get(`${MINI}|1|${pad(0, 0)}`).rgb, tints[0]);
  assert.deepEqual(want.get(`${MINI}|1|${pad(1, 0)}`).rgb, tints[1]);
  assert.deepEqual(want.get(`${MINI}|1|${pad(1, 1)}`).rgb, dim(tints[1]));
  reset();
});

test('the track column dim in each track\'s color, the focused one full; arrows lit where they go', () => {
  reset();
  const cells = Array.from({ length: 80 }, () => 'x').join(' ');
  const at = evalLines(`steps("${cells}")`).inputs[0].at;
  setFocusTracks('a', [{ label: 'kick', color: '#ff0000', at, kind: 'steps' }, { label: 'bass', color: '#0000ff', at: at + 50, kind: 'acid' }]);
  setFocus({ deck: 'a', at, kind: 'steps', color: '#ff0000', label: 'kick' });
  const b = profileOf(MINI).buttons;
  const want = desiredLights({ focusDevices: [MINI] });
  const get = (cc) => want.get(`${MINI}|1|${cc}`);
  assert.deepEqual(get(b.tracks[0]), { vel: ON_COLOR, rgb: hexToRgb127('#ff0000') });
  assert.deepEqual(get(b.tracks[1]), { vel: 0, rgb: dim(hexToRgb127('#0000ff'), 0.25) });
  assert.deepEqual(get(b.tracks[2]), { vel: 0, rgb: [0, 0, 0] });
  assert.equal(get(b.up).vel, 0, 'at the top');
  assert.ok(get(b.down).vel > 0, 'more below');
  assert.equal(get(b.back).vel, 0);
  assert.equal(get(b.on).vel, 0, 'one page');
  reset();
});

test('focus lights go out as one LED message per surface on the smaller grid', () => {
  reset();
  const at = evalLines('steps("x . x .")').inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps', color: '#ff0000' });
  const sysex = [];
  const l = core.createWidgetLights(() => {}, {
    setTimer: null, now: () => 0, latency: () => 0, pos: () => null, nowMs: () => 0,
    sendSysex: (device, bytes) => sysex.push([device, bytes]),
    focusDevices: () => [MINI],
  });
  l.tick();
  assert.ok(sysex.length >= 1);
  for (const [device, bytes] of sysex) {
    assert.equal(device, MINI);
    assert.deepEqual(bytes.slice(0, 7), [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0d, 0x03]);
  }
  const specs = sysex.flatMap(([, bytes]) => bytes.slice(7, -1));
  const firstPad = specs.findIndex((x, i) => i % 5 === 1 && x === pad(0, 0));
  assert.deepEqual(specs.slice(firstPad - 1, firstPad + 4), [0x03, pad(0, 0), ...hexToRgb127('#ff0000')]);
  l.stop();
  reset();
});

// ------------------------------------------------------------------------------------- profile

test('the smaller grid: its MIDI interface by name, the second one on Windows', () => {
  assert.equal(profileOf('LPMiniMK3 MIDI')?.id, 'LPMiniMK3');
  assert.equal(profileOf('LPMiniMK3 DAW'), null);
  assert.equal(profileOf('MIDIOUT2 (LPMiniMK3 MIDI)'), null, 'numbered names are another system\'s');
  try {
    setControllerPlatform('win32');
    assert.equal(profileOf('MIDIOUT2 (LPMiniMK3 MIDI)')?.id, 'LPMiniMK3');
    assert.equal(profileOf('MIDIIN2 (LPMiniMK3 MIDI)')?.id, 'LPMiniMK3');
    assert.equal(profileOf('LPMiniMK3 MIDI'), null, 'the first interface there is the DAW one');
    assert.equal(profileOf('LPProMK3 MIDI')?.id, 'LPProMK3', 'the larger grid\'s MIDI interface is its first everywhere');
  } finally {
    setControllerPlatform('darwin');
  }
});

test('the smaller grid: its mode switch, its LED message and its buttons', () => {
  const p = profileOf(MINI);
  assert.deepEqual([...p.on], [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0d, 0x0e, 0x01, 0xf7]);
  assert.deepEqual([...p.off], [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0d, 0x0e, 0x00, 0xf7]);
  assert.equal(p.lights, 'rgb');
  assert.deepEqual(p.rgbMessages([[11, 1, 2, 3], [98, 127, 0, 64]]), [[0xf0, 0x00, 0x20, 0x29, 0x02, 0x0d, 0x03, 0x03, 11, 1, 2, 3, 0x03, 98, 127, 0, 64, 0xf7]]);
  const many = Array.from({ length: 90 }, (_, i) => [i, 0, 0, 0]);
  assert.deepEqual(p.rgbMessages(many).map((m) => (m.length - 8) / 5), [81, 9], 'up to 81 specs a message');
  assert.deepEqual(profileOf(PRO).rgbMessages(Array.from({ length: 110 }, (_, i) => [i, 0, 0, 0])).map((m) => (m.length - 8) / 5), [106, 4]);
  assert.equal(profileOf(PRO).rgbMessages([[11, 0, 0, 0]])[0][5], 0x0e);
  assert.equal(p.grid.note(0, 0), 81);
  assert.equal(p.grid.note(7, 7), 18);
  assert.deepEqual(p.buttons, { tracks: [89, 79, 69, 59, 49, 39, 29, 19], up: 91, down: 92, back: 93, on: 94 });
});

// ---------------------------------------------------------------------------------------- acid()

const { acidPads, acidPool, ACID_PAD_ROWS, focusSelected, focusStepScroll, setFocusKnobs, selectedColor, parseAcidRow, rowCellSpans } = core;
const ALL = [0, 1, 2, 3, 4, 5, 6, 7];
const rowsOf = (a) => [...new Set(a.cells.map((c) => `${c.padRow}:${c.role}`))];

test('acid() takes eight rows from the top: steps, steps, values, flags, density twice, gravity, notes', () => {
  const steps = parseAcidRow('0.5! . 0.25~ 0 0.5 . . 0.75 0 . 0.25 . 0.5 . . 0');
  const a = acidPads(steps, ALL);
  assert.deepEqual(rowsOf(a), ACID_PAD_ROWS.map((r, i) => `${i}:${r}`));
  assert.deepEqual(a.cells.filter((c) => c.role === 'steps').map((c) => c.index), [...Array(16).keys()]);
  assert.deepEqual(a.pool, [0, 0.25, 0.5, 0.75]);
  assert.equal(a.cells.filter((c) => c.role === 'values').length, 4, 'one pad a value, the rest dark');
  assert.deepEqual(a.cells.filter((c) => c.role === 'density').map((c) => c.index), [...Array(16).keys()]);
  assert.equal(a.canUp || a.canDown, false);
  // shorter: the second row partly dark
  assert.equal(acidPads(parseAcidRow('0 . 0 . 0 . 0 . 0 . 0 .'), ALL).cells.filter((c) => c.padRow === 1).length, 4);
});

test('acid() pool: the values a line uses, 0 among them, low to high, eight at most', () => {
  assert.deepEqual(acidPool(parseAcidRow('0.5 . 0.25\' 0.5!')), [0, 0.25, 0.5]);
  assert.equal(acidPool(parseAcidRow('0.1 0.2 0.3 0.4 0.5 0.6 0.7 0.8 0.9')).length, 8);
});

test('acid(): all eight rows free, the arrows page a long line by eight; fewer, they scroll the layout', () => {
  const steps32 = parseAcidRow(Array.from({ length: 32 }, () => '0').join(' '));
  const a = acidPads(steps32, ALL, { stepScroll: 1 });
  assert.deepEqual(a.cells.filter((c) => c.role === 'steps').map((c) => c.index), [...Array(16).keys()].map((i) => i + 8));
  assert.equal(a.stepMax, 2);
  assert.equal(acidPads(steps32, ALL, { stepScroll: 9 }).stepScroll, 2);
  const five = [0, 1, 2, 4, 6];
  const top = acidPads(steps32, five, { stepScroll: 1 });
  assert.equal(top.stepScroll, 0, 'no paging while the layout itself scrolls');
  assert.deepEqual(rowsOf(top), ['0:steps', '1:steps', '2:values', '4:flags', '6:density']);
  const end = acidPads(steps32, five, { scroll: 7 });
  assert.equal(end.scroll, 3);
  assert.deepEqual(rowsOf(end), ['0:flags', '1:density', '2:density', '4:gravity', '6:notes']);
  assert.equal(end.canUp, true);
  assert.equal(end.canDown, false);
});

// An acid() in focus on the smaller grid: its key, the edits the editors are told, and a tap.
function acidRig(row = '0.5! . 0.25~ 0 0.5 . . 0.75 0 . 0.25 . 0.5 . . 0') {
  reset();
  const at = evalLines(`acid("${row}")`).inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'acid', color: '#ff0000', label: 'bass' });
  const edits = (fn) => told2(fn).filter((m) => m.type === 'acidEdit').map((m) => m.op);
  const tapPad = (r, c) => { feedMidiNote(MINI, 1, pad(r, c), 1); feedMidiNote(MINI, 1, pad(r, c), 0); };
  return { at, edits, tapPad };
}
function told2(fn) {
  const got = [];
  const off = onWidgetMidi((m) => got.push(m));
  try { fn(); } finally { off(); }
  return got;
}

test('acid(): a tapped step is selected; one pressed while another is held sets the loop', () => {
  const { edits, tapPad } = acidRig();
  assert.equal(focusSelected(), null);
  assert.deepEqual(edits(() => tapPad(0, 2)), [], 'selecting edits nothing');
  assert.equal(focusSelected(), 2);
  tapPad(1, 3);
  assert.equal(focusSelected(), 11);
  const loop = edits(() => {
    feedMidiNote(MINI, 1, pad(1, 4), 1); // held: step 12
    feedMidiNote(MINI, 1, pad(0, 1), 1); // tapped: step 1
    feedMidiNote(MINI, 1, pad(0, 1), 0);
    feedMidiNote(MINI, 1, pad(1, 4), 0);
  });
  assert.deepEqual(loop, [{ loop: [1, 13] }]);
  assert.equal(focusSelected(), 12, 'the held one is selected');
  reset();
});

test('acid(): values, flags and new edit the selected step; nothing selected, only new does', () => {
  const { edits, tapPad } = acidRig();
  assert.deepEqual(edits(() => { tapPad(2, 1); tapPad(3, 1); }), [], 'no step selected');
  assert.deepEqual(edits(() => tapPad(3, 7)), [{ new: true }]);
  tapPad(0, 0); // 0.5! selected
  assert.deepEqual(edits(() => tapPad(2, 1)), [{ step: 0, change: { value: 0.25 } }]);
  assert.deepEqual(edits(() => tapPad(3, 0)), [{ step: 0, rest: true }]);
  assert.deepEqual(edits(() => tapPad(3, 1)), [{ step: 0, change: { accent: false } }]);
  assert.deepEqual(edits(() => tapPad(3, 2)), [{ step: 0, change: { long: true } }]);
  assert.deepEqual(edits(() => tapPad(3, 3)), [{ step: 0, change: { octave: -1 } }]);
  assert.deepEqual(edits(() => tapPad(3, 4)), [{ step: 0, change: { octave: 1 } }]);
  assert.deepEqual(edits(() => { tapPad(3, 5); tapPad(3, 6); }), [], 'two dark pads');
  tapPad(0, 1); // a rest
  assert.deepEqual(edits(() => tapPad(2, 2)), [{ step: 1, change: { value: 0.5 } }], 'a value turns it on');
  reset();
});

test('acid(): density in sixteen levels over two rows, gravity in eight, notes one to eight', () => {
  const { edits, tapPad } = acidRig();
  assert.deepEqual(edits(() => tapPad(4, 0)), [{ knob: 'density', value: 1 / 16 }]);
  assert.deepEqual(edits(() => tapPad(5, 3)), [{ knob: 'density', value: 12 / 16 }]);
  assert.deepEqual(edits(() => tapPad(6, 0)), [{ knob: 'gravity', value: 1 / 8 }]);
  assert.deepEqual(edits(() => tapPad(6, 7)), [{ knob: 'gravity', value: 1 }]);
  assert.deepEqual(edits(() => tapPad(7, 4)), [{ knob: 'notes', value: 5 }]);
  reset();
});

test('acid(): the arrows page its steps with every row free', () => {
  const { tapPad } = acidRig(Array.from({ length: 32 }, () => '0').join(' '));
  feedMidiCC(MINI, 1, 92, 1);
  assert.equal(focusStepScroll(), 1);
  tapPad(0, 0);
  assert.equal(focusSelected(), 8);
  for (let i = 0; i < 4; i++) feedMidiCC(MINI, 1, 92, 1);
  assert.equal(focusStepScroll(), 2);
  assert.equal(focusScroll(), 0);
  reset();
});

test('acid() lights: accent full, plain lower, long whiter, rest dim, the selected step its own color, the playhead white', () => {
  const { at, tapPad } = acidRig();
  const red = hexToRgb127('#ff0000');
  let want = desiredLights({ focusDevices: [MINI], playhead: (key) => (key === `a:${at}` ? 3 : null) });
  const lit = (r, c) => want.get(`${MINI}|1|${pad(r, c)}`);
  assert.deepEqual(lit(0, 0).rgb, red, 'accent');
  assert.deepEqual(lit(0, 4).rgb, [57, 0, 0], 'plain: lower');
  assert.deepEqual(lit(0, 2).rgb, [78, 38, 38], 'plain and long: a little whiter');
  assert.deepEqual(lit(0, 1), { vel: 0, rgb: dim(red) }, 'rest');
  assert.deepEqual(lit(0, 3), { vel: PLAYHEAD_COLOR, rgb: [127, 127, 127] });
  assert.equal(lit(3, 0).vel + lit(3, 1).vel, 0, 'no step selected: flags dark');
  assert.deepEqual(lit(3, 0).rgb, [0, 0, 0]);
  assert.deepEqual(lit(2, 0), { vel: 0, rgb: dim(red, 0.25) }, 'values dim');
  tapPad(0, 2); // 0.25~
  want = desiredLights({ focusDevices: [MINI] });
  assert.deepEqual(lit(0, 2).rgb, selectedColor(red));
  assert.notDeepEqual(selectedColor(red), red);
  assert.deepEqual(lit(2, 1), { vel: ON_COLOR, rgb: red }, 'its value bright');
  assert.equal(lit(2, 2).vel, 0);
  assert.deepEqual([0, 1, 2, 3, 4].map((c) => lit(3, c).vel > 0), [false, false, true, false, false], 'long gate lit');
  assert.ok(lit(3, 7).vel > 0, 'new');
  reset();
});

test('acid() lights: the knobs lit up to their values, as the widget has them', () => {
  const { at } = acidRig();
  setFocusKnobs('a', at, { density: 0.5, gravity: 0.25, notes: 3 });
  const want = desiredLights({ focusDevices: [MINI] });
  const on = (r) => ALL.map((c) => want.get(`${MINI}|1|${pad(r, c)}`).vel > 0);
  assert.deepEqual([...on(4), ...on(5)], Array.from({ length: 16 }, (_, k) => k <= 7));
  assert.deepEqual(on(6), [true, true, false, false, false, false, false, false]);
  assert.deepEqual(on(7), [true, true, true, false, false, false, false, false]);
  reset();
});

test('acid(): its steps are its tokens for the playhead, loop marks none of them', () => {
  reset();
  const code = 'acid("0 | 0.5! . | 0.25")';
  const at = evalLines(code).inputs[0].at;
  const spans = rowCellSpans('a', at);
  assert.deepEqual(spans.map((s) => s[2]), [0, 1, 2, 3]);
  assert.ok(spans.every(([from, to]) => to > from));
  reset();
});

test('acid(): the values row is the pool its seed gives, a value no step uses there and tappable', () => {
  const { acidPoolFor, throwAcidRow } = core;
  // a seed whose pool has a value its thrown line does not use
  let seed = 1;
  let row;
  let pool;
  for (;; seed++) {
    pool = acidPoolFor(seed, 4);
    row = throwAcidRow(16, { notes: 4 }, seed);
    const used = new Set(parseAcidRow(row).filter((st) => st.kind === 'on').map((st) => st.value));
    if (pool.some((v) => !used.has(v)) && parseAcidRow(row).some((st) => st.kind === 'on')) break;
  }
  const { at, edits, tapPad } = acidRig(row);
  setFocusKnobs('a', at, { density: 0.75, gravity: 0.5, notes: 4 }, pool);
  const sorted = [...new Set(pool)].sort((a, b) => a - b);
  const steps = parseAcidRow(row);
  const unused = sorted.find((v) => !steps.some((st) => st.kind === 'on' && st.value === v));
  const want = desiredLights({ focusDevices: [MINI] });
  assert.equal(ALL.filter((c) => want.get(`${MINI}|1|${pad(2, c)}`).rgb.some((x) => x > 0)).length, sorted.length, 'every pool value a pad');
  tapPad(0, 0);
  assert.deepEqual(edits(() => tapPad(2, sorted.indexOf(unused))), [{ step: 0, change: { value: unused } }]);
  // no seed: the values the text uses, 0 among them
  setFocusKnobs('a', at, { density: 0.75, gravity: 0.5, notes: 4 }, null);
  const used = [...new Set([0, ...steps.filter((st) => st.kind === 'on').map((st) => st.value)])].sort((a, b) => a - b);
  assert.deepEqual(edits(() => tapPad(2, used.length - 1)), [{ step: 0, change: { value: used.at(-1) } }]);
  assert.deepEqual(acidPool(steps, null), used);
  reset();
});

// ---------------------------------------------------------------------------------------- seq()
const { seqPads, setFocusSeqSpan, focusSeqHeight, seqHeightOfNote, seqNoteOfHeight, parseSeqRow, FOCUS_KINDS } = core;
const seqSteps = (n, on = []) => parseSeqRow(Array.from({ length: n }, (_, i) => (on.includes(i) ? '0.5' : '.')).join(' '));

// A seq() in focus on the smaller grid (all eight pad rows free): its edits, taps and holds.
function seqRig(row, span = 14) {
  reset();
  const at = evalLines(`seq("${row}")`).inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'seq', color: '#ff0000', label: 'lead' });
  setFocusSeqSpan('a', at, span);
  const edits = (fn) => told2(fn).filter((m) => m.type === 'seqEdit').map((m) => m.op);
  const down = (r, c) => feedMidiNote(MINI, 1, pad(r, c), 1);
  const up = (r, c) => feedMidiNote(MINI, 1, pad(r, c), 0);
  const tap = (r, c) => { down(r, c); up(r, c); };
  return { at, edits, down, up, tap };
}

test('seq() takes two rows of steps, eight a row, then a piano roll of eight steps, the highest note on top', () => {
  assert.ok(FOCUS_KINDS.includes('seq'));
  const a = seqPads(seqSteps(16), ALL, { span: 14 });
  assert.deepEqual(rowsOf(a), ['0:step', '1:step', '2:note', '3:note', '4:note', '5:note', '6:note', '7:note']);
  assert.deepEqual(a.cells.filter((c) => c.role === 'step').map((c) => c.index), [...Array(16).keys()]);
  const roll = a.cells.filter((c) => c.role === 'note');
  assert.deepEqual(roll.filter((c) => c.col === 3).map((c) => [c.padRow, c.index, c.note]), [[2, 3, 14], [3, 3, 13], [4, 3, 12], [5, 3, 11], [6, 3, 10], [7, 3, 9]]);
  assert.deepEqual([...new Set(roll.map((c) => c.index))], [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(a.canUp, false);
  assert.equal(a.canDown, true, 'fifteen notes, six rows');
  // a short row is as long as it is
  assert.equal(seqPads(seqSteps(5), ALL).cells.filter((c) => c.role === 'step').length, 5);
  assert.equal(seqPads(seqSteps(5), ALL).cells.filter((c) => c.padRow === 2).length, 5);
});

test('seq(): a height and its pad row agree with the line, for every span a slider reaches', () => {
  for (let span = 0; span <= 100; span++) {
    for (let k = 0; k <= span; k++) assert.equal(seqNoteOfHeight(seqHeightOfNote(k, span), span), k, `span ${span} note ${k}`);
  }
  assert.equal(seqHeightOfNote(7, 14), 0.5);
  assert.equal(seqHeightOfNote(1, 3), 0.33);
  assert.equal(seqNoteOfHeight(0.33, 3), 1, 'the 0.33 the row holds plays the first note');
  assert.equal(seqHeightOfNote(0, 0), 0, 'no span: one note');
  // the same rounding the line plays by: signal.mjs's seqLine
  const { degreeToMidi, seqReach } = core;
  const reach = seqReach('c major', { root: 60, span: 9 });
  for (let k = 0; k <= 9; k++) assert.equal(degreeToMidi(reach.degree + seqNoteOfHeight(seqHeightOfNote(k, 9), 9), 'c major'), degreeToMidi(reach.degree + k, 'c major'));
});

test('seq(): a step pad turns it on at the last height set from the pads, else the nearest hit before it, the first, 0', () => {
  const { edits, tap } = seqRig('. 0.2 . . 0.8 . . . . . . . . . . .');
  assert.deepEqual(edits(() => tap(0, 2)), [{ step: 2, change: { value: 0.2, length: 1, repeat: false } }], 'nearest before');
  assert.deepEqual(edits(() => tap(0, 6)), [{ step: 6, change: { value: 0.8, length: 1, repeat: false } }]);
  assert.deepEqual(edits(() => tap(0, 0)), [{ step: 0, change: { value: 0.2, length: 1, repeat: false } }], 'none before: the first hit');
  assert.deepEqual(edits(() => tap(0, 1)), [{ step: 1, change: '.' }], 'a lit one goes off');
  assert.equal(focusSeqHeight(), null);
  // a height set from the roll is the one a step takes after it
  assert.deepEqual(edits(() => tap(2 + 3, 5)), [{ step: 5, change: { value: seqHeightOfNote(14 - 3, 14), length: 1, repeat: false } }]);
  assert.equal(focusSeqHeight(), seqHeightOfNote(11, 14));
  assert.deepEqual(edits(() => tap(1, 7)), [{ step: 15, change: { value: seqHeightOfNote(11, 14), length: 1, repeat: false } }]);
  const none = seqRig('. . . . . . . . . . . . . . . .');
  assert.equal(focusSeqHeight(), null, 'another line starts with none');
  assert.deepEqual(none.edits(() => none.tap(0, 3)), [{ step: 3, change: { value: 0, length: 1, repeat: false } }], 'nothing on: 0');
  reset();
});

test('seq(): a dark roll pad plays its step that note, keeping its length; the lit pad takes it off', () => {
  const { edits, down, up, tap } = seqRig('. 0.5:3 . . . . . . . . . . . . . .');
  // row 2 of the pads is note 14 (height 1), row 3 note 13
  assert.deepEqual(edits(() => tap(2, 0)), [{ step: 0, change: { value: 1, length: 1, repeat: false } }], 'off: on, one step');
  assert.deepEqual(edits(() => tap(3, 1)), [{ step: 1, change: { value: seqHeightOfNote(13, 14) } }], 'on: the note changes, the hold stays');
  // 0.5 is note 7: pad row 2 + (14 - 7) = 9 is beyond the rows; scroll to it
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  const lit = 2 + (14 - 7 - 7); // note 7 after seven rows of scroll: the first note row
  assert.deepEqual(edits(() => { down(lit, 1); }), [], 'the lit pad acts when let go');
  assert.deepEqual(edits(() => { up(lit, 1); }), [{ step: 1, change: '.' }]);
  reset();
});

test('seq(): holding a pad and pressing a later one in its row holds the note over the steps', () => {
  const { edits, down, up } = seqRig('. . . . . . . . . . . . . . . .');
  const h = seqHeightOfNote(11, 14);
  const run = edits(() => { down(5, 1); down(5, 4); up(5, 4); up(5, 1); });
  assert.deepEqual(run, [
    { step: 1, change: { value: h, length: 1, repeat: false } },
    { step: 1, change: { value: h, length: 4, repeat: false } },
  ], 'on at once, then held from the first to the second');
  // a pad of another row, or an earlier one, is just a press
  const other = edits(() => { down(5, 4); down(4, 6); down(5, 2); up(5, 2); up(4, 6); up(5, 4); });
  assert.deepEqual(other.map((o) => o.step), [4, 6, 2]);
  assert.ok(other.every((o) => o.change.length === 1));
  reset();
});

test('seq(): holding a lit pad and pressing a later one keeps it on and holds it', () => {
  const { edits, down, up } = seqRig('. 1 . . . . . . . . . . . . . .');
  const run = edits(() => { down(2, 1); down(2, 3); up(2, 3); up(2, 1); });
  assert.equal(run.length, 1, 'the hold alone: it was lit, so no change of note and no off');
  assert.ok(run.some((o) => o.step === 1 && o.change.length === 3), 'held from step 1 over three steps');
  assert.ok(!run.some((o) => o.change === '.'), 'not taken off');
  reset();
});

test('seq(): left and right move the roll eight steps, the steps above show the sixteen it is in', () => {
  const row = Array.from({ length: 24 }, () => '0.5').join(' ');
  const { edits, tap } = seqRig(row);
  const view = () => focusView(MINI_PROFILE).seq;
  assert.equal(view().pages, 3);
  assert.equal(view().page, 0);
  feedMidiCC(MINI, 1, 94, 1);
  assert.equal(focusStepScroll(), 1);
  assert.deepEqual(view().cells.filter((c) => c.role === 'step').map((c) => c.index), [...Array(16).keys()], 'still the first sixteen');
  assert.deepEqual([...new Set(view().cells.filter((c) => c.role === 'note').map((c) => c.index))], [8, 9, 10, 11, 12, 13, 14, 15]);
  feedMidiCC(MINI, 1, 94, 1);
  assert.equal(focusStepScroll(), 2);
  assert.deepEqual(view().cells.filter((c) => c.role === 'step').map((c) => c.index), [...Array(8).keys()].map((i) => i + 16), 'the last eight');
  feedMidiCC(MINI, 1, 94, 1);
  assert.equal(focusStepScroll(), 2, 'kept in range');
  assert.deepEqual(edits(() => tap(0, 3)), [{ step: 19, change: '.' }]);
  feedMidiCC(MINI, 1, 93, 1);
  assert.equal(focusStepScroll(), 1);
  reset();
});

test('seq(): a row of eight steps or fewer leaves left and right to the track list', () => {
  reset();
  setFocusTracks('a', Array.from({ length: 10 }, (_, i) => ({ label: `t${i}`, at: i, kind: 'steps', color: null })));
  const at = evalLines('seq("0.5 . 0.5 . 0.5 . 0.5 .")').inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'seq', color: null, label: 't0' });
  feedMidiCC(MINI, 1, 94, 1);
  assert.equal(core.focusStepScroll(), 0);
  assert.equal(core.focusTrackPage(), 1, 'the second page of tracks');
  reset();
});

test('seq(): the up and down arrows scroll the notes under the steps; with two rows or fewer, the whole layout', () => {
  const rows = (a) => [...new Set(a.cells.map((c) => c.padRow))];
  const five = [0, 1, 2, 3, 4];
  const top = seqPads(seqSteps(16), five, { span: 14 });
  assert.deepEqual(top.cells.filter((c) => c.role === 'note' && c.col === 0).map((c) => c.note), [14, 13, 12]);
  const end = seqPads(seqSteps(16), five, { span: 14, scroll: 99 });
  assert.equal(end.scroll, 12);
  assert.deepEqual(end.cells.filter((c) => c.role === 'step' && c.col === 0).map((c) => c.index), [0, 8], 'the steps stay');
  assert.deepEqual(end.cells.filter((c) => c.role === 'note' && c.col === 0).map((c) => c.note), [2, 1, 0], 'the lowest at the bottom');
  assert.equal(end.canDown, false);
  assert.equal(seqPads(seqSteps(16), ALL, { span: 5 }).vMax, 0, 'six notes fit six rows');
  // two free rows: the layout is the steps then the notes, and they scroll as one
  const two = seqPads(seqSteps(16), [3, 5], { span: 2 });
  assert.deepEqual(two.cells.map((c) => `${c.padRow}:${c.role}`).filter((x, i, a) => a.indexOf(x) === i), ['3:step', '5:step']);
  const next = seqPads(seqSteps(16), [3, 5], { span: 2, scroll: 2 });
  assert.deepEqual(rowsOf(next), ['3:note', '5:note']);
  assert.deepEqual(next.cells.filter((c) => c.col === 0).map((c) => c.note), [2, 1]);
  assert.equal(next.vMax, 3);
  // one free row
  assert.deepEqual(rows(seqPads(seqSteps(16), [6], { span: 2 })), [6]);
  // the arrows, through the controller: a press is the cell shown
  const { edits, tap } = seqRig('. . . . . . . . . . . . . . . .');
  feedMidiCC(MINI, 1, 92, 1);
  assert.deepEqual(edits(() => tap(2, 0)), [{ step: 0, change: { value: seqHeightOfNote(13, 14), length: 1, repeat: false } }]);
  feedMidiCC(MINI, 1, 91, 1);
  assert.deepEqual(edits(() => tap(2, 0)), [{ step: 0, change: { value: 1, length: 1, repeat: false } }]);
  reset();
});

test('seq() lights: steps in the track color or dim, the playhead white, the roll lit at each step\'s note', () => {
  const { at } = seqRig('0.5 . 1 . . . . . . . . . . . . .');
  const red = hexToRgb127('#ff0000');
  const want = (playing = null) => desiredLights({ focusDevices: [MINI], playhead: (key) => (key === `a:${at}` ? playing : null) });
  let w = want();
  const lit = (r, c) => w.get(`${MINI}|1|${pad(r, c)}`);
  assert.deepEqual(lit(0, 0), { vel: ON_COLOR, rgb: red });
  assert.deepEqual(lit(0, 1).vel, 0, 'off is dark');
  assert.deepEqual(lit(0, 1).rgb, dim(red, 0.25));
  assert.deepEqual(lit(1, 0).rgb, dim(red, 0.1), 'the sixteen not in the roll are dimmer');
  assert.deepEqual(lit(2, 2), { vel: ON_COLOR, rgb: red }, 'height 1 is the top note');
  assert.deepEqual(lit(2, 0), { vel: 0, rgb: dim(red) });
  assert.deepEqual(lit(2 + 7, 0), undefined, 'there are only six roll rows');
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  feedMidiCC(MINI, 1, 92, 1);
  w = want();
  assert.deepEqual(lit(2, 0), { vel: ON_COLOR, rgb: red }, '0.5 is note 7, the top row after seven rows of scroll');
  w = want(0);
  assert.deepEqual(lit(0, 0), { vel: PLAYHEAD_COLOR, rgb: [127, 127, 127] });
  assert.deepEqual(lit(2, 0), { vel: PLAYHEAD_COLOR, rgb: [127, 127, 127] }, 'the playing step at its note');
  assert.deepEqual(lit(3, 0), { vel: PLAYHEAD_COLOR, rgb: dim([127, 127, 127], 0.25) }, 'the rest of its column dim white');
  // the arrows: scrolled seven of nine, both lit
  const arrows = (num) => w.get(`${MINI}|1|${num}`);
  assert.deepEqual(arrows(91).vel, 2, 'up lit');
  assert.deepEqual(arrows(92).vel, 2, 'down lit: two more rows of notes');
  assert.deepEqual(arrows(94).vel, 2, 'right lit: the roll can move on');
  assert.deepEqual(arrows(93).vel, 0, 'left dark');
  reset();
});

test('seq(): programmer mode is wanted while the code has one', () => {
  reset();
  assert.equal(programmerModeWanted(), false);
  evalLines('seq(8)');
  assert.equal(programmerModeWanted(), true);
  reset();
});

// Last in the file: it takes the row probe's one hook from the lights.
test('acid(): the step heard is reported for its playhead as its track plays it', async () => {
  reset();
  const { setProbedRows, onRowStep } = await import('./src/row-probe.mjs');
  const out = injectLocations('n(acid("0 | 0.5! . 0.25 | 0"))', 0);
  const names = Object.keys(core);
  beginWidgets('a');
  const sig = new Function(...names, `return ${out}`)(...names.map((n) => core[n]));
  const at = takeWidgets().inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'acid' });
  const engine = { getTime: () => 10, createTrack() {}, loadInstrument() {}, loadEffect() {}, unloadEffect() {}, setParam() {}, noteOn() {}, noteOff() {}, playSample: () => ({}) };
  const transport = new core.Transport(engine.getTime, { cps: 1, paused: true });
  transport.startAt(0, 0);
  sig.channel ??= {};
  const sch = new core.Scheduler(engine, { transport, trackId: 't', deck: 'a' });
  sch.setPattern(sig);
  const got = [];
  const off = onRowStep((key, item, t0) => { if (key === `a:${at}`) got.push(item); });
  sch._probeRows(10, 11);
  transport.dispose();
  assert.ok(got.includes(1) && got.includes(3), `steps 1 and 3 in the loop heard: ${got}`);
  assert.ok(!got.includes(0) && !got.includes(4), 'outside the loop: never');
  reset();
});

test('seq({ pulses }) with no row: the step pads light the steps that play, turned by rotate, and a press edits the step drawn there', () => {
  reset();
  const at = evalLines('seq({ pulses: 4, rotate: 1 })').inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'seq', color: '#ff0000', label: 'lead' });
  const view = focusView(MINI_PROFILE);
  // the euclid of 4 over 16 is 0 4 8 12; turned one step later
  assert.deepEqual(view.steps.map((s, i) => (s.kind === 'on' ? i : null)).filter((i) => i !== null), [1, 5, 9, 13]);
  const red = hexToRgb127('#ff0000');
  const want = desiredLights({ focusDevices: [MINI] });
  const lit = (r, c) => want.get(`${MINI}|1|${pad(r, c)}`);
  assert.deepEqual(lit(0, 1), { vel: ON_COLOR, rgb: red });
  assert.deepEqual(lit(0, 5), { vel: ON_COLOR, rgb: red });
  assert.deepEqual(lit(1, 1), { vel: ON_COLOR, rgb: red }, 'step 9, on the second row');
  assert.equal(lit(0, 0).vel, 0, 'the step the euclid turned away from is dark');
  // the playhead is told as a step of the row's text: step 0 of it sounds on the drawn step 1
  const playing = desiredLights({ focusDevices: [MINI], playhead: (key) => (key === `a:${at}` ? 0 : null) });
  assert.deepEqual(playing.get(`${MINI}|1|${pad(0, 1)}`), { vel: PLAYHEAD_COLOR, rgb: [127, 127, 127] });
  reset();
});

test('seq({ pulses: "<3 5>" }): the pads follow the pattern per cycle', () => {
  reset();
  const at = evalLines('seq({ pulses: "<3 5>" })').inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'seq', color: '#ff0000', label: 'lead' });
  const count = (cycle) => {
    const want = desiredLights({ focusDevices: [MINI], pos: () => cycle });
    return [0, 1].flatMap((r) => [0, 1, 2, 3, 4, 5, 6, 7].map((c) => want.get(`${MINI}|1|${pad(r, c)}`))).filter((l) => l.vel === ON_COLOR).length;
  };
  assert.deepEqual([0, 1, 2].map(count), [3, 5, 3]);
  desiredLights({ focusDevices: [], pos: () => null });
  reset();
});
