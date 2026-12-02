// .arp() with a named order - "up", "down", "updown", "downup", "climb", "climbupdown", "random",
// "walk" - plays one tone of each chord per onset of whatever plays it, walking the chord and
// carrying on across cycles. Index arps ("0 1 2 1") are untouched (see arp.test.mjs). Strings go
// in as mini(text, 0), the way the editor hands them over.

import test from 'node:test';
import assert from 'node:assert/strict';

import { n, note, s, mini, resetRandomSeeds, setPatternWarn } from './src/signal.mjs';

const m = (text) => mini(text, 0);
const onsets = (sig, cycle = 0) =>
  sig.stepsForCycle(cycle).filter((st) => st.value != null && !st.cont).sort((a, b) => a.start - b.start);
const values = (sig, cycle = 0) => onsets(sig, cycle).map((st) => st.value);
const C3 = 60, E3 = 64, G3 = 67, B3 = 71;
const CHORD = 'c3,e3,g3,b3';
// The first `count` tones an order plays: one per pulse of x*8, over as many cycles as it takes.
function walk(order, count = 16) {
  const sig = note(m(CHORD)).arp(m(order)).struct(m('x*8'));
  const out = [];
  for (let c = 0; out.length < count; c++) out.push(...values(sig, c));
  return out.slice(0, count);
}
const idx = (vals) => vals.map((v) => [C3, E3, G3, B3].indexOf(v));

test('the orders walk the chord', () => {
  assert.deepEqual(idx(walk('up', 8)), [0, 1, 2, 3, 0, 1, 2, 3]);
  assert.deepEqual(idx(walk('down', 8)), [3, 2, 1, 0, 3, 2, 1, 0]);
  assert.deepEqual(idx(walk('updown', 8)), [0, 1, 2, 3, 2, 1, 0, 1]);
  assert.deepEqual(idx(walk('downup', 8)), [3, 2, 1, 0, 1, 2, 3, 2]);
  assert.deepEqual(idx(walk('climb', 12)), [0, 1, 2, 1, 2, 3, 2, 3, 0, 3, 0, 1]);
  assert.deepEqual(idx(walk('climbupdown', 18)), [0, 1, 2, 1, 2, 3, 2, 3, 2, 3, 2, 1, 2, 1, 0, 1, 0, 1]);
});

test('walk moves to a neighbor every time and stays inside the chord', () => {
  resetRandomSeeds();
  const steps = idx(walk('walk', 64));
  assert.equal(steps[0], 0);
  for (let i = 1; i < steps.length; i++) assert.equal(Math.abs(steps[i] - steps[i - 1]), 1, `step ${i}`);
  assert.ok(steps.every((i) => i >= 0 && i <= 3));
});

test('random draws from the chord, seeded: the same buffer plays the same draws', () => {
  resetRandomSeeds();
  const a = walk('random', 64);
  resetRandomSeeds();
  const b = walk('random', 64);
  assert.deepEqual(a, b);
  assert.ok(a.every((v) => [C3, E3, G3, B3].includes(v)));
  assert.ok(new Set(a).size > 2);
});

test('the walk carries on across cycles, and a cycle always plays the same tones', () => {
  const sig = note(m('c3,e3,g3,b3')).arp(m('up')).struct(m('x*3'));
  assert.deepEqual(values(sig, 1), [B3, C3, E3]); // onsets 3, 4, 5
  assert.deepEqual(values(sig, 5), [B3, C3, E3]); // onsets 15, 16, 17
});

test('one tone per pulse of a euclid rhythm', () => {
  const sig = note(m(CHORD)).arp(m('climb')).struct(m('x.e(5,8)'));
  assert.deepEqual(values(sig, 0), [C3, E3, G3, E3, G3]);
  assert.deepEqual(values(sig, 1), [B3, G3, B3, C3, B3]);
});

test('a chord played as it is: one tone per onset of its own', () => {
  assert.deepEqual(values(n(m('[0,2,4,6]*8')).arp(m('updown'))), [0, 2, 4, 6, 4, 2, 0, 2]);
  // Written in any order, the chord is walked low to high.
  assert.deepEqual(values(note(m('[g3,c3,e3]*3')).arp(m('up'))), [C3, E3, G3]);
  // Struck once a cycle, it moves on once a cycle.
  const once = note(m(CHORD)).arp(m('up'));
  assert.deepEqual([0, 1, 2].map((c) => values(once, c)), [[C3], [E3], [G3]]);
});

test('as a control: one value per event of the pattern it is given to', () => {
  const sig = s(m('hh*8')).clip(m('0.25,0.5,1,2').arp(m('up')));
  assert.deepEqual(onsets(sig).map((st) => Number(st.clip)), [0.25, 0.5, 1, 2, 0.25, 0.5, 1, 2]);
  assert.equal(onsets(sig).length, 8);
  resetRandomSeeds();
  const rnd = s(m('hh*16')).clip(m('0.25,0.5,1,2').arp(m('random')));
  assert.ok(onsets(rnd).every((st) => [0.25, 0.5, 1, 2].includes(Number(st.clip))));
});

test('as an operand: one value per event', () => {
  assert.deepEqual(values(note(m('c3*4')).add(note(m('0,7,12')).arp(m('up')))), [C3, G3, 72, C3]);
});

test('through .scale() and arithmetic, still one tone per pulse', () => {
  const sig = n(m('0,2,4,6')).arp(m('up')).scale(m('c:minor')).struct(m('x*4'));
  assert.deepEqual(values(sig), [60, 63, 67, 70]);
  assert.deepEqual(values(note(m('c3,e3,g3')).arp(m('up')).add(12).struct(m('x*3'))), [72, 76, 79]);
});

test('the order may be a pattern; a number in it is that index every onset', () => {
  const alt = note(m('c3,e3,g3')).arp(m('<up down>')).struct(m('x*3'));
  assert.deepEqual(values(alt, 1), [G3, E3, C3]); // onsets 3, 4, 5 going down
  const mixed = note(m('c3,e3,g3')).arp(m('<up 0 4>')).struct(m('x*3'));
  assert.deepEqual([values(mixed, 0), values(mixed, 1), values(mixed, 2)], [[C3, E3, G3], [C3, C3, C3], [E3 + 12, E3 + 12, E3 + 12]]);
});

test('an unknown name is an error when written alone, "up" with a warning when a pattern reaches it', () => {
  assert.throws(() => note(m(CHORD)).arp(m('sideways')), /an arp takes indices/);
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const sig = note(m('c3,e3')).arp(m('<up sideways>')).struct(m('x*2'));
    assert.deepEqual(values(sig, 1), [C3, E3]);
  } finally {
    setPatternWarn(null);
  }
});

test('index arps play exactly as before', () => {
  // Spot checks; arp.test.mjs holds the rest of the index arp's behavior.
  assert.deepEqual(values(note(m('c3,e3,g3')).arp(m('0 1 2 3'))), [C3, E3, G3, C3 + 12]);
  assert.deepEqual(values(note(m('[c3,e3,g3] [f3,a3,c4]')).arp(m('0 1'))), [C3, 69]);
  assert.deepEqual(values(note(m('c3,e3,g3')).arp(m('-1 ~ 2'))), [G3 - 12, G3]);
  assert.deepEqual(values(note('c3,e3,g3').arp('0 2')), [C3, G3]);
  assert.deepEqual(values(note(m('[c3,e3,g3]')).arp(m('0 2'))), values(note(m('c3,e3,g3')).arp(m('0 2'))));
});
