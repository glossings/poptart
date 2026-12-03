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
  const at = SRC.search(new RegExp(`^function ${name}\\(`, 'm'));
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
