// The Kit's window writes into the kit() that plays it (client.js's Kit window section): a sound's
// setting beside its row, the kit's pitch and decay, and Spread and Drift as the call's options -
// heard soon after while a hand is still on a knob, and at once when it lets go.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as labelsMod from '../pattern-core/src/labels.mjs';
import * as calls from '../pattern-core/src/widget-calls.mjs';
import { formatNumber } from '../pattern-core/src/widget-calls.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(here, 'public', 'client.js'), 'utf8');

// A top-level function of client.js, up to the brace that closes it at the start of a line.
function grab(name) {
  const at = SRC.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(at >= 0, `${name} not found in client.js - this test needs updating`);
  const end = SRC.indexOf('\n}\n', at);
  return SRC.slice(at, end + 2);
}

const names = ['kitCallFor', 'kitOptionNow', 'kitOwnsParam', 'applyKitEdit', 'writeKitOption', 'writeKitRowSetting'];

/** One editor holding `code`, the Kit window's writers over it, and what they asked for. */
function rig(code, { deviceId = 'Kit' } = {}) {
  let text = code;
  const evals = [];
  const timers = [];
  const ed = {
    getValue: () => text,
    posFromIndex: (i) => i,
    getRange: (a, b) => text.slice(a, b),
    replaceRange: (s, from, to = from) => { text = text.slice(0, from) + s + text.slice(to); },
  };
  const drag = { on: false, pending: false, timer: null };
  const lib = new Function('inlineWidgetsMod', 'labelsMod', 'deckTrackParts', 'blockForTrack', 'devicePanelAt', 'refoldAll', 'evalEditor',
    'kitWindowDrag', 'KIT_EVAL_MS', 'setTimeout', 'clearTimeout', `
    ${names.map(grab).join('\n\n')}
    return { ${names.join(', ')} };
  `)(
    { calls: { ...calls, formatNumber } },
    labelsMod,
    (trackId) => ({ ed, label: trackId }),
    (src, label) => labelsMod.splitLabeledBlocks(src).filter((b) => b.label === label).pop() ?? null,
    { deviceId },
    () => {},
    () => evals.push(text),
    drag,
    120,
    (fn) => { timers.push(fn); return timers.length; },
    () => {},
  );
  return { lib, text: () => text, evals, timers, drag };
}

const KIT = 'drums: kit({\n  boom_1a: "x . . .",\n  rim_fb3e: ". . x .",\n})';

test('a sound\'s setting is written beside its row, and taking it away writes the row plain again', () => {
  const r = rig(KIT);
  r.lib.writeKitRowSetting('drums', 'rim_fb3e', 'pitch', 3.25, { final: true });
  assert.match(r.text(), /rim_fb3e: \["\. \. x \.", \{ pitch: 3\.25 \}\]/);
  r.lib.writeKitRowSetting('drums', 'rim_fb3e', 'decay', 0.1, { final: true });
  assert.match(r.text(), /rim_fb3e: \["\. \. x \.", \{ pitch: 3\.25, decay: 0\.1 \}\]/);
  r.lib.writeKitRowSetting('drums', 'rim_fb3e', 'pitch', null, { final: true });
  r.lib.writeKitRowSetting('drums', 'rim_fb3e', 'decay', null, { final: true });
  assert.equal(r.text(), KIT);
  assert.equal(r.evals.length, 4, 'each let-go is heard');
});

test('while a hand is on the knob the write is heard a little later; letting go hears it at once', () => {
  const r = rig(KIT);
  r.lib.writeKitRowSetting('drums', 'boom_1a', 'click', 0.5, { final: false });
  assert.equal(r.evals.length, 0);
  assert.equal(r.timers.length, 1, 'an evaluation waiting');
  assert.ok(r.drag.on, 'the window holds off redrawing under the hand');
  r.lib.writeKitRowSetting('drums', 'boom_1a', 'click', 0.6, { final: true });
  assert.equal(r.evals.length, 1);
  assert.ok(!r.drag.on);
  assert.match(r.evals[0], /boom_1a: \["x \. \. \.", \{ click: 0\.6 \}\]/);
});

test('the kit\'s pitch and decay are its options: written in, changed in place, taken out', () => {
  const r = rig(KIT);
  r.lib.writeKitOption('drums', 'pitch', -3, { final: true });
  assert.match(r.text(), /\}, \{ pitch: -3 \}\)$/);
  r.lib.writeKitOption('drums', 'decay', 1.5, { final: true });
  assert.match(r.text(), /\{ pitch: -3, decay: 1\.5 \}\)$/);
  r.lib.writeKitOption('drums', 'pitch', 2.5, { final: true });
  assert.match(r.text(), /\{ pitch: 2\.5, decay: 1\.5 \}\)$/);
  r.lib.writeKitOption('drums', 'pitch', null, { final: true });
  assert.match(r.text(), /\{ decay: 1\.5 \}\)$/);
  assert.deepEqual(r.lib.kitOptionNow(r.lib.kitCallFor('drums'), 'decay'), { value: 1.5 });
  assert.equal(r.lib.kitOptionNow(r.lib.kitCallFor('drums'), 'pitch'), null);
});

test('an option the code sets with a pattern is the code\'s, and left alone', () => {
  const code = 'drums: kit({ rim: "x" }, { pitch: "<0 2>" })';
  const r = rig(code);
  assert.deepEqual(r.lib.kitOptionNow(r.lib.kitCallFor('drums'), 'pitch'), { text: '"<0 2>"' });
  r.lib.writeKitOption('drums', 'pitch', 4, { final: true });
  assert.equal(r.text(), code);
});

test('Spread and Drift on a Kit a kit() plays are the call\'s, and written there', () => {
  const r = rig(KIT);
  assert.ok(r.lib.kitOwnsParam('drums', 0, 'spread'));
  assert.ok(r.lib.kitOwnsParam('drums', 0, 'drift'));
  assert.ok(!r.lib.kitOwnsParam('drums', 0, 'level'), 'the Kit\'s own controls stay the device\'s');
  assert.ok(!r.lib.kitOwnsParam('drums', 1, 'spread'));
  assert.ok(!rig('lead: note("c").synth("Kit")').lib.kitOwnsParam('lead', 0, 'spread'), 'no kit() in the track');
  assert.ok(!rig(KIT, { deviceId: 'Drum' }).lib.kitOwnsParam('drums', 0, 'spread'));
  r.lib.writeKitOption('drums', 'spread', 0.456, { final: true });
  assert.match(r.text(), /\{ spread: 0\.46 \}\)$/);
});

test('the kit() is found in its own track, not another\'s', () => {
  const r = rig('a: kit({ boom: "x" })\nb: kit({ rim: "x" })');
  assert.deepEqual(r.lib.kitCallFor('b').rows.map((x) => x.key), ['rim']);
  assert.equal(r.lib.kitCallFor('c'), null);
});

test('the Kit window is opened by a double-click on the kit(), and its knobs follow the window\'s conventions', () => {
  // Two presses close together anywhere on the fold but [new] and its sliders, taken on the way
  // down: the browser's own double-click never reaches it past the grid, nor across a cell redrawn.
  const iw = fs.readFileSync(path.join(here, 'public', 'widgets', 'inline-widgets.mjs'), 'utf8');
  assert.match(iw, /root\.addEventListener\('pointerdown'[\s\S]{0,200}closest\('button, \.pr-box-slider'\)/);
  assert.match(iw, /const KIT_DOUBLE_MS = \d+;/);
  assert.match(SRC, /openDevice: \(idx\) => \{\s*const id = trackKeyAt\(editor, idx\);\s*if \(id\) showPluginEditor\(id, 0\);/);
  // Alt-click clears a setting, as it puts any window control back where it starts.
  assert.match(grab('kitKnob'), /onAltClick\(cell, \(\) => clear\(\)/);
});

test('a click on Spread that never moved it writes nothing', () => {
  const r = rig(KIT);
  r.lib.writeKitOption('drums', 'spread', 0.2, { final: true, unchangedFrom: 0.2 });
  assert.equal(r.text(), KIT);
  r.lib.writeKitOption('drums', 'spread', 0.3, { final: true, unchangedFrom: 0.2 });
  assert.match(r.text(), /\{ spread: 0\.3 \}\)$/);
});

// The header's capture of a kit setting turned in the window: its take written where it is set.
function captureRig(code) {
  let text = code;
  const shapes = [];
  const said = [];
  const ed = {
    getValue: () => text,
    posFromIndex: (i) => i,
    replaceRange: (s, from, to = from) => { text = text.slice(0, from) + s + text.slice(to); },
  };
  const take = ['kitCallFor', 'kitOptionNow', 'kitTakeTarget', 'writeKitTake', 'controlCallText'];
  const lib = new Function('inlineWidgetsMod', 'labelsMod', 'deckTrackParts', 'blockForTrack', 'freeTakeName', 'formatInRange', 'writeTakeShapes', 'logLine', `
    ${take.map(grab).join('\n\n')}
    return { ${take.join(', ')} };
  `)(
    { calls: { ...calls, formatNumber } },
    labelsMod,
    (trackId) => ({ ed, label: trackId }),
    (src, label) => labelsMod.splitLabeledBlocks(src).filter((b) => b.label === label).pop() ?? null,
    () => 'drums-take',
    (v) => String(v),
    (_ed, ids, s, cycles) => shapes.push([ids, s, cycles]),
    (line) => said.push(line),
  );
  return { lib, ed, text: () => text, shapes, said };
}

test('capture writes a kit setting\'s take where the setting is: the kit\'s option, or the row\'s', () => {
  const opt = captureRig(KIT);
  const base = { source: 'param', trackId: 'drums', slot: 0, shapes: ['0,0 1,1'], cycles: 4, step: null, curveExp: null };
  assert.equal(opt.lib.writeKitTake(opt.ed, { ...base, id: 'kit:pitch', kit: { option: 'pitch' }, min: -24, max: 24, curve: 'lin', value: 5 }), 'drums-take');
  assert.match(opt.text(), /\}, \{ pitch: knob\(5, -24, 24\)\.record\(\{ cycles: 4, take: "drums-take" \}\) \}\)$/);
  assert.deepEqual(opt.shapes, [[['drums-take'], ['0,0 1,1'], 4]]);

  const row = captureRig(KIT.replace('". . x ."', '[". . x .", { decay: 0.1 }]'));
  row.lib.writeKitTake(row.ed, { ...base, id: 'kit:rim_fb3e:pitch', kit: { row: 'rim_fb3e', field: 'pitch' }, min: -48, max: 48, curve: 'lin', value: 3 });
  assert.match(row.text(), /rim_fb3e: \["\. \. x \.", \{ decay: 0\.1, pitch: knob\(3, -48, 48\)\.record\(\{ cycles: 4, take: "drums-take" \}\) \}\]/);

  // Spread, turned on the Kit itself, goes into the kit()'s options too.
  const spread = captureRig(KIT);
  spread.lib.writeKitTake(spread.ed, { ...base, id: 'spread', name: 'Spread', min: 0, max: 1, curve: 'lin', value: 0.4 });
  assert.match(spread.text(), /\{ spread: knob\(0\.4\)\.record\(\{ cycles: 4, take: "drums-take" \}\) \}\)$/);

  // An option a pattern sets is the code's: left alone, and said so.
  const pat = captureRig('drums: kit({ rim: "x" }, { pitch: "<0 2>" })');
  assert.equal(pat.lib.writeKitTake(pat.ed, { ...base, kit: { option: 'pitch' }, min: -24, max: 24, curve: 'lin', value: 1 }), null);
  assert.equal(pat.text(), 'drums: kit({ rim: "x" }, { pitch: "<0 2>" })');
  assert.equal(pat.said.length, 1);
});

// The Kit window's presets: the kit's sounds saved as a `_preset(name, "Kit", state)` definition,
// loaded back into the kit() over its own cells, and "(none)" restoring the sounds' defaults.
function presetRig(code, { library = {} } = {}) {
  let text = code;
  const evals = [];
  const said = [];
  const undo = [];
  const ed = {
    getValue: () => text,
    posFromIndex: (i) => i,
    operation: (fn) => fn(),
    replaceRange: (s, from, to = from, origin) => { undo.push(origin); text = text.slice(0, from) + s + text.slice(to); },
  };
  // The registry's part of it, as makeDefRegistry gives it for presets: definitions found in the
  // buffer with the plugin they belong to, a new one appended, and the library's bodies.
  const defsInBuffer = (src) => [...src.matchAll(/_preset\(("[^"]*"), ("[^"]*"), "[^"]*"\)/g)].map((m) => {
    const open = m.index + '_preset'.length;
    return { id: JSON.parse(m[1]), scope: JSON.parse(m[2]), open, close: m.index + m[0].length - 1 };
  });
  const presetDefs = {
    defsInBuffer,
    findDef: (src, id, sc) => defsInBuffer(src).find((d) => d.id === id && d.scope === sc) ?? null,
    defsEdit: (src, ids, body) => [src.length, src.length, `\n_preset(${JSON.stringify(ids[0])}, ${body(ids[0])})`],
    librarySource: async (id) => (library[id] ? { scope: 'Kit', body: library[id] } : null),
    inLibrary: (id) => Object.hasOwn(library, id),
  };
  const fns = ['kitCallFor', 'kitPresetState', 'kitPresetOf', 'kitPresetNow', 'writeKitSounds', 'restoreKitDefaults', 'loadKitPreset',
    'saveKitPreset', 'applyBufferEdits', 'presetDefParts', 'splitFirstArg', 'idLiteralValue', 'kitBuiltIn', 'kitPresetRows', 'presetStepId',
    'duplicateKitBuiltIn', 'freshDefId'];
  const lib = new Function('inlineWidgetsMod', 'labelsMod', 'deckTrackParts', 'blockForTrack', 'presetDefs', 'refoldAll', 'evalEditor', 'logLine', 'preferredDefId', `
    const KIT_PRESET_SCOPE = 'Kit';
    const kitPresetLoaded = new Map();
    ${fns.map(grab).join('\n\n')}
    return { ${fns.join(', ')} };
  `)(
    { calls: { ...calls, formatNumber } },
    labelsMod,
    (trackId) => ({ ed, label: trackId }),
    (src, label) => labelsMod.splitLabeledBlocks(src).filter((b) => b.label === label).pop() ?? null,
    presetDefs,
    () => {},
    () => evals.push(text),
    (line) => said.push(line),
    (label, base) => (/^[A-Za-z_][\w]*$/.test(label ?? '') ? label : base),
  );
  return { lib, text: () => text, set: (t) => { text = t; }, evals, said, undo };
}

const KIT_SET = 'drums: kit({\n  boom_1a: ["x . . .", { pitch: 3, decay: 0.2 }],\n  rim_fb3e: [". . x .", { click: knob(0.5).record({ cycles: 2, take: "t" }) }],\n}, { pitch: -2, width: 300, spread: 0.4, drift: "<0 0.5>", mutate: 0.1 })';

test('restore defaults writes every row plain and takes the kit-wide sound options out: one edit, heard', () => {
  const r = presetRig(KIT_SET);
  assert.ok(r.lib.restoreKitDefaults('drums'));
  assert.equal(r.text(), 'drums: kit({\n  boom_1a: "x . . .",\n  rim_fb3e: ". . x .",\n}, { width: 300, mutate: 0.1 })');
  assert.deepEqual(r.undo, ['kitsounds'], 'one undo step, never merged with a knob\'s');
  assert.equal(r.evals.length, 1);
});

test('a kit preset is saved as a Kit _preset definition holding the sounds, and loaded back over the cells', () => {
  const r = presetRig(KIT_SET);
  assert.equal(r.lib.kitPresetNow('drums'), null);
  assert.ok(r.lib.saveKitPreset('drums', 'dusty'));
  assert.match(r.text(), /\n_preset\("dusty", "Kit", "[A-Za-z0-9+/=]+"\)$/);
  assert.equal(r.evals.length, 0, 'saving changes no sound');
  assert.equal(r.lib.kitPresetNow('drums'), 'dusty');
  const def = r.text().slice(r.text().lastIndexOf('\n_preset'));
  const kit = r.lib.kitPresetOf(JSON.parse(def.match(/"([A-Za-z0-9+/=]+)"\)$/)[0].slice(0, -1)));
  assert.deepEqual(kit, {
    sounds: [
      { name: 'boom_1a', settings: { pitch: 3, decay: 0.2 } },
      { name: 'rim_fb3e', settings: { click: 'knob(0.5).record({ cycles: 2, take: "t" })' } },
    ],
    options: { pitch: -2, spread: 0.4, drift: '"<0 0.5>"' },
  });

  // Other sounds and a new groove, then the preset: the sounds come back, the new cells stay.
  r.set(`drums: kit({\n  clap_9: "x x x x",\n  tick_2: ". x . x",\n  hiss: "x",\n}, { decay: 3, width: 300 })${def}`);
  assert.equal(r.lib.kitPresetNow('drums'), null);
  r.undo.length = 0;
  return r.lib.loadKitPreset('drums', 'dusty').then((ok) => {
    assert.ok(ok);
    assert.equal(r.text(), `drums: kit({\n  boom_1a: ["x x x x", { pitch: 3, decay: 0.2 }],\n  rim_fb3e: [". x . x", { click: knob(0.5).record({ cycles: 2, take: "t" }) }],\n  hiss: "x",\n}, { width: 300, pitch: -2, spread: 0.4, drift: "<0 0.5>" })${def}`);
    assert.deepEqual(r.undo, ['kitsounds']);
    assert.equal(r.lib.kitPresetNow('drums'), 'dusty');
  });
});

test('a library kit preset loads from its source, and is shown as the one on while the kit still sounds so', async () => {
  const src = presetRig('drums: kit({ boom: "x", rim: ". x" }, { decay: 0.5 })');
  src.lib.saveKitPreset('drums', 'lib1');
  const body = src.text().match(/_preset\("lib1", ("Kit", "[^"]*")\)/)[1];
  const r = presetRig('drums: kit({ thud: "x . x", snap: ". x" })', { library: { lib1: body } });
  assert.ok(await r.lib.loadKitPreset('drums', 'lib1'));
  assert.equal(r.text(), 'drums: kit({ boom: "x . x", rim: ". x" }, { decay: 0.5 })');
  assert.equal(r.lib.kitPresetNow('drums'), 'lib1');
  assert.equal(await r.lib.loadKitPreset('drums', 'missing'), false);
});

// The built-in kits: pattern-core's KIT_PRESETS, listed after the kept presets and loaded by the same rule.
const EIGHT = `drums: kit(${calls.kitRowsText(['boom', 'rim', 'tick', 'tom', 'conga', 'bongo', 'block', 'ping'], ['x . . .', '. . x .', '. x . x', 'x', '', '. x', 'x . x', '. . . x'])})`;
const BUILT_IN = Object.keys(calls.KIT_PRESETS);

test('the built-in kits are listed after the kept presets, marked built in, unless a kept one has the name', () => {
  assert.ok(BUILT_IN.length >= 16 && BUILT_IN.length <= 24, `${BUILT_IN.length} built-in kits`);
  const r = presetRig(EIGHT);
  const kept = [{ id: 'mine', scope: 'Kit', note: '', own: true }, { id: BUILT_IN[1], scope: 'Kit', note: 'library', own: false }];
  const rows = r.lib.kitPresetRows(kept, 'Kit');
  assert.deepEqual(rows.slice(0, 2), kept);
  assert.deepEqual(rows.slice(2).map((x) => x.id), BUILT_IN.filter((id) => id !== BUILT_IN[1]));
  for (const row of rows.slice(2)) assert.deepEqual({ ...row, id: null }, { id: null, scope: 'Kit', note: 'built-in', own: false });
});

test('a built-in kit loads over the cells: each row its sound and settings, the kit-wide options written', async () => {
  // The kit's own pitch is taken out where the preset has none; the options it has are written.
  const r = presetRig(`${EIGHT.slice(0, -1)}, { pitch: 3, width: 300 })`);
  const id = BUILT_IN.find((k) => Object.keys(calls.KIT_PRESETS[k].options).length && !('pitch' in calls.KIT_PRESETS[k].options));
  const kit = calls.KIT_PRESETS[id];
  assert.ok(await r.lib.loadKitPreset('drums', id));
  const cells = ['x . . .', '. . x .', '. x . x', 'x', '', '. x', 'x . x', '. . . x'];
  const rows = kit.sounds.map((s, i) => `  ${s.name}: ["${cells[i]}", { ${Object.entries(s.settings).map(([k, v]) => `${k}: ${v}`).join(', ')} }]`);
  const opts = ['width: 300', ...calls.KIT_SOUND_OPTIONS.filter((k) => k in kit.options).map((k) => `${k}: ${kit.options[k]}`)];
  assert.equal(r.text(), `drums: kit({\n${rows.join(',\n')}\n}, { ${opts.join(', ')} })`);
  assert.deepEqual(r.undo, ['kitsounds'], 'one undo step');
  assert.equal(r.evals.length, 1, 'and heard');
  assert.equal(r.lib.kitPresetNow('drums'), id);
  // Shown as the one on from the code alone, as after a reload.
  const again = presetRig(r.text());
  assert.equal(again.lib.kitPresetNow('drums'), id);
});

test('› steps through the built-in kits in order and round; ‹ goes back; "(none)" restores the defaults', async () => {
  const r = presetRig(EIGHT);
  const list = () => [{ id: '(none)', none: true }, ...r.lib.kitPresetRows([], 'Kit')];
  assert.equal(r.lib.kitPresetNow('drums'), null);
  const seen = [];
  for (let i = 0; i <= BUILT_IN.length; i++) {
    const to = r.lib.presetStepId(list(), r.lib.kitPresetNow('drums'), 1);
    assert.ok(await r.lib.loadKitPreset('drums', to));
    seen.push(r.lib.kitPresetNow('drums'));
  }
  assert.deepEqual(seen, [...BUILT_IN, BUILT_IN[0]], 'from none to the first, through every one, and round');
  assert.equal(r.lib.presetStepId(list(), r.lib.kitPresetNow('drums'), -1), BUILT_IN.at(-1));
  assert.equal(r.lib.presetStepId(list(), null, -1), BUILT_IN.at(-1));
  assert.ok(r.lib.restoreKitDefaults('drums'));
  assert.equal(r.text(), `drums: kit({\n${calls.KIT_PRESETS[BUILT_IN[0]].sounds.map((s, i) => `  ${s.name}: "${['x . . .', '. . x .', '. x . x', 'x', '', '. x', 'x . x', '. . . x'][i]}"`).join(',\n')}\n})`);
  assert.equal(r.lib.kitPresetNow('drums'), null);
});

test('a kept preset of a built-in kit\'s name wins over it, and a built-in duplicates into the buffer', async () => {
  const id = BUILT_IN[0];
  const src = presetRig('drums: kit({ boom: "x", rim: ". x" }, { decay: 0.5 })');
  src.lib.saveKitPreset('drums', id);
  const body = src.text().match(/_preset\("[a-z]+", ("Kit", "[^"]*")\)/)[1];
  const r = presetRig('drums: kit({ thud: "x . x", snap: ". x" })', { library: { [id]: body } });
  assert.ok(await r.lib.loadKitPreset('drums', id));
  assert.equal(r.text(), 'drums: kit({ boom: "x . x", rim: ". x" }, { decay: 0.5 })', 'the library\'s, not the built-in');

  const d = presetRig(EIGHT);
  assert.ok(d.lib.duplicateKitBuiltIn('drums', id));
  assert.match(d.text(), new RegExp(`\\n_preset\\("${id}2", "Kit", "[A-Za-z0-9+/=]+"\\)$`));
  assert.ok(await d.lib.loadKitPreset('drums', `${id}2`));
  assert.equal(d.lib.kitPresetNow('drums'), `${id}2`, 'the buffer\'s copy is the one shown');
});

test('the kit-wide Decay knob reaches 0.01 at the bottom, 4 at the top, and 1x in the middle', () => {
  const at = SRC.indexOf('const KIT_WINDOW_OPTIONS');
  const end = SRC.indexOf('\n};\n', SRC.indexOf('const kitKnobValue', at)) + 4;
  const { opts, pos, value } = new Function(`${SRC.slice(at, end)}\nreturn { opts: KIT_WINDOW_OPTIONS, pos: kitKnobPos, value: kitKnobValue };`)();
  const decay = opts.find((f) => f.id === 'decay');
  assert.equal(value(decay, 0), 0.01);
  assert.ok(Math.abs(value(decay, 1) - 4) < 1e-9);
  assert.ok(Math.abs(value(decay, 0.5) - 1) < 1e-9);
  assert.ok(Math.abs(value(decay, 0.75) - 2) < 1e-9, 'the top half turns as it did');
  for (const v of [0.01, 0.05, 0.25, 1, 3]) assert.ok(Math.abs(value(decay, pos(decay, v)) - v) < 1e-9);
});

test('the kit option a decay below 0.1 writes keeps three places', () => {
  const r = rig(KIT);
  r.lib.writeKitOption('drums', 'decay', 0.0234, { final: true });
  assert.match(r.text(), /\{ decay: 0\.023 \}\)$/);
});
