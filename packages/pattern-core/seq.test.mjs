// seq(): a fixed row of steps, each off or a hit with a height and a length, held or struck again;
// its loop, its notes, and the editor's euclid, density and tap button (see seq.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, setPatternWarn, findWidgetCalls, mini, n, seq, setGlobalScale,
  parseSeqRow, seqToken, setSeqStep, seqRestRow, euclidSeqRow, seqLoopHits, seqDensityRow, seqStepAt, seqTapPress, seqTapRelease,
  setAcidLoop, acidLoop,
} = core;

function evalLines(code, base = 0, deck = 'a') {
  const out = injectLocations(code, base);
  const names = Object.keys(core);
  const values = names.map((x) => core[x]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { out, sigs, widgets: takeWidgets() };
}

const r = (x) => Math.round(x * 1000) / 1000;
// Each event as [height, start step, end step] over a row of `total` steps.
const played = (sig, total, cycle = 0) => sig.stepsForCycle(cycle).filter((s) => s.value != null).map((s) => [s.acidHeight, r(s.start * total), r(s.end * total)]);

test('the row: . is off, a height one step, :n held n steps, *n struck on each of n', () => {
  const steps = parseSeqRow('. 0.4 0.4:3 | 0.4*3 x |');
  assert.deepEqual(steps.map((s) => [s.kind, s.value, s.length, s.repeat]), [
    ['rest', null, 1, false], ['on', 0.4, 1, false], ['on', 0.4, 3, false], ['on', 0.4, 3, true], ['rest', null, 1, false],
  ]);
  assert.deepEqual(acidLoop('. 0.4 0.4:3 | 0.4*3 x |'), { from: 3, to: 5 });
  assert.equal(seqToken({ value: 0.456, length: 1 }), '0.46');
  assert.equal(seqToken({ value: 0.5, length: 3 }), '0.5:3');
  assert.equal(seqToken({ value: 0.5, length: 3, repeat: true }), '0.5*3');
  assert.equal(seqToken({ value: 0.5, length: 1, repeat: true }), '0.5');
  assert.equal(setSeqStep('. 0.4 | . |', 2, { value: 0.7, length: 2 }), '. 0.4 | 0.7:2 |');
  assert.equal(setSeqStep('. 0.4:3 .', 1, '.'), '. . .');
  assert.equal(seqRestRow(4), '. . . .');
});

test('seq() and seq(16) are sixteen steps off; seq(8) eight; the count is the row', () => {
  assert.equal(seq().stepCount, 16);
  assert.equal(seq(8).stepCount, 8);
  assert.deepEqual(seq(16).stepsForCycle(0), []);
  const { widgets } = evalLines('seq()\nseq(8)\nseq("0 . 0.5 .")', 0);
  assert.deepEqual(widgets.inputs.map((w) => [w.kind, parseSeqRow(w.value).length]), [['seq', 16], ['seq', 8], ['seq', 4]]);
});

test('timing: a step is 1/(the row) of a cycle, a hold rings over later steps and never moves them', () => {
  const s = seq('0 . 0.5:3 0.25 . . . 1');
  assert.deepEqual(played(s, 8), [[0, 0, 1], [0.5, 2, 5], [0.25, 3, 4], [1, 7, 8]]);
});

test('repeat: a hit struck again on every step of its length', () => {
  assert.deepEqual(played(seq('0.5*3 . . 0.25'), 4), [[0.5, 0, 1], [0.5, 1, 2], [0.5, 2, 3], [0.25, 3, 4]]);
});

test('a hold past the end of the row carries into the next cycle', () => {
  const s = seq('. . . 0.5:3');
  // Counted from before cycle 0 too, as acid()'s loop is: the tail of the last step's note opens it.
  assert.deepEqual(played(s, 4, 0), [[0.5, 0, 2], [0.5, 3, 6]]);
  assert.deepEqual(s.stepsForCycle(1).map((e) => [e.acidHeight, r(e.start * 4), r(e.end * 4), !!e.cont]), [[0.5, 0, 2, true], [0.5, 3, 6, false]]);
});

test('loop: only the steps between the marks play, at the step length of the whole row', () => {
  const s = seq('0 0.2 | 0.4 . 0.5:2 0.7 | 0.9 0.1');
  assert.deepEqual(played(s, 8), [[0.4, 0, 1], [0.5, 2, 4], [0.7, 3, 4], [0.4, 4, 5], [0.5, 6, 8], [0.7, 7, 8]]);
  assert.equal(s.sameEveryCycle, true);
  // A loop that does not go into the row evenly drifts across the cycle, as acid()'s does.
  const drift = seq('0 | 0.4 . 0.5 | . . . .');
  assert.equal(drift.sameEveryCycle, false);
  assert.deepEqual(played(drift, 8, 0).map((e) => e.slice(0, 2)), [[0.4, 0], [0.5, 2], [0.4, 3], [0.5, 5], [0.4, 6]]);
});

test('heights are notes as acid()\'s are: degrees of the song scale from the root in octave 1, two octaves up', () => {
  setGlobalScale(null);
  const notes = (sig) => sig.stepsForCycle(0).map((e) => e.value);
  assert.deepEqual(notes(seq('0 0.5 1')), notes(core.acid('0 0.5 1')));
  assert.deepEqual(notes(seq('0 . 1 .')), [36, 60]); // C minor: C1 to C3
});

test('.scale() takes a chord name or written notes, as the scale control does', () => {
  const notes = (sig) => sig.stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  // A list of notes is a scale of those notes, rooted on the lowest; a chord, the chord's tones.
  assert.deepEqual(notes(n('0 1 2 3 4').scale('c eb g bb')), [60, 63, 67, 70, 72]);
  assert.deepEqual(notes(n('0 1 2 3 4').scale('Cm9')), [60, 62, 63, 67, 70]);
  assert.deepEqual(notes(n('0 1 2').scale('60 63 67')), [60, 63, 67]);
  assert.deepEqual(notes(n('0 1 2').scale('d3 f3 a3')), [62, 65, 69]);
  // On seq() they are its note bank: the heights pick from them, in the acid register unless the
  // notes say an octave.
  assert.deepEqual(notes(seq('0 0.25 0.5 0.75 1').scale('c eb g bb')), [36, 43, 48, 55, 60]);
  assert.deepEqual(notes(seq('0 . 1').scale('Cm9')), [36, 60]);
  assert.deepEqual(notes(seq('0 0.5 1').scale('60 63 67')), [60, 72, 84]);
  assert.deepEqual(core.scaleAtOctave('c eb g bb', 1), '36 39 43 46');
  assert.equal(core.scaleParts('c eb g bb').octave, null);
  assert.equal(core.scaleParts('c3 eb3 g3').octave, 3);
  // A scale name is still read first, and a word that is neither is still an error.
  assert.deepEqual(notes(n('0 1').scale('c minor')), [60, 62]);
  assert.throws(() => n('0').scale('c blorp'), /unknown scale/);
});

test('euclid: the loop (or the whole row) rewritten as pulses over its steps, turned later', () => {
  assert.equal(euclidSeqRow(seqRestRow(8), 3).text, '0 . . 0 . . 0 .');
  assert.equal(euclidSeqRow(seqRestRow(8), 3, 2).text, '0 . 0 . . 0 . .');
  // What was there goes; a hit the euclid keeps on stays exactly as written, held or struck again.
  assert.equal(euclidSeqRow('0.5:2 0.3 . . 0.8*2 . . .', 2).text, '0.5:2 . . . 0.8*2 . . .');
  // A new hit takes the height of the hit to its left, or the first hit's, else 0.
  assert.equal(euclidSeqRow('. . . . . 0.6 . .', 3).text, '0.6 . . 0.6 . . 0.6 .');
  // Only the loop is rewritten, its steps counted from its first.
  assert.equal(euclidSeqRow('0.2 0.2 | . . . . | 0.9', 2).text, '0.2 0.2 | 0.2 . 0.2 . | 0.9');
  // The heights of hits turned off are kept, and come back where a later turn turns them on.
  const a = euclidSeqRow('0.1 0.2 0.3 0.4', 1);
  assert.equal(a.text, '0.1 . . .');
  assert.deepEqual(a.kept, { 1: 0.2, 2: 0.3, 3: 0.4 });
  assert.equal(euclidSeqRow(a.text, 4, 0, a.kept).text, '0.1 0.2 0.3 0.4');
  assert.equal(seqLoopHits('0.1 | 0.2 . 0.3 | 0.4'), 2);
});

test('rotate: what the loop holds turns along it, wrapping, every hit as written', () => {
  const { rotateSeqLoop } = core;
  assert.equal(rotateSeqLoop('0.5:2 . 0.3*2 . 0.9 . . .', 1), '. 0.5:2 . 0.3*2 . 0.9 . .');
  assert.equal(rotateSeqLoop('0.5:2 . 0.3*2 . 0.9 . . .', -1), '. 0.3*2 . 0.9 . . . 0.5:2');
  assert.equal(rotateSeqLoop('0.5 . . 0.2', 4), '0.5 . . 0.2');
  // Only the loop turns, inside itself; the rest and the marks stay.
  assert.equal(rotateSeqLoop('0.9 | 0.1 0.2 . 0.4 | 0.7', 1), '0.9 | 0.4 0.1 0.2 . | 0.7');
  assert.equal(rotateSeqLoop('0.9 | 0.1 0.2 . 0.4 | 0.7', 5), '0.9 | 0.4 0.1 0.2 . | 0.7');
  // A turn and its opposite give back the row; a tapped or typed row turns as a euclid's does.
  const row = '0 . 0.25:3 . . 0.5*2 . .';
  assert.equal(rotateSeqLoop(rotateSeqLoop(row, 3), -3), row);
});

test('density: hits go the weakest first, and steps come on the strongest first, the marks kept', () => {
  const row = '0.5 . 0.2 . 0.7:2 . 0.3 . | . . . . | . . . .';
  assert.equal(seqDensityRow(row, 1), row);
  assert.equal(parseSeqRow(seqDensityRow(row, 0)).filter((s) => s.kind === 'on').length, 0);
  assert.equal(parseSeqRow(seqDensityRow(row, 2)).filter((s) => s.kind === 'on').length, 16);
  assert.deepEqual(acidLoop(seqDensityRow(row, 2)), acidLoop(row));
  const half = parseSeqRow(seqDensityRow(row, 0.5));
  assert.equal(half.filter((s) => s.kind === 'on').length, 2);
  assert.equal(half[0].value, 0.5, 'the downbeat stays');
  // A step that comes on is one step at its left neighbor's height.
  const more = parseSeqRow(seqDensityRow('0.5 . . .', 1.34));
  assert.deepEqual(more.map((s) => (s.kind === 'on' ? [s.value, s.length] : null)), [[0.5, 1], null, [0.5, 1], null]);
});

test('tap: a press lands on the nearest step, quantized, and only ever in the loop', () => {
  const row = '. . . . . . . .';
  assert.deepEqual(seqStepAt(row, 0.26), { step: 2, at: 2 });
  assert.deepEqual(seqStepAt(row, 0.3), { step: 2, at: 2 });
  assert.deepEqual(seqStepAt(row, 0.32), { step: 3, at: 3 });
  assert.equal(seqStepAt(row, 1.5).step, 4);
  // A loop of the steps 2-5: the grid runs through it over and over, from cycle 0.
  const looped = setAcidLoop(row, 2, 6);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((i) => seqStepAt(looped, i / 8).step), [2, 3, 4, 5, 2, 3, 4]);
});

test('tap: a held press is as many steps long as it was held, at least one', () => {
  const t1 = seqTapPress('. . . . . . . .', 0.25);
  assert.equal(t1.text, '. . 0 . . . . .');
  assert.equal(seqTapRelease(t1.text, 0.27, t1.take).text, '. . 0 . . . . .');
  assert.equal(seqTapRelease(t1.text, 0.62, t1.take).text, '. . 0:3 . . . . .');
});

test('tap: a take - the first press after a still pass clears the loop, the next ones add', () => {
  const row = setAcidLoop('0.9 0.1 0.6 . 0.3 . 0.2 0.5', 2, 6); // 0.9 0.1 | 0.6 . 0.3 . | 0.2 0.5
  // The grid's steps 4, 5, 6 are the loop's steps 0, 1, 2 (row steps 2, 3, 4) on its second pass.
  // The first press starts a take: the loop's hits go, outside it nothing moves, and the press lands
  // where it lands, keeping the height that step had.
  let t = seqTapPress(row, 4 / 8);
  assert.equal(t.text, '0.9 0.1 | 0.6 . . . | 0.2 0.5');
  t = { ...t, ...seqTapRelease(t.text, 4.2 / 8, t.take) };
  // Within a pass of the loop (four steps), each press adds a hit. One on a step that had none
  // takes the height of the hit to its left.
  t = seqTapPress(t.text, 5 / 8, t.take);
  assert.equal(t.text, '0.9 0.1 | 0.6 0.6 . . | 0.2 0.5');
  t = { ...t, ...seqTapRelease(t.text, 5.1 / 8, t.take) };
  t = seqTapPress(t.text, 6 / 8, t.take);
  assert.equal(t.text, '0.9 0.1 | 0.6 0.6 0.3 . | 0.2 0.5', 'a step that had a height before the take gets it back');
  t = { ...t, ...seqTapRelease(t.text, 6.1 / 8, t.take) };
  // Not quite a pass later: still the same take, nothing cleared.
  const same = seqTapPress(t.text, 9.9 / 8, t.take);
  assert.equal(same.text, '0.9 0.1 | 0.6 0.6 0.3 . | 0.2 0.5');
  // Still for a whole pass of the loop: the next press is a new take, which clears it again.
  t = seqTapPress(t.text, 10.2 / 8, t.take);
  assert.equal(t.text, '0.9 0.1 | . . 0.3 . | 0.2 0.5');
  // The clock gone back (stopped and started again) is a new take too.
  const back = seqTapPress(t.text, 0, seqTapRelease(t.text, 10.3 / 8, t.take).take);
  assert.equal(back.text, '0.9 0.1 | 0.1 . . . | 0.2 0.5');
});

test('the editor reads seq(): nothing, a count or one row is the sequencer; patterns are the join', () => {
  const kinds = (code) => findWidgetCalls(code).filter((c) => c.kind === 'seq').map((c) => c.at);
  assert.deepEqual(kinds('a: seq()'), [3]);
  assert.deepEqual(kinds('a: seq(16)'), [3]);
  assert.deepEqual(kinds('a: seq("0 . 0.5:2", { width: 12 })'), [3]);
  assert.deepEqual(kinds('a: seq(n("0 1"), n("2"))'), []);
  assert.deepEqual(kinds('a: seq("0 1", "2 3")'), []);
  assert.deepEqual(kinds('a: seq(x)'), []);
  // The sequencer's row is its data, not mini notation; the join's strings are patterns.
  assert.match(injectLocations('seq("0 . 0.5*2")', 0), /_input\(\[0, 5\], 'seq', "0 \. 0\.5\*2"\)/);
  assert.match(injectLocations('seq("0 1", "2 3")', 0), /^seq\(mini\(/);
  // Called with patterns, it is the join it always was.
  const join = seq(mini('0 1 2 3'), mini('4 5 6 7'));
  assert.deepEqual(join.stepsForCycle(0).map((e) => e.value), [0, 1, 6, 7]);
});

test('evaluated, a seq() row is live: the editor\'s new text plays without an evaluation, and lights its tokens', () => {
  const { sigs, widgets } = evalLines('seq("0 . 0.5*2 .")', 0);
  const at = widgets.inputs[0].at;
  assert.equal(widgets.inputs[0].kind, 'seq');
  assert.deepEqual(played(sigs[0], 4), [[0, 0, 1], [0.5, 2, 3], [0.5, 3, 4]]);
  // Both strikes of a repeat carry the span of the one token that writes them.
  const locs = sigs[0].stepsForCycle(0).map((e) => e.loc);
  assert.deepEqual(locs[1], locs[2]);
  assert.ok(core.setWidgetValue('a', at, '. 1:2 . 0.25'));
  assert.deepEqual(played(sigs[0], 4), [[1, 1, 3], [0.25, 3, 4]]);
  assert.deepEqual(core.rowCellSpans('a', at).map((s) => s[2]), [0, 1, 2, 3]);
});

test('steps() has no euclid options any more: pulses and rotate are said once and ignored', () => {
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const { widgets } = evalLines('steps("x . x .", { pulses: 3, rotate: 1 })', 0);
    assert.deepEqual(widgets.inputs[0].opts, {});
    assert.ok(said.some((l) => /steps\(\) has no option "pulses"/.test(l)), said.join('\n'));
  } finally {
    setPatternWarn(null);
  }
});

test('{ octaves }: the heights reach over that many octaves of the scale; two unless said', () => {
  const notes = (sig) => sig.stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  setGlobalScale(null);
  assert.deepEqual(notes(seq('0 . 1 .')), [36, 60]);
  assert.deepEqual(notes(seq('0 . 1 .', { octaves: 1 })), [36, 48]);
  assert.deepEqual(notes(seq('0 . 1 .', { octaves: 4 })), [36, 84]);
  // .scale() picks again over the same reach.
  assert.deepEqual(notes(seq('0 0.5 1', { octaves: 1 }).scale('c eb g bb')), [36, 43, 48]);
  // Evaluated: read from the call, kept whole and in range, and said when it is not.
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const { sigs, widgets } = evalLines('seq("0 . 1 .", { octaves: 3 })\nseq("0 . 1 .", { octaves: 9 })\nseq("0 . 1 .")', 0);
    assert.deepEqual(widgets.inputs.map((x) => x.opts), [{ octaves: 3 }, { octaves: 4 }, {}]);
    assert.deepEqual(sigs.map(notes), [[36, 72], [36, 84], [36, 60]]);
    assert.ok(said.some((l) => /seq\(\{ octaves \}\) is a whole number from 1 to 4 - got 9, using 4/.test(l)), said.join('\n'));
  } finally {
    setPatternWarn(null);
  }
  // acid() is as it was.
  assert.deepEqual(notes(core.acid('0 . 1 .')), [36, 60]);
});

test('{ mono: true }: a hit cuts off whatever is still ringing', () => {
  // Poly: the hold rings on under the hits after it. Mono: each one cuts it off.
  assert.deepEqual(played(seq('0.5:4 . 0.25 .'), 4), [[0.5, 0, 4], [0.25, 2, 3]]);
  assert.deepEqual(played(seq('0.5:4 . 0.25 .', { mono: true }), 4), [[0.5, 0, 2], [0.25, 2, 3]]);
  // Round the loop: the next pass's first note cuts off one ringing past the end.
  assert.deepEqual(played(seq('0.1 . 0.5:4 .', { mono: true }), 4), [[0.1, 0, 1], [0.5, 2, 4]]);
  // A strike of a repeated hit gives way to the hit written on its step.
  assert.deepEqual(played(seq('0.5*3 0.9 . .', { mono: true }), 4), [[0.5, 0, 1], [0.9, 1, 2], [0.5, 2, 3]]);
  const { widgets } = evalLines('seq("0 .", { mono: true })', 0);
  assert.deepEqual(widgets.inputs[0].opts, { mono: true });
});

test('the editor writes the options and the .scale() after the call', () => {
  const { callArgs, optionWrite, trailingScale, trailingScaleEdit } = core;
  const apply = (code, e) => (e ? code.slice(0, e.from) + e.text + code.slice(e.to) : code);
  const opt = (code, key, value) => apply(code, optionWrite('seq', callArgs(code, 3), key, value));
  assert.equal(opt('seq("0 .")', 'octaves', 3), 'seq("0 .", { octaves: 3 })');
  assert.equal(opt('seq("0 .", { octaves: 3 })', 'octaves', 1), 'seq("0 .", { octaves: 1 })');
  assert.equal(opt('seq("0 .", { octaves: 3 })', 'octaves', null), 'seq("0 .")');
  assert.equal(opt('seq("0 .", { octaves: 3 })', 'mono', true), 'seq("0 .", { octaves: 3, mono: true })');
  assert.equal(opt('seq("0 .", { octaves: 3, mono: true })', 'mono', null), 'seq("0 .", { octaves: 3 })');
  assert.equal(opt('seq("0 .", { mono: true })', 'mono', null), 'seq("0 .")');
  const sc = (code, text) => apply(code, trailingScaleEdit(code, callArgs(code, 3).close, text));
  assert.equal(sc('seq("0 .").synth("Analog")', 'A minor'), 'seq("0 .").scale("A minor").synth("Analog")');
  assert.equal(sc('seq("0 .").scale("c minor").synth("Analog")', 'Cm9'), 'seq("0 .").scale("Cm9").synth("Analog")');
  assert.equal(sc('seq("0 .")\n  .scale("c minor")', 'd minor'), 'seq("0 .")\n  .scale("d minor")');
  assert.equal(sc('seq("0 .").scale("c minor").synth("Analog")', null), 'seq("0 .").synth("Analog")');
  assert.equal(trailingScale('seq("0 .").synth("x")', 8), null);
});

test('the picker\'s notes: degrees left in written as notes from the root up; a root moved', () => {
  const { scaleNotesText, transposePitchSet } = core;
  assert.equal(scaleNotesText('A minor', [0, 2, 4], 1), 'a1 c2 e2');
  assert.equal(scaleNotesText('c3 minor', [0, 2, 4, 6]), 'c3 eb3 g3 bb3');
  assert.equal(transposePitchSet('Cm9', 2), 'Dm9');
  assert.equal(transposePitchSet('c eb g bb', 9, 1), 'a1 c2 e2 g2');
  assert.equal(transposePitchSet('A minor', 2), null);
  // Written so, the notes play as the degrees did: the root stays the root.
  const notes = (sig) => sig.stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  assert.deepEqual(notes(seq('0 0.5 1', { octaves: 1 }).scale('a1 c2 e2')), [45, 52, 57]);
});
