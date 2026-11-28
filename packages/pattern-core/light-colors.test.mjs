// The colors a controller's pads are lit in (see src/light-colors.mjs), the grid's RGB LED message
// (src/controller-modes.mjs), and the lights in a track's color (src/widget-lights.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const { hexToRgb127, shades, dim, nearestVelocity, PALETTE, profileOf, lightingOf } = core;

test('a track color as RGB 0..127, dimmed for the ground of a row', () => {
  assert.deepEqual(hexToRgb127('#ff8000'), [127, 64, 0]);
  assert.deepEqual(hexToRgb127('#fff'), [127, 127, 127]);
  assert.equal(hexToRgb127('salmon'), null);
  assert.deepEqual(dim([127, 64, 0]), [19, 10, 0]);
});

test('a matrix\'s rows take shades of one color that tell apart, next to each other most of all', () => {
  const rows = shades(hexToRgb127('#3a86ff'), 4);
  assert.equal(rows.length, 4);
  const light = (c) => c[0] + c[1] + c[2];
  for (let i = 1; i < rows.length; i++) assert.ok(light(rows[i]) - light(rows[i - 1]) > 20, `row ${i} lighter than row ${i - 1}`);
  // the same hue throughout: blue stays the strongest channel
  for (const c of rows) assert.equal(c.indexOf(Math.max(...c)), 2);
  assert.deepEqual(shades([10, 20, 30], 1), [[10, 20, 30]]);
});

test('a controller without RGB is lit by the nearest palette entry', () => {
  assert.equal(nearestVelocity([127, 0, 0]), 5);
  assert.equal(nearestVelocity([0, 120, 4]), 21);
  assert.equal(nearestVelocity([127, 127, 127]), 3);
  assert.equal(nearestVelocity([0, 0, 0]), 0);
  assert.equal(nearestVelocity(PALETTE[53]), 53);
  assert.equal(nearestVelocity(dim(hexToRgb127('#ff0000'))), 7, 'a dim red is a dark red, not off');
});

test('the grid takes exact colors in its LED message, a whole redraw in one, split past 106 pads', () => {
  const p = profileOf('LPProMK3 MIDI');
  assert.equal(lightingOf('LPProMK3 MIDI'), 'rgb');
  assert.equal(lightingOf('Some Keyboard'), 'plain');
  const [one] = p.rgbMessages([[11, 127, 0, 0], [12, 0, 20, 127]]);
  assert.deepEqual(one, [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0e, 0x03, 0x03, 11, 127, 0, 0, 0x03, 12, 0, 20, 127, 0xf7]);
  const many = p.rgbMessages(Array.from({ length: 107 }, (_, i) => [i, 1, 2, 3]));
  assert.equal(many.length, 2);
  assert.equal((many[0].length - 8) / 5, 106);
  assert.equal((many[1].length - 8) / 5, 1);
});

function evalLines(code) {
  const out = core.injectLocations(code, 0);
  const names = Object.keys(core);
  core.beginWidgets('a');
  for (const l of out.split('\n').filter((x) => x.trim())) new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...names.map((n) => core[n]));
  return core.takeWidgets();
}

test('on an RGB grid: the track color on, the same dim off, white for the playhead, in one message', () => {
  const widgets = evalLines('steps("x . x .", { midi: { note: 11 } })\nmatrix({ bd: "x .", sd: ". x" }, { midi: { note: 21 } })');
  const [row, grid] = widgets.inputs;
  const sysex = [];
  const notes = [];
  const l = core.createWidgetLights((d, list) => notes.push(...list), { setTimer: null, sendSysex: (d, bytes) => sysex.push([d, bytes]), pos: () => 0 });
  core.bindWidget('a', row.at, { ...row.opts.hardware, device: 'LPProMK3 MIDI' });
  core.bindWidget('a', grid.at, { ...grid.opts.hardware, device: 'LPProMK3 MIDI' });
  core.setWidgetColors('a', { [row.at]: '#ff0000', [grid.at]: '#0000ff' });
  l.tick();
  assert.equal(notes.length, 0, 'no note-ons to an RGB grid');
  assert.equal(sysex.length, 1, 'the whole redraw in one message');
  const specs = new Map();
  const b = sysex[0][1];
  for (let i = 7; i < b.length - 1; i += 5) specs.set(b[i + 1], [b[i + 2], b[i + 3], b[i + 4]]);
  assert.deepEqual(specs.get(11), [127, 0, 0], 'on: full');
  assert.deepEqual(specs.get(12), dim([127, 0, 0]), 'off: dim');
  // the matrix's two rows, two shades of blue
  assert.notDeepEqual(specs.get(21), specs.get(24));
  assert.equal(specs.get(21)[2] > specs.get(21)[0], true);
  // a track color changes: the lights follow
  sysex.length = 0;
  core.setWidgetColors('a', { [row.at]: '#00ff00', [grid.at]: '#0000ff' });
  l.tick();
  const again = new Map();
  for (const [, bytes] of sysex) for (let i = 7; i < bytes.length - 1; i += 5) again.set(bytes[i + 1], [bytes[i + 2], bytes[i + 3], bytes[i + 4]]);
  assert.deepEqual(again.get(11), [0, 127, 0]);
  // no track: neutral
  core.setWidgetColors('a', {});
  sysex.length = 0;
  l.tick();
  const neutral = new Map();
  for (const [, bytes] of sysex) for (let i = 7; i < bytes.length - 1; i += 5) neutral.set(bytes[i + 1], [bytes[i + 2], bytes[i + 3], bytes[i + 4]]);
  assert.deepEqual(neutral.get(11), [127, 127, 127]);
  assert.deepEqual(neutral.get(12), [0, 0, 0]);
  evalLines('');
  l.tick();
  l.stop();
});
