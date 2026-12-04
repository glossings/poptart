// kit(): eight sounds named for themselves, a groove thrown by slot, played by the Kit (see
// src/kit.mjs and src/widgets.mjs's kitWidget).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { isPads } from './src/pads.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, setWidgetValue,
  KIT_FIELDS, KIT_SOUNDS, KIT_FIRST_NOTE, kitSound, kitSoundValues, kitSoundsList, parseKitSound, kitSoundName,
  throwKitSounds, throwKitGroove, throwKitRow, kitRowsText, kitPartOf, KIT_TYPES, parseCells, matrixRows, foldable, callArgs,
  kitRowEdit, kitRowOverrides, mini, kitSoundsOf, kitSoundsEdit, sameKitSounds,
} = core;

function evalLine(code) {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets('a');
  const sig = new Function(...names, `return ${out}`)(...names.map((n) => core[n]));
  return { sig, widgets: takeWidgets() };
}

// ------------------------------------------------------------------------------------- sounds

test('a sound is its name: a type and a seed, the same settings every time', () => {
  assert.deepEqual(parseKitSound('rim_2c9'), { type: 'rim', seed: parseInt('2c9', 36) });
  assert.deepEqual(parseKitSound('rim'), { type: 'rim', seed: null });
  assert.equal(parseKitSound('nope_1'), null);
  assert.equal(parseKitSound('Rim'), null);
  assert.equal(kitSoundName('tock', 46809), `tock_${(46809).toString(36)}`);
  assert.deepEqual(kitSound('rim_2c9'), kitSound('rim_2c9'));
  assert.notDeepEqual(kitSound('rim_2c9'), kitSound('rim_2ca'), 'another seed, another rim');
  assert.equal(kitSound('rim').decay, 0.025, 'the type as it stands');
});

test('a sound stays in the Drum\'s ranges, in KIT_FIELDS\' order', () => {
  for (const type of KIT_TYPES) {
    for (let seed = 0; seed < 50; seed++) {
      const v = kitSoundValues(kitSoundName(type, seed * 7919));
      assert.equal(v.length, KIT_FIELDS.length);
      assert.ok(v.every(Number.isFinite));
      const s = kitSound(kitSoundName(type, seed * 7919));
      assert.ok(s.decay >= 0.01 && s.decay <= 4 && s.noisetone >= 100 && s.noisetone <= 16000 && s.level >= 0 && s.level <= 1);
    }
  }
  assert.equal(kitSoundsList(['rim', 'boom']).length, KIT_SOUNDS * KIT_FIELDS.length, 'the missing sounds as defaults');
});

test('a kit is thrown by slot: low, backbeat, tick, then any perc, no type twice', () => {
  for (let seed = 1; seed < 40; seed++) {
    const names = throwKitSounds(seed);
    assert.equal(names.length, KIT_SOUNDS);
    const types = names.map((n) => parseKitSound(n).type);
    assert.equal(new Set(types).size, KIT_SOUNDS, `no type twice (seed ${seed})`);
    types.forEach((t, i) => {
      const want = kitPartOf(i);
      const slots = ['low', 'back', 'tick'];
      assert.ok(want === 'perc' ? !['boom', 'thud', 'doum', 'rim', 'clap', 'snap', 'tick', 'hiss', 'clave'].includes(t) : true, `${t} in slot ${i}`);
      if (slots.includes(want)) assert.ok(['low', 'back', 'tick'].includes(want));
    });
  }
  assert.deepEqual(throwKitSounds(7), throwKitSounds(7));
});

test('throwing again keeps the held sounds and gives the rest new ones', () => {
  const names = throwKitSounds(11);
  const next = throwKitSounds(12, names, new Set([0, 3]));
  assert.equal(next[0], names[0]);
  assert.equal(next[3], names[3]);
  assert.equal(next.filter((n, i) => n !== names[i]).length >= 5, true);
  assert.equal(new Set(next.map((n) => parseKitSound(n).type)).size, KIT_SOUNDS, 'no type twice, the held ones counted');
});

test('a groove by part: the low sound on the beat, the tick on the offbeats', () => {
  const r = () => 0.1;
  assert.deepEqual(throwKitRow('low', 16, r).split(' ').map((c, i) => (c === 'x' ? i : -1)).filter((i) => i >= 0).slice(0, 4), [0, 4, 8, 12]);
  const tick = throwKitRow('tick', 16, () => 0.9).split(' ');
  assert.deepEqual(tick.map((c, i) => (c === 'x' ? i : -1)).filter((i) => i >= 0), [2, 6, 10, 14]);
  const g = throwKitGroove(3);
  assert.equal(g.length, KIT_SOUNDS);
  for (const row of g) assert.equal(parseCells(row).length, 16);
  assert.ok(g.every((row) => parseCells(row).some((c) => c.on)), 'every sound plays');
});

test('written into the call: a row a line, read back as a matrix\'s rows', () => {
  const text = kitRowsText(['rim_1', 'boom'], ['x . . .', '. x . .']);
  assert.equal(text, '{\n  rim_1: "x . . .",\n  boom: ". x . ."\n}');
  assert.deepEqual(matrixRows(text, 0).map((r) => [r.key, r.text]), [['rim_1', 'x . . .'], ['boom', '. x . .']]);
});

// ---------------------------------------------------------------------------------- the widget

test('kit() with nothing written throws eight sounds and a groove, played by the Kit', () => {
  const { sig, widgets } = evalLine('kit()');
  const w = widgets.inputs[0];
  assert.equal(w.kind, 'kit');
  const names = Object.keys(w.value);
  assert.equal(names.length, KIT_SOUNDS);
  assert.ok(names.every((n) => parseKitSound(n)?.seed != null));
  assert.equal(sig.instrument, 'Kit');
  const list = sig.paramSignals['0:Sounds'].sig.stepsForCycle(0).map((s) => s.value);
  assert.deepEqual(list, kitSoundsList(names));
});

test('each row plays the note of its place: the Kit strikes that row\'s sound', () => {
  const { sig } = evalLine('kit({ rim_1: "x . . .", boom: ". x . .", tick: ". . x ." })');
  assert.deepEqual(sig.stepsForCycle(0).map((s) => [s.start, s.value]), [[0, KIT_FIRST_NOTE], [0.25, KIT_FIRST_NOTE + 12], [0.5, KIT_FIRST_NOTE + 24]], 'an octave apart');
});

test('spread and drift go to the Kit, as written or at their defaults', () => {
  const { sig } = evalLine('kit({ rim: 4 }, { spread: 0.5 })');
  assert.equal(sig.paramSignals['0:Spread'].sig.sample(0, 1, 0), 0.5);
  assert.equal(sig.paramSignals['0:Drift'].sig.sample(0, 1, 0), 0.2);
});

test('a chip clicked is a hit of its sound, through the kit\'s own pads', () => {
  const { widgets } = evalLine('kit({ rim: 4, boom: 4 })');
  const at = widgets.inputs[0].at;
  assert.ok(isPads(`a:${at}|pads`), 'the kit keeps pads of its own');
  assert.equal(setWidgetValue('a', at, { pad: 1, vel: 1 }), true, 'taken as a hit');
  assert.equal(setWidgetValue('a', at, { row: 'rim', text: 'x x x x' }), true, 'a row is still a row');
});

test('more than eight rows: the rest left out', () => {
  const rows = Array.from({ length: 9 }, (_, i) => `${KIT_TYPES[i]}: 4`).join(', ');
  const { widgets } = evalLine(`kit({ ${rows} })`);
  assert.equal(Object.keys(widgets.inputs[0].value).length, KIT_SOUNDS);
});

// --------------------------------------------------------------------------- a sound's settings

const at = (list, sound, field) => list[sound * KIT_FIELDS.length + KIT_FIELDS.indexOf(field)];

test('a row carries its sound\'s settings beside its cells, read as a row all the same', () => {
  const code = '{ rim: ["x . x .", { pitch: 3, decay: 0.1 }], boom: [8, { click: 0.5 }], tick: "x x" }';
  const rows = matrixRows(code, 0);
  assert.deepEqual(rows.map((r) => [r.key, r.form, r.text]), [['rim', 'text', 'x . x .'], ['boom', 'count', '. . . . . . . .'], ['tick', 'text', 'x x']]);
  assert.equal(code.slice(rows[0].from, rows[0].to), 'x . x .', 'the cells, inside the brackets');
  assert.deepEqual(kitRowOverrides(rows[0]), { pitch: 3, decay: 0.1 });
  assert.deepEqual(kitRowOverrides(rows[2]), {});
  assert.equal(foldable('kit', callArgs(`kit(${code})`, 3).args), true);
  assert.equal(foldable('matrix', callArgs(`matrix(${code})`, 6).args), false, 'a matrix row written so is code');
  assert.equal(matrixRows('{ rim: [a, b] }', 0)[0].form, 'code');
});

test('a setting set, changed and taken away: wrapped, edited, and written plain again', () => {
  let code = 'kit({ rim: "x . x .", boom: 8 })';
  const open = code.indexOf('{');
  const apply = (e) => { code = code.slice(0, e.from) + e.text + code.slice(e.to); };
  apply(kitRowEdit(code, open, 'rim', 'pitch', 3));
  assert.equal(code, 'kit({ rim: ["x . x .", { pitch: 3 }], boom: 8 })');
  apply(kitRowEdit(code, open, 'rim', 'decay', 0.12345));
  assert.equal(code, 'kit({ rim: ["x . x .", { pitch: 3, decay: 0.123 }], boom: 8 })');
  apply(kitRowEdit(code, open, 'rim', 'pitch', -2));
  assert.equal(code, 'kit({ rim: ["x . x .", { pitch: -2, decay: 0.123 }], boom: 8 })');
  apply(kitRowEdit(code, open, 'boom', 'click', 0.5));
  assert.equal(code, 'kit({ rim: ["x . x .", { pitch: -2, decay: 0.123 }], boom: [8, { click: 0.5 }] })');
  apply(kitRowEdit(code, open, 'rim', 'pitch', null));
  apply(kitRowEdit(code, open, 'rim', 'decay', null));
  assert.equal(code, 'kit({ rim: "x . x .", boom: [8, { click: 0.5 }] })');
  assert.equal(kitRowEdit(code, open, 'nope', 'pitch', 1), null);
});

test('the settings beside a row go to the Kit over its sound\'s own', () => {
  const { sig, widgets } = evalLine('kit({ rim: ["x . x .", { pitch: 3, decay: 0.1 }], boom: 4 })');
  assert.deepEqual(widgets.inputs[0].value, { rim: 'x . x .', boom: '. . . .' });
  const list = sig.paramSignals['0:Sounds'].sig.stepsForCycle(0).map((s) => s.value);
  assert.equal(at(list, 0, 'pitch'), 3);
  assert.equal(at(list, 0, 'decay'), 0.1);
  assert.equal(at(list, 1, 'pitch'), kitSound('boom').pitch);
  assert.deepEqual(sig.stepsForCycle(0).map((s) => s.value), [KIT_FIRST_NOTE, KIT_FIRST_NOTE], 'the row still plays');
});

test('a setting written as code - a recorded take - is kept as written while the others are edited', () => {
  const take = 'knob(3, -48, 48).record({ cycles: 4, take: "drums-take" })';
  let code = `kit({ rim: ["x . x .", { pitch: ${take}, decay: 0.1 }], boom: 8 })`;
  const open = code.indexOf('{');
  const apply = (e) => { code = code.slice(0, e.from) + e.text + code.slice(e.to); };
  const rim = () => matrixRows(code, open)[0];
  assert.deepEqual(core.kitRowSettings(rim()), [{ key: 'pitch', text: take }, { key: 'decay', text: '0.1' }]);
  assert.deepEqual(kitRowOverrides(rim()), { decay: 0.1 }, 'the cycles inside the take is no setting');
  apply(kitRowEdit(code, open, 'rim', 'decay', 0.2));
  assert.equal(code, `kit({ rim: ["x . x .", { pitch: ${take}, decay: 0.2 }], boom: 8 })`);
  apply(kitRowEdit(code, open, 'boom', 'click', take));
  assert.equal(code, `kit({ rim: ["x . x .", { pitch: ${take}, decay: 0.2 }], boom: [8, { click: ${take} }] })`, 'text is written as it is');
});

test('a row\'s setting as a pattern or a recorded take is read at each cycle\'s start', () => {
  core._shape('kit-test-take', '0,0 0.5,0 0.5,1 1,1', { cycles: 2 });
  const { sig } = evalLine('kit({ rim: ["x . x .", { pitch: knob(0, -48, 48).record({ cycles: 2, take: "kit-test-take" }), decay: "<0.1 0.2>" }], boom: 4 })');
  const sounds = sig.paramSignals['0:Sounds'].sig;
  assert.equal(sounds.sameEveryCycle, false);
  const c = [0, 1, 2].map((n) => sounds.stepsForCycle(n).map((s) => s.value));
  assert.deepEqual(c.map((l) => at(l, 0, 'pitch')), [-48, 48, -48], 'the take: its low half, then its high');
  assert.deepEqual(c.map((l) => at(l, 0, 'decay')), [0.1, 0.2, 0.1], 'the pattern');
  assert.equal(at(c[0], 1, 'pitch'), kitSound('boom').pitch, 'the other sounds as they are');
});

test('a kit setting turned in the Kit\'s window is captured as a take for its place in the call', () => {
  core.clearCaptureHistory();
  let sec = 0;
  core.setMotionClock({ now: () => sec, cycleAt: (deck, s) => (deck === 'a' ? s / 2 : null) });
  const pitch = { trackId: 'drums', row: 'rim', field: 'pitch', name: 'pitch', min: -48, max: 48, curve: 'lin' };
  sec = 10; core.feedParamMove(core.kitMove({ ...pitch, value: 0 }));
  sec = 10.5; core.feedParamMove(core.kitMove({ ...pitch, value: 24 }));
  sec = 11; core.feedParamMove(core.kitMove({ trackId: 'drums', option: 'decay', name: 'Decay', min: 0.25, max: 4, curve: 'exp', value: 2 }));
  sec = 11.2; core.feedParamMove(core.kitMove({ trackId: 'drums', option: 'decay', name: 'Decay', min: 0.25, max: 4, curve: 'exp', value: 3 }));
  sec = 20;
  const takes = core.captureMotion();
  assert.equal(takes.length, 1, 'only the one turned last');
  const [t] = takes;
  assert.equal(t.source, 'param');
  assert.deepEqual(t.kit, { option: 'decay' });
  assert.deepEqual([t.trackId, t.min, t.max, t.curve, t.value, t.cycles], ['drums', 0.25, 4, 'exp', 3, 1]);
  sec = 21; core.feedParamMove(core.kitMove({ ...pitch, value: -12 }));
  assert.deepEqual(core.captureMotion()[0].kit, { row: 'rim', field: 'pitch' });
  core.setMotionClock(null);
  core.clearCaptureHistory();
});

test('the kit\'s pitch moves every sound and its decay scales every decay, a pattern cycle by cycle', () => {
  const base = kitSoundsList(['rim', 'boom']);
  const moved = kitSoundsList(['rim', 'boom'], { pitch: -12, decay: 0.5 });
  assert.equal(at(moved, 0, 'pitch'), at(base, 0, 'pitch') - 12);
  assert.equal(at(moved, 1, 'decay'), at(base, 1, 'decay') * 0.5);
  assert.equal(at(moved, 1, 'noiselength'), at(base, 1, 'noiselength') * 0.5);
  const { sig } = evalLine('kit({ rim: 4 }, { pitch: "<0 -12>", decay: 2 })');
  const sounds = sig.paramSignals['0:Sounds'].sig;
  const c0 = sounds.stepsForCycle(0).map((s) => s.value);
  const c1 = sounds.stepsForCycle(1).map((s) => s.value);
  assert.equal(at(c0, 0, 'pitch') - at(c1, 0, 'pitch'), 12);
  assert.equal(at(c0, 0, 'decay'), Math.min(4, kitSound('rim').decay * 2));
});

test('a kit\'s sounds read as a preset holds them: names, settings and the kit-wide options, not the groove', () => {
  const code = 'kit({ rim_a1: ["x . x .", { pitch: 3, decay: knob(0.1).record({ cycles: 2 }) }], boom: 8 }, { pitch: -2, width: 300, drift: "<0 0.5>" })';
  const open = code.indexOf('(');
  assert.deepEqual(kitSoundsOf(code, open), {
    sounds: [{ name: 'rim_a1', settings: { pitch: 3, decay: 'knob(0.1).record({ cycles: 2 })' } }, { name: 'boom', settings: {} }],
    options: { pitch: -2, drift: '"<0 0.5>"' },
  });
  assert.equal(kitSoundsOf('kit(rows)', 3), null);
});

test('restoring defaults writes every row plain and takes the kit-wide sound options out, cells and the rest kept', () => {
  const code = 'kit({ rim_a1: ["x . x .", { pitch: 3 }], boom: [8, { decay: 0.2 }] }, { pitch: -2, decay: 0.5, width: 300, spread: 0.4, drift: "<0 0.5>", mutate: 0.1 })';
  const open = code.indexOf('(');
  const now = kitSoundsOf(code, open);
  const e = kitSoundsEdit(code, open, { sounds: now.sounds.map((s) => ({ name: s.name, settings: {} })), options: {} });
  const out = code.slice(0, e.from) + e.text + code.slice(e.to);
  assert.equal(out, 'kit({ rim_a1: "x . x .", boom: 8 }, { width: 300, mutate: 0.1 })');
  const bare = 'kit({ rim: ["x .", { pitch: 1 }] }, { decay: 2 }).fast(2)';
  const e2 = kitSoundsEdit(bare, 3, { sounds: [{ name: 'rim', settings: {} }], options: {} });
  assert.equal(bare.slice(0, e2.from) + e2.text + bare.slice(e2.to), 'kit({ rim: "x ." }).fast(2)', 'an options object left empty goes');
});

test('loading sounds: row i takes sound i\'s name and settings over its own cells; extra rows stay, extra sounds go', () => {
  const code = 'kit({ rim_a1: "x . x .", boom: [". x", { pitch: 4 }], tick: "x x" }, { spread: 0.3, width: 200 })';
  const open = code.indexOf('(');
  const preset = {
    sounds: [{ name: 'clap_zz', settings: { decay: 0.15, pitch: 'sine.range(0, 2)' } }, { name: 'thud', settings: {} }],
    options: { pitch: 2, decay: 0.5 },
  };
  const e = kitSoundsEdit(code, open, preset);
  const out = code.slice(0, e.from) + e.text + code.slice(e.to);
  assert.equal(out, 'kit({ clap_zz: ["x . x .", { decay: 0.15, pitch: sine.range(0, 2) }], thud: ". x", tick: "x x" }, { width: 200, pitch: 2, decay: 0.5 })');
  assert.ok(sameKitSounds(kitSoundsOf(out, open), { ...preset, sounds: [...preset.sounds, { name: 'tick', settings: {} }] }));
  const more = { sounds: [{ name: 'a', settings: {} }, { name: 'b', settings: {} }, { name: 'c', settings: {} }, { name: 'd', settings: {} }], options: { spread: 0.1 } };
  const e2 = kitSoundsEdit(code, open, more);
  assert.equal(code.slice(0, e2.from) + e2.text + code.slice(e2.to), 'kit({ a: "x . x .", b: ". x", c: "x x" }, { spread: 0.1, width: 200 })');
  const plain = 'kit({ rim: "x" })';
  const e3 = kitSoundsEdit(plain, 3, { sounds: [{ name: 'rim', settings: {} }], options: { drift: 0.5 } });
  assert.equal(plain.slice(0, e3.from) + e3.text + plain.slice(e3.to), 'kit({ rim: "x" }, { drift: 0.5 })');
});

test('two kits\' sounds compare by name, settings and options, whatever order the settings are written in', () => {
  const a = { sounds: [{ name: 'rim', settings: { pitch: 1, decay: 0.2 } }], options: { spread: 0.1 } };
  assert.ok(sameKitSounds(a, { sounds: [{ name: 'rim', settings: { decay: 0.2, pitch: 1 } }], options: { spread: 0.1 } }));
  assert.ok(!sameKitSounds(a, { sounds: [{ name: 'rim', settings: { pitch: 1 } }], options: { spread: 0.1 } }));
  assert.ok(!sameKitSounds(a, { sounds: [{ name: 'rim', settings: { pitch: 1, decay: 0.2 } }], options: {} }));
});

// ------------------------------------------------------------------------------------- the loop

const { cellLoop, setCellLoop, toggleCell, mutateRow, randomRow, coarserRow, finerRow, acidLoop, setAcidLoop } = core;
const { densityRow } = await import('./src/widget-calls.mjs');
const rr = (x) => Math.round(x * 1e6) / 1e6;
const hits = (sig, cycle) => sig.stepsForCycle(cycle).map((s) => [rr(s.start), s.value]);

test('a row\'s cells ignore | and its loop is read as acid() reads it', () => {
  assert.deepEqual(parseCells('x . | . x | . .').map((c) => c.token), ['x', '.', '.', 'x', '.', '.']);
  assert.deepEqual(parseCells('x.|.x|..').map((c) => c.token), ['x', '.', '.', 'x', '.', '.']);
  assert.deepEqual(cellLoop('x . | . x | . .'), { from: 2, to: 4, n: 6, marked: true });
  assert.deepEqual(cellLoop('x . . x'), { from: 0, to: 4, n: 4, marked: false });
  assert.deepEqual(cellLoop('x . | . x'), { from: 2, to: 4, n: 4, marked: true }, 'a lone mark loops to the end');
  for (const t of ['x . | . x | . .', 'x . x . | . .']) assert.deepEqual(cellLoop(t).from, acidLoop(t).from);
});

test('setCellLoop writes the marks as acid does, and keeps the row\'s own spacing and form', () => {
  assert.equal(setCellLoop('x . x . x .', 2, 4), setAcidLoop('x . x . x .', 2, 4));
  assert.equal(setCellLoop('x . x . x .', 2, 4), 'x . | x . | x .');
  assert.equal(setCellLoop('x . x . x .', 2, 6), 'x . | x . x . |');
  assert.equal(setCellLoop('x . | x . | x .', 0, 6), 'x . x . x .', 'the whole row is no loop');
  assert.equal(setCellLoop('x . | x . | x .', 0, 2), '| x . | x . x .');
  assert.equal(setCellLoop('x.x.x.', 2, 4), 'x.|x.|x.');
  assert.equal(setCellLoop('x.|x.|x.', 1, 3), 'x|.x|.x.');
  assert.equal(setCellLoop('x  .  x', 1, 2), 'x  | .  | x', 'the columns stay');
});

test('a kit with marks loops them: steps stay 1/(row cells) of a cycle, the loop repeating from cycle 0', () => {
  const { sig } = evalLine('kit({ boom: "x . | x . | . .", rim: "x . x ." })');
  // The first row's marks, steps 2 to 4, are every row's: a row of 6 plays its two steps over and over
  // (0, 2 and 4 are the loop's x), a row of 4 the same two over its own 4 steps.
  assert.deepEqual(hits(sig, 0), [[0, 36], [0, 48], [rr(2 / 6), 36], [0.5, 48], [rr(4 / 6), 36]]);
});

test('a loop that does not divide the row drifts across the bar, as acid does', () => {
  const { sig } = evalLine('kit({ boom: "x . . | x . . | . . ." })');
  assert.deepEqual(hits(sig, 0).map(([t]) => t), [0, 3 / 9, 6 / 9].map(rr));
  assert.deepEqual(hits(sig, 5).map(([t]) => t), [0, 3 / 9, 6 / 9].map(rr), 'a loop of 3 goes into 9 whole: the same every cycle');
  const { sig: odd } = evalLine('kit({ boom: "x . | x . . | . ." })');
  const starts = (c) => odd.stepsForCycle(c).map((s) => rr(s.start * 7));
  assert.deepEqual(starts(0), [0, 3, 6]);
  assert.deepEqual(starts(1), [2, 5], 'the next cycle picks the loop up where the count left it');
  assert.deepEqual(starts(2), [1, 4]);
});

test('with no marks the kit is as it was', () => {
  const { sig } = evalLine('kit({ boom: "x . . x", rim: ". x" })');
  assert.deepEqual(hits(sig, 3), [[0, 36], [0.5, 48], [0.75, 36]]);
});

test('every edit that rewrites a row keeps its marks', () => {
  const row = 'x . | x . x . | x . x .';
  const marks = (t) => [cellLoop(t).from, cellLoop(t).to, cellLoop(t).n];
  assert.deepEqual(marks(toggleCell(row, 3)), [2, 6, 10]);
  assert.equal(toggleCell(row, 3), 'x . | x x x . | x . x .');
  assert.deepEqual(marks(densityRow(row, 0.3)), [2, 6, 10]);
  assert.deepEqual(marks(densityRow(row, 1.7)), [2, 6, 10]);
  assert.deepEqual(marks(mutateRow(row, 1).text), [2, 6, 10]);
  assert.deepEqual(marks(randomRow(row)), [2, 6, 10]);
  assert.deepEqual(marks(coarserRow(row)), [1, 3, 5]);
  assert.deepEqual(marks(finerRow(row)), [4, 12, 20]);
  const compact = 'x.|x.x.|x.x.';
  assert.deepEqual(marks(randomRow(compact)), [2, 6, 10]);
  assert.deepEqual(marks(toggleCell(compact, 1)), [2, 6, 10]);
  const code = 'kit({ rim: "x . | x . | x .", boom: 8 })';
  const e = kitRowEdit(code, code.indexOf('{'), 'rim', 'pitch', 3);
  assert.equal(code.slice(0, e.from) + e.text + code.slice(e.to), 'kit({ rim: ["x . | x . | x .", { pitch: 3 }], boom: 8 })');
  const rows = matrixRows('{ rim: ["x . | x . | x .", { pitch: 3 }] }', 0);
  assert.equal(rows[0].text, 'x . | x . | x .');
});

test('the built-in kits: eight sounds each, every name a sound, every setting in range, and they read back as written', () => {
  const { KIT_PRESETS, KIT_SOUND_OPTIONS } = core;
  const ids = Object.keys(KIT_PRESETS);
  assert.ok(ids.length >= 16 && ids.length <= 24, `${ids.length} kits`);
  const seen = new Set();
  for (const id of ids) {
    assert.match(id, /^[a-z]+$/, `"${id}" is one plain lowercase word`);
    const kit = KIT_PRESETS[id];
    assert.equal(kit.sounds.length, KIT_SOUNDS, id);
    assert.equal(new Set(kit.sounds.map((s) => s.name)).size, KIT_SOUNDS, `${id}: no row name twice`);
    for (const s of kit.sounds) {
      assert.ok(parseKitSound(s.name), `${id}: ${s.name} is a sound`);
      const sound = kitSound(s.name, s.settings);
      for (const [k, v] of Object.entries(s.settings)) {
        assert.ok(KIT_FIELDS.includes(k), `${id}: ${s.name}.${k} is a setting`);
        assert.equal(sound[k], v, `${id}: ${s.name}.${k} is in range`);
      }
      assert.ok('level' in s.settings, `${id}: ${s.name} sets its level`);
    }
    for (const k of Object.keys(kit.options)) assert.ok(KIT_SOUND_OPTIONS.includes(k), `${id}: ${k} travels with the sounds`);
    // Written into a kit() and read back, it is the same kit.
    const code = `kit(${kitRowsText(kit.sounds.map((_, i) => `r${'abcdefgh'[i]}`), kit.sounds.map(() => 'x'))})`;
    const e = kitSoundsEdit(code, code.indexOf('('), kit);
    const written = code.slice(0, e.from) + e.text + code.slice(e.to);
    assert.ok(sameKitSounds(kitSoundsOf(written, written.indexOf('(')), kit), `${id} reads back`);
    const key = JSON.stringify(kit);
    assert.ok(!seen.has(key), `${id} is not another kit again`);
    seen.add(key);
  }
});

test('a setting not written follows the old rule: Drop Time from Decay, FM Decay from Filter Decay, FM Snap off', () => {
  for (const name of ['rim_2c9', 'bell', 'zip_rvb', 'boom_1a', 'tick']) {
    for (const decay of [1, 0.4, 2.5, 40]) {
      const list = kitSoundsList([name], { decay });
      const s = Object.fromEntries(KIT_FIELDS.map((k) => [k, at(list, 0, k)]));
      assert.ok(Math.abs(s.droptime - 0.12 * s.decay) < 1e-12, `${name} x${decay}: Drop Time is 0.12 of the Decay it plays with`);
      assert.equal(s.fmdecay, s.filterdecay, `${name} x${decay}: FM Decay is its Filter Decay`);
      assert.equal(s.fmsnap, 0);
      assert.deepEqual([s.fmfeedback, s.fmnoise, s.fm2, s.fm2ratio, s.algorithm], [0, 0, 0, 1, 0]);
    }
  }
  // Written, a setting is the sound's own, and the kit's decay scales the written times too.
  const list = kitSoundsList(['bell'], { overrides: [{ droptime: 0.2, fmdecay: 0.5, fmsnap: 1, algorithm: 'pair', fm2: 0.4 }], decay: 2 });
  assert.equal(at(list, 0, 'droptime'), 0.4);
  assert.equal(at(list, 0, 'fmdecay'), 1);
  assert.equal(at(list, 0, 'fmsnap'), 1);
  assert.equal(at(list, 0, 'algorithm'), 2, 'an Algorithm by its name');
  assert.equal(kitSound('bell', { algorithm: 1 }).algorithm, 1, 'or its index');
  assert.equal(kitSound('bell', { algorithm: 'loop' }).algorithm, 0, 'an unknown name is left out');
  assert.equal(kitSound('zip', { drop: 40 }).drop, 40, 'Drop reaches 48');
});

test('the digital kit is FM all through, one sound an octave', () => {
  const { KIT_PRESETS } = core;
  const kit = KIT_PRESETS.digital;
  assert.ok(kit, 'ships digital');
  assert.ok(kit.sounds.every((s) => (s.settings.fm ?? 0) > 0), 'every sound has FM');
  const list = kitSoundsList(kit.sounds.map((s) => s.name), { overrides: kit.sounds.map((s) => s.settings) });
  assert.equal(list.length, KIT_SOUNDS * KIT_FIELDS.length);
  assert.equal(at(list, 5, 'algorithm'), 2, 'a two-tone blip');
  assert.equal(at(list, 2, 'fmsnap'), 0, 'a metal hat between the ratios');
});
