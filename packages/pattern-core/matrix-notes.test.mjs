// What a matrix() row plays: its name. Into s(), a sample; into an instrument, a note - a number
// as written, a note name as its note, and any other word at c3.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler, matrix, s } from './src/index.mjs';

function played(sig) {
  const calls = [];
  let now = 0;
  const engine = new Proxy({ getTime: () => now }, { get: (t, p) => (p in t ? t[p] : (...a) => { calls.push({ m: p, a }); }) });
  const sched = new Scheduler(engine, { trackId: 't', cps: 1 });
  sched.setPattern(sig);
  sched.start();
  // one cycle, a tick every 50 ms
  for (; now < 0.95; now += 0.05) sched._tick();
  sched.stop();
  return calls.filter((c) => c.m === 'noteOn' || c.m === 'playSample').map((c) => c.a[1]).slice(0, 2); // the lookahead reaches into the next cycle
}

test('a matrix() row into an instrument plays its name as a note', () => {
  assert.deepEqual(played(matrix({ 36: 'x . . .', 38: '. x . .' }).synth('FM')), [36, 38]);
  assert.deepEqual(played(matrix({ c2: 'x . . .', e3: '. x . .' }).synth('FM')), [48, 64]);
  assert.deepEqual(played(matrix({ bd: 'x . . .', hh: '. x . .' }).synth('FM')), [60, 60], 'a word is no note: c3');
});

test('a matrix() row into s() plays its name as a sample', () => {
  assert.deepEqual(played(s(matrix({ bd: 'x . . .', hh: '. x . .' }))), ['bd', 'hh']);
});
