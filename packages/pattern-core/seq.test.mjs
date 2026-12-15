// seq(): a fixed row of steps, each off or a hit with a height and a length, held or struck again;
// its loop, its notes, and the editor's euclid, density and tap button (see seq.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, setPatternWarn, findWidgetCalls, mini, n, seq, setGlobalScale,
  parseSeqRow, seqToken, setSeqStep, seqRestRow, seqLoopHits, seqDensityRow, seqStepAt, seqTapPress, seqTapRelease,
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
// A row on its grid: seq()'s poly, `{ mono: false }` (it plays mono, pushed, unless it says so).
const POLY = { mono: false };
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
  const s = seq('0 . 0.5:3 0.25 . . . 1', POLY);
  assert.deepEqual(played(s, 8), [[0, 0, 1], [0.5, 2, 5], [0.25, 3, 4], [1, 7, 8]]);
});

test('repeat: a hit struck again on every step of its length', () => {
  assert.deepEqual(played(seq('0.5*3 . . 0.25', POLY), 4), [[0.5, 0, 1], [0.5, 1, 2], [0.5, 2, 3], [0.25, 3, 4]]);
});

test('a hold past the end of the row carries into the next cycle', () => {
  const s = seq('. . . 0.5:3', POLY);
  // Counted from before cycle 0 too, as acid()'s loop is: the tail of the last step's note opens it.
  assert.deepEqual(played(s, 4, 0), [[0.5, 0, 2], [0.5, 3, 6]]);
  assert.deepEqual(s.stepsForCycle(1).map((e) => [e.acidHeight, r(e.start * 4), r(e.end * 4), !!e.cont]), [[0.5, 0, 2, true], [0.5, 3, 6, false]]);
});

test('loop: only the steps between the marks play, at the step length of the whole row', () => {
  const s = seq('0 0.2 | 0.4 . 0.5:2 0.7 | 0.9 0.1', POLY);
  assert.deepEqual(played(s, 8), [[0.4, 0, 1], [0.5, 2, 4], [0.7, 3, 4], [0.4, 4, 5], [0.5, 6, 8], [0.7, 7, 8]]);
  assert.equal(s.sameEveryCycle, true);
  // A loop that does not go into the row evenly drifts across the cycle, as acid()'s does.
  const drift = seq('0 | 0.4 . 0.5 | . . . .', POLY);
  assert.equal(drift.sameEveryCycle, false);
  assert.deepEqual(played(drift, 8, 0).map((e) => e.slice(0, 2)), [[0.4, 0], [0.5, 2], [0.4, 3], [0.5, 5], [0.4, 6]]);
});

test('heights are notes: degrees of the song scale from C3, two octaves up', () => {
  setGlobalScale(null);
  const notes = (sig) => sig.stepsForCycle(0).map((e) => e.value);
  assert.deepEqual(notes(seq('0 0.5 1')), notes(core.acid('0 0.5 1')).map((m) => m + 24));
  assert.deepEqual(notes(seq('0 . 1 .')), [60, 84]); // C minor: C3 to C5
});

test('.scale() takes a chord name or written notes, as the scale control does', () => {
  const notes = (sig) => sig.stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  // A list of notes is a scale of those notes, rooted on the lowest; a chord, the chord's tones.
  assert.deepEqual(notes(n('0 1 2 3 4').scale('c eb g bb')), [60, 63, 67, 70, 72]);
  assert.deepEqual(notes(n('0 1 2 3 4').scale('Cm9')), [60, 62, 63, 67, 70]);
  assert.deepEqual(notes(n('0 1 2').scale('60 63 67')), [60, 63, 67]);
  assert.deepEqual(notes(n('0 1 2').scale('d3 f3 a3')), [62, 65, 69]);
  // On seq() they are its note bank: the heights pick from them, from its root (C3 by default) up
  // two octaves of them - where the notes are written only says which notes they are.
  assert.deepEqual(notes(seq('0 0.25 0.5 0.75 1').scale('c eb g bb')), [60, 67, 72, 79, 84]);
  assert.deepEqual(notes(seq('0 . 1').scale('Cm9')), [60, 84]);
  assert.deepEqual(notes(seq('0 0.5 1').scale('60 63 67')), [60, 72, 84]);
  assert.deepEqual(core.scaleAtOctave('c eb g bb', 1), '36 39 43 46');
  assert.equal(core.scaleParts('c eb g bb').octave, null);
  assert.equal(core.scaleParts('c3 eb3 g3').octave, 3);
  // A scale name is still read first, and a word that is neither is still an error.
  assert.deepEqual(notes(n('0 1').scale('c minor')), [60, 62]);
  assert.throws(() => n('0').scale('c blorp'), /unknown scale/);
});

test('{ pulses }: the loop\'s rhythm is a euclid at play time, each hit from the row', () => {
  const { seqLoopSteps, seqBakePulses } = core;
  const hits = (sig, total, cycle = 0) => played(sig, total, cycle).map(([h, a]) => [h, a]);
  // Over an empty row the euclid's hits are 0, one step each; the row text stays as written.
  assert.deepEqual(hits(seq(seqRestRow(8), { pulses: 3, mono: false }), 8), [[0, 0], [0, 3], [0, 6]]);
  // A hit on a step that holds one is that step's, length and repeat and all; one on a step that is
  // off takes the nearest hit to its left, round the loop.
  const loop = parseSeqRow('0.5:2 0.3 . 0.8*2 . . . .');
  const out = seqLoopSteps(loop, { pulses: 3 }).map((x) => (x.kind === 'on' ? seqToken(x) : '.'));
  assert.deepEqual(out, ['0.5:2', '.', '.', '0.8*2', '.', '.', '0.8*2', '.']);
  assert.deepEqual(seqLoopSteps(parseSeqRow('. . . . . 0.6:3 . .'), { pulses: 3 }).map((x) => (x.kind === 'on' ? seqToken(x) : '.')), ['0.6:3', '.', '.', '0.6:3', '.', '.', '0.6:3', '.']);
  // Only the loop's steps: a hit outside it lends nothing, so these are 0.
  assert.deepEqual(hits(seq('0.9 | . . . . | 0.1', { pulses: 2, mono: false }), 6), [[0, 0], [0, 2], [0, 4]]);
  // Baked: the euclid written into the row, the rest of it as it was.
  assert.equal(seqBakePulses('0.5:2 0.3 . 0.8*2 . . . .', 3), '0.5:2 . . 0.8*2 . . 0.8*2 .');
  assert.equal(seqBakePulses('0.2 | 0.4 . . . | 0.7', 2), '0.2 | 0.4 . 0.4 . | 0.7');
  // A pattern of pulses: read where each cycle begins.
  const p = seq(seqRestRow(8), { pulses: '<3 5>', mono: false });
  assert.equal(p.sameEveryCycle, false);
  assert.deepEqual([0, 1, 2].map((c) => hits(p, 8, c).length), [3, 5, 3]);
});

test('{ rotate }: what the loop plays is turned at play time, after the euclid, before the push', () => {
  const { seqLoopSteps, seqTimeline } = core;
  const toks = (row, live) => seqLoopSteps(parseSeqRow(row), live).map((x) => (x.kind === 'on' ? seqToken(x) : '.')).join(' ');
  assert.equal(toks('0.5:2 . 0.3*2 . 0.9 . . .', { rotate: 1 }), '. 0.5:2 . 0.3*2 . 0.9 . .');
  assert.equal(toks('0.5:2 . 0.3*2 . 0.9 . . .', { rotate: -1 }), '. 0.3*2 . 0.9 . . . 0.5:2');
  assert.equal(toks(seqRestRow(8), { pulses: 3, rotate: 2 }), '0 . 0 . . 0 . .'); // each hit two later, the last round to the start
  // On the grid: the hits sound where they are turned to; the row text is as written.
  assert.deepEqual(played(seq('0.5 . 0.25 .', { rotate: 1, mono: false }), 4), [[0.5, 1, 2], [0.25, 3, 4]]);
  // Pushed: turned first, then laid out - the hold that now comes second pushes what follows it.
  const t = seqTimeline('0.5:3 0.25 . .', true, { rotate: 1 });
  assert.deepEqual(t.notes.map((n) => [n.index, n.length, n.value]), [[1, 3, 0.5], [4, 1, 0.25]]);
  assert.deepEqual(t.place, [0, 1, 1, 1, 2, 3]);
  assert.deepEqual(t.source, [3, 0, 0, 0, 1, 2]);
  // A pattern of turns, a cycle each.
  const r = seq('1 . . .', { rotate: '<0 2>', mono: false });
  assert.deepEqual([0, 1].map((c) => played(r, 4, c).map(([, a]) => a)), [[0], [2]]);
  // Evaluated: written as options, a number or a pattern; the host answers what a pattern reads.
  const { widgets } = evalLines('seq("0 . . .", { pulses: 3, rotate: 1 })\nseq("0 . . .", { pulses: "<3 5>", rotate: knob(2, 0, 7, 1) })', 0);
  assert.deepEqual(JSON.parse(JSON.stringify(widgets.inputs.filter((x) => x.kind === 'seq').map((x) => x.opts))), [
    { pulses: 3, rotate: 1 }, { pulses: 3, pulsesLive: true, rotateLive: true, rotateFrom: widgets.inputs.find((x) => x.kind === 'knob').at },
  ].map((o, i) => (i === 1 ? { pulsesLive: true, rotateLive: true, rotateFrom: o.rotateFrom } : o)));
});

test('tap with { rotate }: the hit is written where it is drawn so that it sounds where it was pressed', () => {
  // Turned one later, a press on the grid's step 2 is the row's step 1.
  assert.equal(seqTapPress('. . . .', 2 / 4, { live: { rotate: 1 } }).text, '. 0 . .');
  // ...and with pulses written the press lands on the euclid's line too.
  assert.equal(seqStepAt(seqRestRow(8), 3 / 8, false, { pulses: 3, rotate: 0 }).step, 3);
});

test('randomize: new heights for the loop\'s hits, the rhythm, lengths, repeats and marks kept', () => {
  const { randomSeqHeights } = core;
  const draws = [0.123, 0.5, 0.999];
  let k = 0;
  const random = () => draws[k++ % draws.length];
  assert.equal(randomSeqHeights('0.9 | 0.1:3 . 0.2*2 0.4 | 0.7', random), '0.9 | 0.12:3 . 0.5*2 1 | 0.7');
  // No loop: the whole row; steps that are off stay off.
  k = 0;
  assert.equal(randomSeqHeights('0 . . 0.3', random), '0.12 . . 0.5');
  const row = '0.5 . 0.5:2 . 0.5*3 . . .';
  const out = randomSeqHeights(row);
  assert.deepEqual(parseSeqRow(out).map((s) => [s.kind, s.length, s.repeat]), parseSeqRow(row).map((s) => [s.kind, s.length, s.repeat]));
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
  assert.equal(seqTapRelease(t1.text, 0.27, t1.held), '. . 0 . . . . .');
  assert.equal(seqTapRelease(t1.text, 0.62, t1.held), '. . 0:3 . . . . .');
});

test('tap: a press adds or overwrites the hit where it lands and leaves every other step as it was', () => {
  const row = setAcidLoop('0.9 0.1 0.6 . 0.3:2 . 0.2 0.5', 2, 6); // 0.9 0.1 | 0.6 . 0.3:2 . | 0.2 0.5
  // The grid's steps 4, 5, 6 are the loop's steps 0, 1, 2 (row steps 2, 3, 4) on its second pass.
  let t = seqTapPress(row, 5 / 8);
  assert.equal(t.text, '0.9 0.1 | 0.6 0.6 0.3:2 . | 0.2 0.5', 'a step that had none takes the height of the hit to its left');
  // On a hit: its height kept, written one step long - or as long as the press is held.
  t = seqTapPress(t.text, 6 / 8);
  assert.equal(t.text, '0.9 0.1 | 0.6 0.6 0.3 . | 0.2 0.5');
  // Long after, and with the clock gone back: still only the step it lands on.
  assert.equal(seqTapPress(t.text, 42.9 / 8).text, '0.9 0.1 | 0.6 0.6 0.3 0.3 | 0.2 0.5');
  assert.equal(seqTapPress(t.text, 0).text, t.text);
  // A height kept for a step since turned off comes back.
  assert.equal(seqTapPress('0.2 . . .', 0.5, { kept: { 2: 0.8 } }).text, '0.2 . 0.8 .');
});

test('tap in mono: a press lands on the step sounding on the pushed line; inside a held note, the step after it', () => {
  // 0:3 takes the pass's steps 0-2, so the row's steps 1, 2, 3 sound on its steps 3, 4, 5.
  const row = '0.4:3 . . .';
  const at = (g) => seqStepAt(row, g / 4, true).step;
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(at), [0, 1, 1, 1, 2, 3, 0]);
  assert.equal(seqTapPress(row, 1 / 4, { mono: true }).text, '0.4:3 0.4 . .');
  assert.equal(seqTapPress(row, 4 / 4, { mono: true }).text, '0.4:3 . 0.4 .');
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
  const { sigs, widgets } = evalLines('seq("0 . 0.5*2 .", { mono: false })', 0);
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

test('{ root } and { span }: the heights start on root and reach span steps of the scale above it', () => {
  const notes = (sig) => sig.stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  setGlobalScale(null);
  // Unwritten: root 60, two octaves of the scale (C minor: 14 steps).
  assert.deepEqual(notes(seq('0 . 1 .')), [60, 84]);
  assert.deepEqual(core.seqReach('c minor'), { root: 60, degree: 0, span: 14 });
  assert.deepEqual(notes(seq('0 . 1 .', { root: 48 })), [48, 72]);
  assert.deepEqual(notes(seq('0 . 1 .', { span: 7 })), [60, 72]);
  assert.deepEqual(notes(seq('0 . 1 .', { root: 'c2' })), [48, 72]);
  // A root not in the scale is the scale's next note up: C# in C minor plays D.
  assert.deepEqual(notes(seq('0 . 1 .', { root: 37, span: 1 })), [38, 39]);
  // span counts the steps of the scale in force: semitones, a mode's seven an octave, a tuning's
  // own steps, each note of a list.
  assert.deepEqual(notes(seq('0 0.5 1', { span: 12 }).scale('chromatic')), [60, 66, 72]);
  assert.deepEqual(notes(seq('0 0.5 1').scale('chromatic')), [60, 72, 84]);
  assert.deepEqual(notes(seq('0 0.5 1').scale('c minor')), [60, 72, 84]);
  assert.deepEqual(notes(seq('0 0.25 1', { root: 48, span: 7 }).scale('a minor')), [48, 52, 60]);
  assert.deepEqual(notes(seq('0 1', { span: 31 }).scale('31edo')), [60, 72]);
  assert.deepEqual(notes(seq('0 0.5 1', { span: 4 }).scale('c eb g bb')), [60, 67, 72]);
  // A scale name's own root says only which notes it has: seq's root says where the heights start.
  assert.deepEqual(notes(seq('0 0.5 1', { root: 48, span: 2 }).scale('d major')), [49, 50, 52]);
  // Evaluated: read from the call, kept in range; octaves is gone, said once; a pattern is said.
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const { sigs, widgets } = evalLines('seq("0 . 1 .", { root: 48, span: 12 })\nseq("0 . 1 .", { root: 200 })\nseq("0 . 1 .", { octaves: 3 })\nseq("0 . 1 .", { octaves: 1 })\nseq("0 . 1 .", { span: "<3 5>" })\nseq("0 . 1 .")', 0);
    assert.deepEqual(widgets.inputs.map((x) => JSON.parse(JSON.stringify(x.opts))), [{ root: 48, span: 12 }, { root: 127 }, {}, {}, { spanLive: true }, {}]);
    assert.deepEqual(sigs[0].stepsForCycle(0).map((e) => e.value), [48, 68]); // twelve steps of C minor: an octave and five
    assert.ok(said.some((l) => /seq\(\{ root \}\) is a MIDI note from 0 to 127 - got 200, using 127/.test(l)), said.join('\n'));
    assert.equal(said.filter((l) => /seq\(\{ octaves \}\) is gone - \{ span \}/.test(l)).length, 1, said.join('\n'));
    assert.ok(!said.some((l) => /seq\(\{ span \}\)/.test(l)), said.join('\n'));
  } finally {
    setPatternWarn(null);
  }
  // acid() is as it was: two octaves of the song scale from its root in octave 1.
  assert.deepEqual(notes(core.acid('0 . 1 .')), [36, 60]);
  assert.deepEqual(notes(core.acid('0 1').scale('a minor')), [45, 69]);
  assert.equal(core.midiNoteName(48), 'C2');
  assert.equal(core.midiNoteName(63), 'Eb3');
});

test('{ root } and { span } take patterns and signals, read at each note\'s onset', () => {
  const notes = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((e) => e.value != null).map((e) => e.value);
  setGlobalScale(null);
  // A pattern of roots: 36 one cycle, 41 (F, in C minor) the next.
  const p = seq('0 . 1 .', { root: '<36 41>' });
  assert.deepEqual([notes(p, 0), notes(p, 1), notes(p, 2)], [[36, 60], [41, 65], [36, 60]]);
  // A pattern of note names reads them as notes.
  assert.deepEqual(notes(seq('0 . . .', { root: '<c2 f2>' }), 1), [53]);
  // A signal span, read where each note begins: sine from 4 to 14 over the cycle.
  const s = seq('1 1 1 1', { span: core.sine().range(4, 14), mono: false });
  const spans = [0, 0.25, 0.5, 0.75].map((x) => Math.round(core.sine().range(4, 14).sample(x / 0.5, 0.5, x)));
  const want = spans.map((n) => core.seqReach('c minor', { span: n })).map((r) => core.degreeToMidi(r.degree + r.span, 'c minor'));
  assert.deepEqual(notes(s), want);
  assert.notEqual(new Set(notes(s)).size, 1, 'the top moves with the signal');
  // Evaluated: a knob() root is read wherever the knob is set now, and moved without an evaluation.
  const { sigs, widgets } = evalLines('seq("0 . 1 .", { root: knob(48, 0, 127, 1) })', 0);
  const knob = widgets.inputs.find((x) => x.kind === 'knob');
  const row = widgets.inputs.find((x) => x.kind === 'seq');
  assert.deepEqual(JSON.parse(JSON.stringify(row.opts)), { rootLive: true, rootFrom: knob.at });
  assert.deepEqual(notes(sigs[0]), [48, 72]);
  assert.ok(core.setWidgetValue('a', knob.at, 41));
  assert.deepEqual(notes(sigs[0]), [41, 65]);
  // ...and the host answers what a driven option reads now, for the head to show.
  const { widgets: w2 } = evalLines('seq("0 . 1 .", { root: "<36 41>" })', 0);
  assert.equal(core.widgetOption('a', w2.inputs[0].at, 'root', 1.5), 41);
});

test('mono, the default: each hit takes up its length and pushes the steps after it later', () => {
  const { seqTimeline, seqPlayStep } = core;
  // Poly ({ mono: false }): the hold rings on under the hit after it. Mono: the hit after it comes
  // when it ends - unwritten, or { mono: true }.
  assert.deepEqual(played(seq('0.5:3 . 0.25 .', POLY), 4), [[0.5, 0, 3], [0.25, 2, 3]]);
  assert.deepEqual([0, 1, 2].map((c) => played(seq('0.5:3 . 0.25 .'), 4, c)), [0, 1, 2].map((c) => played(seq('0.5:3 . 0.25 .', { mono: true }), 4, c)));
  const t = seqTimeline('0.5:3 . 0.25 .', true);
  assert.equal(t.span, 6);
  assert.deepEqual(t.place, [0, 0, 0, 1, 2, 3]);
  // A step is still a quarter of the cycle, so a pass of six drifts across it: nothing is left out.
  const m = seq('0.5:3 . 0.25 .', { mono: true });
  assert.equal(m.sameEveryCycle, false);
  assert.deepEqual(played(m, 4, 0), [[0.5, 0, 3]]);
  assert.deepEqual(played(m, 4, 1), [[0.25, 0, 1], [0.5, 2, 5]]);
  assert.deepEqual(played(m, 4, 2), [[0.5, 0, 1], [0.25, 2, 3]]);
  // A repeated hit takes its steps too, struck on each.
  assert.equal(played(seq('0.5*3 0.9 . .', { mono: true }), 4, 0).length, 4);
  assert.deepEqual(seqTimeline('0.5*3 0.9 . .', true).notes.map((n) => [n.index, n.length, n.at]), [[0, 1, 0], [1, 1, 0], [2, 1, 0], [3, 1, 1]]);
  // The example: 16 steps, a pass of 16 + 3 + 2 + 2 = 23, the row's steps in the order they sound.
  const row = '0 . 0:4 . 0 0 0 0:3 . . . 0:3 . . . .';
  const ex = seqTimeline(row, true);
  assert.equal(ex.span, 23);
  assert.deepEqual(ex.notes.map((n) => [n.index, n.length, n.at]), [[0, 1, 0], [2, 4, 2], [7, 1, 4], [8, 1, 5], [9, 1, 6], [10, 3, 7], [16, 3, 11]]);
  const steps = Array.from({ length: 23 }, (_, g) => seqPlayStep(row, g / 16, true));
  assert.deepEqual(steps, [0, 1, 2, 2, 2, 2, 3, 4, 5, 6, 7, 7, 7, 8, 9, 10, 11, 11, 11, 12, 13, 14, 15]);
  assert.equal(seqPlayStep(row, 23 / 16, true), 0, 'the next pass begins 23 steps in');
  // The loop only, pushed inside itself; and as written, the playhead is the loop's own steps.
  assert.deepEqual(seqTimeline('0.9 | 0:2 . | 0.1', true).place, [1, 1, 2]);
  assert.deepEqual([0, 1, 2, 3].map((g) => seqPlayStep('0.9 | 0:2 . | 0.1', g / 4)), [1, 2, 1, 2]);
  const { widgets } = evalLines('seq("0 .", { mono: false })\nseq("0 .", { mono: true })\nseq("0 .")', 0);
  assert.deepEqual(widgets.inputs.map((x) => x.opts), [{ mono: false }, { mono: true }, {}]);
});

test('the editor writes the options, and reads the .scale() after the call', () => {
  const { callArgs, optionWrite, trailingScale } = core;
  const apply = (code, e) => (e ? code.slice(0, e.from) + e.text + code.slice(e.to) : code);
  const opt = (code, key, value) => apply(code, optionWrite('seq', callArgs(code, 3), key, value));
  assert.equal(opt('seq("0 .")', 'root', 48), 'seq("0 .", { root: 48 })');
  assert.equal(opt('seq("0 .", { root: 48 })', 'span', 12), 'seq("0 .", { root: 48, span: 12 })');
  assert.equal(opt('seq("0 .", { root: 48, span: 12 })', 'root', 50), 'seq("0 .", { root: 50, span: 12 })');
  assert.equal(opt('seq("0 .", { root: 48, span: 12 })', 'root', null), 'seq("0 .", { span: 12 })');
  assert.equal(opt('seq("0 .", { span: 12 })', 'span', null), 'seq("0 .")');
  assert.equal(opt('seq("0 .")', 'mono', false), 'seq("0 .", { mono: false })');
  assert.equal(opt('seq("0 .", { root: 48, mono: false })', 'mono', null), 'seq("0 .", { root: 48 })');
  assert.equal(opt('seq("0 .", { mono: false })', 'mono', null), 'seq("0 .")');
  const code = 'seq("0 .")\n  .scale("c minor").synth("x")';
  assert.equal(trailingScale(code, 9).arg.text, '"c minor"');
  assert.equal(trailingScale('seq("0 .").synth("x")', 9), null);
});

test('{ span: 0 }: every hit plays the root, so .s() plays a sample at its own pitch from root 60', () => {
  const notes = (sig) => sig.stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  assert.deepEqual(notes(seq('0 0.5 1', { root: 60, span: 0 })), [60, 60, 60]);
  assert.deepEqual(seq('0 . 0.5 . 1 . . .', { root: 60, span: 0 }).s('bd').stepsForCycle(0).map((e) => e.cfg.note), [60, 60, 60]);
});

test('a head slider\'s moves are kept for capture: the take comes back as that option of the call', () => {
  let sec = 0;
  core.clearCaptureHistory();
  core.setMotionClock({ now: () => sec, cycleAt: (deck, s) => (deck === 'a' ? s / 2 : null) });
  sec = 10; core.feedParamMove(core.seqMove({ deck: 'a', at: 12, option: 'pulses', min: 0, max: 16, value: 3 }));
  sec = 10.5; core.feedParamMove(core.seqMove({ deck: 'a', at: 12, option: 'pulses', min: 0, max: 16, value: 7 }));
  sec = 11; core.feedParamMove(core.seqMove({ deck: 'a', at: 12, option: 'pulses', min: 0, max: 16, value: 5 }));
  sec = 20;
  const [t] = core.captureMotion();
  assert.equal(t.source, 'param');
  assert.deepEqual(t.seq, { at: 12, option: 'pulses' });
  assert.deepEqual([t.min, t.max, t.step, t.value], [0, 16, 1, 5]);
  assert.equal(t.shapes.length, 1);
  core.setMotionClock(null);
  core.clearCaptureHistory();
  // Written back as `pulses: knob(5, 0, 16, 1).record(...)`, the take is a signal the row reads per cycle.
  const { sigs } = evalLines('seq(". . . . . . . .", { pulses: knob(5, 0, 16, 1), mono: false })', 0);
  assert.equal(sigs[0].stepsForCycle(0).filter((e) => e.value != null).length, 5);
});

test('seqDrawn: what plays under pulses and rotate, as drawn - an all-off row, borrowed heights, lengths, turned', () => {
  const { seqDrawn, seqLiveOptions } = core;
  const hits = (d) => d.steps.map((s, i) => (s.kind === 'on' ? i : null)).filter((i) => i !== null);
  // An all-off row: every euclid hit is on a step that is off, so each is drawn as a hit at 0.
  const none = seqDrawn(seqRestRow(8), { pulses: 3 });
  assert.deepEqual(hits(none), [0, 3, 6]);
  assert.deepEqual(none.steps.filter((s) => s.kind === 'on').map(seqToken), ['0', '0', '0']);
  assert.deepEqual(none.euclid.map(Number), [1, 0, 0, 1, 0, 0, 1, 0]);
  // With a hit written: its own where the euclid lands on it; a step that is off takes the one before it, length too.
  const some = seqDrawn('0.5:2 . . 0.8 . . . .', { pulses: 3 });
  assert.deepEqual(some.steps.filter((s) => s.kind === 'on').map(seqToken), ['0.5:2', '0.8', '0.8']);
  assert.deepEqual(some.euclid.map(Number), [0, 0, 0, 0, 0, 0, 1, 0]);
  // No pulses: the row as written, nothing made by a euclid.
  assert.deepEqual(hits(seqDrawn('0.5 . 0.2 .', {})), [0, 2]);
  assert.equal(seqDrawn('0.5 . 0.2 .', {}).euclid.some(Boolean), false);
  // Turned: a hit is drawn where it sounds; map says which step of the text it came from.
  const turned = seqDrawn(seqRestRow(8), { pulses: 3, rotate: 2 });
  assert.deepEqual(hits(turned), [0, 2, 5], 'the hits at 0, 3, 6, each two later, the last round to the start');
  assert.equal(turned.map[2], 0);
  assert.equal(turned.map[0], 6);
  // Only the loop: steps outside it stay as written.
  const loop = seqDrawn('0.9 | . . . . | 0.1', { pulses: 2 });
  assert.deepEqual(hits(loop), [0, 1, 3, 5]);
  assert.deepEqual(loop.steps.filter((s) => s.kind === 'on').map(seqToken), ['0.9', '0', '0', '0.1']);
  // What it draws is what plays: the same steps as the line's notes, on the grid.
  const sig = seq(seqRestRow(8), { pulses: 3, rotate: 1, mono: false });
  assert.deepEqual(played(sig, 8).map(([, a]) => a), hits(seqDrawn(seqRestRow(8), { pulses: 3, rotate: 1 })));
  // A pattern of pulses is read per cycle (see seqLiveOptions), and the drawing follows it.
  evalLines('seq({ pulses: "<3 5>", rotate: 1 })', 0);
  assert.deepEqual(seqLiveOptions('a', 0, 0), { pulses: 3, rotate: 1 });
  assert.deepEqual(seqLiveOptions('a', 0, 1), { pulses: 5, rotate: 1 });
  assert.deepEqual([0, 1, 2].map((c) => hits(seqDrawn(seqRestRow(16), seqLiveOptions('a', 0, c))).length), [3, 5, 3]);
  assert.deepEqual(seqLiveOptions('a', 999, 0), { pulses: null, rotate: 0 }, 'a call this deck has not run');
});

test('seq({ pulses, root }) with no row: root moves the note of every euclid hit', () => {
  const notesOf = (code) => seq(...code).stepsForCycle(0).map((s) => s.value);
  assert.deepEqual(notesOf([{ pulses: 3, mono: false, root: 60 }]), [60, 60, 60]);
  assert.deepEqual(notesOf([{ pulses: 3, mono: false, root: 63 }]), [63, 63, 63]);
  assert.deepEqual(notesOf([seqRestRow(8), { pulses: 3, mono: false, root: 67 }]), [67, 67, 67]);
});

test('a call folded only as far as its `seq(` still reads its options: they are what the head sliders write into', () => {
  const { callParsedFolded, findWidgetCalls, callArgs, foldRange, optionWrite } = core;
  const code = 'seq({ pulses: 7 })';
  const c = findWidgetCalls(code)[0];
  const fold = foldRange('seq', c, callArgs(code, c.open));
  assert.equal(fold.whole, false);
  const foldText = code.slice(fold.from, fold.to); // "seq(" - the control's range
  const { parsed } = callParsedFolded(foldText, () => code, c.open);
  assert.ok(parsed, 'the call is read to its close, not to the end of the fold');
  assert.deepEqual(parsed.args.map((a) => a.text), ['{ pulses: 7 }']);
  // so a root written from the slider lands in the call
  const e = optionWrite('seq', parsed, 'root', 62);
  assert.equal(code.slice(0, e.from) + e.text + code.slice(e.to), 'seq({ pulses: 7, root: 62 })');
  // folded whole: its own text is the call
  const whole = callParsedFolded('seq()', () => assert.fail('not read on'), 3);
  assert.equal(whole.text, 'seq()');
});

test('a head slider under the hand plays at once: each value of a drag is heard and drawn, before any evaluation', () => {
  const { seqDrawn, seqLiveOptions, setSeqHand, seqReach } = core;
  const { sigs, widgets } = evalLines('seq(". . . . . . . .", { mono: false })', 0);
  const at = widgets.inputs[0].at;
  const sig = sigs[0];
  const onsets = (c = 0) => played(sig, 8, c).map(([, s]) => s);
  const drawnHits = () => seqDrawn(seqRestRow(8), seqLiveOptions('a', at, 0)).steps.map((s, i) => (s.kind === 'on' ? i : null)).filter((i) => i !== null);
  assert.deepEqual(onsets(), []);
  // Pulses dragged up through each value: what plays, and what the controller's pads draw, follow it.
  for (const p of [1, 2, 3, 4, 5]) {
    assert.ok(setSeqHand('a', at, 'pulses', p));
    assert.equal(onsets().length, p, `pulses ${p} plays`);
    assert.deepEqual(onsets(), drawnHits(), `pulses ${p} is drawn where it sounds`);
  }
  // Rotate dragged: the same hits, turned each step of the way.
  const base = onsets();
  for (const r of [1, 2, 3]) {
    setSeqHand('a', at, 'rotate', r);
    assert.deepEqual(onsets(), base.map((s) => (s + r) % 8).sort((x, y) => x - y), `rotate ${r} plays`);
    assert.deepEqual(onsets(), drawnHits());
  }
  // Root and span dragged: the notes move at once.
  const notes = () => sig.stepsForCycle(0).filter((s) => s.value != null).map((s) => s.value);
  for (const root of [48, 55, 62]) {
    setSeqHand('a', at, 'root', root);
    assert.ok(notes().every((v) => v === seqReach('c minor', { root }).root), `root ${root} plays`);
  }
  setSeqHand('a', at, 'rotate', null);
  setSeqHand('a', at, 'root', null);
  assert.deepEqual(onsets(), base, 'let go of, the call\'s own value plays again');
  // The let-go writes the value into the call and evaluates: what the code says plays, the hand forgotten.
  const again = evalLines('seq(". . . . . . . .", { pulses: 2, mono: false })', 0);
  assert.equal(played(again.sigs[0], 8).length, 2);
  assert.deepEqual(seqLiveOptions('a', at, 0), { pulses: 2, rotate: 0 });
  assert.equal(setSeqHand('a', 999, 'pulses', 3), false, 'no row there');
  assert.equal(setSeqHand('a', at, 'mono', 1), false, 'not a head slider');
});

test('recording a pulses drag keeps every value it passed through, and plays them back cycle by cycle', () => {
  const { setSeqHand } = core;
  const { sigs, widgets } = evalLines('seq(". . . . . . . .", { mono: false })', 0);
  const at = widgets.inputs[0].at;
  let sec = 0;
  core.clearCaptureHistory();
  core.setMotionClock({ now: () => sec, cycleAt: (deck, s) => (deck === 'a' ? s / 2 : null) });
  // A drag from 2 to 8 over eight cycles (a cycle is 2s), as the hosts' seqMove route takes each move.
  const dragged = [2, 3, 4, 5, 6, 7, 8, 8];
  const heard = [];
  dragged.forEach((v, i) => {
    sec = 10 + i * 2;
    setSeqHand('a', at, 'pulses', v);
    core.feedParamMove(core.seqMove({ deck: 'a', at, option: 'pulses', min: 0, max: 8, value: v }));
    heard.push(played(sigs[0], 8, sec / 2).length);
  });
  assert.deepEqual(heard, dragged, 'each value is heard while the hand is on it');
  sec = 40;
  const [t] = core.captureMotion();
  core.setMotionClock(null);
  core.clearCaptureHistory();
  assert.deepEqual(t.seq, { at, option: 'pulses' });
  const levels = [...new Set(t.shapes[0].split(' ').map((p) => Math.round(Number(p.split(',')[1]) * 8)))].sort((x, y) => x - y);
  assert.deepEqual(levels, [2, 3, 4, 5, 6, 7, 8], 'the take holds every value in between, not only the last');
  // Written back as the client's writeSeqTake writes it, the take plays the drag over again.
  core._shape('seq-pulses-take', t.shapes[0], { cycles: t.cycles });
  const { sigs: back } = evalLines(`seq(". . . . . . . .", { pulses: knob(${t.value}, 0, 8, 1).record({ cycles: ${t.cycles}, take: "seq-pulses-take" }), mono: false })`, 0);
  assert.deepEqual(dragged.map((_, i) => played(back[0], 8, 5 + i).length), dragged);
});

test('a stack is heights written with commas, played together; moved or thrown it moves whole', () => {
  const [s] = parseSeqRow('0.5,0.2:2');
  assert.deepEqual([s.kind, s.values, s.value, s.length], ['on', [0.2, 0.5], 0.5, 2]);
  assert.equal(seqToken(s), '0.2,0.5:2');
  assert.equal(setSeqStep('0.2,0.5 .', 0, { value: 0.7 }), '0.4,0.7 .', 'a new top height moves the stack');
  assert.equal(setSeqStep('0.2,0.5 .', 0, { length: 2 }), '0.2,0.5:2 .');
  assert.equal(core.randomSeqHeights('0.2,0.5', () => 0.3), '0,0.3');
  const { sigs } = evalLines('x: seq("0,0.5 0.25 . .", { mono: false, span: 12 }).scale("chromatic")');
  assert.deepEqual(played(sigs[0], 4).map(([h, a, b]) => [h, a, b]), [[0, 0, 1], [0.5, 0, 1], [0.25, 1, 2]]);
  assert.deepEqual(sigs[0].stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value), [60, 66, 63]);
});

test('a seq() a midikeys() track plays picks its notes in the track scale, wherever .scale() is', () => {
  const notes = (code) => evalLines(code).sigs[0].stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  const row = 'seq("0 0.5 . 0.25", { mono: false })';
  assert.deepEqual(notes(`x: midikeys("X")().note(${row}).synth("W")`), [60, 72, 67], 'C major, as its pads are, with no scale');
  assert.deepEqual(notes(`x: midikeys("X")().scale("d major").note(${row}).synth("W")`), [61, 73, 67]);
  assert.deepEqual(notes(`x: midikeys("X")().note(${row}).scale("d major").synth("W")`), [61, 73, 67]);
  const sig = evalLines(`x: midikeys("X")().note(${row}).scale("d major").synth("W")`).sigs[0];
  assert.ok(sig.midiNotes && sig.midiNotes.scale === 'd major', 'the keys take the scale too');
});

test('.seq("…") on a track is .note(seq("…")): the same row, its widget where it is written', () => {
  const notes = (code) => evalLines(code).sigs[0].stepsForCycle(0).filter((e) => e.value != null).map((e) => e.value);
  assert.deepEqual(notes('x: midikeys("X")().seq("0 0.5 . 0.25", { mono: false }).scale("d major").synth("W")'), [61, 73, 67]);
  assert.deepEqual(notes('x: synth("W").seq("0 0.5 . 0.25", { mono: false }).scale("chromatic")'), notes('x: synth("W").note(seq("0 0.5 . 0.25", { mono: false })).scale("chromatic")'));
  const { widgets } = evalLines('x: midikeys("X")().seq("0 0.5", { mono: false }).synth("W")');
  assert.deepEqual(widgets.inputs.filter((w) => w.kind === 'seq').map((w) => w.at), [19]);
  assert.equal(findWidgetCalls('x.seq(a, b)').length, 0, 'patterns joined is not a row');
  assert.throws(() => evalLines('x: synth("W").seq(n("0 1"), n("2"))'), /a row of steps/);
});

test('seq(): overdub\'s note plays through the line now, that very note, whatever the line\'s reach', async () => {
  const { withPadsNow } = await import('./src/pads.mjs');
  setGlobalScale(null);
  const { sigs, widgets } = evalLines('seq("0 . . .")', 0);
  const at = widgets.inputs[0].at;
  const key = `a:${at}|pads`;
  for (const note of [72, 40, 100]) {
    const steps = withPadsNow({ key, pos: 0.6, hits: [{ pad: note, vel: 0.7 }] }, () => sigs[0].stepsForCycle(0));
    const added = steps.filter((st) => Math.abs(st.start - 0.6) < 1e-9);
    assert.deepEqual([added.length, added[0].value, added[0].hitVel], [1, note, 0.7]);
  }
  assert.equal(sigs[0].stepsForCycle(0).filter((st) => st.value != null).length, 1, 'no hit: the row alone');
  assert.equal(core.seqHit('a', at, 64), true, 'its pads are there to hit');
});

test('seqPlaceNote: overdub makes a chord, overwrite replaces, an off step takes the note alone', () => {
  const place = (text, i, note, mode) => core.seqPlaceNote(text, i, note, { scale: 'c major', mode });
  assert.deepEqual(place('0 . 0.5:2 . | 0.25 |', 1, 64, 'overdub'), { text: '0 0.14 0.5:2 . | 0.25 |', root: null, span: null });
  assert.deepEqual(place('0 . 0.5:2 .', 2, 64, 'overdub'), { text: '0 . 0.14,0.5:2 .', root: null, span: null }, 'a chord, the length kept');
  assert.deepEqual(place('0 . 0.5:2 .', 2, 64, 'overwrite'), { text: '0 . 0.14:2 .', root: null, span: null }, 'in place of it, the length kept');
  assert.deepEqual(place('0 . 0.5 .', 0, 60, 'overdub'), { text: '0 . 0.5 .', root: null, span: null }, 'the note it plays already');
});

test('seqPlaceNote: a note out of reach widens it, and every step keeps its note', () => {
  const place = (text, i, note) => core.seqPlaceNote(text, i, note, { scale: 'c major' });
  // c2 under the reach (c3 over two octaves): the root down an octave, the heights moved
  assert.deepEqual(place('0 . 0.5 .', 1, 48), { text: '0.33 0 0.67 .', root: 48, span: 21 });
  // d5 over it: the span up to the octave above
  assert.deepEqual(place('0 . 1 .', 1, 86), { text: '0 0.71 0.67 .', root: null, span: 21 });
  const { seqReach } = core;
  const r = seqReach('c major', { root: 48, span: 21 });
  assert.equal(r.root, 48);
});
