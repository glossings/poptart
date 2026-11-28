// A controller's grid moving steps(), matrix() and sliders() (see src/widget-hardware.mjs's
// GRID_KINDS): the number of each item, a pad pressed as a click on its cell, a knob on its bar,
// learn by tracing a rectangle, and the lights sent back (src/widget-lights.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { setProbedRows, onRowStep, rowStep } from './src/row-probe.mjs';
import {
  hardwareBinding, gridNumber, gridItem, driveHardware, traceHardware,
  MIDI_LEARN_SETTLE_MS,
} from './src/widget-hardware.mjs';

const { injectLocations, beginWidgets, takeWidgets, setPatternWarn, setWidgetValue, feedMidiNote, bindWidget, createWidgetLights, rowCellSpans, ON_COLOR, PLAYHEAD_COLOR, LEARNING_COLOR } = core;

function evalLines(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  const values = names.map((n) => core[n]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim());
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { sigs, widgets: takeWidgets() };
}

const note = (num, value = 1, channel = 1, device = 'Grid') => ({ type: 'note', device, channel, num, value });
// A pad pressed and let go.
const tap = (learner, num, channel = 1) => {
  learner.midi(note(num, 1, channel));
  learner.midi(note(num, 0, channel));
};
const cc = (num, value, channel = 1, device = 'Grid') => ({ type: 'cc', device, channel, num, value });

test('item k is first + k % across + floor(k / across) * row, rows straight on by default', () => {
  const one = hardwareBinding('steps', { note: 36 }, { count: 8 });
  assert.deepEqual([0, 1, 7].map((k) => gridNumber(one, k)), [36, 37, 43], 'one row of consecutive notes');
  const four = hardwareBinding('steps', { note: 36, width: 4 }, { count: 8 });
  assert.deepEqual([0, 3, 4, 7].map((k) => gridNumber(four, k)), [36, 39, 40, 43], 'rows carry straight on');
  const grid = hardwareBinding('matrix', { note: 81, width: 8, row: -10 }, { count: 16 });
  assert.deepEqual([0, 7, 8, 15].map((k) => gridNumber(grid, k)), [81, 88, 71, 78], 'rows going down');
  assert.equal(gridItem(grid, 72), 9);
  assert.equal(gridItem(grid, 80), -1, 'between the rows');
  const bars = hardwareBinding('sliders', { cc: 20, width: 2, row: 10 }, { count: 4 });
  assert.deepEqual([0, 1, 2, 3].map((k) => gridNumber(bars, k)), [20, 21, 30, 31]);
});

test('an item past 0 to 127 is said, and has no number', () => {
  const warned = [];
  const b = hardwareBinding('steps', { note: 120 }, { count: 16, warn: (t) => warned.push(t) });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /8 of its items past 0 to 127/);
  assert.equal(gridItem(b, 127), 7);
  assert.equal(gridItem(b, 128), -1);
  assert.equal(hardwareBinding('steps', { note: 200 }, { count: 4, warn: () => {} }), null);
});

test('the options reach the evaluation with the item count; a wrong one is said', () => {
  const warned = [];
  setPatternWarn((t) => warned.push(t));
  try {
    const { widgets } = evalLines('steps("x . x . x . x .", { width: 20, midi: { note: 36, width: 4, row: -16 } })\nmatrix({ bd: "x . . .", sd: ". . x ." }, { midi: { note: 36 } })\nsliders("0.2 0.5 0.8", 0, 1, { midi: { cc: 20, pickup: true } })\nsteps("x . x .", { note: 3 })');
    const [s, m, b, bad] = widgets.inputs.map((w) => w.opts.hardware);
    assert.deepEqual([s.first, s.across, s.row, s.count], [36, 4, -16, 8]);
    assert.deepEqual([m.first, m.across, m.count], [36, 8, 8]);
    assert.deepEqual([b.type, b.first, b.pickup, b.count], ['cc', 20, true, 3]);
    assert.equal(bad, undefined);
    assert.equal(warned.length, 1);
  } finally {
    setPatternWarn(null);
    evalLines('');
  }
});

function rowHand(kind, bind, count) {
  const log = [];
  const pos = new Map();
  return {
    log,
    controls: () => [{ key: 'w', kind, bind: { ...bind, count } }],
    position: (_k, i) => pos.get(i) ?? 0.5,
    move: (_k, i, p) => { pos.set(i, p); log.push(['move', i, p]); },
    flip: (_k, i) => log.push(['flip', i]),
    press: () => log.push(['press']),
    release: () => log.push(['release']),
  };
}

test('a pad flips its cell as a click does; its release does nothing', () => {
  const hand = rowHand('matrix', hardwareBinding('matrix', { note: 36, width: 4 }, { count: 8 }), 8);
  const d = driveHardware(hand);
  d.midi(note(41));
  d.midi(note(41, 0));
  d.midi(note(35));
  d.midi(note(44)); // past the last cell
  assert.deepEqual(hand.log, [['flip', 5]]);
});

test('a knob moves its bar, held while it turns, with pickup', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hand = rowHand('sliders', hardwareBinding('sliders', { cc: 20, pickup: true }, { count: 4 }), 4);
  const d = driveHardware(hand);
  d.midi(cc(22, 0.1)); // far from 0.5: not caught
  d.midi(cc(22, 0.6)); // crossed it
  assert.deepEqual(hand.log, [['press'], ['move', 2, 0.6]]);
  t.mock.timers.tick(400);
  assert.deepEqual(hand.log.at(-1), ['release']);
});

function tracing(kind, count, t) {
  const written = [];
  const said = [];
  let done = 0;
  const tr = traceHardware(kind, count, {
    write: (o, label, device) => written.push([o, device]),
    say: (s) => said.push(s),
    done: () => { done++; },
  });
  return { tr, written, said, done: () => done };
}

test('trace: first, last of the first row, far corner - each press written as it comes', () => {
  const { tr, written, said, done } = tracing('steps', 16);
  tap(tr, 36);
  assert.deepEqual(written.at(-1), [{ note: 36 }, 'Grid']);
  assert.equal(said.at(-1), 'press the last pad of the first row');
  tr.midi(note(36, 0)); // a release is not a press
  tap(tr, 39);
  assert.deepEqual(written.at(-1)[0], { note: 36, width: 4 });
  assert.equal(said.at(-1), 'press the last pad (the far corner)');
  tap(tr, 9); // rows going down, 9 apart: 39 -> 30 -> 21 -> 12... no: (9 - 39) / 3 = -10
  assert.deepEqual(written.at(-1)[0], { note: 36, width: 4, row: -10 });
  assert.equal(done(), 1);
});

test('trace: one row holds everything after two presses; rows straight on are written without row; one press is enough for a row', () => {
  const two = tracing('steps', 8);
  tap(two.tr, 36, 3);
  tap(two.tr, 43, 3);
  assert.deepEqual(two.written.at(-1)[0], { note: 36, channel: 3 }, 'a row of eight: width is the count, not written');
  assert.equal(two.done(), 1);
  const straight = tracing('matrix', 8);
  tap(straight.tr, 36);
  tap(straight.tr, 39);
  tap(straight.tr, 43);
  assert.deepEqual(straight.written.at(-1)[0], { note: 36, width: 4 });
  const single = tracing('steps', 1);
  tap(single.tr, 50);
  assert.equal(single.done(), 1);
});

test('trace: what does not fit is said, kept, and the next press starts again', () => {
  const t1 = tracing('steps', 16);
  tap(t1.tr, 40);
  tap(t1.tr, 38); // before the first
  assert.match(t1.said.at(-1), /before 40.*press the first pad again/);
  assert.deepEqual(t1.written.at(-1)[0], { note: 40 }, 'kept');
  tap(t1.tr, 36); // starts again
  assert.deepEqual(t1.written.at(-1)[0], { note: 36 });
  tap(t1.tr, 41); // 6 across: 16 is not whole rows of 6
  assert.match(t1.said.at(-1), /do not make whole rows of 6/);
  tap(t1.tr, 36);
  tap(t1.tr, 39);
  tap(t1.tr, 50); // (50 - 39) / 3 is not whole
  assert.match(t1.said.at(-1), /do not end on 50/);
  tap(t1.tr, 36);
  tap(t1.tr, 39);
  tap(t1.tr, 42); // rows 1 apart would overlap
  assert.match(t1.said.at(-1), /overlap/);
  assert.deepEqual(t1.written.at(-1)[0], { note: 36, width: 4 });
  const wide = tracing('steps', 4);
  tap(wide.tr, 36);
  tap(wide.tr, 43);
  assert.match(wide.said.at(-1), /a row of 8 is more than the 4 cells/);
  assert.equal(wide.done(), 0);
});

test('trace on bars: a knob counts once the hand is still, the fine half passed over', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { tr, written } = tracing('sliders', 4);
  tr.midi(cc(64, 1)); // a modifier on the way
  tr.midi(cc(20, 0.5));
  tr.midi(cc(52, 0.1)); // 20 + 32, just behind it
  t.mock.timers.tick(MIDI_LEARN_SETTLE_MS + 1);
  assert.deepEqual(written.at(-1)[0], { cc: 20 });
  tr.midi(cc(23, 0.5));
  t.mock.timers.tick(MIDI_LEARN_SETTLE_MS + 1);
  assert.deepEqual(written.at(-1)[0], { cc: 20 }, 'four to a row is all of them: nothing more to write');
});

// ---------------------------------------------------------------------------------------- lights

// Lights with a clock by hand: `t` seconds, timers run by `run(t)`.
function lights({ latency = 0, playing = true } = {}) {
  const sent = [];
  let t = 0;
  let timers = [];
  const clock = { playing };
  const l = createWidgetLights((device, list) => { for (const x of list) sent.push([device, ...x]); }, {
    setTimer: null,
    setTimeoutFn: (fn, ms) => { const h = { fn, at: t + ms / 1000 }; timers.push(h); return h; },
    clearTimeoutFn: (h) => { timers = timers.filter((x) => x !== h); },
    now: () => t,
    latency: () => latency,
    pos: () => (clock.playing ? 0 : null),
    nowMs: () => t * 1000,
  });
  const run = (to) => {
    for (;;) {
      const due = timers.filter((h) => h.at <= to + 1e-9).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((h) => h !== due);
      t = due.at;
      due.fn();
    }
    t = to;
  };
  return { l, sent, run, clock, set: (to) => { t = to; } };
}

// A track playing `code` from cycle 10, one cycle a second, and its scheduler reading [from, to).
function played(code, from, to) {
  const { sigs, widgets } = evalLines(code);
  const engine = { getTime: () => 10, createTrack() {}, loadInstrument() {}, loadEffect() {}, unloadEffect() {}, setParam() {}, noteOn() {}, noteOff() {}, playSample: () => ({}) };
  const transport = new core.Transport(engine.getTime, { cps: 1, paused: true });
  transport.startAt(0, 0);
  sigs[0].channel ??= {};
  const sch = new core.Scheduler(engine, { transport, trackId: 't', deck: 'a' });
  sch.setPattern(sigs[0]);
  return { widgets, probe: () => sch._probeRows(from, to), done: () => transport.dispose() };
}

// Which item of the row plays when, as the scheduler reports it.
function stepsOf(code, from = 10, to = 12) {
  const got = [];
  const { widgets, probe, done } = played(code, from, to);
  const at = widgets.inputs[0].at;
  setProbedRows(() => [{ key: `a:${at}`, deck: 'a', spans: rowCellSpans('a', at) }]);
  onRowStep((key, item, start) => got.push([item, Math.round(start * 1000) / 1000]));
  try {
    probe();
  } finally {
    onRowStep(null);
    done();
  }
  return got;
}

test('the playhead follows the row as its track plays it, rests and all', () => {
  assert.deepEqual(stepsOf('s("kit").struct(steps("x . x .")).slow(2)'), [[0, 10], [1, 10.5], [2, 11], [3, 11.5]]);
  assert.deepEqual(stepsOf('s("kit").struct(steps("x . x .")).fast(2)', 10, 10.5), [[0, 10], [1, 10.125], [2, 10.25], [3, 10.375]]);
  assert.deepEqual(stepsOf('s("kit").struct(steps("x . . ."))', 10, 11), [[0, 10], [1, 10.25], [2, 10.5], [3, 10.75]]);
  // a row of values, on the track's own steps
  assert.deepEqual(stepsOf('n(steps("0 . 3 .")).s("kit")', 10, 11).map((x) => x[0]), [0, 1, 2, 3]);
  // picked on some passes only
  assert.deepEqual(stepsOf('s("kit").struct(cat(steps("x . . ."), "x*2"))'), [[0, 10], [1, 10.25], [2, 10.5], [3, 10.75]], 'its own pass, not the other');
  const when = stepsOf('s("kit").struct(steps("x . x .")).when("<1 0>", (x) => x.fast(2))');
  assert.equal(when.filter((x) => x[1] < 11).length, 8, 'twice as fast on the pass .when() picks');
  assert.equal(when.filter((x) => x[1] >= 11).length, 4);
});

test('a row no track plays has no playhead', () => {
  const got = [];
  const { widgets, probe, done } = played('n("0 1").s("kit")', 10, 11);
  const row = evalLines('steps("x . x .")').widgets.inputs[0];
  setProbedRows(() => [{ key: `a:${row.at}`, deck: 'a', spans: rowCellSpans('a', row.at) }]);
  onRowStep((...a) => got.push(a));
  try {
    probe();
  } finally {
    onRowStep(null);
    done();
  }
  assert.equal(widgets.inputs.length, 0);
  assert.deepEqual(got, []);
});

test('steps light their on cells, and the playhead when its step is heard', () => {
  const { widgets } = evalLines('steps("x . x .", { midi: { note: 36 } })');
  const at = widgets.inputs[0].at;
  const key = `a:${at}`;
  const { l, sent, run, clock } = lights({ latency: 0.03 });
  l.tick();
  assert.deepEqual(sent, [], 'nowhere to send until the controller has been heard');
  bindWidget('a', at, { ...widgets.inputs[0].opts.hardware, device: 'Grid' });
  l.tick();
  assert.deepEqual(sent, [['Grid', 1, 36, ON_COLOR], ['Grid', 1, 37, 0], ['Grid', 1, 38, ON_COLOR], ['Grid', 1, 39, 0]], 'the whole state once');
  sent.length = 0;
  // the scheduler says cell 1 plays from 10.25 to 10.5, and cell 2 after it
  rowStep(key, 1, 10.25, 10.5);
  rowStep(key, 2, 10.5, 10.75);
  run(10.279);
  assert.deepEqual(sent, [], 'not before it is heard: its time plus the output latency');
  run(10.28);
  assert.deepEqual(sent, [['Grid', 1, 37, PLAYHEAD_COLOR]], 'at 10.25 + 0.03, to the millisecond');
  sent.length = 0;
  run(10.53);
  assert.deepEqual(sent, [['Grid', 1, 37, 0], ['Grid', 1, 38, PLAYHEAD_COLOR]], 'a move is two messages');
  sent.length = 0;
  run(10.79);
  l.tick();
  assert.deepEqual(sent, [['Grid', 1, 38, ON_COLOR]], 'past its step with nothing after it: back to its own state');
  sent.length = 0;
  // stopped: what was still to come is not shown
  rowStep(key, 3, 10.9, 11);
  clock.playing = false;
  run(11);
  assert.deepEqual(sent, []);
  clock.playing = true;
  setWidgetValue('a', at, '. . . x'); // clicked in the editor
  l.tick();
  assert.deepEqual(sent, [['Grid', 1, 36, 0], ['Grid', 1, 38, 0], ['Grid', 1, 39, ON_COLOR]]);
  sent.length = 0;
  evalLines(''); // the widget is gone
  l.tick();
  assert.deepEqual(sent, [['Grid', 1, 39, 0]], 'its lights off');
  l.stop();
});

test('a toggle is lit while on, a pad while held and a moment after a hit', () => {
  const { widgets } = evalLines('toggle(1, { midi: { note: 60, channel: 2 } })\npads(4, { midi: { note: 36 } })');
  const { l, sent, set } = lights();
  feedMidiNote('Grid', 2, 60, 1); // flips nothing here (the editor does), and says where it is
  feedMidiNote('Grid', 1, 37, 1); // pad 1 held
  l.tick();
  assert.deepEqual(sent.filter((x) => x[3] > 0).map((x) => x.slice(1)), [[2, 60, ON_COLOR], [1, 37, ON_COLOR]]);
  sent.length = 0;
  feedMidiNote('Grid', 1, 37, 0);
  set(1e12); // long after the hit
  l.tick();
  assert.deepEqual(sent, [['Grid', 1, 37, 0]]);
  evalLines('');
  l.tick();
  l.stop();
});

test('a probed read never leaks its filled-in rests into what plays, on that pass or later ones', () => {
  // Every chain here remembers something by cycle: .elongate()'s line, .events()'s and .lead()'s
  // results, .bite()'s index events, .advance()'s count over a row that changes from cycle to cycle.
  const chains = [
    'n(steps("0 . 3 .")).elongate("<1 2>")',
    'n(steps("0 . 3 .")).events((e) => e)',
    'note(steps("60 . 63 .")).lead()',
    'n("0 1 2 3").bite(steps("0 . 1 ."))',
    'n("0 3 5").advance(cat(steps("x . x ."), "x*2"))',
  ];
  const playedIn = (sig) => {
    const out = [];
    for (let c = 10; c < 16; c++) for (const st of sig.stepsForCycle(c)) if (st.value != null && !st.cont) out.push([c + st.start, st.value, st.cfg ?? null]);
    return out;
  };
  for (const code of chains) {
    const clean = playedIn(evalLines(code).sigs[0]);
    assert.ok(clean.length, code);
    const { widgets, probe, done } = played(code, 10, 11);
    const at = widgets.inputs[0].at;
    const sig = evalLines(code).sigs[0];
    // the probe reads the track as the scheduler does, a pass at a time, ahead of what plays
    const engine = { getTime: () => 10, createTrack() {}, loadInstrument() {}, loadEffect() {}, unloadEffect() {}, setParam() {}, noteOn() {}, noteOff() {}, playSample: () => ({}) };
    const transport = new core.Transport(engine.getTime, { cps: 1, paused: true });
    transport.startAt(0, 0);
    sig.channel ??= {};
    const sch = new core.Scheduler(engine, { transport, trackId: 't', deck: 'a' });
    sch.setPattern(sig);
    setProbedRows(() => [{ key: `a:${at}`, deck: 'a', spans: rowCellSpans('a', at) }]);
    let seen = 0;
    onRowStep(() => { seen++; });
    try {
      for (let c = 10; c < 16; c++) sch._probeRows(c, c + 1);
    } finally {
      onRowStep(null);
      setProbedRows(() => []);
      transport.dispose();
      done();
    }
    assert.ok(seen > 0, `${code}: the probe found the row`);
    assert.deepEqual(playedIn(sig), clean, `${code}: what plays is what it would have`);
  }
});

test('only a pad going down is a press: a note-on sent again while held, or a release, never is', () => {
  // A grid controller in drum mode: 8 pads a row from 36, 43 the end of the first row. Each press
  // arrives as a note-on, sometimes twice (a second port, a re-send while held), and is let go as a
  // note-on of velocity 0.
  const pressAgain = (tr, num) => {
    tr.midi(note(num, 0.8));
    tr.midi(note(num, 0.6)); // the same pad, still down
    tr.midi(note(num, 0)); // let go: a note-on of velocity 0
  };
  const { tr, written, said } = tracing('steps', 16);
  pressAgain(tr, 36);
  pressAgain(tr, 43);
  assert.deepEqual(written.at(-1)[0], { note: 36, width: 8 }, 'not "36 to 36"');
  pressAgain(tr, 51);
  assert.deepEqual(written.at(-1)[0], { note: 36, width: 8 }, 'rows of eight carrying straight on: nothing more to write');
  assert.ok(!said.some((s) => /overlap|do not end|before/.test(s)), said.join('\n'));
  // the same pad pressed again after it was let go is a press: a column
  const col = tracing('steps', 2);
  tap(col.tr, 40);
  tap(col.tr, 40);
  assert.deepEqual(col.written.at(-1)[0], { note: 40, width: 1 });
});

test('a cell flips once per press, however many note-ons the pad sends while held', () => {
  const hand = rowHand('steps', hardwareBinding('steps', { note: 36 }, { count: 8 }), 8);
  const d = driveHardware(hand);
  d.midi(note(37, 0.9));
  d.midi(note(37, 0.7)); // still down
  d.midi(note(37, 0));
  d.midi(note(37, 0.9));
  d.midi(note(37, 0));
  assert.deepEqual(hand.log, [['flip', 1], ['flip', 1]]);
});

test('a binding\'s own width never sizes the drawn control', () => {
  const { optionNumber, optionsMask, optionEdit, callArgs } = core;
  assert.equal(optionNumber('{ midi: { note: 36, width: 8 } }', 'width'), null);
  assert.equal(optionNumber('{ height: 20, midi: { width: 8 }, width: 22 }', 'width'), 22);
  assert.equal(optionsMask('{ a: 1, midi: { width: 8 } }'), '{ a: 1, midi: {          } }');
  // a resize writes the drawn width, beside the binding, not into it
  const code = 'steps("x . x .", { midi: { note: 36, width: 4 } })';
  const parsed = callArgs(code, code.indexOf('('));
  const e = optionEdit('steps', parsed, 'width', 30);
  const after = code.slice(0, e.from) + e.text + code.slice(e.to);
  assert.equal(after, 'steps("x . x .", { midi: { note: 36, width: 4 }, width: 30 })');
  // ...and the evaluation reads its own width the same way
  const { widgets } = evalLines('steps("x . x . x . x .", { midi: { note: 36, width: 4 } })');
  assert.equal(widgets.inputs[0].opts.width, undefined);
  assert.equal(widgets.inputs[0].opts.hardware.across, 4);
});

test('a row being traced lights its whole shape so far in learn\'s color, then its own lights again', () => {
  const { widgets } = evalLines('steps("x . . . x . . .", { midi: { note: 11 } })');
  const at = widgets.inputs[0].at;
  const { l, sent } = lights();
  // press 1: a row of eight consecutive notes
  bindWidget('a', at, { ...hardwareBinding('steps', { note: 11 }, { count: 8 }), device: 'Grid' });
  core.traceWidget('a', at, true);
  l.tick();
  assert.deepEqual(sent.map((x) => [x[2], x[3]]), [11, 12, 13, 14, 15, 16, 17, 18].map((n) => [n, LEARNING_COLOR]));
  sent.length = 0;
  // press 3 done: four a row, rows ten apart, as a grid numbered by tens has them
  bindWidget('a', at, { ...hardwareBinding('steps', { note: 11, width: 4, row: 10 }, { count: 8 }), device: 'Grid' });
  l.tick();
  const lit = new Map(sent.map((x) => [x[2], x[3]]));
  assert.equal(lit.get(21), LEARNING_COLOR, 'the second row where the binding puts it now');
  assert.equal(lit.get(15), 0, 'a pad the shape no longer uses goes dark');
  sent.length = 0;
  // done: the row's own lights
  core.traceWidget('a', at, false);
  l.tick();
  const own = new Map(sent.map((x) => [x[2], x[3]]));
  assert.equal(own.get(11), ON_COLOR);
  assert.equal(own.get(12), 0);
  assert.equal(own.get(21), ON_COLOR, 'item 4, on');
  evalLines('');
  l.tick();
  l.stop();
});
