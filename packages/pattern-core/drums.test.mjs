// Drums: in performance mode a kit() or a matrix() in focus is a grid of drum pads on a grid controller -
// a block of pads a row, a hit played now through the track's chain, and Record writing hits into the
// rows (see src/grid-focus.mjs's drumPads and src/widget-lights.mjs's performancePress).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { playsPads, withPadsNow } from './src/pads.mjs';
import { rowStep } from './src/row-probe.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, feedMidiNote, feedMidiCC, onWidgetMidi, setFocus, setFocusTracks,
  setPerformance, setPerformanceRecording, performanceRecording, setPerformanceQuant, drumPads, drumBlockShape,
  performancePads, desiredLights, profileOf, controllerMap, createWidgetLights, setPressClock, Scheduler,
  hexToRgb127, shades, PLAYHEAD_COLOR,
} = core;

const MINI = 'LPMiniMK3 MIDI';
const PRO = 'LPProMK3 MIDI';
const GRID = profileOf(MINI).grid;
const pad = (row, col) => GRID.note(row, col);
const RED = '#ff0000';

function evalLines(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets(deck);
  let last;
  for (const l of out.split('\n').filter((x) => x.trim())) last = new Function(...names, `return ${l}`)(...names.map((n) => core[n]));
  return { ...takeWidgets(), sig: last };
}

function reset() {
  evalLines('', 'a');
  evalLines('', 'b');
  setFocus(null);
  setFocusTracks('a', []);
  setPerformance(false);
  setPerformanceRecording(false);
  setPerformanceQuant(16);
  setPressClock(null);
}

// A widget in focus, in performance mode.
function drums(code, kind) {
  reset();
  const w = evalLines(code);
  const at = w.inputs[0].at;
  setFocus({ deck: 'a', at, kind, color: RED, label: 'drums' });
  setPerformance(true);
  return { at, key: `a:${at}`, sig: w.sig };
}

function toldAll(fn) {
  const got = [];
  const off = onWidgetMidi((m) => got.push(m));
  try { fn(); } finally { off(); }
  return got;
}
const hit = (device, row, col, vel = 1) => toldAll(() => { feedMidiNote(device, 1, pad(row, col), vel); feedMidiNote(device, 1, pad(row, col), 0); });

// Each drum's pads as a rectangle: `{ index: [rows, cols, top, left] }`, and whether they are one.
function blocks(cells) {
  const by = new Map();
  for (const c of cells) {
    if (!by.has(c.index)) by.set(c.index, []);
    by.get(c.index).push(c);
  }
  const out = {};
  for (const [i, list] of by) {
    const rows = [...new Set(list.map((c) => c.padRow))];
    const cols = [...new Set(list.map((c) => c.col))];
    assert.equal(list.length, rows.length * cols.length, `drum ${i} is a block`);
    out[i] = [rows.length, cols.length, Math.min(...rows), Math.min(...cols)];
  }
  return out;
}

// ------------------------------------------------------------------------------------- the layout

test('the blocks: as large as the rows allow, the first drum at the bottom left', () => {
  const all = [0, 1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(blocks(drumPads(1, all)), { 0: [8, 8, 0, 0] });
  assert.deepEqual(blocks(drumPads(2, all)), { 0: [8, 4, 0, 0], 1: [8, 4, 0, 4] });
  assert.deepEqual(blocks(drumPads(4, all)), { 0: [4, 4, 4, 0], 1: [4, 4, 4, 4], 2: [4, 4, 0, 0], 3: [4, 4, 0, 4] }, 'four 4x4 blocks');
  assert.deepEqual(blocks(drumPads(3, all)), { 0: [4, 4, 4, 0], 1: [4, 4, 4, 4], 2: [4, 4, 0, 0] });
  const eight = blocks(drumPads(8, all));
  for (let i = 0; i < 8; i++) assert.deepEqual(eight[i].slice(0, 2), [2, 4], `eight 4x2 blocks: ${i}`);
  assert.deepEqual(eight[0].slice(2), [6, 0]);
  assert.deepEqual(eight[7].slice(2), [0, 4]);
  const sixteen = blocks(drumPads(16, all));
  for (let i = 0; i < 16; i++) assert.deepEqual(sixteen[i].slice(0, 2), [2, 2], `sixteen 2x2 blocks: ${i}`);
  assert.deepEqual(sixteen[0].slice(2), [6, 0]);
  assert.deepEqual(sixteen[15].slice(2), [0, 6]);
});

test('every count from 1 to 16 on the rows under the controls: each drum a block, none overlapping, none left out', () => {
  const rows = [1, 2, 3, 4, 5, 6, 7];
  for (let n = 1; n <= 16; n++) {
    const cells = drumPads(n, rows);
    const b = blocks(cells);
    assert.equal(Object.keys(b).length, n, `${n} drums, ${n} blocks`);
    const seen = new Set(cells.map((c) => `${c.padRow}:${c.col}`));
    assert.equal(seen.size, cells.length, `${n}: no pad twice`);
    assert.ok(cells.every((c) => rows.includes(c.padRow) && c.col >= 0 && c.col < 8), `${n}: inside the rows given`);
    const shape = drumBlockShape(n);
    const sizes = Object.values(b).map(([r, c]) => r * c);
    // the extra row goes to the lowest blocks: no block smaller than one above it
    for (let i = shape[0]; i < n; i++) assert.ok(sizes[i] <= sizes[i - shape[0]], `${n}: block ${i} is no larger than the one under it`);
  }
  assert.deepEqual(blocks(drumPads(4, rows)), { 0: [4, 4, 4, 0], 1: [4, 4, 4, 4], 2: [3, 4, 1, 0], 3: [3, 4, 1, 4] }, 'seven rows: the lower blocks take the extra one');
  assert.equal(drumPads(20, rows).length, 20, 'more than sixteen: a pad a drum');
  assert.equal(drumPads(8, [6, 7]).length, 8, 'too few rows for the blocks: a pad a drum');
  assert.deepEqual(drumPads(3, []), [], 'no rows: no drums');
});

test('performance mode on a kit: the controls row, then the drums; steps() keeps its tap pad', () => {
  const kit = performancePads('kit', [0, 1, 2, 3, 4, 5, 6, 7], { rows: 4 }).cells;
  assert.deepEqual(kit.filter((c) => c.padRow === 0).map((c) => c.role), ['randomize', 'reroll', 'record', 'quant', 'quant', 'quant', 'quant']);
  assert.deepEqual(blocks(kit.filter((c) => c.role === 'drum')), blocks(drumPads(4, [1, 2, 3, 4, 5, 6, 7])));
  const steps = performancePads('steps', [0, 1, 2], {}).cells;
  assert.deepEqual(steps.filter((c) => c.role === 'tap' || c.role === 'drum' || c.role === 'record').map((c) => c.role), ['tap']);
});

// ------------------------------------------------------------------------------------- a hit

test('a drum pad plays its drum now, at the pad\'s velocity, through the kit\'s own pads', () => {
  const { key } = drums('kit({ boom: "x . . .", rim: ". . x .", tick: "x x x x" })', 'kit');
  setPressClock({ now: () => 0, cycleAt: () => 0.3 });
  const got = [];
  const fake = { deck: 'a', playNow: (k, hits) => got.push({ k, hits: hits.map((h) => ({ pad: h.pad, vel: h.vel })) }) };
  playsPads(fake, true);
  try {
    // three drums on the Mini's seven free rows: two along the bottom, the third over the first
    const writes = hit(MINI, 7, 0, 0.5).concat(hit(MINI, 4, 7, 1), hit(MINI, 1, 2, 0.25)).filter((m) => m.type === 'focusPress');
    assert.deepEqual(got, [
      { k: `${key}|pads`, hits: [{ pad: 0, vel: 0.5 }] },
      { k: `${key}|pads`, hits: [{ pad: 1, vel: 1 }] },
      { k: `${key}|pads`, hits: [{ pad: 2, vel: 0.25 }] },
    ]);
    assert.deepEqual(writes, [], 'not recording: nothing written');
  } finally {
    playsPads(fake, false);
    reset();
  }
});

test('a hit through a running track: the kit strikes its sound, a matrix in s() plays its row\'s sample, at the hit\'s velocity', () => {
  for (const [code, kind, want] of [
    ['kit({ boom: ". . . .", rim: ". . . ." })', 'kit', (c) => c.m === 'noteOn' && c.a[1] === 48 && c.a[2] === 0.5],
    ['s(matrix({ bd: ". . . .", sd: ". . . ." }))', 'matrix', (c) => c.m === 'playSample' && c.a[1] === 'sd' && c.a[2].vel === 0.5],
    // a sample kit: a row per entry of an sp() pack
    ['sp(matrix({ "kit:0": ". . . .", "kit:1": ". . . ." }))', 'matrix', (c) => c.m === 'playSample' && c.a[1] === 'sp:kit' && c.a[2].index === 1 && c.a[2].vel === 0.5],
  ]) {
    const { at, sig } = drums(code, kind);
    const calls = [];
    let now = 0;
    const engine = new Proxy({ getTime: () => now }, { get: (t, p) => (p in t ? t[p] : (...a) => { calls.push({ m: p, a }); }) });
    const sched = new Scheduler(engine, { trackId: 't', cps: 1, deck: 'a' });
    sched.setPattern(sig);
    sched.start();
    now = 0.3;
    sched._tick();
    setPressClock({ now: () => now, cycleAt: () => sched.transport.cycleAt(now) });
    calls.length = 0;
    hit(MINI, 7, 4, 0.5); // the second drum
    sched.stop();
    assert.ok(calls.some(want), `${code}: ${JSON.stringify(calls.map((c) => c.m))}`);
    assert.ok(at >= 0);
  }
  reset();
});

test('a matrix keeps pads of its own: a read with a hit in it plays that row', () => {
  const { key, sig } = drums('s(matrix({ bd: "x . . .", sd: ". . . ." }))', 'matrix');
  const steps = withPadsNow({ key: `${key}|pads`, pos: 0.6, hits: [{ pad: 1, vel: 0.4 }] }, () => sig.stepsForCycle(0));
  const added = steps.filter((st) => Math.abs(st.start - 0.6) < 1e-9);
  assert.equal(added.length, 1);
  assert.equal(added[0].hitVel, 0.4);
  reset();
});

// ------------------------------------------------------------------------------------- recording

function recordRig(code, kind) {
  const r = drums(code, kind);
  let t = 0;
  const l = createWidgetLights(() => {}, { setTimer: null, now: () => t, latency: () => 0, pos: () => 0, nowMs: () => t * 1000, focusDevices: () => [MINI] });
  return { ...r, l, at: (x) => { t = x; } };
}
const writes = (device, row, col) => hit(device, row, col).filter((m) => m.type === 'focusPress').map((m) => [m.item, m.on]);

test('recording: a hit is written into its drum\'s row on the step the quantization rounds to, relative to the row heard', () => {
  const rg = recordRig('kit({ boom: "x . . . . . . . . . . . . . . .", rim: ". . . . . . . . . . . . . . . .", tick: ". . . . . . . . . . . . . . . ." })', 'kit');
  rowStep(rg.key, 5, 0, 0.25); // the boom row's sixth cell heard, a quarter of a second long
  rg.at(0.05);
  assert.deepEqual(writes(MINI, 7, 0), [], 'disarmed: nothing written');
  hit(MINI, 0, 2); // the record pad
  assert.equal(performanceRecording(), true);
  assert.deepEqual(writes(MINI, 7, 4), [[16 + 5, true]], 'the rim row, cell 5, 20% through it: 5');
  rg.at(0.2);
  assert.deepEqual(writes(MINI, 1, 0), [[32 + 6, true]], 'the tick row, 80% through cell 5: the next');
  setPerformanceQuant(4);
  assert.deepEqual(writes(MINI, 4, 0), [[4, true]], 'quarters: 5.8 of 16 is nearest 4 of 0 4 8 12');
  setPerformanceQuant(16);
  rg.at(0.01);
  rowStep(rg.key, 0, 0.0, 0.25);
  rg.at(0.02);
  assert.deepEqual(writes(MINI, 7, 0), [[0, true]], 'a hit on a step that is on already: written on, which keeps it on (an overdub)');
  hit(MINI, 0, 2);
  assert.equal(performanceRecording(), false);
  assert.deepEqual(writes(MINI, 7, 0), [], 'disarmed again: nothing written');
  rg.l.stop();
  reset();
});

test('recording a matrix: each drum to its own row; nothing written while the row is not playing', () => {
  const rg = recordRig('matrix({ k: "x . . .", s: ". . . ." })', 'matrix');
  setPerformanceRecording(true);
  assert.deepEqual(writes(MINI, 7, 0), [], 'nothing heard yet: no place to write at');
  rowStep(rg.key, 6, 0, 1); // the second row's third cell
  rg.at(0.1);
  assert.deepEqual([writes(MINI, 7, 0), writes(MINI, 7, 4)], [[[2, true]], [[6, true]]]);
  rg.l.stop();
  reset();
});

// ------------------------------------------------------------------------------------- record button and lights

test('Record: the Pro\'s button printed Record (CC 10), a pad on the Mini; lit red while armed, only for drums', () => {
  assert.equal(profileOf(PRO).buttons.record, 10);
  assert.equal(profileOf(MINI).buttons.record, undefined);
  drums('kit({ boom: "x . . .", rim: ". . x ." })', 'kit');
  const light = (device, num) => desiredLights({ focusDevices: [device] }).get(`${device}|1|${num}`);
  const dimRed = core.dim([127, 0, 0], 0.25);
  assert.deepEqual(light(PRO, 10).rgb, dimRed, 'disarmed: dim');
  assert.deepEqual(light(MINI, pad(0, 2)).rgb, dimRed);
  feedMidiCC(PRO, 1, 10, 1);
  feedMidiCC(PRO, 1, 10, 0);
  assert.equal(performanceRecording(), true, 'the Pro\'s button arms it');
  assert.deepEqual(light(PRO, 10).rgb, [127, 0, 0]);
  assert.ok(light(PRO, 10).vel > 0);
  assert.deepEqual(light(MINI, pad(0, 2)).rgb, [127, 0, 0]);
  assert.notEqual(light(PRO, pad(0, 2)).rgb.join(), '127,0,0', 'the Pro has no record pad');
  // a steps() in focus: no drums, the button dark and deaf
  const at = evalLines('steps("x . x .")').inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps', color: RED, label: 'lead' });
  assert.deepEqual(light(PRO, 10).rgb, [0, 0, 0]);
  feedMidiCC(PRO, 1, 10, 1);
  feedMidiCC(PRO, 1, 10, 0);
  assert.equal(performanceRecording(), true, 'not drums: the button does nothing');
  reset();
});

test('the drums\' lights: a block each in a shade of the track color, white while held', () => {
  drums('kit({ boom: "x . . .", rim: ". . x .", tick: "x x x x", clap: ". . . ." })', 'kit');
  const get = (r, c) => desiredLights({ focusDevices: [MINI] }).get(`${MINI}|1|${pad(r, c)}`);
  const tints = shades(hexToRgb127(RED), 4);
  assert.deepEqual([get(7, 0).rgb, get(4, 7).rgb, get(1, 0).rgb, get(3, 7).rgb], tints);
  feedMidiNote(MINI, 1, pad(6, 1), 1);
  assert.equal(get(7, 0).vel, PLAYHEAD_COLOR, 'the whole block white while a pad of it is down');
  assert.deepEqual(get(4, 3).rgb, [127, 127, 127]);
  feedMidiNote(MINI, 1, pad(6, 1), 0);
  assert.deepEqual(get(7, 0).rgb, tints[0]);
  reset();
});

test('the controller map: each drum\'s pads named for it, and Record', () => {
  drums('matrix({ bd: "x . . .", sd: ". . x .", hh: "x x x x" })', 'matrix');
  const map = (device) => {
    const m = controllerMap([device]).find((d) => d.device === device);
    const f = profileOf(device).frame;
    return { pad: (r, c) => m.cells.find((x) => x.x === f.pad(r, c)[0] && x.y === f.pad(r, c)[1]).label, cc: (n) => m.cells.find((x) => x.x === f.button(n)[0] && x.y === f.button(n)[1]).label };
  };
  const pro = map(PRO);
  assert.deepEqual([pro.pad(7, 0), pro.pad(4, 4), pro.pad(1, 3), pro.pad(1, 4)], ['bd', 'sd', 'hh', '']);
  assert.equal(pro.cc(10), 'record');
  const mini = map(MINI);
  assert.equal(mini.pad(0, 2), 'record');
  assert.equal(mini.pad(7, 7), 'sd');
  reset();
});
