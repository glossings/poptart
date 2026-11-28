// Grid controllers switched into their programmer mode while controls are bound to their notes
// (see src/controller-modes.mjs), and when that is wanted (src/widget-midi.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const { profileOf, createControllerModes, programmerModeWanted, setWidgetLearn, injectLocations, beginWidgets, takeWidgets } = core;

const ON = [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0e, 0x0e, 0x01, 0xf7];
const OFF = [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0e, 0x0e, 0x00, 0xf7];

function evalLines(code) {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets('a');
  for (const l of out.split('\n').filter((x) => x.trim())) new Function(...names, `return ${l}`)(...names.map((n) => core[n]));
  return takeWidgets();
}

test('a profile is matched by its output port: its MIDI interface, not the others', () => {
  assert.equal(profileOf('LPProMK3 MIDI')?.id, 'LPProMK3');
  assert.equal(profileOf('Launchpad Pro MK3 LPProMK3 MIDI')?.id, 'LPProMK3', 'a device name before the port');
  assert.equal(profileOf('LPProMK3 DAW'), null);
  assert.equal(profileOf('LPProMK3 DIN'), null);
  assert.equal(profileOf('MIDIIN2 (LPProMK3 MIDI)'), null, 'a second interface, numbered');
  assert.equal(profileOf('Some Keyboard'), null);
  assert.deepEqual([...profileOf('LPProMK3 MIDI').on], ON);
  assert.deepEqual([...profileOf('LPProMK3 MIDI').off], OFF);
});

function rig(names) {
  const sent = [];
  const said = [];
  let outs = names;
  let refuse = false;
  const modes = createControllerModes({
    outputs: async () => outs,
    send: async (name, bytes) => { if (refuse) throw new Error('refused'); sent.push([name, [...bytes]]); },
    say: (text, level) => said.push([level, text]),
  });
  return { modes, sent, said, plug: (n) => { outs = n; }, refuse: (v) => { refuse = v; } };
}

test('switched in while wanted, again on each sync (plugged in since), and back out once not', async () => {
  const r = rig(['LPProMK3 MIDI', 'LPProMK3 DAW', 'Some Keyboard']);
  await r.modes.sync(true);
  assert.deepEqual(r.sent, [['LPProMK3 MIDI', ON]]);
  assert.equal(r.said.filter(([l]) => l === 'ok').length, 1);
  await r.modes.sync(true);
  assert.deepEqual(r.sent.length, 2, 'sent again: a controller unplugged and back is in its default mode');
  assert.equal(r.said.length, 1, 'said once');
  await r.modes.sync(false);
  assert.deepEqual(r.sent.at(-1), ['LPProMK3 MIDI', OFF]);
  r.sent.length = 0;
  await r.modes.sync(false);
  assert.deepEqual(r.sent, [], 'nothing in it: nothing to switch back');
  // plugged in later
  r.plug(['LPProMK3 MIDI', 'Other LPProMK3 MIDI']);
  await r.modes.sync(true);
  assert.deepEqual(r.sent.map((x) => x[0]), ['LPProMK3 MIDI', 'Other LPProMK3 MIDI']);
  // the app going away
  r.sent.length = 0;
  r.modes.release();
  assert.deepEqual(r.sent.map((x) => x[1]), [OFF, OFF]);
});

test('a host that will not send it says so once, and carries on', async () => {
  const r = rig(['LPProMK3 MIDI']);
  r.refuse(true);
  await r.modes.sync(true);
  await r.modes.sync(true);
  assert.equal(r.said.length, 1);
  assert.equal(r.said[0][0], 'warn');
  assert.deepEqual(r.modes.switched, []);
});

test('wanted while learn is on, or while a control is bound to notes', () => {
  evalLines('');
  setWidgetLearn(false);
  assert.equal(programmerModeWanted(), false);
  setWidgetLearn(true);
  assert.equal(programmerModeWanted(), true);
  setWidgetLearn(false);
  evalLines('knob(0.5, { midi: { cc: 74 } })');
  assert.equal(programmerModeWanted(), false, 'a cc is not a pad');
  evalLines('steps("x . x .", { midi: { note: 11 } })');
  assert.equal(programmerModeWanted(), true);
  evalLines('');
  assert.equal(programmerModeWanted(), false);
});
