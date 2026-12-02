// Rhythm tools: the euclid functions, .pace() (steps per cycle apart from a pattern's own count),
// .ply()'s ratchet options, the shift register clocked per step,
// .bit(), .smooth(rise, fall) and a live-safe .seg().

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  s, n, note, mini, Signal, steps, sliders, shiftreg, acid, euclid,
  injectLocations, beginWidgets, takeWidgets, setWidgetValue, setMotionClock, withPressWindow, setPatternWarn,
} = core;

let now = 0;
setMotionClock({ now: () => now, cycleAt: (_deck, sec) => sec });

function evalLines(code, base = 0, deck = 'a') {
  const out = injectLocations(code, base);
  const names = Object.keys(core);
  const values = names.map((k) => core[k]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { out, sigs, widgets: takeWidgets() };
}

const r = (x) => Math.round(x * 1e6) / 1e6;
const onsets = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((st) => st.value != null && !st.cont).map((st) => r(st.start));
const spans = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((st) => st.value != null).map((st) => [r(st.start), r(st.end), !!st.cont]);
const values = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((st) => st.value != null && !st.cont).map((st) => st.value);
const scheduled = (from, to, fn) => withPressWindow({ deck: 'a', from, to, posAt: (c) => c }, fn);

function quiet(fn) {
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    return { result: fn(), said };
  } finally {
    setPatternWarn(null);
  }
}

// ------------------------------------------------------------------------------------- euclid

// A pattern's events for one cycle, as mini's own test reads them.
const events = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((st) => st.value != null)
  .map((st) => [r(st.start), r(st.end), st.value, !!st.cont]);

test('euclid: pulses over steps, each hit held to the next, the last to the end of the cycle', () => {
  assert.deepEqual(spans(s('bd').euclid(3, 8)), [[0, 0.375, false], [0.375, 0.75, false], [0.75, 1, false]]);
  assert.deepEqual(values(s('bd').euclid(3, 8)), ['bd', 'bd', 'bd']);
  assert.deepEqual(onsets(s('bd').euclid(0, 8)), []);
});

test('euclid: the Bjorklund layout', () => {
  assert.deepEqual(onsets(s('bd').euclid(5, 8)).map((o) => o * 8), [0, 2, 3, 5, 6]);
  assert.deepEqual(onsets(s('bd').euclid(7, 16)).map((o) => o * 16), [0, 3, 5, 7, 10, 12, 14]);
});

test('euclid: rotation turns the hits later; nothing rings over the seam', () => {
  assert.deepEqual(spans(s('bd').euclid(3, 8, 2)), [[0, 0.25, false], [0.25, 0.625, false], [0.625, 1, false]]);
  assert.deepEqual(spans(s('bd').euclid(3, 8, 1)), [[0.125, 0.5, false], [0.5, 0.875, false], [0.875, 1, false]]);
  assert.deepEqual(onsets(s('bd').euclid(3, 8, 8)), onsets(s('bd').euclid(3, 8)));
});

test('euclid: negative pulses play the steps the hits leave out', () => {
  assert.deepEqual(onsets(s('bd').euclid(-3, 8)), [0.125, 0.25, 0.5, 0.625, 0.875]);
});

test('euclid: mini\'s ".e()" and .euclid() play the same events, held and rotated', () => {
  for (const [p, st, rot] of [[3, 8, 0], [5, 8, 3], [7, 16, 2], [-3, 8, 1], [11, 16, 13], [9, 16, 6]]) {
    assert.deepEqual(events(n('0').euclid(p, st, rot)), events(n(`0.e(${p},${st},${rot})`)), `(${p},${st},${rot})`);
  }
  // The values are the pattern's, mixed in as mini mixes them: a change inside a hit is an event.
  assert.deepEqual(events(n('0 1').euclid(3, 8)), events(n('[0 1].e(3,8)')));
  assert.deepEqual(events(n('<0 [1 2]>').euclid(3, 8, 2), 1), events(n('<0 [1 2]>.e(3,8,2)'), 1));
  // Patterned arguments by the cycle, as mini reads them.
  for (const c of [0, 1, 2, 3]) {
    assert.deepEqual(events(n('0').euclid(mini('<3 5>', 0), 8, mini('<0 2 1>', 0)), c), events(n('0.e(<3 5>,8,<0 2 1>)'), c), `cycle ${c}`);
  }
});

test('euclid: every argument a pattern - by the cycle, within it, or a signal; a rest lays nothing', () => {
  const alt = s('bd').euclid(mini('<3 5>', 0), 8);
  assert.deepEqual(onsets(alt, 0), [0, 0.375, 0.75]);
  assert.equal(onsets(alt, 1).length, 5);
  // "3 5": the first half lays (3,8)'s hits, the second (5,8)'s.
  assert.deepEqual(onsets(s('bd').euclid(mini('3 5', 0), 8)), [0, 0.375, 0.625, 0.75]);
  let pulses = 3;
  const knobbed = s('bd').euclid(new core.Sig(() => pulses), mini('16', 0), mini('0', 0));
  assert.equal(onsets(knobbed).length, 3);
  pulses = 7;
  assert.equal(onsets(knobbed).length, 7);
  assert.deepEqual(onsets(s('bd').euclid(3, 8, mini('<0 2>', 0)), 1), [0, 0.25, 0.625]);
  assert.deepEqual(onsets(s('bd').euclid(mini('<3 ~>', 0), 8), 1), []);
});

test('euclid: the patterned arguments light with the hits they lay', () => {
  const sig = s('bd').euclid(mini('<3 5>', 100), 8);
  assert.ok(sig.stepsForCycle(0).every((st) => st.locs.some((l) => l[0] === 101)));
});

test('euclid at the head of a chain: on the default note, its third argument the rotation', () => {
  assert.deepEqual(events(euclid(3, 8)), events(note(60).euclid(3, 8)));
  assert.deepEqual(events(euclid(3, 8, 2)), events(note(60).euclid(3, 8, 2)));
  const { sigs } = evalLines('euclid(3, 8).s("bd")\nn("0 2").euclid("<3 5>", 8, 1)');
  assert.deepEqual(onsets(sigs[0]), [0, 0.375, 0.75]);
  assert.deepEqual(onsets(sigs[1]).map((o) => o * 8), [1, 4, 7]);
});

// --------------------------------------------------------------------------------------- pace

test('pace: a mini string at n steps a cycle, drifting against the bar', () => {
  const sig = s('a b c').pace(4);
  assert.deepEqual(values(sig, 0), ['a', 'b', 'c', 'a']);
  assert.deepEqual(values(sig, 1), ['b', 'c', 'a', 'b']);
  assert.equal(sig.stepCount, 4);
  // As userland writes it, the target a mini string: the same notes.
  assert.deepEqual(values(s('a b c').pace(mini('4', 0)), 1), ['b', 'c', 'a', 'b']);
  // "a@3 b" counts four steps, so pace(4) leaves it as it is.
  assert.deepEqual(spans(s('a@3 b').pace(4)), spans(s('a@3 b')));
});

test('pace: a step count is a sequence\'s weights, a stack\'s common multiple', () => {
  assert.equal(mini('a b c').stepCount, 3);
  assert.equal(mini('a!3 b').stepCount, 4);
  assert.equal(mini('<a b c>').stepCount, 1);
  assert.equal(mini('a b, c d e').stepCount, 6);
  assert.equal(s('bd').ply(4).stepCount, 4);
  assert.equal(s('bd').seg(8).stepCount, 8);
  assert.equal(s('bd').struct(mini('1 ~ 1', 0)).stepCount, 3);
  assert.equal(s('bd').gain(0.5).stepCount, 1);
});

test('pace: a twelve-cell steps() row at sixteen a cycle comes round every three quarters of a bar', () => {
  const row = 'x . . x . . x . . . x .';
  const { sigs } = evalLines(`steps("${row}").pace(16)`);
  const sig = sigs[0];
  const hits = (c) => onsets(sig, c).map((o) => Math.round(o * 16));
  assert.deepEqual(hits(0), [0, 3, 6, 10, 12, 15]);
  // Cycle 1 starts on cell 4 of the row (16 mod 12).
  assert.deepEqual(hits(1), [2, 6, 8, 11, 14]);
  // Three cycles hold four passes of the row exactly.
  const all = [0, 1, 2].flatMap((c) => hits(c).map((h) => h + c * 16));
  assert.equal(all.length, 4 * 4);
});

test('pace: a widget row edited as it plays changes its count', () => {
  const { sigs, out } = evalLines('steps("x . . .").pace(8)');
  const at = Number(/_input\(\[(\d+)/.exec(out)[1]);
  assert.deepEqual(onsets(sigs[0]).map((o) => o * 8), [0, 4]);
  setWidgetValue('a', at, 'x . . . . . . .');
  assert.deepEqual(onsets(sigs[0]).map((o) => o * 8), [0]);
});

test('pace: sliders(), shiftreg() and acid() rows count their cells', () => {
  const { sigs } = evalLines('sliders("0.1 0.2 0.3").pace(6)\nshiftreg("x . . x . .").pace(12)\nacid("0 0.5 0.25 0.75").pace(8)');
  assert.deepEqual(values(sigs[0]), [0.1, 0.2, 0.3, 0.1, 0.2, 0.3]);
  assert.equal(sigs[1].stepsForCycle(0).length, 12);
  assert.equal(onsets(sigs[2]).length, 8);
  // Outside an evaluation the counts are plain numbers.
  assert.equal(steps('x . x').stepCount, 3);
  assert.equal(sliders('0 1').stepCount, 2);
  assert.equal(acid('0 0.5 0.25').stepCount, 3);
});

test('pace: a euclid counts its steps, a patterned target paces by the cycle', () => {
  const e = s('bd').euclid(3, 8);
  assert.equal(e.stepCount, 8);
  assert.deepEqual(onsets(e.pace(16)), [0, 0.1875, 0.375, 0.5, 0.6875, 0.875]);
  const alt = s('a b c d').pace(mini('<4 8>', 0));
  assert.equal(values(alt, 0).length, 4);
  assert.equal(values(alt, 1).length, 8);
});

test('pace: a pattern with no count is said, and plays as it is', () => {
  const sine = core.sine();
  const { result, said } = quiet(() => sine.pace(4));
  assert.equal(result, sine);
  assert.match(said[0], /pace\(\) needs a pattern with a count of steps/);
});

// ---------------------------------------------------------------------------------------- ply

test('ply: options leave plain repeats as they were', () => {
  assert.deepEqual(spans(s('sd').ply(4, {})), spans(s('sd').ply(4)));
  assert.deepEqual(spans(s('sd').ply(4, { accel: 0, ramp: 0 })), spans(s('sd').ply(4)));
  assert.ok(s('sd').ply(4, { accel: 0, ramp: 0 }).stepsForCycle(0).every((st) => st.vel === undefined));
  // The function form still works.
  assert.deepEqual(values(n('0').ply(2, (x, i) => x.add(i * 12))), [0, 12]);
});

test('ply accel: positive gaps grow, negative shrink, the repeats inside the event', () => {
  const gaps = (sig) => spans(sig).map(([a, b]) => r(b - a));
  const up = gaps(s('sd').ply(4, { accel: 1 }));
  assert.deepEqual(up, [1 / 15, 2 / 15, 4 / 15, 8 / 15].map(r));
  const down = gaps(s('sd').ply(4, { accel: -1 }));
  assert.deepEqual(down, [8 / 15, 4 / 15, 2 / 15, 1 / 15].map(r));
  // Inside a half-cycle event, starting and ending with it.
  const half = spans(s('sd ~').ply(3, { accel: 0.5 }));
  assert.equal(half[0][0], 0);
  assert.equal(half.at(-1)[1], 0.5);
  for (let i = 1; i < half.length; i++) assert.ok(half[i][1] - half[i][0] > half[i - 1][1] - half[i - 1][0]);
});

test('ply ramp: rising toward full, falling toward silence', () => {
  const vels = (sig) => sig.stepsForCycle(0).map((st) => r(st.vel));
  assert.deepEqual(vels(s('sd').ply(4, { ramp: 1 })), [0, 1 / 3, 2 / 3, 1].map(r));
  assert.deepEqual(vels(s('sd').ply(4, { ramp: -1 })), [1, 2 / 3, 1 / 3, 0].map(r));
  assert.deepEqual(vels(s('sd').ply(2, { ramp: 0.5 })), [0.5, 1]);
  // Scaled from the velocity the event already had.
  assert.deepEqual(vels(s('sd').vel(mini('0.5', 0)).ply(2, { ramp: -1 })), [0.5, 0]);
  assert.deepEqual(vels(s('sd').vel(0.5).ply(2, { ramp: -1 })), [0.5, 0]);
});

test('ply: accel and ramp are patternable, read at each event', () => {
  const sig = s('sd sd').ply(2, { accel: mini('0 1', 0), ramp: mini('<0 1>', 0) });
  const [a, b, c, d] = spans(sig);
  assert.equal(r(b[0] - a[0]), 0.25);
  assert.ok(d[0] - c[0] < 0.25);
  assert.ok(sig.stepsForCycle(0).every((st) => st.vel === undefined));
  assert.deepEqual(sig.stepsForCycle(1).map((st) => st.vel), [0, 1, 0, 1]);
  const { said } = quiet(() => s('sd').ply(2, { accell: 1 }));
  assert.match(said[0], /no option "accell"/);
});

// --------------------------------------------------------------------------- smooth(rise, fall)

test('smooth: one time is the lag it was; rise and fall make a node of three', () => {
  const k = core.Sig;
  const one = Signal(0.5).add(new k(() => 0)).smooth(0.2);
  assert.equal(one.expr.op, 'smooth');
  assert.equal(one.expr.a.length, 2);
  const two = core.sine().smooth(2, 4);
  assert.deepEqual(two.expr.a.slice(1), [{ k: 'const', v: 2 }, { k: 'const', v: 4 }]);
  // One time, read in JavaScript: lagged as smooth(t, t) is.
  let v = 0;
  const one2 = new k(() => v).smooth(1);
  const both = new k(() => v).smooth(1, 1);
  assert.equal(one2.sample(0, 1, 0), 0);
  assert.equal(both.sample(0, 1, 0), 0);
  v = 1;
  for (const sec of [0.25, 0.5, 1]) assert.equal(one2.sample(sec, 1, sec), both.sample(sec, 1, sec));
  assert.equal(r(one2.sample(2, 1, 2)), r(1 - 0.001 ** 2));
});

test('smooth(rise, fall): read in JavaScript, it rises over one time and falls over the other', () => {
  const { sigs, out } = evalLines('button().smooth(1, 2)', 6000);
  const at = Number(/_input\(\[(\d+)/.exec(out)[1]);
  const read = (sec) => sigs[0].sample(sec, 1, sec);
  assert.equal(read(0), 0);
  setWidgetValue('a', at, 1);
  // Within 60 dB of the new value after the rise time, partway before it.
  const mid = read(0.5);
  assert.ok(mid > 0.9 && mid < 1, `half the rise time in: ${mid}`);
  assert.equal(r(read(1)), 0.999);
  setWidgetValue('a', at, 0);
  // Half the fall time in it is 30 dB down; the whole of it, 60.
  assert.equal(r(read(2)), r(0.999 * Math.sqrt(0.001)));
  assert.equal(r(read(3)), r(0.999 * 0.001));
  // A read earlier than the last answers where it had got to.
  assert.equal(read(2.5), read(3));
  setWidgetValue('a', at, 0);
});

test('smooth(rise, fall): the times take patterns and signals, and audio keeps the engine form', () => {
  const sig = core.knob(0.5).smooth(mini('<1 2>', 0), core.knob(3));
  assert.equal(sig.expr.a.length, 3);
  const a = core.audio('drums').smooth(0.01, 0.3);
  assert.equal(a.expr.a.length, 3);
  assert.equal(a.sample(0, 1, 0), null);
});

// ------------------------------------------------------------------------------- live-safe seg

test('seg: on a pattern or an LFO it is as it was', () => {
  const lfo = core.saw().seg(4);
  assert.deepEqual(lfo.stepsForCycle(0).map((st) => r(st.value)), [0, 0.25, 0.5, 0.75]);
  assert.deepEqual(values(n('0 1 2 3').seg(2)), [0, 2]);
  assert.equal(r(lfo.sample(0.3, 1, 0.3)), 0.25);
});

test('seg: a live change lands on the first step not yet sent', () => {
  const { sigs, out } = evalLines('button().seg(16)', 7000);
  const at = Number(/_input\(\[(\d+)/.exec(out)[1]);
  const sig = sigs[0];
  const read = (pos) => sig.sample(pos, 1, pos);
  // The poll reads ahead: step 5 (5/16) is sent.
  assert.equal(read(5 / 16 + 0.01), 0);
  // The button goes down: the step already sent keeps what it was sent with.
  setWidgetValue('a', at, 1);
  assert.equal(read(5 / 16 + 0.02), 0);
  // It lands on step 6.
  assert.equal(read(6 / 16), 1);
  assert.equal(read(5 / 16), 0);
  // Let go, read on a step not yet sent: it lands there.
  setWidgetValue('a', at, 0);
  assert.equal(read(8 / 16), 0);
  assert.equal(read(7 / 16), 1);
});

test('seg: a scheduler\'s window sends steps, other reads see what was sent', () => {
  const { sigs, out } = evalLines('knob(0.2).seg(4)', 8000);
  const at = Number(/_input\(\[(\d+)/.exec(out)[1]);
  const sig = sigs[0];
  const vals = () => sig.stepsForCycle(10).map((st) => st.value);
  scheduled(10, 10.3, () => vals());
  setWidgetValue('a', at, 0.9);
  // Steps 0 and 1 were sent at 0.2; the change lands on step 2.
  assert.deepEqual(vals(), [0.2, 0.2, 0.9, 0.9]);
  assert.equal(sig.stepCount, 4);
});

test('seg: arithmetic on a live control is live too; a midicc() is', () => {
  const { sigs } = evalLines('knob(0.5).mul(2).seg(8)', 9000);
  assert.equal(sigs[0].sample(0, 1, 0), 1);
  const cc = core.midicc('Test Device')(12).seg(8);
  assert.equal(typeof cc.sample, 'function');
});

// ----------------------------------------------------------------------------------- shiftreg

test('shiftreg: a changed row enters one step at a time, from where the scheduler places it', () => {
  const { sigs, out } = evalLines('shiftreg("x . . . . . . .")');
  const at = Number(/_input\(\[(\d+)/.exec(out)[1]);
  const words = (c) => sigs[0].stepsForCycle(c).map((st) => Math.round(st.value * 255));
  assert.deepEqual(words(0), [128, 64, 32, 16, 8, 4, 2, 1]);
  // The row changes half way through cycle 2: cell 2 and cell 6 switch on.
  now = 2.5;
  setWidgetValue('a', at, 'x . x . . . x .');
  // Nothing has placed it yet: the row as it was.
  assert.deepEqual(words(2), [128, 64, 32, 16, 8, 4, 2, 1]);
  scheduled(2.5, 2.6, () => sigs[0].stepsForCycle(2));
  // Cell 2 was behind the playhead: it enters next pass. Cell 6 is ahead: it enters at its step,
  // at the top of the word, and shifts down from there.
  assert.deepEqual(words(2), [128, 64, 32, 16, 8, 4, 0b10000010, 0b01000001]);
  assert.deepEqual(words(3), [0b10100000, 0b01010000, 0b10101000, 0b01010100, 0b00101010, 0b00010101, 0b10001010, 0b01000101]);
});

test('shiftreg: a change made while stopped is the row at once; an evaluation starts over', () => {
  setMotionClock({ now: () => now, cycleAt: () => null });
  try {
    const { sigs, out } = evalLines('shiftreg("x . . .")');
    const at = Number(/_input\(\[(\d+)/.exec(out)[1]);
    setWidgetValue('a', at, '. . . x');
    assert.deepEqual(sigs[0].stepsForCycle(0).map((st) => Math.round(st.value * 255)), core.registerWords([0, 0, 0, 1], 8));
  } finally {
    setMotionClock({ now: () => now, cycleAt: (_deck, sec) => sec });
  }
});

test('shiftreg: { mutate } on other rows still changes them whole', () => {
  const { widgets } = evalLines('steps("x . x .", { mutate: 0.1 })');
  assert.equal(widgets.inputs[0].opts.mutate, 0.1);
});

// ----------------------------------------------------------------------------------------- bit

test('bit: binary digit k of a value from 0 to 1, 1 the most significant', () => {
  const vals = mini('0 0.25 0.5 0.75 1', 0);
  assert.deepEqual(values(vals.bit(1)), [0, 0, 1, 1, 1]);
  assert.deepEqual(values(vals.bit(2)), [0, 1, 0, 1, 1]);
  // k as a pattern, the way userland writes it.
  assert.deepEqual(values(Signal(0.75).seg(2).bit(mini('1 2', 0))), [1, 1]);
});

test('bit: pulls gates off a shift register', () => {
  const row = 'x . x x . . x .';
  const reg = shiftreg(row);
  const bits = row.split(' ').map((c) => (c === 'x' ? 1 : 0));
  assert.deepEqual(values(reg.bit(1)), bits);
  // Digit 2 is the step before, round the loop.
  assert.deepEqual(values(reg.bit(2)), bits.map((_, i) => bits[(i + 7) % 8]));
  assert.deepEqual(values(reg.bit(8)), bits.map((_, i) => bits[(i + 1) % 8]));
});
