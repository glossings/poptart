// Named scales beyond the church modes - the music-theory dictionary's names (so a scale name
// written for another pattern language reads the same here) and the step-sequencer shapes - work
// everywhere a scale name does: .scale(), setscale(), and the Scale list a device is tuned by.

import test from 'node:test';
import assert from 'node:assert/strict';

import { n, note, mini } from './src/signal.mjs';
import { parseScaleName, setGlobalScale, globalScale, modeNames, degreeToMidi, noteToMidi } from './src/notes.mjs';
import { scaleList } from './src/scheduler.mjs';

const values = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((st) => st.value != null).map((st) => st.value);
const intervals = (name) => parseScaleName(name).intervals;

test('the named scales have their intervals', () => {
  const want = {
    hirajoshi: [0, 2, 3, 7, 8],
    kumoi: [0, 2, 3, 7, 9],
    iwato: [0, 1, 5, 6, 10],
    'in-sen': [0, 1, 5, 7, 10],
    pelog: [0, 1, 3, 7, 8],
    'whole tone': [0, 2, 4, 6, 8, 10],
    tetratonic: [0, 4, 7, 11],
    blues: [0, 3, 5, 6, 7, 10],
    'super locrian': [0, 1, 3, 4, 6, 8, 10],
    'hex aeolian': [0, 3, 5, 7, 8, 10],
    'hex dorian': [0, 2, 3, 5, 7, 10],
    fifths: [0, 7],
    octaves: [0],
    'major pentatonic': [0, 2, 4, 7, 9],
    ritusen: [0, 2, 5, 7, 9],
    bebop: [0, 2, 4, 5, 7, 9, 10, 11],
  };
  for (const [name, iv] of Object.entries(want)) assert.deepEqual(intervals(`c ${name}`), iv, name);
});

test('a name of several words reads with spaces, colons or hyphens, in any case', () => {
  for (const name of ['c whole tone', 'c:whole:tone', 'C:Whole:Tone', 'c whole-tone', 'c3 wholetone']) {
    assert.deepEqual(intervals(name), [0, 2, 4, 6, 8, 10], name);
  }
  assert.deepEqual(intervals('d:super:locrian'), [0, 1, 3, 4, 6, 8, 10]);
  assert.equal(parseScaleName('d:super:locrian').rootMidi, noteToMidi('d3'));
  // Names with digits and signs stay apart.
  assert.notDeepEqual(intervals("c messiaen's mode #1"), intervals("c messiaen's mode #2"));
  assert.notDeepEqual(intervals('c vietnamese 1'), intervals('c vietnamese 2'));
});

test('the names that were already here keep their meaning, and the camel-case ones now parse', () => {
  assert.deepEqual(intervals('c minor'), [0, 2, 3, 5, 7, 8, 10]);
  assert.deepEqual(intervals('c harmonicMinor'), [0, 2, 3, 5, 7, 8, 11]);
  assert.deepEqual(intervals('c minorPentatonic'), [0, 3, 5, 7, 10]);
  assert.deepEqual(intervals('c majorPentatonic'), [0, 2, 4, 7, 9]);
  assert.deepEqual(intervals('c m'), intervals('c minor'));
  assert.deepEqual(intervals('c 31edo major').length, 7);
  assert.throws(() => parseScaleName('c whole tonez'), /unknown scale/);
});

test('fifths and octaves step by fifths and octaves', () => {
  assert.deepEqual([0, 1, 2, 3].map((d) => degreeToMidi(d, 'c3 fifths')), [60, 67, 72, 79]);
  assert.deepEqual([0, 1, 2, -1].map((d) => degreeToMidi(d, 'c3 octaves')), [60, 72, 84, 48]);
});

test('.scale() takes them, as one name or a pattern of names', () => {
  assert.deepEqual(values(n(mini('0 1 2 3 4 5', 0)).scale(mini('c:hirajoshi', 0))), [60, 62, 63, 67, 68, 72]);
  assert.deepEqual(values(n('0 1 2').scale('c whole tone')), [60, 62, 64]);
  const alt = n(mini('1', 0)).scale(mini('<c:in-sen c:whole:tone>', 0));
  assert.deepEqual([values(alt, 0), values(alt, 1)], [[61], [62]]);
  // A note pattern snaps into them.
  assert.deepEqual(values(note('c3 d3 e3').scale('c pelog')), [60, 61, 63]);
});

test('setscale() takes them', () => {
  const was = globalScale();
  try {
    assert.equal(setGlobalScale('f:hex:aeolian'), 'f:hex:aeolian');
    assert.deepEqual(values(n('0 1 2').sc()), [noteToMidi('f3'), noteToMidi('ab3'), noteToMidi('bb3')]);
  } finally {
    setGlobalScale(was);
  }
});

test('a device Scale control gets the list for them (what the Resonator is tuned by)', () => {
  assert.deepEqual(scaleList('c3 kumoi'), [60, 12, 0, 2, 3, 7, 9]);
  assert.deepEqual(scaleList('a2:iwato'), [noteToMidi('a2'), 12, 0, 1, 5, 6, 10]);
});

test('completions list them as one word', () => {
  const names = modeNames().map((m) => m.name);
  for (const name of ['hirajoshi', 'kumoi', 'iwato', 'in-sen', 'pelog', 'whole-tone', 'tetratonic', 'super-locrian', 'hex-aeolian', 'hex-dorian', 'fifths', 'octaves']) {
    assert.ok(names.includes(name), name);
    assert.ok(parseScaleName(`c ${name}`), name);
  }
  assert.ok(names.every((name) => !/\s|'/.test(name)));
  assert.equal(new Set(names).size, names.length);
});
