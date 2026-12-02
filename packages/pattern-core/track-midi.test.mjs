// The code view mixer's track controls bound to a controller (see src/widget-midi.mjs's
// setTrackBindings): a press goes to the editor, which rewrites the label; the pad lights while the
// label says muted or soloed.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { hardwareBinding } from './src/widget-hardware.mjs';

const { setTrackBindings, setTrackColors, setTrackFlags, desiredLights, onWidgetMidi, feedMidiNote, feedMidiCC, programmerModeWanted, ON_COLOR } = core;

test('a pad bound to a track\'s mute: one press reaches the editor, and it lights while muted', () => {
  setTrackBindings([
    { deck: 'a', label: 'kick', ctl: 'mute', bind: hardwareBinding('toggle', { note: 40 }), device: 'pad' },
    { deck: 'a', label: 'kick', ctl: 'fader', bind: hardwareBinding('slider', { cc: 7 }), device: 'pad' },
  ]);
  setTrackColors('a', { kick: '#ff0000' });
  const got = [];
  const off = onWidgetMidi((m) => { if (m.type === 'trackPress' || m.type === 'trackFader') got.push(m); });
  try {
    assert.equal(programmerModeWanted(), true, 'a pad bound to notes wants a grid controller in its programmer mode');
    feedMidiNote('pad', 1, 40, 1);
    feedMidiNote('pad', 1, 40, 1); // the same pad again while held is not a second press
    feedMidiNote('pad', 1, 40, 0);
    feedMidiCC('pad', 1, 7, 0.5);
    assert.deepEqual(got.map((m) => [m.type, m.label, m.ctl ?? Math.round(m.value * 100) / 100]), [['trackPress', 'kick', 'mute'], ['trackFader', 'kick', 0.5]]);
    assert.equal(desiredLights({ nowMs: 0 }).get('pad|1|40').vel, 0, 'unmuted: dark');
    setTrackFlags('a', { kick: { muted: true, soloed: false } });
    assert.equal(desiredLights({ nowMs: 0 }).get('pad|1|40').vel, ON_COLOR, 'its label says muted: lit');
  } finally {
    off();
    setTrackBindings([]);
    setTrackFlags('a', {});
  }
});
