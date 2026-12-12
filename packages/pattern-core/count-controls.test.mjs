// A count - a looper's slot, an additive synth's partials, a phaser's stages - takes its number
// itself: `.param("Slot", 3)` is slot 3, from a constant, a mini pattern or a signal, where every
// other control takes a 0..1 position. Checked against the real catalogs of both engines: what the
// scheduler sends, what each engine makes of it, and how a turn of the knob is written back.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { mini, irand, sine, synth, setPatternWarn } from './src/signal.mjs';
import { knob } from './src/widgets.mjs';
import { Scheduler } from './src/scheduler.mjs';
import { isCountSpec, registerDeviceParams, restateParamArg } from './src/units.mjs';
import { DEVICES } from '../web-engine/src/catalog.mjs';
import { argToValue, findParam, isCount, normalize, valueToArg } from '../web-engine/src/descriptor.mjs';
import { compileExpr } from '../web-engine/src/dsp/expr.mjs';

const require = createRequire(import.meta.url);
const native = require('../osc-engine/native-devices.js');

registerDeviceParams(DEVICES);

// Every count on poptart's own devices, as the brief for the rule lists them, open counts aside.
const COUNTS = [
  ['Wavetable', 'Osc 1 Octave'], ['Wavetable', 'Osc 1 Unison'], ['Wavetable', 'Osc 2 Octave'],
  ['Wavetable', 'Osc 2 Unison'], ['Wavetable', 'Sub Octave'], ['Formant', 'Count'],
  ['Additive', 'Partials'], ['Drone', 'Stack'], ['Stutter', 'Repeats'], ['Stutter', 'Seed'],
  ['Looper', 'Slot'], ['Chorus', 'Voices'], ['Phaser', 'Stages'], ['Rings', 'Polyphony'],
  ['Choir', 'Singers'],
];

const webDevice = (id) => DEVICES.find((d) => d.id === id);
const nativeDevice = (id) => native.nativeDevices().find((d) => d.id === id);

function mockEngine() {
  const calls = [];
  const engine = new Proxy({ getTime: () => 0 }, {
    get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }),
  });
  return { engine, callsTo: (m) => calls.filter((c) => c.method === m) };
}

/** What the scheduler sends control `name` once a pattern is set and polled at time 0. */
function sends(pattern, name) {
  const { engine, callsTo } = mockEngine();
  const sched = new Scheduler(engine, { trackId: 't' });
  sched.setPattern(pattern);
  sched._pollGenericParams(0);
  const of = (m) => callsTo(m).filter((c) => c.args[2] === name || String(c.args[2]).endsWith(`~${name}`));
  return {
    values: of('setParam').map((c) => c.args[3]),
    tree: of('setParamExpr').at(-1)?.args[3] ?? null,
    entry: sched._expanded(pattern).entries.find((e) => e.name === name) ?? null,
  };
}

/** The value each engine plays for what the scheduler sent: the browser's and the desktop's. */
function plays(device, name, sent) {
  const web = argToValue(findParam(webDevice(device), name), sent);
  const p = native.deviceParam(nativeDevice(device), name);
  const position = native.paramPosition(nativeDevice(device), name, sent);
  const desk = p.min + (p.max - p.min) * position;
  return { web, desk: Math.round(desk / p.step) * p.step };
}

test('the counts are the whole-number controls with no unit, the same on both engines', () => {
  const found = (devices, is) => devices.flatMap((d) => d.params.filter((p) => is(p) && !p.open).map((p) => `${d.id}/${p.name}`)).sort();
  const want = COUNTS.map(([d, n]) => `${d}/${n}`).sort();
  assert.deepEqual(found(DEVICES, isCount), want);
  assert.deepEqual(found(native.nativeDevices(), native.isCount), want);
  assert.deepEqual(found(DEVICES, isCountSpec), want);
  // Open counts (a synth's voices, a filter bank's bands) were counts already.
  assert.equal(isCount(findParam(webDevice('Filterbank'), 'Bands')), true);
  // Not counts: a switch, a list, a control in semitones, one stepped in halves, a sweep.
  for (const [d, n] of [['Looper', 'Play'], ['Filter', 'Mode'], ['Wavetable', 'Osc 1 Semi'], ['Wavetable', 'Attack Curve'], ['Filter', 'Cutoff']]) {
    assert.equal(isCount(findParam(webDevice(d), n)), false, `${d}/${n}`);
  }
});

test('a constant on every count is that count, on both engines', () => {
  for (const [device, name] of COUNTS) {
    const p = findParam(webDevice(device), name);
    const want = p.step === 2 ? p.min + 2 : Math.min(p.max, p.min + 1);
    const { values } = sends(synth('X').fx(device).param(name, want), name);
    assert.equal(values.at(-1), want, `${device}/${name} is sent as written`);
    assert.deepEqual(plays(device, name, values.at(-1)), { web: want, desk: want }, `${device}/${name}`);
  }
  // The brief's two: slot 3, and 24 partials.
  assert.deepEqual(plays('Looper', 'Slot', sends(synth('X').fx('Looper').param('Slot', 3), 'Slot').values.at(-1)), { web: 3, desk: 3 });
  assert.deepEqual(plays('Additive', 'Partials', sends(synth('Additive').param('Partials', 24), 'Partials').values.at(-1)), { web: 24, desk: 24 });
});

test('a count out of its range is clamped, and a fraction lands on a step', () => {
  for (const [sent, want] of [[0, 1], [-4, 1], [20, 8], [3.4, 3], [3.6, 4]]) {
    assert.deepEqual(plays('Looper', 'Slot', sent), { web: want, desk: want }, `${sent}`);
  }
  for (const [sent, want] of [[0, 2], [7, 8], [40, 12]]) assert.deepEqual(plays('Phaser', 'Stages', sent), { web: want, desk: want });
  assert.deepEqual(plays('Wavetable', 'Osc 1 Octave', -1), { web: -1, desk: -1 });
  assert.deepEqual(plays('Wavetable', 'Osc 1 Octave', -9), { web: -3, desk: -3 });
});

test('a mini pattern on a count steps through counts', () => {
  const { entry, values } = sends(synth('X').fx('Looper').param('Slot', mini('<1 2 3>', 0)), 'Slot');
  assert.equal(values.at(-1), 1);
  assert.deepEqual([0, 1, 2].map((c) => entry.sig.sample(c + 0.5, 1, c + 0.5)), [1, 2, 3]);
  assert.equal(sends(synth('Additive').param('Partials', mini('24', 0)), 'Partials').values.at(-1), 24);
});

test('a knob, random draws and arithmetic on a count are counts', () => {
  assert.equal(sends(synth('X').fx('Looper').param('Slot', knob(5, 1, 8, 1)), 'Slot').values.at(-1), 5);
  assert.equal(sends(synth('X').fx('Looper').param('Slot', knob(2, 1, 8, 1).add(1)), 'Slot').values.at(-1), 3);
  const draws = sends(synth('X').fx('Looper').param('Slot', irand(8).add(1)), 'Slot');
  for (let c = 0; c < 16; c++) {
    const v = draws.entry.sig.sample(c + 0.5, 1, c + 0.5);
    assert.ok(Number.isInteger(v) && v >= 1 && v <= 8, `${v}`);
  }
});

test('a modulator on a count is converted where the engine runs it', () => {
  const { tree } = sends(synth('X').fx('Looper').param('Slot', sine(1).range(1, 8)), 'Slot');
  assert.ok(tree, 'sent as an expression');
  const slot = findParam(webDevice('Looper'), 'Slot');
  const at = (v) => compileExpr(tree)([v]);
  for (const v of [1, 3, 8]) assert.ok(Math.abs(at(v) - normalize(slot, v)) < 1e-9, `${v}`);
  assert.equal(at(0), 0, 'below the range is its bottom');
  assert.equal(at(12), 1, 'above it, its top');
});

test('a value in units on a count is said, and the count is left alone', () => {
  const lines = [];
  setPatternWarn((line) => lines.push(line));
  let out;
  try { out = sends(synth('X').fx('Looper').param('Slot', '3x'), 'Slot'); } finally { setPatternWarn(null); }
  assert.deepEqual(out.values, []);
  assert.match(lines.join('\n'), /it is a count, so it takes a plain number/);
});

test('a sweep keeps taking a position', () => {
  assert.equal(sends(synth('X').fx('Filter').param('Cutoff', 0.5), 'Cutoff').values.at(-1), 0.5);
  assert.equal(sends(synth('X').fx('Looper').param('Feedback', 0.5), 'Feedback').values.at(-1), 0.5);
});

test('a count turned by hand is written back as the count', () => {
  const slot = findParam(webDevice('Looper'), 'Slot');
  const to = (value) => ({ value, position: normalize(slot, value), unit: '', index: true });
  assert.equal(restateParamArg('1', to(3)), '3');
  assert.equal(restateParamArg('"1"', to(3)), '"3"');
  assert.equal(restateParamArg('knob(1, 1, 8, 1)', to(3)), null, 'a drawn knob is its own hand');
  assert.equal(valueToArg(slot, 3), '3');
  const stages = findParam(webDevice('Phaser'), 'Stages');
  assert.equal(valueToArg(stages, 8), '8');
});
