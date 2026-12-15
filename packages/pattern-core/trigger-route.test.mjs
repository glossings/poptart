// Trigger on a device struck by notes (a low-pass gate, a ducker): the scheduler tells the engine
// which slots have it set, because the device cannot tell a Trigger at rest from one nobody set.

import test from 'node:test';
import assert from 'node:assert/strict';

import { audio, mini, n, s, sine, square } from './src/signal.mjs';
import { Scheduler } from './src/scheduler.mjs';
import { registerDeviceParams } from './src/units.mjs';
import { button, seq, steps } from './src/widgets.mjs';

function mockEngine() {
  const calls = [];
  const engine = new Proxy({ getTime: () => 0 }, {
    get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }),
  });
  return { engine, routes: () => calls.filter((c) => c.method === 'triggerRoute').map((c) => c.args) };
}

test('Trigger set on an effect tells the engine; dropped, it says so once', () => {
  const { engine, routes } = mockEngine();
  const sched = new Scheduler(engine, { trackId: 't' });
  sched.setPattern(s('bd').fx('LPG').param('Trigger', sine()));
  assert.deepEqual(routes(), [['t', 1, true]]);
  sched.setPattern(s('bd').fx('LPG').param('Decay', 0.2));
  assert.deepEqual(routes(), [['t', 1, true], ['t', 1, false]]);
  sched.setPattern(s('bd').fx('LPG'));
  assert.equal(routes().length, 2, 'nothing more once it is off');
});

test('Trigger by its id, a constant, or audio patched onto it all count', () => {
  for (const value of [1, audio('kick')]) {
    const { engine, routes } = mockEngine();
    new Scheduler(engine, { trackId: 't' }).setPattern(s('bd').fx('Filter').fx('Ducker').param('trigger', value));
    assert.deepEqual(routes(), [['t', 2, true]], `for ${typeof value === 'number' ? value : 'audio'}`);
  }
});

// --- a rhythm on Trigger: struck on each hit, timed like a note --------------------------------

registerDeviceParams([
  { id: 'LPG', name: 'LPG', params: [{ id: 'level', name: 'Level', min: 0, max: 1 }, { id: 'trigger', name: 'Trigger', min: 0, max: 1 }] },
  { id: 'Ducker', name: 'Ducker', params: [{ id: 'trigger', name: 'Trigger', min: 0, max: 1 }] },
  { id: 'Filter', name: 'Filter', params: [{ id: 'cutoff', name: 'Cutoff', min: 20, max: 20000 }] },
]);

/** A scheduler on a clock the test moves; at 0.5 cps a cycle is 2 seconds. */
function clocked() {
  const calls = [];
  let now = 0;
  const engine = new Proxy({ getTime: () => now }, {
    get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }),
  });
  const sched = new Scheduler(engine, { trackId: 't', cps: 0.5 });
  const of = (m) => calls.filter((c) => c.method === m).map((c) => c.args);
  return {
    sched,
    of,
    strikes: () => of('strikeDevice'),
    triggerSends: () => of('setParam').filter((a) => String(a[2]).toLowerCase() === 'trigger'),
    /** Plays from cycle 0 up to `sec`, a tick every 30 ms as the real timer does. */
    play(sec) {
      if (!sched._running) { sched._running = true; sched._scheduledUntilCycle = 0; }
      for (; now <= sec + 1e-9; now += 0.03) sched._tick();
    },
  };
}

const CYCLE = 2;
const near = (a, b) => Math.abs(a - b) < 1e-9;
const timesOf = (strikes) => strikes.map((a) => a[3]);

test('a seq() on Trigger strikes on each hit, back-to-back ones included, and is not polled', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', seq('0 . . . 0 0 0 . . . . . . . . .')));
  r.play(CYCLE - 0.2);
  const want = [0, 4, 5, 6].map((i) => (i / 16) * CYCLE);
  const got = timesOf(r.strikes());
  assert.equal(got.length, 4, `one strike per hit, got ${JSON.stringify(got)}`);
  got.forEach((t, i) => assert.ok(near(t, want[i]), `hit ${i} at ${t}, wanted ${want[i]}`));
  assert.ok(r.strikes().every(([id, slot, vel]) => id === 't' && slot === 1 && vel === 1), 'on the LPG, at full velocity');
  assert.deepEqual(r.triggerSends(), [], 'never polled as a value');
  assert.deepEqual(r.of('triggerRoute'), [['t', 1, true]], 'and the gate still rests closed between strikes');
  r.play(CYCLE * 2 - 0.2);
  assert.equal(r.strikes().length, 8, 'the next cycle strikes the same four');
});

test('rests strike nothing, and in a plain rhythm neither does a 0: "1 0 1 1" strikes three times', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', '1 0 1 1'));
  r.play(CYCLE - 0.2);
  const got = timesOf(r.strikes());
  assert.equal(got.length, 3);
  [0, 2, 3].forEach((q, i) => assert.ok(near(got[i], (q / 4) * CYCLE)));
  const rests = clocked();
  rests.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', '1 ~ ~ 1'));
  rests.play(CYCLE - 0.2);
  assert.equal(rests.strikes().length, 2);
  const drawn = clocked();
  drawn.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', steps('x . x x')));
  drawn.play(CYCLE - 0.2);
  assert.equal(drawn.strikes().length, 3, 'steps() strikes on its hits');
});

test('in a pitched pattern a 0 is a note: n("0 ~ 0") strikes twice', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', n('0 ~ 0')));
  r.play(CYCLE - 0.2);
  const got = timesOf(r.strikes());
  assert.equal(got.length, 2);
  assert.ok(near(got[0], 0) && near(got[1], (2 / 3) * CYCLE));
});

test('a step\'s velocity is the strike\'s', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('Ducker').param('Trigger', mini('1 1').vel('0.5 1')));
  r.play(CYCLE - 0.2);
  assert.deepEqual(r.strikes().map((a) => a[2]), [0.5, 1]);
});

test('in a split branch, on a later slot, the strike reaches that slot', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('Filter').split((x) => x.fx('LPG').param('Trigger', '1 1'), (x) => x));
  r.play(CYCLE - 0.2);
  assert.deepEqual(r.strikes().map((a) => a[1]), [2, 2]);
});

test('button(), square() and a constant on Trigger reach it as before, and strike nothing', () => {
  for (const [what, value] of [['button()', button()], ['square()', square()], ['1', 1]]) {
    const r = clocked();
    r.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', value));
    r.play(CYCLE - 0.2);
    assert.deepEqual(r.strikes(), [], `${what} strikes nothing by itself`);
    // square() is a native modulator, as it always was; the others are polled.
    const sent = what === 'square()' ? r.of('setParamLFO').filter((a) => a[2] === 'Trigger') : r.triggerSends();
    assert.ok(sent.length > 0, `${what} reaches Trigger as a value`);
    assert.deepEqual(r.of('triggerRoute'), [['t', 1, true]]);
  }
});

test('a rhythm on a plugin\'s own Trigger is polled', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('Some Plugin').param('Trigger', '1 1'));
  r.play(CYCLE - 0.2);
  assert.deepEqual(r.strikes(), []);
  assert.ok(r.triggerSends().length > 0);
});

test('a re-eval that drops the rhythm stops the strikes and lets the gate run', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', '1 1 1 1'));
  r.play(CYCLE - 0.2);
  const before = r.strikes().length;
  assert.equal(before, 4);
  r.sched.setPattern(n(0).synth('FM').fx('LPG'));
  assert.deepEqual(r.of('triggerRoute').at(-1), ['t', 1, false]);
  r.play(CYCLE * 3);
  assert.equal(r.strikes().length, before, 'nothing struck after the eval');
  // ...and one that swaps it for a button goes back to polling.
  const b = clocked();
  b.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', '1 1'));
  b.play(CYCLE - 0.2);
  b.sched.setPattern(n(0).synth('FM').fx('LPG').param('Trigger', button()));
  b.play(CYCLE * 3);
  assert.equal(b.strikes().length, 2);
  assert.ok(b.triggerSends().length > 0);
});
