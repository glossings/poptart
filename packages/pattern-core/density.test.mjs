// The editor menu's density slider: a row thinned, the weakest hits first, or filled, the
// strongest rests first, from how it stood - and back again (see src/widget-calls.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { densityRow, DENSITY_MAX, parseCells } from './src/widget-calls.mjs';

const ROW = 'x . x x x . x x x . x x x . x x';
const hits = (t) => parseCells(t).map((c, i) => (c.on ? i : -1)).filter((i) => i >= 0);

test('thinning drops the weakest hits first and keeps the downbeat last', () => {
  assert.deepEqual(hits(densityRow(ROW, 0.25)), [0, 8, 12]);
  assert.deepEqual(hits(densityRow(ROW, 0.5)), [0, 4, 6, 8, 12, 14]);
  assert.deepEqual(hits(densityRow(ROW, 0)), []);
  assert.equal(densityRow(ROW, 1), ROW, 'the middle is the row as written');
});

test('filling takes the strongest rests first, up to every cell', () => {
  assert.deepEqual(hits(densityRow('x . . . . . . .', 1 + 1 / 7)), [0, 4], 'one rest filled: the half');
  assert.deepEqual(hits(densityRow('x . . . . . . .', 1 + 3 / 7)), [0, 2, 4, 6], 'then the quarters');
  assert.equal(hits(densityRow('x . . . . . . .', DENSITY_MAX)).length, 8);
});

test('the same amount from the same row is the same row: a drag back puts back what went', () => {
  for (const a of [0.1, 0.4, 0.7, 1.3, 1.8]) assert.equal(densityRow(ROW, a), densityRow(ROW, a));
  const thin = hits(densityRow(ROW, 0.4));
  const thinner = hits(densityRow(ROW, 0.2));
  assert.ok(thinner.every((i) => thin.includes(i)), 'a thinner row is a subset of a less thin one');
});

test('the row keeps its spelling: one character a step stays so, and a token row its spacing', () => {
  assert.equal(densityRow('x.x.x.x.', 0.5), 'x...x...');
  assert.equal(densityRow('bd . . . . . . .', 1.25).split(' ')[4], 'bd', 'a new hit takes the token beside it');
  assert.equal(densityRow('', 0.5), '');
});
