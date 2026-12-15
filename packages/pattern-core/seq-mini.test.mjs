import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seqTimeline } from './src/seq.mjs';
import { seqToMini, miniToSeq, simpleMini, seqToMiniEdit, miniToSeqEdit, trackScaleAt } from './src/seq-mini.mjs';

const apply = (code, e) => code.slice(0, e.from) + e.text + code.slice(e.to);
const at = (code, needle) => code.indexOf(needle) + 1;

test('rows become mini steps: rests, notes, stacks, holds, repeats', () => {
  // c major from c3, span 14: height k/14 plays the k-th scale step.
  assert.equal(seqToMini('0 . 0.5', { scale: 'c major' }), 'c3 ~ c4');
  assert.equal(seqToMini('0.14:3 . 0.29*2', { scale: 'c major' }), 'e3@3 ~ g3!2');
  assert.equal(seqToMini('0.14,0.29 .', { scale: 'c major' }), '[e3,g3] ~');
});

test('only the loop is kept', () => {
  assert.equal(seqToMini('0 0.07 | 0.14 0.29 | 0.43 .', { scale: 'c major' }), '[e3 g3]*3');
});

test('the loop keeps its timing: [...]*m, m = row steps / loop steps (a page\'s, with pages)', () => {
  assert.equal(seqToMini('| 0 . | 0.5', { scale: 'c major' }), '[c3 ~]*1.5');
  assert.equal(seqToMini('| 0 . 0.14 . | ' + Array(12).fill('.').join(' '), { scale: 'c major' }), '[c3 ~ e3 ~]*4');
  assert.equal(seqToMini('| 0 . | 0.5 .', { scale: 'c major', pages: 2 }), 'c3 ~');
  assert.equal(seqToMini('| 0 . | 0.5 . . .', { scale: 'c major', pages: 2 }), '[c3 ~]*1.5');
  assert.equal(seqToMini('| 0 . | 0.5 .', { scale: 'c major' }), '[c3 ~]*2');
});

test('a [...]*m wrapper is a loop followed by rests', () => {
  const made = miniToSeq('[c3 e3 ~ g3]*3', 'c major');
  assert.equal(made.row, '| 0 0.14 . 0.29 | ' + Array(8).fill('.').join(' '));
  assert.equal(seqToMini(made.row, { scale: 'c major', mono: false }), '[c3 e3 ~ g3]*3');
  assert.equal(miniToSeq('[c3@2 e3]*2', 'c major').row, '| 0:2 . 0.14 | . . .');
  assert.equal(miniToSeq('[c3 e3]*1', 'c major').row, '0 0.14');
  for (const bad of ['[c3 e3]*1.5', '[c3 e3]*0', '[c3 e3]*2 g3', '[c3,e3]*2', '[c3 <e3 g3>]*2']) assert.equal(miniToSeq(bad, 'c major'), null, bad);
});

test('pages become the cycles of an alternation', () => {
  assert.equal(seqToMini('0 . 0.5 .', { scale: 'c major', pages: 2 }), '<[c3 ~] [c4 ~]>');
  assert.equal(seqToMini('0 . 0.5 .', { scale: 'c major', pages: 1 }), 'c3 ~ c4 ~');
});

test('a poly row takes the rests a hold rings over into its length', () => {
  assert.equal(seqToMini('0:3 . . 0.5', { scale: 'c major', mono: false }), 'c3@3 c4');
});

test('root and span move the notes', () => {
  assert.equal(seqToMini('0 1', { scale: 'c major', root: 48, span: 7 }), 'c2 c3');
});

test('simple mini only', () => {
  assert.ok(simpleMini('c3 ~ [e3,g3] c3@2 e3!2'));
  for (const bad of ['c3*2', '<c3 d3>', 'c3 [d3 e3]', '60 62', 'bd sd', 'c3/2', 'c3(3,8)', 'c3?', '_ c3', 'c3!2 _', '']) assert.equal(simpleMini(bad), null, bad);
  assert.deepEqual(simpleMini('c3 _ _ d3').map((s) => s.length), [3, 1]);
});

test('mini becomes a row', () => {
  assert.equal(miniToSeq('c3 ~ [e3,g3]@2 g3!3', 'c major').row, '0 . 0.14,0.29:2 . 0.29*3 . .');
  assert.equal(miniToSeq('c3 _ ~@2', 'c major').row, '0:2 . . .');
  assert.equal(miniToSeq('c3 <d3 e3>', 'c major'), null);
});

test('a note off the scale snaps to the nearest scale note', () => {
  // c# is not in c major: the tie goes down, to c.
  assert.equal(miniToSeq('c#3', 'c major').row, '0');
  const back = seqToMini(miniToSeq('d#3', 'c major').row, { scale: 'c major', mono: false });
  assert.equal(back, 'd3');
});

test('a root is added when notes fall below the default root or above its reach', () => {
  const low = miniToSeq('c2 e2', 'c major');
  assert.equal(low.root, 48);
  assert.equal(low.args, `"${low.row}", { root: 48, mono: false }`);
  assert.equal(seqToMini(low.row, { scale: 'c major', root: low.root, mono: false }), 'c2 e2');
  assert.equal(miniToSeq('c3 e3', 'c major').root, null);
  assert.equal(miniToSeq('c6 d6', 'c major').root, 96);
});

test('round trip', () => {
  for (const mini of ['c3 ~ e3@2 [e3,g3] g3!2', 'd3 f3 a3 ~', 'c2@3 g2']) {
    const made = miniToSeq(mini, 'c major');
    assert.equal(seqToMini(made.row, { scale: 'c major', root: made.root, mono: false }), mini, mini);
  }
});

test('the scale is the chain\'s, else the song\'s, else the default', () => {
  const code = 'lead: note("c3")\n  .scale("d minor")\n\nbass: note("c3")';
  assert.equal(trackScaleAt(code, at(code, 'note('), 'e major'), 'd minor');
  assert.equal(trackScaleAt(code, at(code, 'bass') + 10, 'e major'), 'e major');
  assert.equal(trackScaleAt(code, at(code, 'bass') + 10, null), 'c major');
});

test('.seq("…", opts) -> .note("…")', () => {
  const code = 'lead: s("sine").seq("| 0 . 0.5 | 0.29", { mono: false, root: 60 }).fx("x")';
  assert.equal(apply(code, seqToMiniEdit(code, at(code, '.seq'), 'c major')), 'lead: s("sine").note("[c3 ~ c4]*1.3333").fx("x")');
});

test('.note(seq("…")) -> .note("…")', () => {
  const code = 's("sine").note(seq("0 0.5:2"))';
  assert.equal(apply(code, seqToMiniEdit(code, at(code, 'seq('), 'c major')), 's("sine").note("c3 c4@2")');
});

test('a bare seq("…") -> note("…")', () => {
  const code = 'seq("0 . 0.14,0.29")\n  .s("sine")';
  assert.equal(apply(code, seqToMiniEdit(code, 3, 'c major')), 'note("c3 ~ [e3,g3]")\n  .s("sine")');
});

test('a seq whose row or root is code is left alone; so is a join of patterns', () => {
  assert.equal(seqToMiniEdit('x.seq(row)', 4), null);
  assert.equal(seqToMiniEdit('x.seq("0 1", { root: r })', 4), null);
  assert.equal(seqToMiniEdit('seq("a b", "c d")', 4), null);
});

test('.note("…") -> .seq("…") in the track\'s scale', () => {
  const code = 'lead: s("sine").note("c3 ~ e3@2").scale("c major").fx("x")';
  const e = miniToSeqEdit(code, at(code, '"c3'), null);
  assert.equal(apply(code, e), 'lead: s("sine").seq("0 . 0.14:2 .", { mono: false }).scale("c major").fx("x")');
});

test('bare note("…") -> seq("…"), the root added when needed', () => {
  const code = 'note("c2 e2")\n  .s("sine")';
  assert.equal(apply(code, miniToSeqEdit(code, 8, 'c major')), 'seq("0 0.14", { root: 48, mono: false })\n  .s("sine")');
});

test('a note string that is not simple, or not a note() string, offers nothing', () => {
  assert.equal(miniToSeqEdit('x.note("<c3 d3>")', 10), null);
  assert.equal(miniToSeqEdit('x.note("c3*2")', 10), null);
  assert.equal(miniToSeqEdit('x.s("c3 d3")', 7), null);
  assert.equal(miniToSeqEdit('x.note("c3", 2)', 9), null);
});

// The notes a row plays in a cycle, as [start, end, pitches] in fractions of it, read through seqTimeline
// (poly, as miniToSeq writes it) - and the same from the mini's own steps.
const seqTimes = (row) => {
  const tl = seqTimeline(row, false);
  const per = tl.per;
  return tl.notes.flatMap((n) => {
    const out = [];
    for (let at = n.index; at < per; at += tl.span) out.push([at / per, (at + n.length) / per, n.values.length]);
    return out;
  }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
};
const miniTimes = (mini) => {
  const w = /^\[([\s\S]*)\]\*([\d.]+)$/.exec(mini);
  const steps = simpleMini(w ? w[1] : mini);
  const m = w ? Number(w[2]) : 1;
  const total = steps.reduce((n, s) => n + s.length, 0) * m;
  const out = [];
  for (let pass = 0; pass < m; pass++) {
    let at = 0;
    for (const s of steps) {
      if (s.notes.length) {
        if (s.repeat) for (let k = 0; k < s.length; k++) out.push([pass / m + (at + k) / total, pass / m + (at + k + 1) / total, s.notes.length]);
        else out.push([pass / m + at / total, pass / m + (at + s.length) / total, s.notes.length]);
      }
      at += s.length;
    }
  }
  return out.filter(([a]) => a < 1 - 1e-9).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
};
const close = (a, b) => assert.equal(a.length, b.length) || a.forEach((x, i) => x.forEach((v, j) => assert.ok(Math.abs(v - b[i][j]) < 1e-9, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`)));

test('mini to seq plays the same: holds, repeats and chords, at m = 1 and 2', () => {
  for (const mini of ['c3 ~ e3@2 [e3,g3] g3!2', 'c3@2 ~ d3', '[c3@2 [e3,g3] ~ e3!2]*2', '[c3 e3@3]*2', 'c3 e3 g3']) {
    const made = miniToSeq(mini, 'c major');
    assert.equal(seqToMini(made.row, { scale: 'c major', mono: false }), mini, mini);
    close(seqTimes(made.row), miniTimes(mini));
  }
});

test('seq to mini plays the same, loop and m included', () => {
  const rows = ['0 . 0.14:2 . 0.29,0.43 0.5*2 .', '0 . 0.5 . | 0.14,0.29 . 0.5:2 . |', '| 0.14:3 . . 0.5 | . . . .'];
  for (const row of rows) {
    const mini = seqToMini(row, { scale: 'c major', mono: false });
    close(miniTimes(mini), seqTimes(row));
  }
});
