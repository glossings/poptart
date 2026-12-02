// A steps() row is hits, not pitches: as a track's head, each x plays the default note (C3), the
// way vel("1!4").s("sd") does, instead of its 1 read as MIDI note 1.

import test from 'node:test';
import assert from 'node:assert/strict';

import { note, cat, seq, choose, set, mini } from './src/signal.mjs';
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

// cat(), seq(), choose() and set(a, b) are rows of hits when every part is one, so the x's still
// play the default note after them; a part that is not a row keeps its own notes.

const hits = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((s) => s.value != null).map((s) => s.cfg?.note ?? s.value);

test('cat() and seq() of rows into .s() play the default note, like a bare row', () => {
  const kick = cat(steps(mini('x . . . x . . x', 0)), steps(mini('x x x .', 0))).s(mini('mbd', 0));
  assert.deepEqual(hits(kick, 0), [C3, C3, C3]);
  assert.deepEqual(hits(kick, 1), [C3, C3, C3]);
  assert.deepEqual(hits(seq(steps('x . x .'), steps('x x x x')).s('sd')), [C3, C3, C3]);
  assert.deepEqual(hits(choose(steps('x . x .'), steps('x x . .')).synth('X')), [C3, C3]);
  assert.deepEqual(hits(set(steps('x . . .'), steps('. . x .')).s('sd')), [C3, C3]);
});

test('a row joined with notes plays its x at the default note and the notes as written', () => {
  const lead = cat(steps('x . x .'), note('c2 e2')).synth('X');
  assert.deepEqual(hits(lead, 0), [C3, C3]);
  assert.deepEqual(hits(lead, 1), [note('c2').sample(0, 1, 0), note('e2').sample(0, 1, 0)]);
  assert.equal(lead.pitchKind, 'note');
  // a note 1 in the other part stays note 1: only the row's hits are the default note
  assert.deepEqual(hits(cat(steps('x .'), note('1 1')).synth('X'), 1), [1, 1]);
});

test('a join keeps the count of steps its parts share, and cat() follows the part playing', () => {
  assert.equal(cat(steps('x . x .'), steps('x x . .')).stepCount, 4);
  assert.equal(seq(steps('x . x .'), steps('x x . .')).stepCount, 4);
  const count = cat(steps('x . x .'), steps('x . x . x . x .')).stepCount;
  assert.deepEqual([0.5, 1.5, 2.5].map((p) => count.sample(p, 1, p)), [4, 8, 4]);
  assert.equal(seq(steps('x . x .'), steps('x . x . x . x .')).stepCount, null, 'two counts in one cycle: none');
  assert.equal(cat(steps('x . x .'), note(60)).stepCount, null, 'a part with no count: none');
  // pace() reads it: a cycle where the 4-cell row plays runs at 8 steps, twice as fast - the row's
  // turn in its first half, the 8-cell row's turn in its second
  const paced = cat(steps('x . . .'), steps('x . . . x . . .')).pace(8);
  assert.deepEqual(paced.stepsForCycle(0).filter((s) => s.value != null).map((s) => s.start), [0, 0.5, 0.75]);
});
