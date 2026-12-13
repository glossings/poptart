// The ruler playhead of a drawn row (seq(), acid(), kit(), steps()) follows the track's own reading
// of it: probedCellSteps lists the cells playing in a cycle, rests included, under whatever time
// transform the chain holds (see probed-grid.mjs and row-probe.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const { injectLocations, beginWidgets, takeWidgets, probedCellSteps } = core;

function track(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  const values = names.map((x) => core[x]);
  beginWidgets(deck);
  const sig = new Function(...names, `return ${out}`)(...values);
  takeWidgets();
  return { sig, end: code.length, code };
}

// The step of the row's text each probed cell is, by its span: `at` is where the row's text starts.
const cellsAt = (t, c, textAt) => (probedCellSteps(t.sig, 'a', 0, t.end, c) ?? []).map((s) => ({
  start: Math.round(s.start * 1000) / 1000,
  end: Math.round(s.end * 1000) / 1000,
  item: s.locs.map(([a]) => a - textAt),
}));
const textAt = (code) => code.indexOf('"') + 1;

const ROW = '0 . 0.4:4 . 0.7 . . . 0.2 . . . 0.5:6 . . .';

test('a seq under .rib(0, 1) is followed from its first bar every bar, rests and holds included', () => {
  const code = `seq("${ROW}").rib(0, 1)`;
  const t = track(code);
  const at = textAt(code);
  const first = cellsAt(t, 0, at);
  assert.ok(first.length > 12, 'a cell for every slot of the bar, rests too');
  assert.ok(first.some((c) => c.item[0] === 2), 'the rest after the first hit (text offset 2) is followed');
  for (const c of [1, 2, 5]) assert.deepEqual(cellsAt(t, c, at), first, `cycle ${c} is bar 0 again`);
  // without it the pass (24 slots) carries on across the bars
  const plain = track(`seq("${ROW}")`);
  assert.notDeepEqual(cellsAt(plain, 1, at), cellsAt(plain, 0, at));
  assert.deepEqual(cellsAt(plain, 1, at).slice(-3).map((c) => c.item[0]), [4, 10, 12], 'the pass (24 slots) has gone round past the bar, not back to its start');
});

test('a held hit keeps the playhead on its step through its length, pushed; poly follows the grid', () => {
  const code = 'seq("0.5:3 . 0.2")';
  const at = textAt(code);
  const t = track(code);
  // 3 + 1 + 1 slots over 3 steps a cycle: the first bar is the held hit alone, the next a rest, the
  // last hit and the held one coming round again
  assert.deepEqual(cellsAt(t, 0, at).map((c) => [c.item[0], c.start, c.end]), [[0, 0, 1]]);
  assert.deepEqual(cellsAt(t, 1, at).map((c) => c.item[0]), [6, 8, 0], 'the rest, the last hit, the held one round again');
  const poly = cellsAt(track('seq("0.5:3 . 0.2", { mono: false })'), 0, at);
  assert.equal(poly.length, 3, 'a step each, the long hit one step on the grid');
  assert.deepEqual(poly.map((c) => c.item[0]), [...poly.map((c) => c.item[0])].sort((x, y) => x - y));
});

test('an acid row under .fast(2) is followed twice a bar, every step', () => {
  const code = 'acid("0 . 0.25~ 0.25 . . 0.5 .").fast(2)';
  const at = textAt(code);
  const t = track(code);
  const cells = cellsAt(t, 0, at);
  assert.equal(cells.length, 16, 'eight steps, twice');
  assert.deepEqual(cells.slice(0, 8).map((c) => c.item[0]), cells.slice(8).map((c) => c.item[0]));
  assert.equal(new Set(cells.map((c) => c.item[0])).size, 8, 'all eight steps, rests and a held one too');
  assert.equal(cells[0].end, 0.063);
});

test('a row slowed down is followed over as many bars as it takes', () => {
  const code = 'acid("0 . 0.25 0.5").slow(2)';
  const at = textAt(code);
  const t = track(code);
  assert.deepEqual(cellsAt(t, 0, at).map((c) => c.item[0]), [0, 2]);
  assert.deepEqual(cellsAt(t, 1, at).map((c) => c.item[0]), [4, 9]);
});

test('a block with no row, or a row outside it, is not followed; what plays is untouched by the read', () => {
  const t = track('n("0 1")');
  assert.equal(probedCellSteps(t.sig, 'a', 0, t.end, 0), null);
  const code = 'seq("0 . 0.5 .")';
  const s = track(code);
  assert.equal(probedCellSteps(s.sig, 'a', 1000, 2000, 0), null, 'the row is not in that block');
  const played = (c) => s.sig.stepsForCycle(c).filter((x) => x.value != null).length;
  const before = played(0);
  probedCellSteps(s.sig, 'a', 0, s.end, 0);
  assert.equal(played(0), before);
  assert.equal(before, 2, 'the rests stay rests');
});
