// pads(): a grid of drum pads drawn in the code (see src/pads.mjs). A hit is an event carrying the
// pad's index - played now through every running scheduler on its deck, or on the next step of its
// { grid } - and a .record() keeps the hits as a row of the indices.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { learnHardware } from './src/widget-hardware.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, setWidgetValue, widgetValue, setMotionClock, withPressWindow,
  Scheduler, Transport, feedMidiNote, takeMotionTakes, captureMotion, setPatternWarn,
} = core;

function evalLines(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  const values = names.map((n) => core[n]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim());
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { sigs, widgets: takeWidgets() };
}

// The host's clock, by hand: one cycle a second.
let now = 0;
setMotionClock({ now: () => now, cycleAt: (_deck, sec) => sec });
const hit = (at, pad, t, vel = 1) => {
  now = t;
  return setWidgetValue('a', at, { pad, vel });
};
const scheduled = (from, to, fn) => withPressWindow({ deck: 'a', from, to, posAt: (c) => c }, fn);
const steps = (sig, cycle) => sig.stepsForCycle(cycle).map((s) => [s.start, s.cfg?.slice ?? s.cfg?.index ?? s.value, s.hitVel]);

test('pads(count) is drawn with its count; a wrong count is said and drawn as 16', () => {
  const warned = [];
  setPatternWarn((t) => warned.push(t));
  try {
    const { widgets } = evalLines('pads(8)\npads(2.5)\npads()');
    assert.deepEqual(widgets.inputs.map((w) => [w.kind, w.value]), [['pads', 8], ['pads', 16], ['pads', 16]]);
    assert.equal(warned.length, 1);
  } finally {
    setPatternWarn(null);
  }
});

test('with { grid }, a hit is the pad\'s index on the next step a scheduler sends, and nothing between', () => {
  const { sigs, widgets } = evalLines('s("kit").i(pads(8, { grid: 16 }))');
  const at = widgets.inputs[0].at;
  assert.deepEqual(steps(sigs[0], 10), [], 'no hits: silence');
  assert.equal(hit(at, 5, 10.1, 0.5), true);
  assert.equal(hit(at, 9, 10.1), false, 'there is no pad 9');
  scheduled(10.0, 10.05, () => steps(sigs[0], 10));
  assert.deepEqual(steps(sigs[0], 10), [[0.125, 5, 0.5]]);
  assert.equal(widgetValue('a', at), 5);
});

// An engine that keeps what it is sent.
function fakeEngine() {
  const sent = [];
  return {
    sent,
    getTime: () => now,
    createTrack() {}, loadInstrument() {}, loadEffect() {}, unloadEffect() {}, setParam() {},
    noteOn: (_t, nn, vel, at) => sent.push(['note', nn, vel, at]),
    noteOff: () => {},
    playSample: (_t, pack, cfg, at) => { sent.push(['sample', pack, cfg.slice ?? cfg.index, cfg.vel, at]); return {}; },
  };
}

function running(sig, engine, trackId) {
  const transport = new Transport(engine.getTime, { cps: 1, paused: true });
  transport.startAt(0, 0);
  sig.channel ??= {};
  const sch = new Scheduler(engine, { transport, trackId, deck: 'a' });
  sch.setPattern(sig);
  sch.start(now);
  return { sch, transport };
}

test('without { grid }, a hit plays now through the chain, and only on the tracks that read the pads', () => {
  const engine = fakeEngine();
  now = 20.3;
  const { sigs, widgets } = evalLines('s("brk").fit(2).slices(16).slice(pads(16)).vel(0.8)\ns("hh*8")');
  const at = widgets.inputs[0].at;
  const a = running(sigs[0], engine, 'a');
  const b = running(sigs[1], engine, 'b');
  try {
    hit(at, 3, 20.31, 0.5);
    assert.equal(engine.sent.length, 1, 'one event, from the track that reads the pads');
    const [kind, pack, slice, vel, onset] = engine.sent[0];
    assert.deepEqual([kind, pack, slice], ['sample', 'brk', 3]);
    assert.ok(Math.abs(vel - 0.4) < 1e-9, 'the chain\'s vel, scaled by the hit\'s');
    assert.ok(Math.abs(onset - 20.31) < 1e-6, 'now, not on a step');
    // ...and the scheduler's own window does not send it again
    a.sch._scheduleNoteEdges(20.31, 20.5, now);
    assert.equal(engine.sent.filter((x) => x[1] === 'brk').length, 1);
  } finally {
    for (const r of [a, b]) {
      r.sch.stop();
      r.transport.dispose();
    }
  }
});

test('a MIDI pad hits the pad its note is, from the first note up, at its velocity', () => {
  const engine = fakeEngine();
  now = 30.5;
  const { sigs } = evalLines('note(pads(8, { midi: { note: 36, channel: 10 } }).add(60))');
  const r = running(sigs[0], engine, 'p');
  try {
    feedMidiNote('Pad Box', 10, 38, 0.75);
    feedMidiNote('Pad Box', 10, 38, 0);
    feedMidiNote('Pad Box', 1, 38, 1); // another channel
    feedMidiNote('Pad Box', 10, 44, 1); // past the last pad
    assert.deepEqual(engine.sent.map((x) => [x[1], x[2]]), [[62, 0.75]]);
  } finally {
    r.sch.stop();
    r.transport.dispose();
  }
});

test('.record() on pads keeps the hits as a row of their indices, on the next step, and plays it every pass', () => {
  takeMotionTakes();
  const { sigs, widgets } = evalLines('s("kit").i(pads(8, { grid: 4 }).record({ cycles: 1 }))');
  const at = widgets.inputs[0].at;
  hit(at, 2, 40.1);
  scheduled(40.0, 40.05, () => steps(sigs[0], 40));
  hit(at, 7, 40.6);
  scheduled(40.55, 40.6, () => steps(sigs[0], 40));
  const takes = takeMotionTakes();
  assert.equal(takes.at(-1).row, '. 2 . 7');
  assert.deepEqual(steps(sigs[0], 41).map((x) => x.slice(0, 2)), [[0.25, 2], [0.75, 7]], 'the take plays');
  // written into the call, it plays from the row
  const again = evalLines(`s("kit").i(pads(8, { grid: 4 }).record({ cycles: 1, take: steps(${JSON.stringify(takes.at(-1).row)}) }))`);
  assert.deepEqual(steps(again.sigs[0], 42).map((x) => x.slice(0, 2)), [[0.25, 2], [0.75, 7]]);
});

test('capture writes the pads hit lately as a row, as it does a button\'s presses', () => {
  const { widgets } = evalLines('s("kit").i(pads(4))');
  const at = widgets.inputs[0].at;
  hit(at, 1, 50.1);
  hit(at, 3, 50.55);
  const take = captureMotion().find((t) => t.at === at);
  assert.equal(take.kind, 'pads');
  assert.equal(take.cycles, 1);
  const cells = take.row.split(' ');
  assert.equal(cells.length, 16);
  assert.equal(cells[2], '1');
  assert.equal(cells[9], '3');
});

test('a hit played now is kept on the nearest step of a take, a hit on a grid on the next', () => {
  takeMotionTakes();
  const now = evalLines('s("kit").i(pads(8).record({ cycles: 1 }))');
  const at = now.widgets.inputs[0].at;
  hit(at, 2, 60.1); // 1.6 sixteenths in: nearest is step 2
  hit(at, 5, 60.52); // 8.32: nearest is step 8, not 9
  hit(at, 6, 60.98); // 15.68: nearest is step 16, the loop's first
  const cells = takeMotionTakes().at(-1).row.split(' ');
  assert.equal(cells[2], '2');
  assert.equal(cells[8], '5');
  assert.equal(cells[9], '.');
  assert.equal(cells[0], '6');
  const capturedNow = evalLines('s("kit").i(pads(4))');
  const at2 = capturedNow.widgets.inputs[0].at;
  hit(at2, 3, 70.52);
  assert.equal(captureMotion().find((t) => t.at === at2).row.split(' ')[8], '3');
});

test('learn binds pads to the note of the pad hit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let got = null;
  const learn = learnHardware('pads', { done: (o) => { got = o; } });
  learn.midi({ type: 'cc', channel: 1, num: 3, value: 1 }); // a knob is not a pad
  learn.midi({ type: 'note', channel: 10, num: 36, value: 0.9 });
  t.mock.timers.tick(1000);
  assert.deepEqual(got, { note: 36, channel: 10 });
});

// ---------------------------------------------------------------------------------------- to piano roll

const rollOf = (code, cycles, grid = 16) => core.padsRollNotes(evalLines(code).sigs[0], { cycles, grid });
const take = (cells) => `steps("${cells.join(' ')}")`;
const row16 = (hits) => take(Array.from({ length: 16 }, (_, i) => (i in hits ? hits[i] : '.')));

test('a pads take as roll notes: chops for .slice(), files for .i(), pitches otherwise, a cell each', () => {
  const slice = rollOf(`s("brk").fit(2).slices(16).slice(pads(16).record({ cycles: 2, take: ${take(Array.from({ length: 32 }, (_, i) => ({ 0: 0, 3: 3, 20: 7 })[i] ?? '.'))} }))`, 2);
  assert.equal(slice.mode, 'slice');
  assert.deepEqual(slice.notes.map((n) => [n.start, n.slice, n.len]), [[0, 0, 1], [3, 3, 1], [20, 7, 1]]);
  const index = rollOf(`s("pt_kit").i(pads(8).record({ cycles: 1, take: ${row16({ 0: 2, 4: 5 })} }))`, 1);
  assert.equal(index.mode, 'index');
  assert.deepEqual(index.notes.map((n) => [n.start, n.index]), [[0, 2], [4, 5]]);
  const pitch = rollOf(`note(pads(8).record({ cycles: 1, take: ${row16({ 0: 2, 4: 5 })} }).add(60))`, 1);
  assert.equal(pitch.mode, 'note');
  assert.deepEqual(pitch.notes.map((n) => [n.start, n.midi]), [[0, 62], [4, 65]]);
});

test('a roll after a sampler plays the chain\'s source, and the pads still play over it', () => {
  const engine = fakeEngine();
  now = 80.3;
  const { sigs, widgets } = evalLines('s("brk").fit(2).slices(16).slice(pads(16)).pianoroll("60:0:3,0,1 60:0:7,8,1", { grid: 16, len: 16, mode: "slice" })');
  const at = widgets.inputs[0].at;
  const r = running(sigs[0], engine, 'r');
  try {
    r.sch._scheduleNoteEdges(81, 82, now);
    assert.deepEqual(engine.sent.map((x) => [x[1], x[2]]), [['brk', 3], ['brk', 7]], 'the roll plays brk, not a pack called 60');
    hit(at, 5, 80.31);
    assert.deepEqual(engine.sent.at(-1).slice(1, 3), ['brk', 5]);
  } finally {
    r.sch.stop();
    r.transport.dispose();
  }
});

test('a pad hit is reported as a note played on its track, with its chop and how hard it was hit', () => {
  const engine = fakeEngine();
  const got = [];
  core.onPadPlayed((label, ev) => got.push([label, ev.note, ev.slice, ev.vel]));
  now = 90.3;
  const { sigs, widgets } = evalLines('s("brk").fit(2).slices(16).slice(pads(16))');
  const r = running(sigs[0], engine, 'chops');
  try {
    hit(widgets.inputs[0].at, 4, 90.31, 0.6);
    assert.deepEqual(got, [['chops', 60, 4, 0.6]]);
  } finally {
    core.onPadPlayed(null);
    r.sch.stop();
    r.transport.dispose();
  }
});

test('a recorded pad hit keeps its chop in the roll', () => {
  const roll = { notes: [], grid: 16, len: 16, start: 0 };
  const out = core.recordingToRoll([{ note: 60, index: 0, slice: 6, vel: 1, start: 4.25, end: 4.3125 }], roll, { window: [4, 5], quantize: 16 });
  assert.deepEqual(out.added.map((n) => [n.start, n.slice]), [[4, 6]]);
});

test('a pad held down hits once, however many note-ons it sends while held', () => {
  const engine = fakeEngine();
  now = 31.5;
  const { sigs } = evalLines('note(pads(4, { midi: { note: 36 } }).add(60))');
  const r = running(sigs[0], engine, 'p');
  try {
    feedMidiNote('Pad Box', 1, 37, 0.9);
    feedMidiNote('Pad Box', 1, 37, 0.7); // still down
    feedMidiNote('Pad Box', 1, 37, 0);
    feedMidiNote('Pad Box', 1, 37, 0.9);
    assert.equal(engine.sent.length, 2);
  } finally {
    r.sch.stop();
    r.transport.dispose();
  }
});
