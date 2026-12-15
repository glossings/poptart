// Live MIDI input state, fed by the host process (web-app receives /poptart/midiIn OSC events
// from sclang and calls feedMidiCC) and read by midicc() signals (see signal.mjs). Kept apart
// from signal.mjs so both stay dependency-free: the browser imports the same signal code and
// simply has an empty store here - midicc signals sample as rests there, which is fine, since
// the browser only ever samples signals for display math, never for audio.
//
// Device names: a midicc("Twister") pattern is matched against the real device names the
// engine reports (CoreMIDI's "<device> <port>" strings) by case-insensitive substring, so code
// can use whatever readable fragment is unambiguous. sc/poptart.scd applies the same matching
// rule (midiSourceFor) for the native CC/note paths, so both tiers agree on which controller
// a name means.

import { notifySourceFed } from './sources.mjs';

// actual device name -> Map("cc|channel" -> latest 0..1 value). The "cc|*" key aggregates all
// channels (last event on any channel wins) - what a channel-less cc(12) reads.
const deviceStates = new Map();

// Device-name patterns any midicc()/midikeys() call has asked for this session. The host
// checks this after each eval to know whether to enable MIDI input engine-side at all (the
// engine boots with MIDI off - most sessions never touch it). Monotonic on purpose: once MIDI
// is on, deleting the code from the buffer costs nothing.
const requestedDevices = new Set();
// The same, by the call that asked: "call|pattern". What the browser host names in the console
// once it has MIDI access (which input each midicc() name found) - the desktop engine says it
// when it binds.
const requestedCalls = new Map();

export function registerMidiDevice(devicePattern, call = null) {
  requestedDevices.add(String(devicePattern));
  if (call) requestedCalls.set(`${call}|${devicePattern}`, { call, device: String(devicePattern) });
}

/** Every { call, device } a midicc()/midikeys() call has asked for this session. */
export function midiDeviceCalls() {
  return [...requestedCalls.values()];
}

export function midiInUse() {
  return requestedDevices.size > 0;
}

// Performance mode's claim on a CC (see widget-midi.mjs): `fn(device, channel, cc)` true for one that
// only the open track's performance bindings may take, which the code's cc() and midicc() do not read.
let ccClaim = null;
export function setPerformanceClaim(fn) {
  ccClaim = fn;
}

/** Host-side feed: one incoming CC event. channel is 1-16, value already normalized to 0..1. */
export function feedMidiCC(device, channel, cc, value01) {
  if (ccClaim?.(device, channel, cc)) {
    notifySourceFed({ kind: 'cc', device, channel, cc, value: value01, performance: true });
    return;
  }
  let state = deviceStates.get(device);
  if (!state) {
    state = new Map();
    deviceStates.set(device, state);
  }
  state.set(`${cc}|${channel}`, value01);
  state.set(`${cc}|*`, value01);
  notifySourceFed({ kind: 'cc', device, channel, cc, value: value01 });
}

// Who is told about a key or pad: the controls drawn in the code that follow one (widget-midi.mjs).
// Notes are not a live source - no midicc() reads them - so they do not go through sources.mjs.
const noteHooks = [];

/** `fn({ device, channel, note, value })` on every note fed: value 0..1, 0 for a release. */
export function onMidiNote(fn) {
  noteHooks.push(fn);
}

/** Host-side feed: one incoming note. channel is 1-16, value the velocity 0..1 - 0 is a release. */
export function feedMidiNote(device, channel, note, value01) {
  for (const fn of noteHooks) fn({ device, channel, note, value: value01 });
}

/** Whether a real device name is one a `midicc(pattern)` call means: the same match latestCC makes. */
export function midiDeviceMatches(devicePattern, device) {
  return String(device).toLowerCase().includes(String(devicePattern).toLowerCase());
}

/**
 * Latest 0..1 value for a device/cc (channel null = aggregate over all channels), or null if
 * nothing has arrived yet - a midicc() signal rests until its knob first moves, so a parameter
 * holds its current value instead of jumping to a guess.
 */
export function latestCC(devicePattern, cc, channel) {
  const p = String(devicePattern).toLowerCase();
  const key = `${cc}|${channel ?? '*'}`;
  for (const [device, state] of deviceStates) {
    if (!device.toLowerCase().includes(p)) continue;
    const v = state.get(key);
    if (v != null) return v;
  }
  return null;
}
