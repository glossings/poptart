// env()'s settings take a signal or a pattern like every other argument. They used to be sent to
// the engine once, as they were written: `env({ decay: knob(0.18) })` reached it as an object
// where a number belonged, and the JS reading of the envelope did arithmetic on it. Now each one
// is read where it stands and sent as a number, and sent again whenever it moves.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from './src/index.mjs';
import { s, env, mini, Sig, withNoteGate, sampleEnvIR } from './src/signal.mjs';
import { Scheduler } from './src/scheduler.mjs';

const { injectLocations, beginWidgets, takeWidgets, setWidgetValue } = core;

function mockEngine(clock) {
  const calls = [];
  const engine = new Proxy(
    { getTime: () => clock.now },
    {
      get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }),
      set: (t, p, v) => { t[p] = v; return true; },
    },
  );
  return { engine, argsTo: (m) => calls.filter((c) => c.method === m).map((c) => c.args) };
}

// A gate with one note held from cycle 0 to `end`.
const oneNote = (end) => ({ since: -Infinity, intervalsUpTo: (pos) => (pos >= 0 ? [[0, end, 1]] : []) });

test('every setting keeps a signal or a pattern as itself; a number stays a number', () => {
  const k = new Sig(() => 0.3);
  const e = env({ attack: '0.01', decay: k, sustain: mini('<0 0.5>'), release: 0.4, curve: k });
  for (const key of ['attack', 'decay', 'sustain', 'curve']) assert.ok(e.envIR[key] instanceof Sig, key);
  assert.equal(e.envIR.release, 0.4);
  assert.ok(env().curve(k).envIR.curve instanceof Sig, '.curve() takes one too');
  // Linear math rewrites the bounds and carries the settings with it.
  assert.equal(e.mul(0.5).envIR.decay, k);
});

test('the JS reading follows a signal-valued decay', () => {
  let decay = 0.5;
  const e = env({ attack: 0, decay: new Sig(() => decay), sustain: 0, release: 0 });
  // Halfway through a 0.5 s decay at 1 cycle per second.
  const at = (pos) => withNoteGate(oneNote(4), () => e.sample(pos, 1, pos));
  assert.ok(Math.abs(at(0.25) - 0.5) > 0.01 && at(0.25) > 0, `mid-decay, got ${at(0.25)}`);
  assert.ok(at(0.25) < 1);
  decay = 0.1; // turned down: the decay is over by then
  assert.equal(at(0.25), 0);
  // A pattern reads per cycle.
  const p = env({ attack: 0, decay: 0, sustain: mini('<0.2 0.8>'), release: 0 });
  assert.equal(withNoteGate(oneNote(4), () => p.sample(0.5, 1, 0.5)), 0.2);
  assert.equal(withNoteGate(oneNote(4), () => p.sample(1.5, 1, 1.5)), 0.8);
  // sampleEnvIR reads an IR with signals in it as well.
  assert.equal(withNoteGate(oneNote(4), () => sampleEnvIR(p.envIR, 1.5, 1)), 0.8);
});

test('the engine is sent numbers, and again when a setting moves', () => {
  let decay = 0.18;
  const clock = { now: 0.2 };
  const { engine, argsTo } = mockEngine(clock);
  const sched = new Scheduler(engine, { trackId: 't' });
  sched.setPattern(s('bd').fx('Q').param('Cutoff', env({ decay: new Sig(() => decay), sustain: 0 }).mul(0.5)));
  sched.start();
  sched._tick();
  let sends = argsTo('setParamEnv');
  assert.equal(sends.length, 1);
  const first = sends[0][3];
  assert.equal(first.decay, 0.18);
  assert.equal(first.sustain, 0);
  assert.equal(first.max, 0.5);
  for (const key of ['attack', 'decay', 'sustain', 'release', 'curve']) assert.equal(typeof first[key], 'number', key);
  sched._tick();
  assert.equal(argsTo('setParamEnv').length, 1, 'nothing moved, nothing re-sent');
  decay = 0.6;
  clock.now = 0.25;
  sched._tick();
  sends = argsTo('setParamEnv');
  assert.equal(sends.length, 2);
  assert.equal(sends[1][3].decay, 0.6);
  sched.stop();
});

test('a resting setting holds what was sent last', () => {
  const clock = { now: 0.1 };
  const { engine, argsTo } = mockEngine(clock);
  const sched = new Scheduler(engine, { trackId: 't' });
  sched.setPattern(s('bd').fx('Q').param('Cutoff', env({ decay: mini('0.3 ~') })));
  sched.start();
  sched._tick();
  assert.equal(argsTo('setParamEnv')[0][3].decay, 0.3);
  clock.now = 0.6; // into the rest
  sched._tick();
  assert.ok(argsTo('setParamEnv').every((a) => a[3].decay === 0.3));
  sched.stop();
});

test('a knob() on the decay - the editor\'s own form - reaches the engine and follows the knob', () => {
  const code = 's("bd").fx("Q").param("Cutoff", env({ decay: knob(0.18), sustain: 0 }).mul(knob(0.5)))';
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets('a');
  const sig = new Function(...names, `return ${out}`)(...names.map((n) => core[n]));
  const { inputs } = takeWidgets();
  const clock = { now: 0.2 };
  const { engine, argsTo } = mockEngine(clock);
  const sched = new Scheduler(engine, { trackId: 't' });
  sched.setPattern(sig);
  sched.start();
  sched._tick();
  // The knob on the level makes it a product the engine evaluates; the envelope is its input.
  assert.equal(argsTo('setParamExpr').length, 1);
  assert.equal(argsTo('setParamEnv')[0][2], '~0~Cutoff');
  assert.equal(argsTo('setParamEnv')[0][3].decay, 0.18);
  assert.equal(setWidgetValue('a', inputs[0].at, 0.7), true);
  clock.now = 0.25;
  sched._tick();
  const last = argsTo('setParamEnv').at(-1)[3];
  assert.equal(last.decay, 0.7);
  sched.stop();
});
