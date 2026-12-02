// An option with a space in its name, written bare: `.param("Osc 2 Warp Mode", "fm osc")`,
// `.param("Length", "4 bars")`, `.param("Scale", "D hirajoshi")`. Read as mini notation each was
// two steps - "fm" then "osc", "lowpass" then option 24 - so the device got the wrong value, at
// times with nothing said. A string that names an option whole is that option; plain words that
// are each an option are still the pattern they spell; anything else reaches the engine as written,
// which says it cannot take it.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from './src/index.mjs';
import { registerDeviceParams } from './src/units.mjs';
import { wholeOptionValue } from './src/signal.mjs';
import { Scheduler } from './src/scheduler.mjs';

const CATALOG = [
  { id: 'Wavetable', name: 'Wavetable', params: [{ id: 'osc2warp', name: 'Osc 2 Warp Mode', min: 0, max: 3, options: ['none', 'sync', 'fm osc', 'pm osc'] }] },
  { id: 'Filter', name: 'Filter', params: [{ id: 'mode', name: 'Mode', min: 0, max: 2, options: ['lowpass', 'lowpass 24', 'highpass'] }] },
  { id: 'Delay', name: 'Delay', params: [{ id: 'mode', name: 'Mode', min: 0, max: 2, options: ['clean', 'bbd', 'lofi'] }] },
  { id: 'Looper', name: 'Looper', params: [{ id: 'length', name: 'Length', min: 0, max: 2, options: ['1 bar', '2 bars', '4 bars'] }] },
  { id: 'Resonator', name: 'Resonator', params: [{ id: 'scale', name: 'Scale', min: 0, max: 1, takes: 'scale' }] },
];

// Evaluates one line the way the hosts do: through the location transpile, every builder in scope.
function evalLine(code) {
  const names = Object.keys(core);
  return new Function(...names, `return ${core.injectLocations(code, 0)}`)(...names.map((n) => core[n]));
}

// The values a pattern sends `name` over its first two cycles, at a few points in each.
function sent(code, name, engineExtras = {}) {
  const calls = [];
  const engine = new Proxy({ getTime: () => 0, ...engineExtras }, {
    get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }),
  });
  const sched = new Scheduler(engine, { trackId: 't', cps: 1 });
  sched.setPattern(evalLine(code));
  for (const t of [0, 0.3, 0.6, 1, 1.3, 1.6]) sched._pollGenericParams(t);
  return calls.filter((c) => c.method === 'setParam' && c.args[2] === name).map((c) => c.args[3]);
}

const uniq = (values) => [...new Set(values.map((v) => (typeof v === 'object' ? JSON.stringify(v) : v)))];

test('an option named whole is that option, in any case', () => {
  registerDeviceParams(CATALOG);
  try {
    assert.deepEqual(uniq(sent('note("c").synth("Wavetable").param("Osc 2 Warp Mode", "fm osc")', 'Osc 2 Warp Mode')), ['fm osc']);
    assert.deepEqual(uniq(sent('note("c").synth("Wavetable").param("Osc 2 Warp Mode", "FM Osc")', 'Osc 2 Warp Mode')), ['fm osc']);
    assert.deepEqual(uniq(sent('note("c").fx("Filter").param("Mode", "lowpass 24")', 'Mode')), ['lowpass 24']);
    assert.deepEqual(uniq(sent('note("c").fx("Looper").param("Length", "4 bars")', 'Length')), ['4 bars']);
    // The device named in the call, wherever it sits.
    assert.deepEqual(uniq(sent('note("c").fx("Filter").fx("Delay").param("Filter", "Mode", "lowpass 24")', 'Mode')), ['lowpass 24']);
    // Quoted inside, as it had to be before, it still is.
    assert.deepEqual(uniq(sent('note("c").synth("Wavetable").param("Osc 2 Warp Mode", "\'fm osc\'")', 'Osc 2 Warp Mode')), ['fm osc']);
  } finally {
    registerDeviceParams([]);
  }
});

test('patterns of options keep working', () => {
  registerDeviceParams(CATALOG);
  try {
    assert.deepEqual(uniq(sent('note("c").fx("Delay").param("Mode", "<bbd lofi>")', 'Mode')), ['bbd', 'lofi']);
    assert.deepEqual(uniq(sent('note("c").fx("Delay").param("Mode", "clean bbd")', 'Mode')), ['clean', 'bbd']);
    assert.deepEqual(uniq(sent('note("c").fx("Wavetable").param("Osc 2 Warp Mode", "<\'fm osc\' sync>")', 'Osc 2 Warp Mode')), ['fm osc', 'sync']);
    // Indices are options too.
    assert.deepEqual(uniq(sent('note("c").fx("Delay").param("Mode", "0 2")', 'Mode')), [0, 2]);
  } finally {
    registerDeviceParams([]);
  }
});

test('plain words that are not options reach the engine whole, so it can say it cannot take them', () => {
  registerDeviceParams(CATALOG);
  try {
    // Before, "lowpas" went first and option 24 slipped through after it.
    assert.deepEqual(uniq(sent('note("c").fx("Filter").param("Mode", "lowpas 24")', 'Mode')), ['lowpas 24']);
    assert.deepEqual(uniq(sent('note("c").synth("Wavetable").param("Osc 2 Warp Mode", "fm osk")', 'Osc 2 Warp Mode')), ['fm osk']);
  } finally {
    registerDeviceParams([]);
  }
});

test('a scale with a space in it is one scale, unquoted', () => {
  registerDeviceParams(CATALOG);
  try {
    const listParams = (_t, slot) => (slot === 1 ? [{ id: 'scale', name: 'Scale', takes: 'scale', epoch: 1 }] : null);
    const lists = sent('note("c").fx("Resonator").param("Scale", "D dorian")', 'scale', { listParams });
    assert.equal(lists.length, 1);
    assert.equal(lists[0].label, 'D dorian');
    assert.equal(lists[0].list[0], 62, 'rooted on D');
    // Without the engine's list path it is still one name, never "D" then "hirajoshi".
    assert.deepEqual(uniq(sent('note("c").fx("Resonator").param("Scale", "D dorian")', 'Scale')), ['D dorian']);
    // A scale that is no scale is still one name, so the line about it says what was written.
    const said = [];
    core.setPatternWarn((m) => said.push(m));
    try {
      sent('note("c").fx("Resonator").param("Scale", "D hirajoshi")', 'scale', { listParams });
    } finally {
      core.setPatternWarn(null);
    }
    assert.ok(said.some((l) => /"D hirajoshi"/.test(l)), `a visible line naming it whole: ${said}`);
  } finally {
    registerDeviceParams([]);
  }
});

test('the rule, on its own', () => {
  registerDeviceParams(CATALOG);
  try {
    assert.equal(wholeOptionValue('Filter', 'Mode', ' Lowpass 24 '), 'lowpass 24');
    assert.equal(wholeOptionValue('Filter', 'Mode', 'lowpass'), null, 'one word is mini notation as ever');
    assert.equal(wholeOptionValue('Filter', 'Mode', 'lowpass highpass'), null);
    assert.equal(wholeOptionValue('Filter', 'Mode', 'lowpass ~'), null, 'a rest is a pattern');
    assert.equal(wholeOptionValue('Filter', 'Mode', '<lowpass highpass>'), null);
    assert.equal(wholeOptionValue('Filter', 'Mode', 'band pass'), 'band pass');
    assert.equal(wholeOptionValue('Serum 2', 'Mode', 'fm osc'), null, 'a plugin is not in the catalog');
    assert.equal(wholeOptionValue('Resonator', 'Scale', 'D dorian'), 'D dorian');
    assert.equal(wholeOptionValue('Resonator', 'Scale', '<D:minor E:major>'), null);
  } finally {
    registerDeviceParams([]);
  }
});

test('a knob or slider written straight into a list control carries its options, for the editor to name', () => {
  registerDeviceParams(CATALOG);
  try {
    const built = (code) => {
      core.beginWidgets('a');
      evalLine(code);
      return core.takeWidgets().inputs;
    };
    const [k] = built('note("c").fx("Filter").param("Mode", knob(1, 0, 2, 1))');
    assert.deepEqual(k.options, ['lowpass', 'lowpass 24', 'highpass']);
    const [sl] = built('note("c").fx("Filter").fx("Delay").param("Filter", "Mode", slider(0, 0, 2, 1))');
    assert.deepEqual(sl.options, ['lowpass', 'lowpass 24', 'highpass']);
    // Anything else keeps its number.
    assert.equal(built('note("c").fx("Resonator").param("Scale", knob(0.5))')[0].options, undefined);
    assert.equal(built('note("c").synth("Serum 2").param("Mode", knob(0.5))')[0].options, undefined);
  } finally {
    registerDeviceParams([]);
  }
});
