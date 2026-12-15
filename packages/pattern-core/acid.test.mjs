// acid(): a line of 0..1 values, played as notes of the song's scale, with accents, long gates, slides and octaves, the throw and
// mutation that write it, and the widget the evaluation builds for the editor.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import {
  parseAcidRow, acidNotes, throwAcidRow, mutateAcidRow, setAcidStep, acidToken, acidKnob, acidLoop, setAcidLoop,
  ACID_ACCENT_VEL, ACID_PLAIN_VEL, ACID_GATE,
} from './src/acid.mjs';

const { acid, injectLocations, beginWidgets, takeWidgets, setWidgetValue, setPatternWarn } = core;

// A generator that gives the same numbers every run.
function seeded(x = 7) {
  return () => ((x = (x * 16807) % 2147483647) / 2147483647);
}

function evalLines(code, base = 0, deck = 'a') {
  const out = injectLocations(code, base);
  const names = Object.keys(core);
  const values = names.map((k) => core[k]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { out, sigs, widgets: takeWidgets() };
}

const values = (sig) => sig.stepsForCycle(0).map((s) => s.value);

test('a row: values with octave, accent and gate marks, and rests', () => {
  assert.deepEqual(parseAcidRow("0 0.5'!~ .25, . 1'' x 3").map((s) => [s.kind, s.value, s.octave, s.accent, s.long]), [
    ['on', 0, 0, false, false],
    ['on', 0.5, 1, true, true],
    ['on', 0.25, -1, false, false],
    ['rest', null, 0, false, false],
    ['on', 1, 2, false, false],
    ['rest', null, 0, false, false],
    ['on', 1, 0, false, false],
  ]);
  assert.equal(acidToken({ value: 0.5, octave: 1, accent: true, long: true }), "0.5'!~");
  assert.equal(acidToken({ value: 0.333, octave: -1 }), '0.33,');
});

test('a long gate into the same note is a tie; into another note, a slide', () => {
  const notes = acidNotes(parseAcidRow('0~ 0 0.2~ 0.4 . 0.4~ . 0.1'));
  assert.deepEqual(notes.map((n) => [n.index, n.length, n.value, n.slide]), [[0, 2, 0, false], [2, 1, 0.2, false], [3, 1, 0.4, true], [5, 1, 0.4, false], [7, 1, 0.1, false]]);
  assert.equal(notes[0].gate, (1 + ACID_GATE) / 2);
  assert.equal(notes[1].gate, 1);
  assert.equal(notes[2].gate, ACID_GATE);
  assert.equal(notes[4].slide, false);
});

test('acid(): notes picked by the values; the rest rides on each note', () => {
  // C minor from C1 (36) to two octaves up: 0.25 is degree 4 (G1), 0.5 degree 7 (C2).
  assert.deepEqual(values(acid("0 0.25 0.5' 1,")), [36, 43, 48, 60]);
  const st = acid("0! 0.2~ 0.4 . 0~ 0 0.5'").stepsForCycle(0);
  assert.deepEqual(st.map((s) => [s.vel, s.clip, s.slide ?? 0, s.octave ?? 0]), [
    [ACID_ACCENT_VEL, ACID_GATE, 0, 0],
    [ACID_PLAIN_VEL, 1, 0, 0],
    [ACID_PLAIN_VEL, ACID_GATE, 1, 0],
    [ACID_PLAIN_VEL, (1 + ACID_GATE) / 2, 0, 0],
    [ACID_PLAIN_VEL, ACID_GATE, 0, 1],
  ]);
});

test('acid(): .range() is the ordinary .range(), through any transform before it', () => {
  const line = "0 0! 0! 0 0 0 0~ 0! 0! 0 0,! 0!~ 0' 0 0! 0!";
  const direct = acid('0 0.5 1').range('F0', 'F4');
  assert.deepEqual(values(direct), [29, 53, 77]);
  // .slow(2) in between: the same values, over two cycles.
  const slowed = acid('0 0.5 1').slow(2).range('F0', 'F4');
  // (the middle step straddles the two cycles, so each holds a piece of it)
  assert.deepEqual([...new Set([...slowed.stepsForCycle(0), ...slowed.stepsForCycle(1)].map((s) => s.value))], [29, 53, 77]);
  // The accents, slides, gates and octaves go through untouched.
  const before = acid(line).stepsForCycle(0).map((s) => [s.vel, s.clip, s.slide ?? 0, s.octave ?? 0]);
  const after = acid(line).range('F0', 'F4').stepsForCycle(0).map((s) => [s.vel, s.clip, s.slide ?? 0, s.octave ?? 0]);
  assert.deepEqual(after, before);
  assert.ok(values(acid(line).slow(2).range('F0', 'F4')).every((v) => v === 29));
});

test('acid(): the evaluation keys it, the host sets its row', () => {
  const { sigs, widgets } = evalLines('acid("0 0.2 . 0.4", { mutate: 0.1 })');
  const entry = widgets.inputs.find((w) => w.kind === 'acid');
  assert.equal(entry.value, '0 0.2 . 0.4');
  assert.equal(entry.opts.mutate, 0.1);
  assert.ok(setWidgetValue('a', entry.at, '1 1 1 1'));
  assert.deepEqual(values(sigs[0]), [60, 60, 60, 60]);
  assert.deepEqual(values(sigs[0].range(0, 10)), [10, 10, 10, 10]);
});

test('acid(): each note carries the span of its step, for the highlighter', () => {
  const code = 'acid("0~ 0 . 0.4!")';
  const { sigs } = evalLines(code, 100);
  const open = code.indexOf('"') + 1;
  assert.deepEqual(sigs[0].stepsForCycle(0).map((s) => s.loc), [[100 + open, 100 + open + 2], [100 + open + 7, 100 + open + 11]]);
});

test('acid(): a count throws a row of that many steps; nothing written is sixteen', () => {
  const { widgets } = evalLines('acid(8)\nacid()');
  assert.equal(parseAcidRow(widgets.inputs[0].value).length, 8);
  assert.equal(parseAcidRow(widgets.inputs[1].value).length, 16);
  assert.ok(Number.isFinite(widgets.inputs[0].seed));
});

test('acid(): an option it does not have is said', () => {
  const said = [];
  setPatternWarn((m) => said.push(m));
  try {
    evalLines('acid("0 1", { pulses: 3 })');
  } finally {
    setPatternWarn(null);
  }
  assert.ok(said.some((m) => /no option "pulses"/.test(m)));
});

test('a seeded throw: the same seed is the same row, and a knob moves it without scrambling it', () => {
  assert.equal(throwAcidRow(16, { density: 0.5 }, 9), throwAcidRow(16, { density: 0.5 }, 9));
  assert.notEqual(throwAcidRow(16, {}, 9), throwAcidRow(16, {}, 10));
  const on = (d) => parseAcidRow(throwAcidRow(32, { density: d }, 9)).flatMap((s, i) => (s.kind === 'on' ? [i] : []));
  let before = [];
  for (const d of [0, 0.25, 0.5, 0.75, 1]) {
    const now = on(d);
    assert.ok(before.every((i) => now.includes(i)), `density ${d} dropped a step`);
    before = now;
  }
  assert.deepEqual(on(0), []);
  assert.equal(on(1).length, 32);
  const zeros = (g) => parseAcidRow(throwAcidRow(32, { density: 1, gravity: g }, 9)).flatMap((s, i) => (s.value === 0 ? [i] : []));
  assert.ok(zeros(0.3).every((i) => zeros(0.7).includes(i)));
  assert.equal(zeros(1).length, 32);
  const used = (n) => new Set(parseAcidRow(throwAcidRow(64, { density: 1, gravity: 0, notes: n }, 9)).map((s) => s.value));
  assert.deepEqual([...used(1)], [0]);
  assert.ok(used(3).size <= 3 && used(3).has(0));
  assert.ok([...used(3)].every((v) => used(5).has(v)));
  assert.ok([...used(8)].every((v) => v >= 0 && v <= 1));
});

test('a thrown row has accents, long gates and octaves, and they stay put when a knob moves', () => {
  const row = parseAcidRow(throwAcidRow(64, { density: 1 }, 3));
  assert.ok(row.some((s) => s.accent) && row.some((s) => s.long) && row.some((s) => s.octave !== 0));
  const marks = (g) => parseAcidRow(throwAcidRow(32, { density: 1, gravity: g }, 3)).map((s) => [s.accent, s.long, s.octave]);
  assert.deepEqual(marks(0.2), marks(0.8));
});

test('mutation throws steps again, from the values the row has', () => {
  const src = '0 0.2 . 0.4 0 0.2';
  const { text, edits } = mutateAcidRow(src, 1, { density: 1, notes: 3 }, seeded());
  const steps = parseAcidRow(text);
  assert.equal(steps.length, 6);
  assert.ok(steps.every((s) => s.kind === 'on' && [0, 0.2, 0.4].includes(s.value)));
  assert.ok(edits.length > 0);
  assert.deepEqual(mutateAcidRow(src, 0, {}, seeded()), { text: src, edits: [] });
});

test('a step set by hand: off, or what it says changed, the rest of the row as it was', () => {
  assert.equal(setAcidStep("0 0.4'! .", 1, '.'), '0 . .');
  assert.equal(setAcidStep("0 0.4'! .", 1, { value: 0.75 }), "0 0.75'! .");
  assert.equal(setAcidStep("0 0.4'! .", 1, { long: true, octave: 0 }), '0 0.4!~ .');
  assert.equal(setAcidStep('0 . 0.2', 1, { accent: true }), '0 0! 0.2');
  assert.equal(setAcidStep('0 | 0.2 0.4 |', 1, { value: 0.3 }), '0 | 0.3 0.4 |');
});

test('the knobs', () => {
  assert.equal(acidKnob('density', 3), 1);
  assert.equal(acidKnob('notes', 4.6), 5);
  assert.equal(acidKnob('notes', 'x'), 3);
});

test('loop marks: the steps between two | play, at the step length of the whole row', () => {
  assert.deepEqual(acidLoop('0 0.2 | 0 0.4 . 0.2 | 0.3'), { from: 2, to: 6 });
  assert.deepEqual(acidLoop('0 0.2 0.3'), { from: 0, to: 3 });
  assert.deepEqual(acidLoop('0 | 0.2 0.3'), { from: 1, to: 3 });
  assert.equal(parseAcidRow('0 0.2 | 0 0.4 . 0.2 | 0.3').length, 7);
  assert.equal(setAcidLoop('0 0.2 0 0.4 . 0.2 0.3', 2, 6), '0 0.2 | 0 0.4 . 0.2 | 0.3');
  assert.equal(setAcidLoop('0 0.2 | 0 0.4 . 0.2 | 0.3', 0, 7), '0 0.2 0 0.4 . 0.2 0.3');
  // Eight steps, so each is an eighth; the four between the marks play twice a cycle.
  const st = acid('0 0.2 | 0.4 . 0.5~ 0.7 | 0.9 0.1').stepsForCycle(0);
  assert.deepEqual(st.map((s) => [s.acidHeight, s.start, s.end, s.slide ?? 0]), [
    [0.4, 0, 0.125, 0], [0.5, 0.25, 0.375, 0], [0.7, 0.375, 0.5, 1],
    [0.4, 0.5, 0.625, 0], [0.5, 0.75, 0.875, 0], [0.7, 0.875, 1, 1],
  ]);
  // A loop that doesn't go into the row evenly comes round inside the cycle and drifts across it.
  const r = (x) => Math.round(x * 1000) / 1000;
  const drift = acid('0 0.2 | 0.4 . 0.5 | 0.7 0.9 0.1');
  assert.equal(drift.sameEveryCycle, false);
  assert.deepEqual(drift.stepsForCycle(0).map((s) => [s.acidHeight, r(s.start)]), [[0.4, 0], [0.5, 0.25], [0.4, 0.375], [0.5, 0.625], [0.4, 0.75]]);
  assert.deepEqual(drift.stepsForCycle(1).map((s) => [s.acidHeight, r(s.start)]), [[0.5, 0], [0.4, 0.125], [0.5, 0.375], [0.4, 0.5], [0.5, 0.75], [0.4, 0.875]]);
});

test('acid(): the notes are degrees of the song scale, root in octave 1, two octaves up', () => {
  const { setGlobalScale, n } = core;
  try {
    setGlobalScale('F minor');
    assert.deepEqual(values(acid('0 0.5 1')), [41, 53, 65]); // F1 F2 F3
    // A setscale with an octave of its own still puts the line in the acid register.
    setGlobalScale('F3 minor');
    assert.deepEqual(values(acid('0 0.5 1')), [41, 53, 65]);
    assert.deepEqual(values(acid('0 0.5 1').sc()), [41, 53, 65]);
    // .scale() picks the notes again from its scale: root in octave 1, unless it names one.
    assert.deepEqual(values(acid('0 0.5 1').scale('A:minor')), [45, 57, 69]);
    assert.deepEqual(values(acid('0 0.5 1').scale('a2 minor')), [57, 69, 81]);
    assert.deepEqual(values(acid('0 0.5 1').scale('c:minor:pentatonic')), [36, 48, 60]);
    // Arithmetic moves the notes: .add(12) an octave, .add(n(1)) a step in the key.
    assert.deepEqual(values(acid('0 0.5 1').add(12)), [53, 65, 77]);
    assert.deepEqual(values(acid('0 0.5 1').add(n(1))), [43, 55, 67]);
  } finally {
    setGlobalScale(null);
  }
});

test('acid(): .range() and a control read the bar heights, 0 to 1', () => {
  const { setGlobalScale, note } = core;
  const row = "0.13 0! . 0.92~ 0.5 0.71' 0,! 0.28~ 0.28";
  try {
    setGlobalScale('F minor');
    // Straight on, after .synth() or a time transform, and after .scale(): the heights.
    assert.deepEqual(values(acid(row).range(0, 100).round()), [13, 0, 92, 50, 71, 0, 28]);
    assert.deepEqual(values(acid(row).synth('Analog').range(0, 100).round()), [13, 0, 92, 50, 71, 0, 28]);
    assert.deepEqual(values(acid(row).fast(1).range(0, 100).round()), [13, 0, 92, 50, 71, 0, 28]);
    assert.deepEqual(values(acid(row).scale('A minor').range(0, 100).round()), [13, 0, 92, 50, 71, 0, 28]);
    // A control: .param() and the channel and note controls.
    const p = note('c3').synth('Analog').param('Cutoff', acid(row));
    assert.deepEqual(Object.values(p.paramSignals)[0].sig.stepsForCycle(0).map((s) => s.value), [0.13, 0, 0.92, 0.5, 0.71, 0, 0.28]);
    assert.equal(note('c3').gain(acid('0.5')).channel.gain.sample(0, 1, 0.5), 0.5);
    assert.equal(note('c3').pan(acid('0.25')).channel.pan.sample(0, 1, 0.5), 0.25);
    // A note something moved is that note: .add() then .range() ranges the notes.
    assert.deepEqual(values(acid('0 1').add(1).range(0, 1)), [42, 66]);
  } finally {
    setGlobalScale(null);
  }
});

test('acid(): with no song scale it plays C minor from C1', () => {
  core.setGlobalScale(null);
  assert.deepEqual(values(acid('0 0.07 0.15 0.5 1')), [36, 38, 39, 48, 60]);
});

test('acid({ root, span }): seq\'s - where height 0 plays and how many scale steps height 1 reaches', () => {
  const notes = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((e) => e.value != null).map((e) => e.value);
  core.setGlobalScale(null);
  // No options: the song's scale root in octave 1, two octaves of the scale - as it always was.
  assert.deepEqual(notes(acid('0 . 1 .')), [36, 60]);
  assert.deepEqual(notes(acid('0 0.5 1')), [36, 48, 60]);
  assert.deepEqual(notes(acid('0 1').scale('a minor')), [45, 69]);
  core.setGlobalScale('d dorian');
  assert.deepEqual(notes(acid('0 . 1 .')), [38, 62]);
  core.setGlobalScale(null);
  // A root, a span, both - the way seq()'s move its notes.
  assert.deepEqual(notes(acid('0 . 1 .', { root: 48 })), [48, 72]);
  assert.deepEqual(notes(acid('0 . 1 .', { span: 7 })), [36, 48]);
  assert.deepEqual(notes(acid('0 . 1 .', { root: 'c2' })), [48, 72]);
  assert.deepEqual(notes(acid('0 . 1 .', { root: 'e2', span: 10 })), notes(core.seq('0 . 1 .', { root: 'e2', span: 10 })));
  assert.deepEqual(notes(acid('0 . 1 .', { root: 'e2', span: 10 })), [53, 70]);
  // .scale() after it picks again from the same root and span; a default root follows the scale.
  assert.deepEqual(notes(acid('0 0.5 1', { root: 48, span: 7 }).scale('a minor')), [48, 55, 60]);
  assert.deepEqual(notes(acid('0 0.5 1', { span: 7 }).scale('a minor')), [45, 52, 57]);
  // A pattern is read at each note's onset.
  const p = acid('0 . 1 .', { root: '<36 41>' });
  assert.deepEqual([0, 1, 2].map((c) => notes(p, c)), [[36, 60], [41, 65], [36, 60]]);
  // Its heights are still the row's: .range() reads them.
  assert.deepEqual(values(acid('0 1', { root: 48 }).range(0, 10)), [0, 10]);
});

test('acid({ root, span }): read from the call, kept in range, said as seq()\'s are, and played from the hand', () => {
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const { sigs, widgets } = evalLines('acid("0 . 1 .", { root: 48, span: 12 })\nacid("0 . 1 .", { root: 200 })\nacid("0 . 1 .", { span: "<3 5>" })\nacid("0 . 1 .", { root: "x" })\nacid("0 . 1 .", { span: -1.5 })\nacid("0 . 1 .", { pulses: 3 })\nacid("0 . 1 .")', 0);
    assert.deepEqual(widgets.inputs.map((x) => JSON.parse(JSON.stringify(x.opts))), [{ root: 48, span: 12 }, { root: 127 }, { spanLive: true }, {}, { span: 0 }, {}, {}]);
    assert.deepEqual(sigs[0].stepsForCycle(0).map((e) => e.value), [48, 68]);
    assert.deepEqual(sigs[6].stepsForCycle(0).map((e) => e.value), [36, 60]);
    assert.ok(said.some((l) => /acid\(\{ root \}\) is a MIDI note from 0 to 127 - got 200, using 127/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => /acid\(\{ root \}\) is a MIDI note from 0 to 127, or a note's name - got "x"/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => /acid\(\{ span \}\) is a whole number of the scale's steps, from 0 - got -1.5, using 0/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => /acid\(\) has no option "pulses" \(it has .*root, span/.test(l)), said.join('\n'));
    // A head slider under the hand plays ahead of the code, until the code is evaluated again.
    const at = widgets.inputs[0].at;
    assert.ok(core.setSeqHand('a', at, 'root', 41));
    assert.deepEqual(sigs[0].stepsForCycle(0).map((e) => e.value), [41, 62]);
    assert.ok(!core.setSeqHand('a', at, 'pulses', 3));
    assert.ok(core.setSeqHand('a', at, 'root', null));
    assert.deepEqual(sigs[0].stepsForCycle(0).map((e) => e.value), [48, 68]);
  } finally {
    setPatternWarn(null);
  }
});

test('acid({ density, gravity, notes }): the throwing knobs live in the call; the row is what plays', () => {
  const notes = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((e) => e.value != null).map((e) => e.value);
  core.setGlobalScale(null);
  const row = '0 1 0.5 . 0.25 . 1 .';
  // They play nothing of their own: the same notes as with none, and .scale() after keeps them.
  assert.deepEqual(notes(acid(row, { density: 0.6, gravity: 0.3, notes: 4 })), notes(acid(row)));
  assert.deepEqual(notes(acid('0 . 1 .')), [36, 60]);
  assert.deepEqual(notes(acid(row, { density: 0.6, notes: 4, root: 48 }).scale('a minor')), notes(acid(row, { root: 48 }).scale('a minor')));
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const { sigs, widgets } = evalLines([
      `acid("${row}", { density: 0.6, gravity: 0.3, notes: 4 })`,
      `acid("${row}", { density: 2 })`,
      `acid("${row}", { notes: 0 })`,
      `acid("${row}", { gravity: \"((\" })`,
      `acid("${row}", { density: knob(0.6, 0, 1) })`,
      `acid("${row}", { gravity: "<0.2 0.8>" })`,
      `acid("${row}")`,
    ].join('\n'), 0);
    const opts = widgets.inputs.filter((x) => x.kind === 'acid').map((x) => JSON.parse(JSON.stringify(x.opts)));
    assert.deepEqual(opts[0], { density: 0.6, gravity: 0.3, notes: 4 });
    assert.deepEqual(opts[1], { density: 1 });
    assert.deepEqual(opts[2], { notes: 1 });
    assert.deepEqual(opts[3], {});
    assert.equal(opts[4].density, 0.6);
    assert.ok(Number.isFinite(opts[4].densityFrom));
    assert.equal(opts[5].gravityLive, true);
    assert.deepEqual(opts[6], {});
    assert.deepEqual(sigs[0].stepsForCycle(0).map((e) => e.value), sigs[6].stepsForCycle(0).map((e) => e.value));
    assert.ok(said.some((l) => /acid\(\{ density \}\) is a number from 0 to 1 - got 2, using 1/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => /acid\(\{ notes \}\) is a number from 1 to 8 - got 0, using 1/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => /acid\(\{ gravity \}\) is a number from 0 to 1, a signal or a pattern - got "\(\("/.test(l)), said.join('\n'));
    assert.ok(!said.some((l) => /has no option/.test(l)), said.join('\n'));
  } finally {
    setPatternWarn(null);
  }
});
