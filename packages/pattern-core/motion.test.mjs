// .record() on a live control records its movement and loops it (see src/motion.mjs); on a track
// it is still the audio recording marker it always was.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from './src/index.mjs';

const {
  Sig, note, synth, midicc, macro, setMacro, feedMidiCC, _input, _shape, beginWidgets, takeWidgets, setWidgetValue,
  createMotionRecorder, motionWindow, takePoints, takeMotionTakes, releaseWidget, withLiveReads,
  parseShapePoints, sampleShape, lookupShape, clearRolls, injectLocations, findRecordCalls, recordCallEdits,
  recordTakeName, recordTakeEdit, setPatternWarn, Scheduler, s, env, lfo,
} = core;

const CPS = 0.5;
const at = (sig, pos) => sig.sample(pos / CPS, CPS, pos);
const poll = (sig, pos) => withLiveReads(() => at(sig, pos));
const shapeAt = (shape, pos, cycles) => sampleShape(parseShapePoints(shape), (((pos % cycles) + cycles) % cycles) / cycles);
const close = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

function quiet(fn) {
  const said = [];
  setPatternWarn((m) => said.push(m));
  try {
    return { out: fn(), said };
  } finally {
    setPatternWarn(null);
  }
}

// ------------------------------------------------------------------------------- the window

test('a take lies on cycle boundaries: the cycle the movement starts in, or the end of a long one', () => {
  assert.deepEqual(motionWindow(5.4, 5.8, 2), { start: 5, end: 7 }, 'a short movement starts its own cycle');
  assert.deepEqual(motionWindow(5.4, 6.9, 2), { start: 5, end: 7 });
  assert.deepEqual(motionWindow(5.4, 7.1, 2), { start: 6, end: 8 }, 'a long one keeps its last cycles');
  assert.deepEqual(motionWindow(3.2, 3.6, 1), { start: 3, end: 4 });
  assert.deepEqual(motionWindow(3.3, 3.4, 0.5), { start: 3, end: 3.5 }, 'shorter than a cycle: on multiples of itself');
});

// ------------------------------------------------------------------------------- the recorder

// A knob held at 0.2, swept to 0.8 between 5.3 and 5.8, then left there - polled every 0.05.
function sweep(r, { from = 5, to = 8, release = null } = {}) {
  const takes = [];
  for (let p = from; p < to - 1e-9; p += 0.05) {
    const pos = Math.round(p * 1000) / 1000;
    const v = pos < 5.3 ? 0.2 : pos < 5.8 ? 0.2 + (pos - 5.3) * 1.2 : 0.8;
    if (release !== null && Math.abs(pos - release) < 1e-6) r.release();
    const t = r.observe(pos, [v]);
    if (t) takes.push({ pos, t });
  }
  return takes;
}

test('a movement becomes a take that loops in step with the cycles it was played on', () => {
  const r = createMotionRecorder({ cycles: 2 });
  const takes = sweep(r);
  assert.equal(takes.length, 1);
  close(takes[0].pos, 6.8, 1e-6); // a cycle without movement ends it
  const { shapes, start, cycles } = takes[0].t;
  assert.equal(start, 5);
  assert.equal(cycles, 2);
  const s = shapes[0];
  close(shapeAt(s, 5.1, 2), 0.2); // what it was before the hand arrived
  close(shapeAt(s, 5.55, 2), 0.5); // halfway through the sweep
  close(shapeAt(s, 6.5, 2), 0.8); // where it was left
  close(shapeAt(s, 7.1, 2), 0.2); // the next pass starts on the cycle boundary, from the top
  close(shapeAt(s, 9.55, 2), 0.5);
  assert.ok(s.split(' ').length < 10, `a held stretch is a line, not a poll's worth of points: ${s}`);
});

test('letting go ends the take at once', () => {
  const r = createMotionRecorder({ cycles: 2 });
  const takes = sweep(r, { release: 5.85 });
  assert.equal(takes.length, 1);
  close(takes[0].pos, 5.85, 1e-6);
  close(shapeAt(takes[0].t.shapes[0], 5.55, 2), 0.5);
  assert.equal(r.recording, false);
});

test('a take that does not start on a multiple of its length wraps, and still plays in step', () => {
  const r = createMotionRecorder({ cycles: 2 });
  // Moves through cycle 6 only: the window is [6, 8), which phase 0 reads from 8 = 0 mod 2.
  let take = null;
  for (let p = 5.0; p < 9.5; p += 0.05) {
    const pos = Math.round(p * 1000) / 1000;
    const v = pos < 6.2 ? 0.1 : pos < 6.6 ? 0.1 + (pos - 6.2) * 2 : 0.9;
    take = r.observe(pos, [v]) ?? take;
  }
  assert.equal(take.start, 6);
  close(shapeAt(take.shapes[0], 6.1, 2), 0.1);
  close(shapeAt(take.shapes[0], 6.4, 2), 0.5);
  close(shapeAt(take.shapes[0], 7.5, 2), 0.9);
  close(shapeAt(take.shapes[0], 8.1, 2), 0.1, 0.02); // loops from the window's start at 8
  close(shapeAt(take.shapes[0], 10.4, 2), 0.5);
});

test('values are measured against the control\'s range, and the clock going back drops a take in progress', () => {
  const pts = takePoints([[0, 200], [0.5, 1100], [1, 2000]], 0, 1, [200, 2000]);
  close(sampleShape(pts, 0.5), 0.5);
  const r = createMotionRecorder({ cycles: 1 });
  r.observe(3, [0]);
  r.observe(3.1, [0.5]);
  assert.equal(r.recording, true);
  assert.equal(r.observe(1, [0.5]), null);
  assert.equal(r.recording, false);
});

// ------------------------------------------------------------------------------- on a control

function evalKnob(code = { at: 10, rec: 30 }, opts = { cycles: 2 }) {
  beginWidgets('a');
  const sig = _input([code.at, -1], 'knob', 0.2, 0, 1)._record(code.rec, opts);
  takeWidgets();
  return sig;
}

test('a knob records while it moves, hands the take to the editor, and plays it back', () => {
  takeMotionTakes();
  const sig = evalKnob();
  for (let p = 5; p < 5.3; p += 0.05) assert.equal(poll(sig, p), 0.2);
  // A drag, then the hand lets go.
  const steps = [[5.3, 0.3], [5.4, 0.5], [5.5, 0.7], [5.6, 0.8]];
  for (const [pos, v] of steps) {
    setWidgetValue('a', 10, v);
    assert.equal(poll(sig, pos), v, 'what moves is heard while it moves');
  }
  assert.equal(releaseWidget('a', 10), true);
  poll(sig, 5.65);
  const out = takeMotionTakes();
  assert.equal(out.length, 1);
  assert.equal(out[0].deck, 'a');
  assert.equal(out[0].at, 30, 'the take knows which .record( call made it');
  assert.equal(out[0].take, null);
  assert.deepEqual(out[0].axes, ['']);
  assert.equal(out[0].cycles, 2);
  close(at(sig, 7.1), 0.2, 0.02); // the loop, not the knob left at 0.8
  close(at(sig, 7.4), 0.5, 0.05);
});

test('only the scheduler\'s polls record: a display reading the control changes nothing', () => {
  takeMotionTakes();
  const sig = evalKnob({ at: 50, rec: 70 });
  at(sig, 1);
  setWidgetValue('a', 50, 0.9);
  at(sig, 1.1);
  at(sig, 3);
  assert.equal(takeMotionTakes().length, 0);
  assert.equal(at(sig, 3.5), 0.9);
});

test('touching the control again replaces the take', () => {
  takeMotionTakes();
  const sig = evalKnob({ at: 90, rec: 110 });
  poll(sig, 1);
  setWidgetValue('a', 90, 1);
  poll(sig, 1.2);
  releaseWidget('a', 90);
  poll(sig, 1.25);
  const [first] = takeMotionTakes();
  close(at(sig, 3.5), 1);
  setWidgetValue('a', 90, 0);
  assert.equal(poll(sig, 4.2), 0, 'a new movement is heard, not the old take');
  releaseWidget('a', 90);
  poll(sig, 4.25);
  const [second] = takeMotionTakes();
  assert.notEqual(second.shapes[0], first.shapes[0]);
  close(at(sig, 6.5), 0, 0.01);
  close(shapeAt(second.shapes[0], 6.5, 2), 0);
});

test('a take named in the call plays from its stored shape, scaled to the control', () => {
  clearRolls();
  const stored = '0,0 0.5,1 1,0';
  beginWidgets('a');
  _shape('lead-take', stored);
  const sig = _input([200, -1], 'knob', 300, 100, 500)._record(220, { cycles: 2, take: 'lead-take' });
  takeWidgets();
  assert.deepEqual(lookupShape('lead-take'), parseShapePoints(stored));
  close(at(sig, 0), 100);
  close(at(sig, 1), 500);
  close(at(sig, 3), 500);
  close(at(sig, 1.5), 300);
});

test('a take is stored as the text it plays: a round trip through a definition sounds the same', () => {
  clearRolls();
  takeMotionTakes();
  const sig = evalKnob({ at: 300, rec: 320 });
  poll(sig, 2);
  for (const [pos, v] of [[2.2, 0.4], [2.35, 0.9], [2.5, 0.6]]) {
    setWidgetValue('a', 300, v);
    poll(sig, pos);
  }
  releaseWidget('a', 300);
  poll(sig, 2.55);
  const [take] = takeMotionTakes();
  beginWidgets('a');
  _shape('again', take.shapes[0]);
  const reloaded = _input([300, -1], 'knob', 0.6, 0, 1)._record(320, { cycles: 2, take: 'again' });
  takeWidgets();
  for (let p = 2; p < 6; p += 0.125) close(at(reloaded, p), at(sig, p), 1e-9);
});

test('a take naming a shape nobody defines warns and plays the control', () => {
  clearRolls();
  const { out: sig, said } = quiet(() => {
    beginWidgets('a');
    const s = _input([400, -1], 'knob', 0.3)._record(420, { take: 'gone' });
    takeWidgets();
    return s;
  });
  const { out: probed, said: silent } = quiet(() => at(sig, 1));
  assert.equal(probed, 0.3);
  assert.deepEqual(silent, [], 'a build-time probe is not a poll: the shape may be defined further down');
  const { out: v, said: more } = quiet(() => poll(sig, 1));
  assert.equal(v, 0.3);
  assert.equal(said.length + more.length, 1);
  assert.match(more[0], /no shape called "gone"/);
});

test('an xy pad records both axes into one take of two shapes', () => {
  takeMotionTakes();
  beginWidgets('a');
  const pad = _input([500, -1], 'xy', 0.5, 0.5)._record(520, { cycles: 1 });
  takeWidgets();
  poll(pad, 3);
  setWidgetValue('a', 500, [0.9, 0.1]);
  poll(pad.y, 3.2);
  releaseWidget('a', 500);
  poll(pad, 3.25);
  const [take] = takeMotionTakes();
  assert.deepEqual(take.axes, ['-x', '-y']);
  assert.equal(take.shapes.length, 2);
  close(at(pad.x, 4.5), 0.9);
  close(at(pad.y, 4.5), 0.1);
  close(at(pad, 4.05), 0.5, 0.1);
});

test('midicc(), osc() and macro() record too; without a release a cycle of stillness ends the take', () => {
  takeMotionTakes();
  const cc = midicc('Twister')(12).range(100, 300).record({ cycles: 1 });
  feedMidiCC('Midi Fighter Twister', 1, 12, 0);
  poll(cc, 1);
  feedMidiCC('Midi Fighter Twister', 1, 12, 1);
  assert.equal(poll(cc, 1.4), 300);
  poll(cc, 2.3);
  assert.equal(takeMotionTakes().length, 0, 'still recording: less than a cycle without a move');
  poll(cc, 2.45);
  const [take] = takeMotionTakes();
  assert.equal(take.at, null, 'untranspiled: no call to write into, and it still plays');
  close(shapeAt(take.shapes[0], 1.0, 1), 0); // polled at 1 and 1.4: a straight line between
  close(shapeAt(take.shapes[0], 1.6, 1), 1);
  close(at(cc, 3.6), 300);

  setMacro(3, 0.25);
  const m = macro(3).record({ cycles: 1 });
  poll(m, 1);
  setMacro(3, 0.75);
  poll(m, 1.5);
  poll(m, 2.6);
  assert.equal(takeMotionTakes().length, 1);
  close(at(m, 7), 0.25);
  close(at(m, 7.7), 0.75);
  assert.ok(core.osc('/1/fader').record() instanceof Sig);
});

test('the scheduler\'s parameter poll is what records', () => {
  takeMotionTakes();
  const sig = evalKnob({ at: 600, rec: 620 }, { cycles: 1 });
  const engine = new Proxy({ getTime: () => 0 }, { get: (t, p) => (p in t ? t[p] : () => {}) });
  const sched = new Scheduler(engine, { trackId: 't' });
  sched.setPattern(synth('W').param('A', sig));
  sched._pollGenericParams(0);
  setWidgetValue('a', 600, 0.9);
  sched._pollGenericParams(0.1);
  releaseWidget('a', 600);
  sched._pollGenericParams(0.2);
  assert.equal(takeMotionTakes().length, 1);
});

// ------------------------------------------------------------------------------- the code

test('the transpile tags every .record( call with where it is, and leaves a track\'s alone otherwise', () => {
  const code = 'a: note("c").record({ cycles: 8 })\n  .param("x", knob(0.5).record())';
  assert.deepEqual(findRecordCalls(code).map((c) => c.at), [code.indexOf('record'), code.lastIndexOf('record')]);
  assert.deepEqual(findRecordCalls('record(1) // x.record(2)\n"y.record(3)" z.rerecord(4)'), []);
  const out = injectLocations(code, 100);
  assert.match(out, new RegExp(`\\._record\\(${100 + code.indexOf('record')}, \\{ cycles: 8 \\}\\)`));
  assert.match(out, new RegExp(`_input\\(\\[\\d+, -1\\], 'knob', 0\\.5\\)\\._record\\(${100 + code.lastIndexOf('record')}, \\)`));
  assert.equal(recordCallEdits(code).length, 2);
});

test('a take is written into its call: added, or renamed in place', () => {
  const edit = (src, name) => {
    const open = src.indexOf('(', src.indexOf('record'));
    const e = recordTakeEdit(src, open, name);
    return src.slice(0, e.from) + e.text + src.slice(e.to);
  };
  assert.equal(edit('k.record({ cycles: 2 })', 'lead-take'), 'k.record({ cycles: 2, take: "lead-take" })');
  assert.equal(edit('k.record({ cycles: 2, })', 'x'), 'k.record({ cycles: 2, take: "x" })');
  assert.equal(edit('k.record()', 'x'), 'k.record({ take: "x" })');
  assert.equal(edit('k.record(2)', 'x'), 'k.record({ cycles: 2, take: "x" })');
  assert.equal(edit("k.record({ take: 'old', cycles: 2 })", 'new'), "k.record({ take: 'new', cycles: 2 })");
  assert.equal(recordTakeName('k.record({ cycles: 2, take: "lead" })', 8), 'lead');
  assert.equal(recordTakeName('k.record({ cycles: 2 })', 8), null);
});

// ------------------------------------------------------------------------------- on a track

test('.record() on a track is the audio recording marker it always was', () => {
  const t = synth('W').record({ cycles: 8, name: 'bass' });
  assert.deepEqual(t.recordOpts, { cycles: 8, name: 'bass', wrapTail: false, normalize: true });
  assert.deepEqual(note('c').record(3).recordOpts, { cycles: 3, name: null, wrapTail: false, normalize: true });
  assert.deepEqual(note('c')._record(42, { cycles: 2, wrapTail: true }).recordOpts, { cycles: 2, name: null, wrapTail: true, normalize: true });
  assert.throws(() => note('c').record({ cycles: 0 }), /cycles must be a positive number/);
  assert.throws(() => note('c')._record(1, 'x'), /takes options/);
  const sig = note('c3 e3');
  assert.deepEqual(sig.record({ cycles: 4 }).stepsForCycle(0), sig.stepsForCycle(0), 'it changes nothing about the sound');
});

// ------------------------------------------------------------------------------- capture

const { captureMotion, clearCaptureHistory } = core;

// Polls `sig` from `from` to `to` every 0.05 cycles, setting the control at `at` to `move(pos)`
// first wherever that says a value.
function play(sig, at, from, to, move = () => undefined, deck = 'a') {
  for (let p = from; p < to - 1e-9; p += 0.05) {
    const pos = Math.round(p * 1000) / 1000;
    const v = move(pos);
    if (v !== undefined) setWidgetValue(deck, at, v);
    poll(sig, pos);
  }
}

test('capture: a knob without .record() keeps its movement, and capture makes it a take', () => {
  clearCaptureHistory();
  beginWidgets('a');
  const sig = _input([1000, -1], 'knob', 300, 100, 500);
  takeWidgets();
  // Held at 300, swept to 500 through cycle 9, then left there for a phrase.
  play(sig, 1000, 8, 14, (p) => (p >= 9 && p < 9.5 ? 300 + (p - 9) * 400 : p >= 9.5 ? 500 : undefined));
  const takes = captureMotion();
  assert.equal(takes.length, 1);
  const [t] = takes;
  assert.equal(t.deck, 'a');
  assert.equal(t.at, 1000);
  assert.equal(t.kind, 'knob');
  assert.deepEqual(t.axes, ['']);
  assert.equal(t.cycles, 1, 'the movement fits a cycle');
  // In the shape's 0..1 against the knob's 100..500: 300 is 0.5, 500 is 1.
  close(shapeAt(t.shapes[0], 9.0, 1), 0.5, 0.02);
  close(shapeAt(t.shapes[0], 9.25, 1), 0.75, 0.05);
  close(shapeAt(t.shapes[0], 9.9, 1), 1, 0.02);
});

test('capture: only the control moved last is captured, over its own latest phrase', () => {
  clearCaptureHistory();
  beginWidgets('a');
  const old = _input([1100, -1], 'knob', 0.5);
  const a = _input([1120, -1], 'slider', 0.5);
  const b = _input([1140, -1], 'toggle', 0);
  takeWidgets();
  const all = { sample: (t, cps, pos) => [old, a, b].map((s) => s.sample(t, cps, pos)) };
  // The knob moves at cycle 2; then ten still cycles; then the slider at 12.2 and the toggle at 14.6.
  play(all, null, 0, 20, (p) => {
    if (Math.abs(p - 2.2) < 1e-6) setWidgetValue('a', 1100, 0.1);
    if (Math.abs(p - 12.2) < 1e-6) setWidgetValue('a', 1120, 0.9);
    if (Math.abs(p - 14.6) < 1e-6) setWidgetValue('a', 1140, 1);
  });
  const takes = captureMotion();
  assert.deepEqual(takes.map((t) => [t.at, t.cycles]), [[1140, 1]], 'the toggle, moved last; the slider and the knob are left out');
  // The slider again, later: now it is the one, over a phrase of its own - its move at 12.2 is
  // more than a phrase before - and without the toggle.
  play(all, null, 20, 24, (p) => {
    if (Math.abs(p - 20.3) < 1e-6) setWidgetValue('a', 1120, 0.4);
  });
  const again = captureMotion();
  assert.deepEqual(again.map((t) => [t.at, t.cycles]), [[1120, 1]], 'the slider, moved last');
  close(shapeAt(again[0].shapes[0], 20.1, 1), 0.9);
  close(shapeAt(again[0].shapes[0], 20.6, 1), 0.4);
});

test('capture: a control that records itself, or has left the code, is not captured', () => {
  clearCaptureHistory();
  takeMotionTakes();
  beginWidgets('a');
  const rec = _input([1200, -1], 'knob', 0.2)._record(1220, { cycles: 1 });
  const gone = _input([1240, -1], 'knob', 0.2);
  takeWidgets();
  play({ sample: (t, c, p) => [rec.sample(t, c, p), gone.sample(t, c, p)] }, 1200, 3, 6, (p) => (p >= 3.5 && p < 3.6 ? 0.9 : undefined));
  setWidgetValue('a', 1240, 0.7);
  play(gone, 1240, 6, 7);
  takeMotionTakes();
  beginWidgets('a');
  const kept = _input([1200, -1], 'knob', 0.2)._record(1220, { cycles: 1 });
  takeWidgets(); // 1240 is gone from the code
  assert.ok(kept);
  assert.deepEqual(captureMotion(), []);
});

test('capture: an xy pad is one take of two shapes; each deck has its own', () => {
  clearCaptureHistory();
  beginWidgets('b');
  const pad = _input([1300, -1], 'xy', 0.5, 0.5);
  takeWidgets();
  play(pad.y, 1300, 2, 8, (p) => (Math.abs(p - 2.5) < 1e-6 ? [0.9, 0.1] : undefined), 'b');
  const [t, ...rest] = captureMotion();
  assert.equal(rest.length, 0);
  assert.equal(t.deck, 'b');
  assert.deepEqual(t.axes, ['-x', '-y']);
  close(shapeAt(t.shapes[0], 2.75, 1), 0.9);
  close(shapeAt(t.shapes[1], 2.75, 1), 0.1);
  close(shapeAt(t.shapes[0], 2.25, 1), 0.5);
});

test('capture: the clock going back forgets what was kept', () => {
  clearCaptureHistory();
  beginWidgets('a');
  const sig = _input([1400, -1], 'knob', 0.2);
  takeWidgets();
  play(sig, 1400, 5, 6, (p) => (Math.abs(p - 5.5) < 1e-6 ? 0.8 : undefined));
  poll(sig, 0);
  assert.deepEqual(captureMotion(), []);
});

// A host clock for the sources: `sec` is set by hand, and cycles are seconds on deck A's clock
// (0.5 cps, started at 0) and nowhere on deck B (stopped) unless said otherwise.
const { setMotionClock, feedOsc, _at, sourceCalls } = core;
let sec = 0;
const decks = { a: (s) => s * CPS, b: () => null };
const useClock = () => setMotionClock({ now: () => sec, cycleAt: (deck, s) => decks[deck](s) });

test('capture: a MIDI CC is kept as it arrives and lands on every place in the code that reads it', () => {
  clearCaptureHistory();
  useClock();
  beginWidgets('a');
  const cc = midicc('Twister');
  _at(2000, cc(12, 1)).range(100, 300);
  _at(2040, cc(12)); // any channel
  _at(2080, cc(13)); // another knob - not moved
  _at(2120, macro(2));
  takeWidgets();
  assert.deepEqual(sourceCalls('a').map((s) => s.at), [2000, 2040, 2080, 2120]);
  // At 0.5 cps: cycle 10 is 20 s. A sweep from 0 to 1 over cycle 10.0 - 10.5, then still.
  sec = 2; feedMidiCC('Midi Fighter Twister', 1, 12, 0);
  for (let i = 0; i <= 10; i++) { sec = 20 + i * 0.1; feedMidiCC('Midi Fighter Twister', 1, 12, i / 10); }
  sec = 30;
  const takes = captureMotion();
  assert.deepEqual(takes.map((t) => [t.deck, t.at, t.kind, t.source, t.cycles]), [['a', 2000, 'cc', true, 1], ['a', 2040, 'cc', true, 1]]);
  close(shapeAt(takes[0].shapes[0], 10.0, 1), 0, 0.02);
  close(shapeAt(takes[0].shapes[0], 10.25, 1), 0.5, 0.05);
  close(shapeAt(takes[0].shapes[0], 10.9, 1), 1, 0.02);
  assert.equal(takes[1].shapes[0], takes[0].shapes[0], 'the same movement, wherever it is read');
});

test('capture: an OSC value and a macro knob too - whichever moved last, a source or a drawn control', () => {
  clearCaptureHistory();
  useClock();
  beginWidgets('a');
  _at(2200, core.osc('/1/fader3'));
  _at(2240, core.osc('/xy', 1));
  _at(2280, macro(4));
  const knob = _input([2320, -1], 'knob', 0.5);
  takeWidgets();
  sec = 40; feedOsc('/1/fader3', [0.2]); feedOsc('/xy', [0.5, 0.5]); setMacro(4, 0.1);
  sec = 41; feedOsc('/1/fader3', [0.9]); // cycle 20.5
  sec = 43; feedOsc('/xy', [0.5, 0.8]); // cycle 21.5, the second value
  sec = 44.5; setMacro(4, 0.6); // cycle 22.25
  // The knob, from the scheduler's polls, at cycles 22.5 - 23.
  play(knob, 2320, 22, 24, (p) => (Math.abs(p - 22.5) < 1e-6 ? 0.9 : undefined));
  sec = 50;
  const takes = captureMotion();
  assert.deepEqual(takes.map((t) => [t.at, t.kind, t.source, t.cycles]), [[2320, 'knob', false, 1]], 'the knob, moved last');
  close(shapeAt(takes[0].shapes[0], 22.9, 1), 0.9);
  // Then the fader, after the knob: the fader alone. Its phrase began at 20 and ran to 20.5 - two
  // cycles, one ago. A source holds its value until its next message: still at 20.4, stepped by 20.6.
  sec = 51; feedOsc('/1/fader3', [0.95]); feedOsc('/1/fader3', [0.9]);
  sec = 52;
  const [fader, ...rest] = captureMotion();
  assert.equal(rest.length, 0);
  assert.deepEqual([fader.at, fader.kind, fader.source, fader.ago], [2200, 'osc', true, 1]);
  assert.equal(fader.cycles, 1, 'cycle 25.5, a phrase of its own: the move at 20.5 is a phrase before');
  close(shapeAt(fader.shapes[0], 25.4, 1), 0.9);
  // And the macro knob, last of all.
  sec = 53; setMacro(4, 0.3); // cycle 26.5
  sec = 54;
  const [mac] = captureMotion();
  assert.deepEqual([mac.at, mac.kind, mac.ago], [2280, 'macro', 1]);
  close(shapeAt(mac.shapes[0], 26.4, 1), 0.6); close(shapeAt(mac.shapes[0], 26.6, 1), 0.3);
});

test('capture: a source read on a stopped deck, or read by nobody, makes no take', () => {
  clearCaptureHistory();
  useClock();
  beginWidgets('b');
  _at(2400, macro(5));
  takeWidgets();
  sec = 60; setMacro(5, 0.2);
  sec = 61; setMacro(5, 0.9);
  setMacro(6, 0.9); // read nowhere
  assert.deepEqual(captureMotion(), []);
  decks.b = (s) => s * CPS;
  const [take] = captureMotion();
  assert.equal(take.deck, 'b');
  assert.equal(take.at, 2400);
  decks.b = () => null;
  setMotionClock(null);
});

test('a knob on a curve records its position along it, and plays the take back through it', () => {
  takeMotionTakes();
  clearCaptureHistory();
  beginWidgets('a');
  const sig = _input([3000, -1], 'knob', 20, 20, 20000, { curve: 'exp' })._record(3020, { cycles: 1 });
  const plain = _input([3040, -1], 'knob', 20, 20, 20000, { curve: 'exp' });
  takeWidgets();
  poll(sig, 5); poll(plain, 5);
  poll(sig, 5.45); poll(plain, 5.45);
  setWidgetValue('a', 3000, 2000); // position 2/3
  setWidgetValue('a', 3040, 2000);
  poll(sig, 5.5); poll(plain, 5.5);
  releaseWidget('a', 3000);
  poll(sig, 5.55); poll(plain, 5.55);
  const [take] = takeMotionTakes();
  close(shapeAt(take.shapes[0], 5.9, 1), 2 / 3, 0.01);
  close(at(sig, 6.9), 2000, 20); // the loop plays back through the curve
  close(at(sig, 6.1), 20, 1);
  // The header's capture of the plain one: the same position space.
  poll(plain, 9.5);
  const [cap] = captureMotion();
  assert.equal(cap.at, 3040);
  close(shapeAt(cap.shapes[0], 5.9, 1), 2 / 3, 0.01);
});

test('capture: a device control moved by hand comes back as a param take, with its range and curve', () => {
  clearCaptureHistory();
  useClock();
  const { feedParamMove } = core;
  const cutoff = { deck: 'a', trackId: 'pad', slot: 1, id: 'cutoff', name: 'Cutoff', min: 20, max: 20000, curve: 'exp', curveExp: null, step: null, widget: 'knob' };
  sec = 80; feedParamMove({ ...cutoff, value: 200 }); // cycle 40, position 1/3
  sec = 81; feedParamMove({ ...cutoff, value: 2000 }); // cycle 40.5, position 2/3
  sec = 82; feedParamMove({ deck: 'b', trackId: 'b:lead', slot: 0, id: 'on', name: 'On', min: 0, max: 1, widget: 'toggle', value: 1 }); // deck B is stopped
  sec = 90;
  const takes = captureMotion();
  assert.equal(takes.length, 1);
  const [t] = takes;
  assert.equal(t.source, 'param');
  assert.equal(t.deck, 'a');
  assert.equal(t.trackId, 'pad');
  assert.equal(t.slot, 1);
  assert.equal(t.name, 'Cutoff');
  assert.deepEqual([t.min, t.max, t.curve, t.widget, t.value], [20, 20000, 'exp', 'knob', 2000]);
  close(shapeAt(t.shapes[0], 40.4, 1), 1 / 3, 0.01);
  close(shapeAt(t.shapes[0], 40.6, 1), 2 / 3, 0.01);
  setMotionClock(null);
});

test('a take named before its shape is built says nothing when probed, and plays it once it is there', () => {
  takeMotionTakes();
  const { out, said } = quiet(() => {
    beginWidgets('a');
    const sig = _input([3100, -1], 'knob', 0.2)._record(3120, { cycles: 1, take: 'later' });
    takeWidgets();
    at(sig, 0); // a build-time probe, as .param() makes to see whether a value is steady
    _shape('later', '0,1 1,1');
    return sig;
  });
  assert.deepEqual(said, []);
  close(poll(out, 2.5), 1, 0.01);
  const { said: polled } = quiet(() => poll(_input([3140, -1], 'knob', 0.2)._record(3160, { take: 'never' }), 1));
  assert.equal(polled.length, 1, 'a poll that finds no shape still says so');
});

test('a recording control reports what its take is playing, for the editor to draw it there', () => {
  takeMotionTakes();
  clearCaptureHistory();
  beginWidgets('a');
  const sig = _input([3200, -1], 'knob', 0.2)._record(3220, { cycles: 1 });
  const { recording } = takeWidgets();
  assert.deepEqual(recording, [3200], 'the report names the control, not the .record( call');
  assert.deepEqual(core.motionPlaying('a'), {}, 'nothing played yet');
  poll(sig, 5); poll(sig, 5.45);
  setWidgetValue('a', 3200, 0.8);
  poll(sig, 5.5);
  assert.deepEqual(core.motionPlaying('a'), {}, 'the hand is on it');
  releaseWidget('a', 3200);
  poll(sig, 5.55);
  poll(sig, 6.7);
  const played = core.motionPlaying('a');
  assert.deepEqual(Object.keys(played), ['3200']);
  close(played[3200][0], 0.8, 0.02);
  at(sig, 6.1); // a display's read changes nothing
  close(core.motionPlaying('a')[3200][0], 0.8, 0.02);
  assert.deepEqual(core.motionPlaying('b'), {});
});

test('a touch shorter than the loop punches in: the stretch touched is overwritten, the rest of the take kept', () => {
  const { punchPoints } = core;
  const existing = parseShapePoints('0,0 0.5,0 0.5,1 1,1'); // low for the first half, high for the second
  // The hand sets 0.5 from cycle 4.2 to 4.3, over a 1-cycle loop.
  const samples = [[4.15, 0], [4.2, 0.5], [4.25, 0.5], [4.3, 0.5]];
  const out = punchPoints(existing, samples, 4.15, 4.3, 1);
  const y = (x) => sampleShape(out, x);
  close(y(0.1), 0); close(y(0.2), 0.5); close(y(0.25), 0.5); close(y(0.3), 0.5); close(y(0.4), 0); close(y(0.75), 1);
  // Wrapping the loop's end: a touch from 4.9 to 5.1 lands on 0.9..1 and 0..0.1.
  const wrap = punchPoints(existing, [[4.9, 1], [4.95, 0.5], [5.05, 0.5], [5.1, 0.5]], 4.9, 5.1, 1);
  const w = (x) => sampleShape(wrap, x);
  close(w(0.95), 0.5); close(w(0.05), 0.5); close(w(0.3), 0); close(w(0.7), 1);
});

test('through .record(): a second touch keeps the loop and overwrites what it touched; a long one replaces it', () => {
  takeMotionTakes();
  clearRolls();
  _shape('held', '0,0 0.5,0 0.5,1 1,1');
  beginWidgets('a');
  const sig = _input([3300, -1], 'knob', 0)._record(3320, { cycles: 1, take: 'held' });
  takeWidgets();
  close(poll(sig, 6.75), 1);
  // A short touch in the low half.
  poll(sig, 7.15);
  setWidgetValue('a', 3300, 0.5);
  poll(sig, 7.2); poll(sig, 7.25);
  releaseWidget('a', 3300);
  poll(sig, 7.3);
  const [take] = takeMotionTakes();
  const y = (x) => shapeAt(take.shapes[0], x, 1);
  close(y(0.05), 0); close(y(0.22), 0.5); close(y(0.4), 0); close(y(0.8), 1, 0.01);
  close(at(sig, 8.8), 1, 0.01); // the loop still has its high half
  close(at(sig, 8.22), 0.5);
  // A touch longer than the loop replaces the whole take.
  for (let p = 9; p < 10.3; p += 0.05) { setWidgetValue('a', 3300, 0.9); poll(sig, Math.round(p * 100) / 100); }
  releaseWidget('a', 3300);
  poll(sig, 10.35);
  const [whole] = takeMotionTakes();
  close(shapeAt(whole.shapes[0], 0.8, 1), 0.9); close(shapeAt(whole.shapes[0], 0.2, 1), 0.9);
});

test('capture: the window is the whole cycles the movement covers, made the nearest power of two - a move from 7.2 to 9.3 is four cycles from 7', () => {
  clearCaptureHistory();
  beginWidgets('a');
  const sig = _input([3400, -1], 'knob', 0.2);
  takeWidgets();
  // Moving from 7.2 to 9.3, then still for a phrase.
  play(sig, 3400, 6, 14, (p) => (p >= 7.2 && p < 9.3 ? 0.2 + (p - 7.2) * 0.3 : undefined));
  const [t] = captureMotion();
  assert.equal(t.cycles, 4, 'cycles 7, 8 and 9 - three, halfway between two and four - made four');
  // The take starts at cycle 7 and loops in step: what was played at 8.2 plays at 12.2, and the
  // last value is held through the fourth cycle.
  close(shapeAt(t.shapes[0], 7.2, 4), 0.2, 0.02);
  close(shapeAt(t.shapes[0], 8.2, 4), 0.5, 0.03);
  close(shapeAt(t.shapes[0], 9.3, 4), 0.83, 0.03);
  close(shapeAt(t.shapes[0], 10.5, 4), 0.83, 0.03);
  close(shapeAt(t.shapes[0], 12.2, 4), 0.5, 0.03);
});

test('capture: a take nearer the shorter power of two keeps the end of the movement', () => {
  clearCaptureHistory();
  beginWidgets('a');
  const sig = _input([3420, -1], 'knob', 0);
  takeWidgets();
  // Moving from 2.2 to 6.5 - cycles 2 to 6, five of them - then still for a phrase.
  play(sig, 3420, 1, 12, (p) => (p >= 2.2 && p < 6.5 ? (p - 2.2) / 5 : undefined));
  const [t] = captureMotion();
  assert.equal(t.cycles, 4, 'five is nearer four than eight');
  close(shapeAt(t.shapes[0], 3.1, 4), 0.18, 0.02); // the take is cycles 3 to 7
  close(shapeAt(t.shapes[0], 6.4, 4), 0.84, 0.02);
  // Six cycles, from 2 to 8, is halfway between four and eight: eight.
  clearCaptureHistory();
  play(sig, 3420, 13, 24, (p) => (p >= 13.2 && p < 18.5 ? (p - 13.2) / 6 : undefined));
  assert.equal(captureMotion()[0].cycles, 8);
});

test('a take keeps its own length: a longer .record() pads it with its last value, a shorter one cuts it', () => {
  const { fitTake, _shape, lookupShape } = core;
  clearRolls();
  _shape('three', '0,0 1,1', { cycles: 3 }); // a ramp over three cycles
  const pts = lookupShape('three', null);
  assert.equal(pts.cycles, 3);
  const padded = fitTake(pts, 4);
  close(sampleShape(padded, 0.375), 0.5); // cycle 1.5 of 4: halfway up the ramp
  close(sampleShape(padded, 0.75), 1); // the ramp ends at cycle 3...
  close(sampleShape(padded, 0.9), 1); // ...and holds through the fourth
  const cut = fitTake(pts, 2);
  close(sampleShape(cut, 0.5), 1 / 3); // cycle 1 of 2 is a third of the way up
  close(sampleShape(cut, 1), 2 / 3); // the loop ends partway through the take
  assert.equal(fitTake(pts, 3), pts, 'the same length: untouched');
  assert.equal(fitTake(parseShapePoints('0,0 1,1'), 4).cycles, undefined, 'no length of its own: the loop\'s');
  // Through .record(): the three-cycle take in a four-cycle call.
  beginWidgets('a');
  const sig = _input([3500, -1], 'knob', 0)._record(3520, { cycles: 4, take: 'three' });
  takeWidgets();
  close(poll(sig, 1.5), 0.5); close(poll(sig, 3.5), 1); close(poll(sig, 5.5), 0.5);
});

// ------------------------------------------------------------------------------- read by the pattern

// A control a pattern reads as an argument - `note("c3*4").add(knob(0, 0, 7, 1))`, `.ply(knob())` -
// is read while the scheduler works out the steps it sends, not by its parameter poll. What is
// heard there is what is kept, and a take of it plays the same notes back.

// A track on a clock that moves only when told: `turn(cycle)` sets the knob at `at` before each
// tick, and every note sent comes back as `[cycle, note]`, at the cycle it sounds.
function playTrack(pattern, at, toCycle, turn = () => undefined) {
  const { Transport } = core;
  let now = 100;
  const sent = [];
  const engine = new Proxy({ getTime: () => now }, {
    get: (t, p) => (p in t ? t[p] : p === 'noteOn' ? (tid, nt, vel, when) => sent.push([(when - 100) * CPS, nt]) : () => {}),
  });
  const transport = new Transport(() => now, { cps: CPS, paused: true });
  transport.stop();
  transport.start();
  const sched = new Scheduler(engine, { transport, trackId: 't' });
  sched.setPattern(pattern);
  sched.start(0);
  clearInterval(sched._timer); // ticked by hand below
  for (; now < 100 + toCycle / CPS; now += 0.03) {
    const v = turn(transport.cycleAt(now));
    if (v !== undefined) setWidgetValue('a', at, v);
    sched._tick();
  }
  sched.stop();
  transport.dispose();
  return sent;
}

// The notes from `from` for `cycles` cycles, as `phase:note` where phase is the cycle mod `cycles`.
const notesIn = (sent, from, cycles) => sent
  .filter(([c]) => c >= from - 1e-6 && c < from + cycles - 1e-6)
  .map(([c, nt]) => `${(Math.round((c - from) * 1000) / 1000)}:${nt}`);

// Captures a stepped knob turned while `build(knob)` plays, then plays the take back from the code
// the editor would write - the knob, `.record({ cycles, take })` on it, and the take's definition.
function captureAndReplay(build, { value, min, max, step, turn, at }) {
  clearCaptureHistory();
  clearRolls();
  beginWidgets('a');
  const knob = _input([at, -1], 'knob', value, min, max, step);
  takeWidgets();
  const heard = playTrack(build(knob), at, 12, turn);
  const takes = captureMotion();
  assert.equal(takes.length, 1, 'the knob read as an argument is captured');
  const [t] = takes;
  assert.equal(t.at, at);
  beginWidgets('a');
  _shape('arg-take', t.shapes[0], { cycles: t.cycles });
  const recorded = _input([at, -1], 'knob', value, min, max, step)._record(at + 40, { cycles: t.cycles, take: 'arg-take' });
  takeWidgets();
  const replay = playTrack(build(recorded), at, 12);
  return { t, heard, replay };
}

test('capture: a stepped knob read as a pattern argument comes back as a take that plays the notes heard', () => {
  const { t, heard, replay } = captureAndReplay((k) => note(core.mini('48*4', 0)).add(k).synth('W'), {
    at: 4000, value: 0, min: 0, max: 7, step: 1,
    turn: (c) => (c < 2 ? undefined : c < 2.3 ? 2 : c < 2.6 ? 5 : c < 3.1 ? 3 : c < 4 ? 7 : undefined),
  });
  assert.equal(t.cycles, 2, 'the two cycles it was turned through');
  const start = 2;
  const want = notesIn(heard, start, t.cycles);
  assert.deepEqual(want, ['0:48', '0.25:50', '0.5:53', '0.75:51', '1:51', '1.25:55', '1.5:55', '1.75:55'], 'what was heard');
  // The take loops in step with the transport from its start: every pass plays those notes.
  for (const from of [start, start + t.cycles, start + 2 * t.cycles]) assert.deepEqual(notesIn(replay, from, t.cycles), want, `the pass from ${from}`);
  assert.ok(replay.every(([, nt]) => Number.isInteger(nt)), 'a stepped knob\'s take plays whole steps');
});

test('capture: a take that does not start on a multiple of its length plays its first step on its first position', () => {
  // Turned through cycles 2, 3 and 4: three cycles, made a four-cycle take from cycle 2, which
  // loops from 2, 6, 10 - so the window's start sits inside the stored shape, and the read at
  // exactly that position (cycle 6.0, 10.0, ...: .struct() reads its value at each step's start) is
  // the window's first value, not its last.
  const { t, heard, replay } = captureAndReplay((k) => core.n(k).struct(core.mini('x*4', 0)).synth('W'), {
    at: 4050, value: 0, min: 0, max: 7, step: 1,
    turn: (c) => (c < 2 ? undefined : c < 2.6 ? 2 : c < 3.6 ? 5 : c < 4.3 ? 3 : c < 5 ? 6 : undefined),
  });
  assert.equal(t.cycles, 4);
  const want = notesIn(heard, 2, 4);
  assert.equal(want[0], '0:0', 'cycle 2 starts on the value it held');
  assert.equal(want[want.length - 1], '3.75:6', 'and ends somewhere else');
  for (const from of [2, 6]) assert.deepEqual(notesIn(replay, from, 4), want, `the pass from ${from}`);
});

test('capture: a knob read once a cycle by .fast() keeps the cycle it was heard in, and plays it back', () => {
  const { t, heard, replay } = captureAndReplay((k) => note(core.mini('60 62', 0)).fast(k).synth('W'), {
    at: 4100, value: 1, min: 1, max: 4, step: 1,
    turn: (c) => (c < 2 ? undefined : c < 2.3 ? 2 : c < 3.6 ? 3 : c < 4 ? 4 : undefined),
  });
  // Read at each cycle's start: 3 is first heard at cycle 3 and 4 at cycle 4, so the take holds both.
  const counts = (sent, c) => sent.filter(([p]) => p >= c - 1e-6 && p < c + 1 - 1e-6).length;
  assert.equal(counts(heard, 4), 8, 'fast 4 in cycle 4');
  // The take loops in step with the transport: each cycle plays what the cycle of the take at its
  // place heard - cycle 3's fast 3 on odd cycles, cycle 4's fast 4 on even ones.
  assert.equal(t.cycles, 2);
  for (let c = 6; c < 12; c++) assert.equal(counts(replay, c), counts(heard, c % 2 === 0 ? 4 : 3), `cycle ${c}`);
});

test('a read by the pattern for a step that is not sent is not kept: only the steps the clock reaches are heard', () => {
  const { withStepReads, createStepReads, stepHeard } = core;
  clearCaptureHistory();
  beginWidgets('a');
  const knob = _input([4200, -1], 'knob', 0, 0, 7, 1);
  takeWidgets();
  const state = createStepReads();
  // A whole cycle read ahead, each tick, with a step sent only at its start: the reads at the other
  // positions - ahead of the clock, and read again by later ticks - are not kept.
  for (let tick = 0; tick < 40; tick++) {
    const from = tick * 0.25;
    if (tick === 20) setWidgetValue('a', 4200, 5);
    withStepReads(state, from, () => {
      for (const p of [0, 0.25, 0.5, 0.75]) knob.sample(0, 1, Math.floor(from) + p);
      stepHeard(from, from + 0.25, 0);
    });
  }
  for (let tick = 40; tick < 60; tick++) withStepReads(state, tick * 0.25, () => {});
  const [t] = captureMotion();
  // Turned at tick 20 (cycle 5): heard from there, in a take that starts at cycle 5.
  assert.equal(t.cycles, 1);
  close(shapeAt(t.shapes[0], 5, 1), 5 / 7, 0.002);
  // Reads with nobody sending a step keep nothing.
  clearCaptureHistory();
  withStepReads(createStepReads(), 0, () => knob.sample(0, 1, 0.5));
  assert.deepEqual(captureMotion(), []);
});

test('.record() on a knob read by the pattern records what the steps heard', () => {
  clearCaptureHistory();
  clearRolls();
  takeMotionTakes();
  beginWidgets('a');
  const k = _input([4300, -1], 'knob', 0, 0, 7, 1)._record(4340, { cycles: 1 });
  takeWidgets();
  playTrack(note(core.mini('48*4', 0)).add(k).synth('W'), 4300, 8, (c) => (c >= 3 && c < 3.5 ? 4 : undefined));
  const out = takeMotionTakes();
  assert.equal(out.length, 1, 'a take, from the steps alone - nothing polls this knob');
  assert.equal(out[0].at, 4340);
  // .add() reads its argument in the middle of each step. The step at 3.0 was sent before the knob
  // turned, so 4 is first heard by the read at 3.375: the take is cycle 3, 0 up to just before that
  // read and 4 from it - a step, not a glide.
  const pts = parseShapePoints(out[0].shapes[0]);
  const v = (x) => sampleShape(pts, x) * 7;
  close(v(0.125), 0, 0.01);
  close(v(0.36), 0, 0.01);
  close(v(0.375), 4, 0.01);
  close(v(0.875), 4, 0.01);
  // Played back where the pattern reads it, each step plays what it played.
  assert.deepEqual([3.125, 3.375, 3.625, 3.875].map((c) => k.sample(c / CPS, CPS, c)), [0, 4, 4, 4]);
});

test('a stepped knob\'s take plays whole steps even where its shape glides', () => {
  clearRolls();
  beginWidgets('a');
  _shape('glide', '0,0 1,1');
  const sig = _input([4400, -1], 'knob', 0, 0, 7, 1)._record(4440, { cycles: 1, take: 'glide' });
  takeWidgets();
  assert.deepEqual([0, 0.2, 0.5, 0.64, 0.99].map((p) => at(sig, p)), [0, 1, 4, 4, 7]);
  // ...and read with no position, as a pattern reading its argument at a moment does: t * cps.
  assert.equal(sig.sample(0.5, 1), 4);
});

// ------------------------------------------------------------------------------- read by a modulator

// A control inside a modulator's arguments - env({ decay: knob() }), lfo(shape, { rate: knob() }),
// a bound of .range() - is read where the scheduler sends the modulator, and again whenever it
// moves (the engine runs the modulator from the numbers it is sent). That is where it is heard, so
// that is where it is captured, and a take of it re-sends the same numbers at the same places.

// Plays `pattern` like playTrack, keeping every call to the engine's `method` as
// `[cycle, ...args]`, at the cycle it was sent.
function playSends(pattern, at, toCycle, method, turn = () => undefined) {
  const { Transport } = core;
  let now = 100;
  const sent = [];
  const engine = new Proxy({ getTime: () => now }, {
    get: (t, p) => (p in t ? t[p] : p === method ? (...args) => sent.push([(now - 100) * CPS, ...args]) : () => {}),
  });
  const transport = new Transport(() => now, { cps: CPS, paused: true });
  transport.stop();
  transport.start();
  const sched = new Scheduler(engine, { transport, trackId: 't' });
  sched.setPattern(pattern);
  sched.start(0);
  clearInterval(sched._timer);
  for (; now < 100 + toCycle / CPS; now += 0.03) {
    const v = turn(transport.cycleAt(now));
    if (v !== undefined) setWidgetValue('a', at, v);
    sched._tick();
  }
  sched.stop();
  transport.dispose();
  return sent;
}

// The value the last send at or before `pos` carried (`pick` reads it out of the send's args).
const sentAt = (sends, pos, pick) => {
  let v;
  for (const s of sends) if (s[0] <= pos + 1e-9) v = pick(s);
  return v;
};

// Captures a knob (`knobArgs` as _input takes them after the kind) turned while `build(knob)`
// plays, then plays the take back from the code the editor would write. Returns the take and, for
// `method`, the sends heard and the sends replayed.
function captureModulated(build, method, { at, knobArgs, turn, toCycle = 12 }) {
  clearCaptureHistory();
  clearRolls();
  beginWidgets('a');
  const knob = _input([at, -1], 'knob', ...knobArgs);
  takeWidgets();
  const heard = playSends(build(knob), at, toCycle, method, turn);
  const takes = captureMotion();
  assert.equal(takes.length, 1, 'the knob inside the modulator is captured');
  const [t] = takes;
  assert.equal(t.at, at);
  beginWidgets('a');
  _shape(`mod-take-${at}`, t.shapes[0], { cycles: t.cycles });
  const recorded = _input([at, -1], 'knob', ...knobArgs)._record(at + 40, { cycles: t.cycles, take: `mod-take-${at}` });
  takeWidgets();
  const replay = playSends(build(recorded), at, toCycle, method);
  return { t, heard, replay };
}

// Every pass of the take, from `start`, re-sends what was heard over its window.
function assertReplays({ t, heard, replay }, start, pick, eps = 0.01) {
  for (let k = 1; k <= 2; k++) {
    for (let p = 0.02; p < t.cycles; p += 0.05) {
      const want = sentAt(heard, start + p, pick);
      const got = sentAt(replay, start + k * t.cycles + p, pick);
      assert.ok(Math.abs(got - want) <= eps, `pass ${k}, ${p.toFixed(2)} cycles in: sent ${got}, heard ${want}`);
    }
  }
}

test('capture: a knob on an env() decay is captured where it is sent, and its take re-sends the decays heard', () => {
  const r = captureModulated((k) => s(core.mini('bd*4', 0)).fx('Q').param('Cutoff', env({ attack: 0, decay: k, sustain: 0.42 })), 'setParamEnv', {
    at: 4500, knobArgs: [0.16],
    turn: (c) => (c >= 2 && c < 3.5 ? 0.16 + (c - 2) * 0.4 : undefined),
  });
  assert.equal(r.t.cycles, 2, 'the two cycles it was turned through');
  const decay = (send) => send[4].decay;
  assert.ok(Math.abs(sentAt(r.heard, 3.4, decay) - 0.72) < 0.01, 'the decay moved as heard');
  assertReplays(r, 2, decay);
  // ...and the replay moves the decay through the take, not just its ends.
  const passed = new Set(r.replay.filter(([c]) => c >= 4 && c < 6).map(decay).map((v) => v.toFixed(2)));
  assert.ok(passed.size > 20, `the decay sweeps on replay (${passed.size} values)`);
});

test('capture: a stepped knob on an env() time replays whole steps', () => {
  const r = captureModulated((k) => s(core.mini('bd*4', 0)).fx('Q').param('Cutoff', env({ attack: k, decay: 0.2 })), 'setParamEnv', {
    at: 4550, knobArgs: [0, 0, 4, 1],
    turn: (c) => (c < 2 ? undefined : c < 2.4 ? 1 : c < 3.2 ? 3 : c < 4 ? 2 : undefined),
  });
  const attack = (send) => send[4].attack;
  assertReplays(r, 2, attack, 1e-9);
  assert.ok(r.replay.every((send) => Number.isInteger(attack(send))), 'whole steps only');
});

test('capture: a knob on a modulator\'s bound - env() max, lfo() .range(), a midicc() range - is captured and replayed', () => {
  const turn = (c) => (c >= 2 && c < 3 ? 0.5 + (c - 2) * 0.4 : undefined);
  const base = s(core.mini('bd*4', 0)).fx('Q');
  const max = (send) => send[4].max;
  const min = (send) => send[4].min;
  assertReplays(captureModulated((k) => base.param('Cutoff', env({ decay: 0.2, max: k })), 'setParamEnv', { at: 4600, knobArgs: [0.5], turn }), 2, max);
  assertReplays(captureModulated((k) => base.param('Cutoff', lfo('0,0 1,1').range(0, k)), 'setParamLFO', { at: 4650, knobArgs: [0.5], turn }), 2, max);
  assertReplays(captureModulated((k) => base.param('Cutoff', midicc('ctl')(74).range(k, 1)), 'setParamCC', { at: 4700, knobArgs: [0.5], turn }), 2, min);
});

test('capture: a knob on an lfo() rate is captured as the rates sent, and its take sends them again', () => {
  // A rate is read once per stretch of the grid, as the clock comes up to it: what is heard is the
  // rate each stretch was sent with - cycle 2 at 2, cycle 3 at 4 - which is what the take keeps.
  const r = captureModulated((k) => s(core.mini('bd*4', 0)).fx('Q').param('Cutoff', lfo('0,0 1,1', { rate: k })), 'anchorParamLFO', {
    at: 4750, knobArgs: [1, 1, 4, 1],
    turn: (c) => (c < 1.5 ? undefined : c < 2.5 ? 2 : c < 3.5 ? 4 : undefined),
  });
  // Each anchor lands at the time it carries, a lookahead after it is sent.
  const landed = (sends) => sends.map((x) => [(x[5] - 100) * CPS, ...x.slice(1)]);
  const [heard, replay] = [landed(r.heard), landed(r.replay)];
  const rate = (send) => send[6] / CPS; // sent in Hz
  assert.deepEqual([1.5, 2.5, 3.5].map((c) => sentAt(heard, c, rate)), [1, 2, 4], 'the rate moved as heard');
  assert.equal(r.t.cycles, 2);
  assertReplays({ ...r, heard, replay }, 2, rate, 1e-6);
});

test('capture: a knob on .smooth()\'s fall time is captured, read where its control is polled', () => {
  clearCaptureHistory();
  beginWidgets('a');
  const level = _input([4800, -1], 'knob', 0.5);
  const fall = _input([4810, -1], 'knob', 0.3);
  takeWidgets();
  playSends(s(core.mini('bd*4', 0)).fx('Q').param('Cutoff', level.smooth(0.1, fall)), 4810, 6, 'setParam', (c) => (c >= 2 && c < 3 ? 0.3 + (c - 2) : undefined));
  const takes = captureMotion();
  assert.deepEqual(takes.map((t) => t.at), [4810]);
});
