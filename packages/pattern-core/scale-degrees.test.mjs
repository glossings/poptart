// A scale control's text read as a chord or a list of notes as well as a scale name, and Degrees:
// the scheduler's own word for which degrees of that scale a device is sent.

import test from 'node:test';
import assert from 'node:assert/strict';

import { n, mini, setPatternWarn } from './src/signal.mjs';
import { Scheduler, scaleList, degreesOfScale, degreesPicked } from './src/scheduler.mjs';
import { chordNameNotes, noteListNotes, pitchSetScale, readsAsMidiNotes } from './src/harmony.mjs';
import { setGlobalScale } from './src/notes.mjs';
import { registerDeviceParams } from './src/units.mjs';

/** An engine whose slot 1 holds a device with a Scale, recording every call made of it. */
function scaleEngine(clock) {
  const calls = [];
  const engine = new Proxy(
    {
      getTime: () => clock.now,
      listParams: (_track, slot) => (slot === 1 ? [{ id: 'scale', name: 'Scale', takes: 'scale', epoch: 1 }] : null),
    },
    { get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }) },
  );
  return { engine, calls };
}

/** Plays `sig` from 0 through `seconds` at a cycle a second, ticking every 30 ms. */
function playFor(sig, seconds) {
  const clock = { now: 0 };
  const { engine, calls } = scaleEngine(clock);
  const sched = new Scheduler(engine, { trackId: 't', cps: 1 });
  sched.setPattern(sig);
  sched.start();
  for (clock.now = 0; clock.now <= seconds; clock.now += 0.03) sched._tick();
  sched.stop();
  const scales = calls.filter((c) => c.method === 'setParam' && c.args[2] === 'scale' && typeof c.args[3] === 'object')
    .map((c) => ({ list: [...c.args[3].list], label: c.args[3].label, at: c.args[4] }));
  return { calls, scales, sched };
}

test('a chord name is a scale: rooted on its root, its notes the intervals', () => {
  assert.deepEqual(chordNameNotes('Cm9'), { rootMidi: 60, intervals: [0, 2, 3, 7, 10] });
  assert.deepEqual(chordNameNotes('F#m7b5'), { rootMidi: 66, intervals: [0, 3, 6, 10] });
  assert.deepEqual(chordNameNotes('Bb7'), { rootMidi: 70, intervals: [0, 4, 7, 10] });
  assert.deepEqual(chordNameNotes('E'), { rootMidi: 64, intervals: [0, 4, 7] });
  assert.equal(chordNameNotes('Hm7'), null);
  assert.equal(chordNameNotes('Cnonesuch'), null);
  // A ninth reaches past the octave, so it folds back into it.
  assert.deepEqual(scaleList('Cm9'), [60, 12, 0, 2, 3, 7, 10]);
  assert.deepEqual(scaleList('F#m7b5'), [66, 12, 0, 3, 6, 10]);
});

test('notes written out are a scale: the lowest is the root, each once, in order', () => {
  assert.deepEqual(noteListNotes('c eb g bb'), [60, 63, 67, 70]);
  assert.deepEqual(noteListNotes('60 63 67'), [60, 63, 67]);
  assert.equal(noteListNotes('c'), null, 'one note is not a list');
  assert.equal(noteListNotes('c nonesuch'), null);
  assert.deepEqual(scaleList('c eb g bb'), [60, 12, 0, 3, 7, 10]);
  assert.deepEqual(scaleList('g3 c3 e3'), [60, 12, 0, 4, 7], 'the lowest note is the root, whatever order');
  assert.deepEqual(scaleList('60 63 67'), [60, 12, 0, 3, 7]);
  assert.deepEqual(scaleList('e g4 c5'), [64, 12, 0, 3, 8], 'past an octave, folded into one');
  assert.deepEqual(scaleList('c e g c4'), [60, 12, 0, 4, 7], 'the octave is the root again');
  assert.deepEqual(scaleList('c c e'), [60, 12, 0, 4], 'a note twice is one interval');
  assert.deepEqual(pitchSetScale('c eb g'), { rootMidi: 60, intervals: [0, 3, 7], period: 12 });
});

test('a scale name is read first; whole numbers above 16 are notes, not a tuning\'s ratios', () => {
  assert.deepEqual(scaleList('F minor'), [65, 12, 0, 2, 3, 5, 7, 8, 10]);
  assert.ok(readsAsMidiNotes('60 63 67'));
  assert.ok(!readsAsMidiNotes('5/4 3/2 2'));
  assert.ok(!readsAsMidiNotes('3 2'));
  assert.equal(scaleList('5/4 3/2 2/1')[1], 12, 'a tuning written as ratios is still a tuning');
  assert.equal(scaleList('nonesuch words here', null), null);
});

test('degrees pick part of the scale: 0-based, wrapped round its length, each once', () => {
  const minor = scaleList('C minor');
  assert.deepEqual(degreesOfScale(minor, [0, 2, 4]), [60, 12, 0, 3, 7]);
  assert.deepEqual(degreesOfScale(minor, [7, 9]), [60, 12, 0, 3], '7 in a seven-note scale is 0');
  assert.deepEqual(degreesOfScale(minor, [-1]), [60, 12, 10], 'below 0 wraps from the top');
  assert.deepEqual(degreesOfScale(minor, [4, 0, 4, 0]), [60, 12, 0, 7], 'duplicates dropped, in order');
  assert.deepEqual(degreesOfScale(minor, []), minor, 'none picked is the whole scale');
  assert.deepEqual(degreesOfScale(minor, [1.5]), minor, 'a fraction is no degree');
  assert.deepEqual(degreesPicked(minor, [9, 2, 2]), [2]);
  const edo = scaleList('c3 31edo');
  assert.deepEqual(degreesOfScale(edo, [0, 10, 18]), [60, 12, 0, 10 * 12 / 31, 18 * 12 / 31]);
});

test('a chord on the control is sent whole, labeled as written', () => {
  const { scales } = playFor(n('0').fx('Resonator').param('Scale', 'Cm9'), 0.2);
  assert.deepEqual(scales.map((s) => [s.list, s.label]), [[[60, 12, 0, 2, 3, 7, 10], 'Cm9']]);
});

test('a list of notes on the control is one value, not a pattern of four', () => {
  const { scales } = playFor(n('0').fx('Resonator').param('Scale', mini('c eb g bb')), 2.5);
  assert.deepEqual(scales.map((s) => [s.list, s.label]), [[[60, 12, 0, 3, 7, 10], 'c eb g bb']]);
});

test('a pattern of chords is still a pattern: one a cycle', () => {
  const { scales } = playFor(n('0').fx('Resonator').param('Scale', mini('<Cm9 Fm9>')), 1.5);
  assert.deepEqual(scales.map((s) => s.label), ['Cm9', 'Fm9']);
  assert.deepEqual(scales[1].list, [65, 12, 0, 2, 3, 7, 10]);
});

test('Degrees picks from the scale in force, and is never sent to the engine', () => {
  const { scales, calls } = playFor(n('0').scale('C minor').fx('Resonator').param('Degrees', mini('0 2 4')), 2.5);
  assert.deepEqual(scales.map((s) => s.list), [[60, 12, 0, 3, 7]], 'sent once: it did not change');
  assert.equal(scales[0].label, 'C minor');
  const touched = calls.filter((c) => String(c.args[2] ?? '').toLowerCase() === 'degrees');
  assert.deepEqual(touched, [], 'no setParam, holdParam or release for Degrees');
});

test('a patterned Degrees changes the list a cycle at a time, on the cycle', () => {
  const { scales, sched } = playFor(n('0').scale('C minor').fx('Resonator').param('Degrees', mini('<[0 2 4] [3 5 0]>')), 2.5);
  assert.deepEqual(scales.map((s) => s.list), [
    [60, 12, 0, 3, 7],
    [60, 12, 0, 5, 8],
    [60, 12, 0, 3, 7],
  ]);
  for (let k = 1; k < scales.length; k++) assert.ok(Math.abs(scales[k].at - k) < 1e-9, `list ${k} due at ${scales[k].at}`);
  // The window reads the whole scale and the degrees picked of it.
  assert.deepEqual(sched.scaleInEffect(1), { list: [60, 12, 0, 2, 3, 5, 7, 8, 10], label: 'C minor', degrees: [0, 2, 4] });
});

test('Degrees with no scale anywhere picks from the chromatic one', () => {
  setGlobalScale(null);
  const { scales } = playFor(n('0').fx('Resonator').param('Degrees', mini('0 4 7')), 0.2);
  assert.deepEqual(scales.map((s) => s.list), [[60, 12, 0, 4, 7]]);
});

test('Degrees picks from the Scale on the control, a chord too', () => {
  const { scales } = playFor(n('0').fx('Resonator').param('Scale', 'Cm9').param('Degrees', mini('0 3')), 0.2);
  assert.deepEqual(scales.map((s) => s.list), [[60, 12, 0, 7]]);
});

test('with no Degrees the window is told the whole scale and no degrees', () => {
  const { sched } = playFor(n('0').scale('D dorian').fx('Resonator'), 0.2);
  assert.deepEqual(sched.scaleInEffect(1), { list: [62, 12, 0, 2, 3, 5, 7, 9, 10], label: 'D dorian', degrees: null });
  assert.equal(sched.scaleInEffect(2), null);
});

test('on a catalog device tuned to a scale, Degrees is no control at all: not polled, held or modulated', () => {
  registerDeviceParams([{ id: 'Resonator', name: 'Resonator', params: [{ id: 'scale', name: 'Scale', takes: 'scale', options: ['chromatic'] }] }]);
  try {
    const clock = { now: 0 };
    // An engine with no list controls at all: nothing reads Degrees, and still nothing sends it.
    const calls = [];
    const engine = new Proxy({ getTime: () => clock.now }, { get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }) });
    const sched = new Scheduler(engine, { trackId: 't', cps: 1 });
    sched.setPattern(n('0').fx('Resonator').param('Degrees', mini('0 2')));
    sched.start();
    for (clock.now = 0; clock.now <= 0.5; clock.now += 0.03) sched._tick();
    sched.stop();
    assert.deepEqual(calls.filter((c) => String(c.args[2] ?? '').toLowerCase() === 'degrees'), []);
  } finally {
    registerDeviceParams([]);
  }
});

test('an unknown scale text is said once, naming all three readings', () => {
  const said = [];
  setPatternWarn((m) => said.push(m));
  try {
    assert.equal(scaleList('zz top', 'unique-track-a'), null);
    assert.equal(scaleList('zz top', 'unique-track-a'), null);
    assert.equal(said.length, 1);
    assert.match(said[0], /unknown scale "zz top".*, nor a chord or a list of notes/);
  } finally {
    setPatternWarn(null);
  }
});
