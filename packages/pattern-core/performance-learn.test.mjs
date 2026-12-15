// Performance mode's reach over knobs (src/performance-learn.mjs, src/knob-lights.mjs): which bindings
// are followed, which track is open, what is written for a learned control, and what the rings are told.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { hardwareBinding, midiObjectText, withBinding, MIDI_OPTION, inOpenTrack, driveHardware } from './src/widget-hardware.mjs';
import { latestCC } from './src/midi.mjs';

const {
  setFocus, setFocusTracks, setPerformance, performanceOn,
  setDeviceTrack, openTrack, performanceTrackIs, bindingLive, bindWidget, onWidgetMidi, feedMidiCC,
  setKnobRings, knobRings, createKnobLights, ringMessages, performanceState, watchPerformance, profileOf,
  createControllerModes,
} = core;

const TWISTER = 'Midi Fighter Twister';

function reset() {
  setPerformance(false);
  setFocus(null);
  setFocusTracks('a', []);
  setFocusTracks('b', []);
  setDeviceTrack('a', null);
  setKnobRings('a', []);
  setKnobRings('b', []);
}

test('performance: true in a midi object is a performance binding', () => {
  const plain = hardwareBinding('knob', { cc: 3 });
  assert.equal(plain.performance, undefined);
  const b = hardwareBinding('knob', { cc: 3, performance: true });
  assert.equal(b.performance, true);
  assert.deepEqual(b.cc, [3]);
  const warned = [];
  hardwareBinding('toggle', { note: 36, performance: true }, { warn: (t) => warned.push(t) });
  assert.deepEqual(warned, []);
});

test('what learn writes for a widget knob: the performance flag inside its midi object', () => {
  const written = withBinding('{ min: 0, max: 1 }', { [MIDI_OPTION]: midiObjectText({ cc: 3, performance: true }) }, [MIDI_OPTION]);
  assert.equal(written, '{ min: 0, max: 1, midi: { cc: 3, performance: true } }');
  // a learn out of performance mode writes the plain binding over it
  assert.equal(withBinding(written, { [MIDI_OPTION]: midiObjectText({ cc: 3 }) }, [MIDI_OPTION]), '{ min: 0, max: 1, midi: { cc: 3 } }');
});

test('what learn writes for a synth parameter: a knob with the binding inside its .param()', () => {
  const opts = withBinding('{}', { [MIDI_OPTION]: midiObjectText({ cc: 7, channel: 2, performance: true }) }, [MIDI_OPTION]);
  assert.equal(`.param("Cutoff", knob(0.4, ${opts}))`, '.param("Cutoff", knob(0.4, { midi: { cc: 7, channel: 2, performance: true } }))');
});

test('the open track is the one in focus, or the open device window of a track with no control to focus', () => {
  reset();
  assert.equal(openTrack(), null);
  setDeviceTrack('a', 'pad');
  assert.deepEqual(openTrack(), { deck: 'a', label: 'pad' });
  setFocus({ deck: 'a', at: 5, kind: 'steps', label: 'kick' });
  setFocusTracks('a', [{ label: 'kick', at: 5, kind: 'steps' }]);
  // the device window is a track focus does not follow: it is the open one
  assert.deepEqual(openTrack(), { deck: 'a', label: 'pad' });
  // a device window of the track in focus is that track
  setDeviceTrack('a', 'kick');
  assert.deepEqual(openTrack(), { deck: 'a', label: 'kick' });
  // a device window of another track that has a control focus follows: the focus wins
  setFocusTracks('a', [{ label: 'kick', at: 5, kind: 'steps' }, { label: 'pad', at: 9, kind: 'seq' }]);
  setDeviceTrack('a', 'pad');
  assert.deepEqual(openTrack(), { deck: 'a', label: 'kick' });
  reset();
});

test('a performance binding is live only in performance mode, in the open track', () => {
  reset();
  setFocus({ deck: 'a', at: 5, kind: 'steps', label: 'kick' });
  const perf = hardwareBinding('knob', { cc: 3, performance: true });
  const plain = hardwareBinding('knob', { cc: 3 });
  assert.equal(bindingLive(perf, 'a', 'kick'), false); // mode off
  assert.equal(bindingLive(plain, 'a', 'kick'), true);
  setPerformance(true);
  assert.equal(performanceOn(), true);
  assert.equal(bindingLive(perf, 'a', 'kick'), true);
  assert.equal(bindingLive(perf, 'a', 'bass'), false); // another track
  assert.equal(bindingLive(perf, 'b', 'kick'), false); // another deck
  assert.equal(performanceTrackIs('a', 'kick'), true);
  assert.equal(bindingLive(plain, 'a', 'bass'), true);
  reset();
});

test('the host passes a knob on only when a binding wants it: a performance one only in performance mode', () => {
  reset();
  const got = [];
  const off = onWidgetMidi((m) => got.push(m));
  bindWidget('a', 1, hardwareBinding('knob', { cc: 3, performance: true }));
  feedMidiCC('dev', 1, 3, 64);
  assert.equal(got.length, 0);
  setPerformance(true);
  feedMidiCC('dev', 1, 3, 64);
  assert.equal(got.length, 1);
  bindWidget('a', 1, null);
  off();
  reset();
});

test('the state editors follow: mode on, and the open track', () => {
  reset();
  setFocus({ deck: 'b', at: 2, kind: 'seq', label: 'lead' });
  setPerformance(true);
  assert.deepEqual(performanceState(), { on: true, deck: 'b', label: 'lead' });
  const seen = [];
  let tick;
  const stop = watchPerformance((s) => seen.push(s), 100, { setTimer: (fn) => { tick = fn; return null; }, clearTimer: () => {} });
  tick();
  tick();
  assert.equal(seen.length, 1);
  setPerformance(false);
  tick();
  assert.deepEqual(seen[1], { on: false, deck: 'b', label: 'lead' });
  stop();
  reset();
});

test('the Twister is a knob profile: 16 knobs, no mode to switch', async () => {
  const p = profileOf(TWISTER);
  assert.equal(p.id, 'MFTwister');
  assert.equal(p.knobs.count, 16);
  assert.equal(p.knobs.first, 0);
  assert.equal(p.knobs.channel, 1);
  assert.equal(p.grid, undefined);
  assert.equal(profileOf('LPProMK3 MIDI'), profileOf('LPProMK3 MIDI')); // the Launchpad entries are still found
  assert.equal(profileOf('LPProMK3 MIDI').id, 'LPProMK3');
  const sent = [];
  const modes = createControllerModes({ outputs: () => [TWISTER], send: (n, b) => sent.push([n, b]) });
  await modes.sync(true);
  assert.deepEqual(sent, []);
  assert.deepEqual(modes.switched, []);
});

test('ring talk-back: the same CC on the knob\'s channel, the position as 0..127, only what changed', () => {
  const sent = new Map();
  const rings = [
    { device: TWISTER, channel: null, cc: 3, position: 0.5 },
    { device: TWISTER, channel: 2, cc: 4, position: 1 },
    { device: 'Some Keyboard', channel: null, cc: 5, position: 1 },
  ];
  const out = ringMessages(rings, sent);
  assert.deepEqual([...out], [[TWISTER, [['cc', 0, 3, 64], ['cc', 1, 4, 127]]]]); // channel 1 is 0; nothing to a controller with no knobs
  assert.equal(ringMessages(rings, sent).size, 0);
  rings[0].position = 0;
  assert.deepEqual([...ringMessages(rings, sent)], [[TWISTER, [['cc', 0, 3, 0]]]]);
});

test('the rings go to every knob controller among the outputs, found by port name - no knob moved first', async () => {
  reset();
  assert.deepEqual(knobRings([]), []);
  setKnobRings('a', [{ channel: null, cc: 3, position: 0.25 }, { cc: 'x', position: 1 }]);
  setKnobRings('b', [{ channel: 1, cc: 4, position: 2 }]);
  assert.deepEqual(knobRings([TWISTER]), [
    { device: TWISTER, channel: null, cc: 3, position: 0.25 },
    { device: TWISTER, channel: 1, cc: 4, position: 1 },
  ]);
  let ports = ['IAC Driver Bus 1', 'LPProMK3 MIDI'];
  const log = [];
  const lights = createKnobLights((d, l) => log.push([d, l]), { outputs: () => ports, setTimer: null });
  await lights.refresh();
  assert.deepEqual(log, []); // no Twister connected: nothing to any other port
  // plugged in later: found at the next look, lit at once
  ports = [...ports, TWISTER];
  await lights.refresh();
  assert.deepEqual(log, [[TWISTER, [['cc', 0, 3, 32], ['cc', 0, 4, 127]]]]);
  lights.tick();
  assert.equal(log.length, 1);
  // a ring not wanted any more is left where it was; wanted again, it is sent again
  setKnobRings('b', []);
  lights.tick();
  setKnobRings('b', [{ channel: 1, cc: 4, position: 1 }]);
  lights.tick();
  assert.equal(log.length, 2);
  // unplugged and plugged in again: the whole state is sent again
  ports = ['LPProMK3 MIDI'];
  await lights.refresh();
  ports = [TWISTER];
  await lights.refresh();
  assert.equal(log.length, 3);
  reset();
});

test('performance mode turning on looks for the controllers at once, without waiting for the next look', async () => {
  reset();
  setKnobRings('a', [{ channel: null, cc: 3, position: 1 }]);
  let at = 0;
  let asks = 0;
  const log = [];
  const lights = createKnobLights((d, l) => log.push([d, l]), { outputs: () => { asks++; return [TWISTER]; }, setTimer: null, now: () => at });
  lights.tick(); // the first look
  await lights.refresh();
  const first = asks;
  at = 10; // well inside the look interval
  lights.tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(asks, first);
  setPerformance(true);
  lights.tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(asks, first + 1);
  reset();
});

test('learn scope: only the controls of the open track, and only in performance mode', () => {
  const state = { on: true, deck: 'a', label: 'kick' };
  assert.equal(inOpenTrack(state, 'a', 'kick'), true);
  assert.equal(inOpenTrack(state, 'a', 'bass'), false);
  assert.equal(inOpenTrack(state, 'b', 'kick'), false);
  assert.equal(inOpenTrack(state, 'a', null), false);
  assert.equal(inOpenTrack({ ...state, on: false }, 'a', 'kick'), false);
  assert.equal(inOpenTrack(null, 'a', 'kick'), false);
});

test('performance mode claims the knob controller: cc() and ordinary bindings stop hearing it, the open track\'s page takes it', () => {
  reset();
  const got = [];
  const off = onWidgetMidi((m) => got.push(m));
  bindWidget('a', 1, hardwareBinding('knob', { cc: 3 })); // a binding made for the whole song
  feedMidiCC(TWISTER, 1, 3, 0.25);
  assert.equal(latestCC(TWISTER, 3, 1), 0.25);
  assert.equal(got.length, 1);
  assert.ok(!got[0].performance);
  got.length = 0;
  setPerformance(true);
  // No performance binding on the knob yet: still claimed - no cc(), no song-wide binding.
  feedMidiCC(TWISTER, 1, 3, 0.75);
  assert.equal(latestCC(TWISTER, 3, 1), 0.25);
  assert.equal(got.length, 0);
  // A performance binding on it: it alone hears it, marked so the editor moves only those.
  bindWidget('a', 2, hardwareBinding('knob', { cc: 3, performance: true }));
  feedMidiCC(TWISTER, 1, 3, 0.5);
  assert.equal(got.length, 1);
  assert.equal(got[0].performance, true);
  assert.equal(latestCC(TWISTER, 3, 1), 0.25);
  // A press on the knob controller (its channel 2) is still the song's: cc(n, 2) hears it, and the
  // performance binding on that knob does not jump with it.
  got.length = 0;
  feedMidiCC(TWISTER, 2, 3, 1);
  assert.equal(latestCC(TWISTER, 3, 2), 1);
  assert.ok(got.every((m) => !m.performance));
  // Another controller's knob that no performance binding takes is still the song's.
  feedMidiCC('Faderfox', 1, 4, 0.9);
  assert.equal(latestCC('Faderfox', 4, 1), 0.9);
  // Performance mode off: the song's again.
  setPerformance(false);
  feedMidiCC(TWISTER, 1, 3, 0.1);
  assert.equal(latestCC(TWISTER, 3, 1), 0.1);
  bindWidget('a', 1, null);
  bindWidget('a', 2, null);
  off();
  reset();
});

test('the editor\'s driver moves only performance bindings with a claimed knob', () => {
  const moved = [];
  const controls = [
    { key: 'song', kind: 'knob', bind: hardwareBinding('knob', { cc: 3 }) },
    { key: 'perf', kind: 'knob', bind: hardwareBinding('knob', { cc: 3, performance: true }) },
  ];
  const d = driveHardware({
    controls: () => controls,
    position: () => 0,
    move: (k, axis, p) => moved.push(k),
    flip() {}, press() {}, release() {}, light() {},
  });
  d.midi({ type: 'cc', device: TWISTER, channel: 1, num: 3, value: 0.5, performance: true });
  assert.deepEqual([...new Set(moved)], ['perf']);
  // A press (channel 2) does not move the performance binding on its knob.
  moved.length = 0;
  d.midi({ type: 'cc', device: TWISTER, channel: 2, num: 3, value: 1, offKnobChannel: true });
  assert.ok(!moved.includes('perf'));
  d.destroy();
});
