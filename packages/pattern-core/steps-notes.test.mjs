// A steps() row is hits, not pitches: as a track's head, each x plays the default note (C3), the
// way vel("1!4").s("sd") does, instead of its 1 read as MIDI note 1.

import test from 'node:test';
import assert from 'node:assert/strict';

import { note } from './src/signal.mjs';
import { steps } from './src/widgets.mjs';

const C3 = note('c3').sample(0, 1, 0);

test('steps().s() plays each x at the default note', () => {
  const sig = steps('. . . . x . . . . . . . x . . .').s('hosd:18');
  assert.deepEqual(sig.stepsForCycle(0).map((s) => [s.start, s.value, s.cfg.note]), [[0.25, 'hosd:18', C3], [0.75, 'hosd:18', C3]]);
  assert.deepEqual(sig.sampler.note.stepsForCycle(0).map((s) => s.value), [C3, C3]);
});

test('steps().synth() plays each x at the default note', () => {
  assert.deepEqual(steps('x . x .').synth('X').stepsForCycle(0).map((s) => s.value), [C3, C3]);
});

test('steps() keeps its hits through a transform ahead of the source', () => {
  assert.deepEqual(steps('x . x .').fast(2).s('sd').sampler.note.stepsForCycle(0).map((s) => s.value), [C3, C3, C3, C3]);
});

test('a number written in a cell is that note', () => {
  assert.deepEqual(steps('x . 64 .').s('sd').sampler.note.stepsForCycle(0).map((s) => s.value), [C3, 64]);
});
