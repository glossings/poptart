// .intone(amount, voices): each note a stack of voices spread by frequency ratio - voice k at
// 1 + k x amount times the note above 0, 1 / (1 + k x |amount|) below - and, with a moving amount,
// held voices moved while they sound: the scheduler sends such a note with an id and sends its
// voice each new pitch.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Sig, note, mini, setPatternWarn } from './src/index.mjs';
import { Scheduler, Transport } from './src/scheduler.mjs';

const semis = (ratio) => 12 * Math.log2(ratio);
const values = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((s) => s.value != null).map((s) => s.value);
const near = (a, b, eps = 1e-9) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) < eps);

/** A signal whose value is whatever `box.v` holds when it is read: a knob, as the scheduler sees one. */
const knobLike = (box) => new Sig(() => box.v);

test('each note becomes six voices by default: at 1, the harmonic series on the note', () => {
  const got = values(note('c2').intone(1));
  assert.ok(near(got, [1, 2, 3, 4, 5, 6].map((r) => 48 + semis(r))), JSON.stringify(got));
});

test('below 0 the voices go to the subharmonics, and at 0 all sound the note', () => {
  assert.ok(near(values(note('c3').intone(-1, 4)), [1, 1 / 2, 1 / 3, 1 / 4].map((r) => 60 + semis(r))));
  assert.deepEqual(values(note('c3').intone(0, 3)), [60, 60, 60]);
  assert.ok(near(values(note('c3').intone(0.5, 3)), [60, 60 + semis(1.5), 60 + semis(2)]));
  assert.ok(near(values(note('c3').intone(-0.5, 3)), [60, 60 + semis(1 / 1.5), 60 + semis(1 / 2)]));
});

test('every note of a chord gets a stack of its own, and every note of a line', () => {
  assert.ok(near(values(note('c3,e3').intone(1, 2)), [60, 72, 64, 76]));
  assert.ok(near(values(note('c3 g3').intone(1, 3)), [60, 72, 60 + semis(3), 67, 79, 67 + semis(3)]));
});

test('the voice count is patternable, read at each onset, and held to 1..16', () => {
  const sig = note('c3').intone(1, mini('<2 3>', 0));
  assert.equal(values(sig, 0).length, 2);
  assert.equal(values(sig, 1).length, 3);
  assert.equal(values(note('c3').intone(1, 40)).length, 16);
  assert.deepEqual(values(note('c3').intone(1, 0)), [60]);
  assert.equal(values(note('c3').intone(1, 2.6)).length, 3);
});

test('the amount is patternable, read at each onset, as userland sends it', () => {
  const sig = note('c3').intone(mini('<0 1>', 0), 2);
  assert.deepEqual(values(sig, 0), [60, 60]);
  assert.deepEqual(values(sig, 1), [60, 72]);
});

test('a constant amount leaves nothing to move; a moving one says how far each voice has gone', () => {
  for (const s of note('c3').intone(1, 3).stepsForCycle(0)) assert.equal(s.livePitch, undefined);
  const box = { v: 0 };
  const steps = note('c3').intone(knobLike(box), 3).stepsForCycle(0);
  assert.equal(steps[0].livePitch, undefined, 'the note itself never moves');
  assert.equal(steps[1].livePitch(0, 1, 0), 0);
  box.v = 1;
  assert.ok(Math.abs(steps[1].livePitch(0, 1, 0) - 12) < 1e-9);
  assert.ok(Math.abs(steps[2].livePitch(0, 1, 0) - semis(3)) < 1e-9);
  box.v = -1;
  assert.ok(Math.abs(steps[2].livePitch(0, 1, 0) - semis(1 / 3)) < 1e-9);
});

test('on samples or degrees it warns and leaves the pattern as it was', () => {
  const said = [];
  setPatternWarn((m) => said.push(m));
  try {
    const plain = note('c3').s('pluck');
    assert.equal(plain.intone(1), plain);
    assert.ok(said.some((m) => /intone/.test(m)), said.join('\n'));
  } finally {
    setPatternWarn(null);
  }
});

// ---- the scheduler: an id with the note, and the voice moved while it is held ----------------

function engineAt(clock) {
  const calls = [];
  const engine = {
    getTime: () => clock.now,
    createTrack() {}, loadInstrument() {}, loadEffect() {}, unloadEffect() {}, setParam() {},
    noteOn(tid, n, vel, at, opts) { calls.push(['on', n, at, opts]); },
    noteOff(tid, n, at, opts) { calls.push(['off', n, at, opts]); },
    notePitch(tid, id, pitch, at) { calls.push(['pitch', id, pitch, at]); },
  };
  return { engine, calls };
}

function scheduled(sig, box, turns) {
  const clock = { now: 0 };
  const { engine, calls } = engineAt(clock);
  const transport = new Transport(engine.getTime, { cps: 0.5, paused: true });
  transport.stop();
  const sch = new Scheduler(engine, { transport, trackId: 't' });
  sch.setPattern(sig);
  transport.start(0);
  for (let t = 0; t <= 1.5; t += 0.03) {
    clock.now = t;
    for (const [at, v] of turns) if (Math.abs(t - at) < 0.015) box.v = v;
    sch._tickOnDeck();
  }
  transport.dispose();
  return calls;
}

test('a note stacked under a moving amount goes with ids, and each held voice is sent its new pitch', () => {
  const box = { v: 0 };
  // A two-second cycle: one held stack, the knob turned from 0 to 1 half a second in.
  const calls = scheduled(note('c3').intone(knobLike(box), 3).synth('Analog'), box, [[0.51, 1]]);
  const ons = calls.filter((c) => c[0] === 'on');
  assert.equal(ons.length, 3);
  assert.deepEqual(ons.map((c) => c[1]), [60, 60, 60], 'all three start on c3');
  const ids = ons.map((c) => c[3]?.id);
  assert.equal(new Set(ids).size, 3, `each voice has an id of its own: ${JSON.stringify(ids)}`);
  const offs = calls.filter((c) => c[0] === 'off');
  assert.deepEqual(offs.map((c) => c[3]?.id), ids, 'each off names its own note');
  const moves = calls.filter((c) => c[0] === 'pitch');
  // Voice 0 never moves; voices 1 and 2 are sent an octave and a twelfth up, once each.
  assert.deepEqual(moves.map((c) => c[1]).sort(), [ids[1], ids[2]].sort());
  const to = Object.fromEntries(moves.map((c) => [c[1], c[2]]));
  assert.ok(Math.abs(to[ids[1]] - 72) < 1e-9 && Math.abs(to[ids[2]] - (60 + semis(3))) < 1e-9, JSON.stringify(moves));
  for (const m of moves) assert.ok(m[3] > ons[0][2] && m[3] < offs[0][2], 'sent while the note is held');
});

test('a still amount sends plain notes, with no ids and nothing to move', () => {
  const calls = scheduled(note('c3').intone(1, 2).synth('Analog'), { v: 0 }, []);
  assert.ok(calls.filter((c) => c[0] === 'on').every((c) => c[3] === undefined));
  assert.equal(calls.filter((c) => c[0] === 'pitch').length, 0);
});
