// switcher(a, b, c, { on: n }): several patterns written in a call, the one `on` names (from 1)
// playing. Which one is written in the call, so the code says what plays; the editor's click on a
// pattern rewrites `on` (see widget-calls.mjs's switcherOnEdit).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { hardwareBinding, driveHardware, traceHardware } from './src/widget-hardware.mjs';

const {
  injectLocations, findWidgetCalls, callArgs, beginWidgets, takeWidgets, setPatternWarn, mini, note, struct, sine, steps, switcher,
  switcherBranch, switcherBranches, switcherOnSpan, switcherOnEdit, switcherPlaying, widgetOption, widgetValue,
  setWidgetColors, desiredLights, feedMidiNote, ON_COLOR,
} = core;
import { setWidgetBindings } from './src/widget-midi.mjs';

const C3 = note('c3').sample(0, 1, 0);
const hits = (sig, cycle = 0) => sig.stepsForCycle(cycle).map((s) => [s.start, s.value, s.cfg?.note]);

// Evaluates a buffer the way the hosts do: transpiled at `base`, every builder in scope, one value
// per line (a `label:` prefix is dropped).
function evalLines(code, base = 0, deck = 'a') {
  const out = injectLocations(code, base);
  const names = Object.keys(core);
  const values = names.map((n) => core[n]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { out, sigs, widgets: takeWidgets() };
}

function warnings(fn) {
  const said = [];
  setPatternWarn((m) => said.push(m));
  try {
    fn();
  } finally {
    setPatternWarn(null);
  }
  return said;
}

test('without { on } the first pattern plays; { on: n } plays the nth, from 1', () => {
  const a = mini('bd*2', 0);
  const b = mini('sd*4', 0);
  assert.deepEqual(hits(switcher(a, b)).map((h) => h[1]), ['bd', 'bd']);
  assert.deepEqual(hits(switcher(a, b, { on: 2 })).map((h) => h[1]), ['sd', 'sd', 'sd', 'sd']);
  assert.deepEqual(hits(switcher(a, b, { on: '2' })).map((h) => h[1]), ['sd', 'sd', 'sd', 'sd'], 'a number written as text');
  assert.deepEqual(hits(switcher(a, b, { on: mini('2', 0) })).map((h) => h[1]), ['sd', 'sd', 'sd', 'sd'], 'a one-number pattern');
});

test('the chosen pattern is played as it is: a steps() row keeps its hits, and .s() plays the default note', () => {
  const sig = switcher(struct(mini('1.e(3, 8)', 0)), steps(16), steps('x . x .'), { on: 3 }).s('mbd');
  assert.deepEqual(hits(sig), [[0, 'mbd', C3], [0.5, 'mbd', C3]]);
  const row = switcher(struct(mini('1.e(3, 8)', 0)), steps('x x . .'), { on: 2 });
  assert.equal(row.hitRow, true);
  assert.equal(row.stepCount, 4, 'its count of steps rides along');
  assert.deepEqual(row.synth('X').stepsForCycle(0).map((s) => s.value), [C3, C3]);
});

test('a number past the patterns is said and kept to them', () => {
  let sig;
  const said = warnings(() => { sig = switcher(mini('a', 0), mini('b', 0), { on: 5 }); });
  assert.equal(said.length, 1);
  assert.match(said[0], /switcher\(\{ on: 5 \}\).*1 to 2 - playing 2/);
  assert.deepEqual(hits(sig).map((h) => h[1]), ['b']);
});

test('a trailing comma is a call like any other, and no pattern at all is an error', () => {
  // eslint-disable-next-line comma-dangle
  assert.deepEqual(hits(switcher(mini('a b', 0), mini('c', 0),)).map((h) => h[1]), ['a', 'b']);
  assert.throws(() => switcher(), /needs at least one pattern/);
  assert.throws(() => switcher({ on: 1 }), /needs at least one pattern/);
});

test('as an argument: a value or a signal, the chosen one read as a control reads it', () => {
  assert.equal(switcher(0.2, sine(1), { on: 1 }).sample(0, 1, 0), 0.2);
  assert.equal(switcher(0.2, sine(1), { on: 2 }).sample(0.25, 1, 0.25), sine(1).sample(0.25, 1, 0.25));
});

test('a patterned { on } switches as it plays, a pattern of numbers by its own steps', () => {
  // Mixed rows and notes: the row plays the default note, so .s() reads both one way.
  const sig = switcher(struct(mini('1.e(3, 8)', 0)), steps('x x x x'), { on: '<1 2>' }).s('mbd');
  assert.deepEqual(hits(sig, 0), [[0, 'mbd', C3], [0.375, 'mbd', C3], [0.75, 'mbd', C3]]);
  assert.deepEqual(hits(sig, 1), [[0, 'mbd', C3], [0.25, 'mbd', C3], [0.5, 'mbd', C3], [0.75, 'mbd', C3]]);
  // Within a cycle: the first half from one, the second from the other.
  const half = switcher(mini('a*4', 0), mini('b*4', 0), { on: mini('1 2', 0) });
  assert.deepEqual(hits(half).map((h) => [h[0], h[1]]), [[0, 'a'], [0.25, 'a'], [0.5, 'b'], [0.75, 'b']]);
  // Every pattern a row: still a row, and its count of steps follows the one playing.
  const rows = switcher(steps(16), steps(8), { on: '<1 2>' });
  assert.equal(rows.hitRow, true);
  assert.equal(rows.stepCount.sample(0, 1, 0), 16);
  assert.equal(rows.stepCount.sample(1, 1, 1), 8);
});

test('a signal for { on } is read at each onset', () => {
  const on = new core.Sig((t, cps, pos) => ((pos ?? t * cps) % 1 < 0.5 ? 1 : 2));
  const sig = switcher(mini('a*4', 0), mini('b*4', 0), { on });
  assert.deepEqual(hits(sig).map((h) => h[1]), ['a', 'a', 'b', 'b']);
  assert.equal(sig.sample(0.1, 1, 0.1), 'a');
  assert.equal(sig.sample(0.9, 1, 0.9), 'b');
});

test('switcherBranch: the nearest whole number, kept to the patterns; a rest is none', () => {
  assert.equal(switcherBranch(2, 3), 2);
  assert.equal(switcherBranch(2.4, 3), 2);
  assert.equal(switcherBranch(0, 3), 1);
  assert.equal(switcherBranch(9, 3), 3);
  assert.equal(switcherBranch(null, 3), null);
  assert.equal(switcherBranch('bd', 3), null);
});

test('the transpile tags a switcher, and the evaluation reports it with its count and what plays', () => {
  const code = 'kick: switcher(\n  struct("1.e(3, 8)"),\n  steps(16),\n  steps(8),\n  { on: 2 },\n).s("mbd")';
  const calls = findWidgetCalls(code).filter((c) => c.kind === 'switcher');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, true);
  const { out, widgets } = evalLines(code.replace(/\n\s*/g, ' '), 0);
  assert.match(out, /_input\(\[6, -1\], 'switcher', /);
  const entry = widgets.inputs.find((w) => w.kind === 'switcher');
  assert.deepEqual([entry.at, entry.value, entry.count, !!entry.opts.onLive], [6, 2, 3, false]);
  assert.equal(switcherPlaying('a', 6), 2);
  assert.equal(widgetValue('a', 6), 2);
});

test('a patterned { on } is reported live, and the host reads what plays at a cycle', () => {
  const { widgets } = evalLines('x: switcher("a", "b", { on: "<1 2>" })', 0);
  const entry = widgets.inputs.find((w) => w.kind === 'switcher');
  assert.equal(entry.opts.onLive, true);
  assert.equal(switcherPlaying('a', entry.at, 0.5), 1);
  assert.equal(switcherPlaying('a', entry.at, 1.5), 2);
  assert.equal(widgetOption('a', entry.at, 'on', 1.5), 2);
  // ...and once written as a number again, it is not.
  const again = evalLines('x: switcher("a", "b", { on: 2 })', 0).widgets.inputs.find((w) => w.kind === 'switcher');
  assert.equal(!!again.opts.onLive, false);
  assert.equal(switcherPlaying('a', again.at, 0.5), 2);
});

test('an unknown option is said, and on is not one', () => {
  const said = warnings(() => evalLines('x: switcher("a", "b", { on: 2, nope: 1 })', 0));
  assert.equal(said.length, 1);
  assert.match(said[0], /switcher\(\) has no option "nope" \(it has .*midi.*on\)/);
});

// ---------------------------------------------------------------------------- the call's text

const parse = (code) => callArgs(code, code.indexOf('('));
const apply = (code, e) => code.slice(0, e.from) + e.text + code.slice(e.to);

test('switcherBranches: the patterns as written, the options object and a trailing comma left out', () => {
  const code = 'switcher(\n  struct("1.e(3, 8)"),\n  steps(16),\n  steps(8),\n  { on: 2 },\n)';
  assert.deepEqual(switcherBranches(parse(code)).map((a) => a.text), ['struct("1.e(3, 8)")', 'steps(16)', 'steps(8)']);
  assert.deepEqual(switcherBranches(parse('switcher(a, b)')).map((a) => a.text), ['a', 'b']);
});

test('switcherOnEdit: { on } added after the patterns, on its own line when they are one a line', () => {
  const multi = 'switcher(\n  struct("1.e(3, 8)"),\n  steps(16),\n  steps(8),\n)';
  assert.equal(apply(multi, switcherOnEdit(multi, parse(multi), 2)), 'switcher(\n  struct("1.e(3, 8)"),\n  steps(16),\n  steps(8),\n  { on: 2 },\n)');
  const one = 'switcher(struct("1.e(3, 8)"), steps(16), steps(8))';
  assert.equal(apply(one, switcherOnEdit(one, parse(one), 2)), 'switcher(struct("1.e(3, 8)"), steps(16), steps(8), { on: 2 })');
  const comma = 'switcher(a, b,)';
  assert.equal(apply(comma, switcherOnEdit(comma, parse(comma), 2)), 'switcher(a, b, { on: 2 },)');
});

test('switcherOnEdit: an on already written is replaced whole, whatever it is written as', () => {
  for (const [code, want] of [
    ['switcher(a, b, { on: 1 })', 'switcher(a, b, { on: 2 })'],
    ['switcher(a, b, { on: "<1 2>" })', 'switcher(a, b, { on: 2 })'],
    ['switcher(a, b, { on: knob(1, 1, 2, 1), midi: { cc: 3 } })', 'switcher(a, b, { on: 2, midi: { cc: 3 } })'],
    ['switcher(a, b, { midi: { note: 36 } })', 'switcher(a, b, { midi: { note: 36 }, on: 2 })'],
  ]) assert.equal(apply(code, switcherOnEdit(code, parse(code), 2)), want, code);
  assert.deepEqual(switcherOnSpan(parse('switcher(a, { on: "<1 2>" })')).text, '"<1 2>"');
  assert.equal(switcherOnSpan(parse('switcher(a, b)')), null);
});

// ---------------------------------------------------------------------------- a controller

test('on pads, a switcher is a row of them, one a pattern; on a knob, one cc', () => {
  const pads = hardwareBinding('switcher', { note: 36, width: 2 }, { count: 4 });
  assert.equal(pads.grid, true);
  assert.equal(pads.type, 'note');
  assert.equal(pads.count, 4);
  assert.equal(pads.across, 2);
  const knob = hardwareBinding('switcher', { cc: 21 }, { count: 4 });
  assert.equal(knob.grid, undefined);
  assert.deepEqual(knob.cc, [21]);
});

test('the hand: a pad picks its pattern, a knob steps through them', () => {
  const did = [];
  const hand = {
    controls: () => [
      { key: 'p', kind: 'switcher', bind: hardwareBinding('switcher', { note: 36 }, { count: 3 }) },
      { key: 'k', kind: 'switcher', bind: hardwareBinding('switcher', { cc: 21 }, { count: 3 }) },
    ],
    position: () => 0,
    move: (key, axis, p) => did.push([key, 'move', Math.round(p * 100) / 100]),
    flip: (key, item) => did.push([key, 'flip', item]),
    press: () => {},
    release: () => {},
  };
  const d = driveHardware(hand, { setTimer: () => 0, clearTimer: () => {} });
  d.midi({ type: 'note', channel: 1, num: 37, value: 1 });
  d.midi({ type: 'note', channel: 1, num: 37, value: 0 });
  d.midi({ type: 'cc', channel: 1, num: 21, value: 1 });
  d.destroy();
  assert.deepEqual(did, [['p', 'flip', 1], ['k', 'move', 1]]);
});

test('learn traces a switcher\'s pads as a row of cells, in patterns', () => {
  const wrote = [];
  const said = [];
  const t = traceHardware('switcher', 4, { say: (s) => said.push(s), write: (o) => wrote.push(o), done: () => said.push('done') });
  t.midi({ type: 'note', channel: 1, num: 36, value: 1 });
  t.midi({ type: 'note', channel: 1, num: 41, value: 1 });
  assert.match(said.at(-1), /more than the 4 patterns/);
  t.midi({ type: 'note', channel: 1, num: 36, value: 0 });
  t.midi({ type: 'note', channel: 1, num: 36, value: 1 });
  t.midi({ type: 'note', channel: 1, num: 39, value: 1 });
  assert.deepEqual(wrote.at(-1), { note: 36 });
  assert.equal(said.at(-1), 'done');
});

test('its pads light the pattern playing', () => {
  evalLines('x: switcher("a", "b", "c", { on: 2, midi: { note: 50 } })', 0);
  const at = 3;
  assert.equal(switcherPlaying('a', at), 2);
  setWidgetColors('a', {});
  try {
    feedMidiNote('ctl', 1, 50, 0); // the device its lights go back to: the one it was moved from
    const lights = desiredLights({ nowMs: 0 });
    assert.deepEqual([50, 51, 52].map((n) => lights.get(`ctl|1|${n}`)?.vel), [0, ON_COLOR, 0]);
    // A patterned on: lit by what plays where the clock is.
    evalLines('x: switcher("a", "b", "c", { on: "<1 3>", midi: { note: 50 } })', 0);
    const at1 = desiredLights({ nowMs: 0, pos: () => 1.5 });
    assert.deepEqual([50, 51, 52].map((n) => at1.get(`ctl|1|${n}`)?.vel), [0, 0, ON_COLOR]);
  } finally {
    setWidgetBindings('a', []);
  }
});

test('switcherSlots: each pattern\'s place runs from after the comma before it through the comma after it', () => {
  const code = 'switcher(\n  a,\n  steps(8),\n  { on: 2 },\n)';
  const slots = core.switcherSlots(code, parse(code), code.indexOf('('));
  assert.deepEqual(slots.map((sl) => code.slice(sl.from, sl.to)), ['\n  a,', '\n  steps(8),']);
  const one = 'switcher(a, b)';
  assert.deepEqual(core.switcherSlots(one, parse(one), 8).map((sl) => one.slice(sl.from, sl.to)), ['a,', ' b']);
});
