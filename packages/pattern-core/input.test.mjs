// The input() hardware-audio-input source: channel parsing, device-relative resolution against
// the booted device's layout, and what the Scheduler forwards to the engine. The SoundIn feeder
// itself lives in SuperCollider (sc/poptart.scd) and is covered by a manual checklist; here we pin
// the pure logic and the engine calls.

import test from 'node:test';
import assert from 'node:assert/strict';

import { note, synth, input, audio, midi, setPatternWarn } from './src/signal.mjs';
import { Scheduler } from './src/scheduler.mjs';
import { setAudioInputLayout, audioInputChannelCount, resolveInputChannels } from './src/audio-inputs.mjs';
import { injectLocations } from './src/locations.mjs';

function mockEngine() {
  const calls = [];
  const engine = new Proxy(
    { getTime: () => 0 },
    { get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }) },
  );
  const callsTo = (method) => calls.filter((c) => c.method === method);
  return { engine, callsTo };
}

// Collects warnings emitted while `fn` runs, so "warn, don't block sound" is actually asserted
// rather than leaking to the console.
function captureWarnings(fn) {
  const lines = [];
  setPatternWarn((line) => lines.push(line));
  try {
    fn();
  } finally {
    setPatternWarn(null);
  }
  return lines;
}

const SCARLETT = { name: 'Scarlett 6i6 USB', inChannels: 6 };
const BUILTIN = { name: 'MacBook Pro Microphone', inChannels: 1 };

test('input() leaves omitted channels empty - the default depends on the layout', () => {
  assert.deepEqual(input().inputSource, { io: 'audio', name: 'dev:', hw: { device: null, chans: [] } });
});

test('input(n) is mono, input(a, b) a stereo pair - stored 1-indexed, as written', () => {
  assert.deepEqual(input(3).inputSource.hw, { device: null, chans: [3] });
  assert.deepEqual(input(5, 6).inputSource.hw, { device: null, chans: [5, 6] });
});

test('input() accepts a non-adjacent pair', () => {
  assert.deepEqual(input(1, 5).inputSource.hw, { device: null, chans: [1, 5] });
});

test('input("device", ...) carries the device name, with and without channels', () => {
  assert.deepEqual(input('Scarlett', 1).inputSource.hw, { device: 'Scarlett', chans: [1] });
  assert.deepEqual(input('Scarlett').inputSource.hw, { device: 'Scarlett', chans: [] });
  assert.equal(input('Scarlett', 1).inputSource.name, 'dev:Scarlett');
});

test('input() rejects what it cannot wire', () => {
  assert.throws(() => input(0), /numbers from 1/);
  assert.throws(() => input(-2), /numbers from 1/);
  assert.throws(() => input('Scarlett', 1, 2, 3), /at most two channels/);
  assert.throws(() => input(''), /can't be empty/);
});

// --- resolution against the device layout ---

test('absolute channels resolve to 0-indexed, mono flagged with -1', () => {
  setAudioInputLayout([SCARLETT]);
  assert.deepEqual(resolveInputChannels({ device: null, chans: [1] }).chans, [0, -1]);
  assert.deepEqual(resolveInputChannels({ device: null, chans: [3, 4] }).chans, [2, 3]);
});

test('a device name offsets by the channels of everything before it in the layout', () => {
  setAudioInputLayout([BUILTIN, SCARLETT]); // builtin owns channel 1, Scarlett channels 2..7
  assert.equal(audioInputChannelCount(), 7);
  const { chans, warning } = resolveInputChannels({ device: 'Scarlett', chans: [1, 2] });
  assert.deepEqual(chans, [1, 2], 'Scarlett channel 1 is absolute channel 2 (0-indexed: 1)');
  assert.equal(warning, null);
  assert.deepEqual(resolveInputChannels({ device: 'MacBook', chans: [1] }).chans, [0, -1]);
});

test('device matching is a case-insensitive substring, like MIDI device names', () => {
  setAudioInputLayout([BUILTIN, SCARLETT]);
  assert.deepEqual(resolveInputChannels({ device: 'scarlett', chans: [1] }).chans, [1, -1]);
  assert.deepEqual(resolveInputChannels({ device: '6i6', chans: [1] }).chans, [1, -1]);
});

test('omitted channels are the first pair of a wide device', () => {
  setAudioInputLayout([BUILTIN, SCARLETT]);
  assert.deepEqual(resolveInputChannels({ device: 'Scarlett', chans: [] }), { chans: [1, 2], warning: null });
  assert.deepEqual(resolveInputChannels({ device: null, chans: [] }), { chans: [0, 1], warning: null });
});

// A one-channel microphone asked for as a pair reads a channel it hasn't got: the engine clamps
// that to the last real channel and warns, on a line of code that named no channel at all.
test('omitted channels on a one-channel device are that channel, mono, with no warning', () => {
  setAudioInputLayout([SCARLETT, BUILTIN]); // the microphone is the aggregate's LAST channel
  assert.deepEqual(resolveInputChannels({ device: 'MacBook', chans: [] }), { chans: [6, -1], warning: null });
  setAudioInputLayout([BUILTIN]);
  assert.deepEqual(resolveInputChannels({ device: null, chans: [] }), { chans: [0, -1], warning: null });
});

test('an explicit pair on a one-channel device still warns - it was asked for', () => {
  setAudioInputLayout([SCARLETT, BUILTIN]);
  assert.match(resolveInputChannels({ device: 'MacBook', chans: [1, 2] }).warning, /has 1 input channel/);
});

test('omitted channels with an unknown device or no layout fall back to the absolute first pair', () => {
  setAudioInputLayout([SCARLETT]);
  assert.deepEqual(resolveInputChannels({ device: 'Behringer', chans: [] }).chans, [0, 1]);
  setAudioInputLayout([]);
  assert.deepEqual(resolveInputChannels({ device: null, chans: [] }), { chans: [0, 1], warning: null });
});

test('an unknown device warns and falls back to absolute rather than going silent', () => {
  setAudioInputLayout([SCARLETT]);
  const { chans, warning } = resolveInputChannels({ device: 'Behringer', chans: [2] });
  assert.deepEqual(chans, [1, -1], 'still playable - treated as absolute channel 2');
  assert.match(warning, /no audio input device matching "Behringer"/);
  assert.match(warning, /Scarlett 6i6 USB/, 'names what IS available');
});

test('a channel past the named device warns without stopping playback', () => {
  setAudioInputLayout([BUILTIN, SCARLETT]);
  const { chans, warning } = resolveInputChannels({ device: 'MacBook', chans: [2] });
  assert.match(warning, /has 1 input channel/);
  assert.deepEqual(chans, [1, -1], 'a resolved channel is still produced');
});

test('a channel past the whole device warns', () => {
  setAudioInputLayout([SCARLETT]);
  const { warning } = resolveInputChannels({ device: null, chans: [9] });
  assert.match(warning, /6 channels/);
});

test('with no layout yet, absolute channels work silently and a name warns', () => {
  setAudioInputLayout([]);
  const abs = resolveInputChannels({ device: null, chans: [3] });
  assert.equal(abs.warning, null, 'absolute numbering needs no layout');
  assert.deepEqual(abs.chans, [2, -1]);
  assert.match(resolveInputChannels({ device: 'Scarlett', chans: [1] }).warning, /no audio device layout yet/);
});

// --- what reaches the engine ---

test('scheduler sends resolved absolute channels as the head source', () => {
  setAudioInputLayout([BUILTIN, SCARLETT]);
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'gtr' });
  sch.setPattern(input('Scarlett', 1).fx('ValhallaRoom'));

  const sent = callsTo('setInputSource');
  assert.equal(sent.length, 1);
  // The trailing 0/null are the midi() pitch-op statics and note-map, which an audio source
  // has no use for.
  assert.deepEqual(sent[0].args, ['gtr', 'audio', 'dev:Scarlett', 0, null, [1, -1], 0, null]);
});

test('a legacy audio("dev:...") string still defaults to channels 1+2', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'gtr' });
  sch.setPattern(note('c2*4').synth('Serum 2'));
  const [call] = callsTo('setInputSource');
  assert.equal(call, undefined, 'an ordinary pattern routes no input');
});

test('.audio(input(n)) sidechains a live input into a plugin', () => {
  setAudioInputLayout([SCARLETT]);
  const sig = note('c2*8').synth('Serum 2').fx('Pro-C 2').audio(input(1));
  assert.deepEqual(sig.audioInjects, [{ slot: 1, name: 'dev:', hw: { device: null, chans: [1] }, gain: 1 }]);

  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'bass' });
  sch.setPattern(sig);
  assert.deepEqual(callsTo('injectAudio')[0].args, ['bass', 1, 'dev:', 1, [0, -1]]);
});

test('.audio() still takes a plain track name, with no channels', () => {
  const sig = note('c2*8').synth('Serum 2').fx('Pro-C 2').audio('kick');
  assert.deepEqual(sig.audioInjects, [{ slot: 1, name: 'kick', gain: 1 }]);

  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'bass' });
  sch.setPattern(sig);
  assert.deepEqual(callsTo('injectAudio')[0].args, ['bass', 1, 'kick', 1, null]);
});

test('.audio() rejects a midi() source', () => {
  assert.throws(() => synth('Serum 2').fx('Pro-C 2').audio(note('c2')), /source name/);
});

test('the scheduler warns once per eval, and keeps the track playing', () => {
  setAudioInputLayout([SCARLETT]);
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'gtr' });
  const lines = captureWarnings(() => sch.setPattern(input('Nonexistent', 1).fx('ValhallaRoom')));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /no audio input device matching/);
  assert.equal(callsTo('setInputSource').length, 1, 'still routed - a warning never blocks sound');
});

test('re-eval resolves against the CURRENT layout, not the one input() was written under', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'gtr' });
  const pattern = input('Scarlett', 1).fx('ValhallaRoom');

  setAudioInputLayout([SCARLETT]); // Scarlett first: its channel 1 is absolute 0
  sch.setPattern(pattern);
  setAudioInputLayout([BUILTIN, SCARLETT]); // aggregate rebuilt - Scarlett now sits after the mic
  sch.setPattern(pattern);

  const sent = callsTo('setInputSource');
  assert.deepEqual(sent[0].args[5], [0, -1]);
  assert.deepEqual(sent[1].args[5], [1, -1], 'the same pattern follows the new layout');
});

// input()'s first argument is a DEVICE NAME. Without this the editor's transpile would wrap it in
// mini(), turning input("Scarlett", 1) into a pattern lookup and losing the device entirely.
test('the mini transpile leaves input()\'s device name alone', () => {
  assert.equal(injectLocations('input("Scarlett", 1)'), 'input("Scarlett", 1)');
  assert.equal(injectLocations('input("Scarlett", "1")'), 'input("Scarlett", "1")');
  // ...while a real pattern position next door still gets wrapped.
  assert.match(injectLocations('note("c2*4")'), /^note\(mini\("c2\*4", 6\)\)$/);
});

test('teardown: dropping input() on re-eval clears the route', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'gtr' });
  sch.setPattern(input(1).fx('ValhallaRoom'));
  sch.setPattern(note('c2*4').synth('Serum 2')); // input() gone this eval
  assert.equal(callsTo('clearInputSource').length, 1);
});

// Re-wiring an audio route engine-side tears the old bus reader down and builds a new one, which
// cuts the signal between the two - a click on every eval, and a plugin knob turned is an eval
// (auto-pin). So a route the engine already has is not sent again; only a changed one is.
test('an unchanged head audio input is not re-sent on re-eval', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'low' });
  sch.setPattern(audio('bus:low').fx('Pro-Q 3'));
  sch.setPattern(audio('bus:low').fx('Pro-Q 3').postgain(0.9)); // the knob tweak: same route
  assert.equal(callsTo('setInputSource').length, 1);
  sch.setPattern(audio('bus:other').fx('Pro-Q 3')); // a different source: wired again
  assert.equal(callsTo('setInputSource').length, 2);
  assert.equal(callsTo('clearInputSource').length, 0);
});

test('a head input that comes back after being dropped is wired again', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'low' });
  sch.setPattern(audio('bus:low').fx('Pro-Q 3'));
  sch.setPattern(note('c2*4').synth('Serum 2'));
  sch.setPattern(audio('bus:low').fx('Pro-Q 3'));
  assert.equal(callsTo('clearInputSource').length, 1);
  assert.equal(callsTo('setInputSource').length, 2);
});

// A MIDI route is a Node-side table entry, and its note map closes over the pattern it was built
// from - so it is replaced every eval, on purpose.
test('a head MIDI source is re-sent every eval', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'lead' });
  sch.setPattern(midi('keys').synth('Serum 2'));
  sch.setPattern(midi('keys').synth('Serum 2'));
  assert.equal(callsTo('setInputSource').length, 2);
});

test('an unchanged sidechain inject is not re-sent; a changed gain, or a dropped one, is', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'bass' });
  const ducked = note('c2*8').synth('Serum 2').fx('Pro-C 2').audio('kick');
  sch.setPattern(ducked);
  sch.setPattern(ducked.postgain(0.8)); // an eval that touched nothing about the route
  assert.equal(callsTo('injectAudio').length, 1);
  sch.setPattern(note('c2*8').synth('Serum 2').fx('Pro-C 2').audio('kick', { gain: 0.5 }));
  assert.equal(callsTo('injectAudio').length, 2, 'a new gain is a new route');
  sch.setPattern(note('c2*8').synth('Serum 2').fx('Pro-C 2'));
  assert.deepEqual(callsTo('clearAudioInject').map((c) => c.args), [['bass', 1]]);
  sch.setPattern(ducked);
  assert.equal(callsTo('injectAudio').length, 3, 'wired again once it is back');
});

test('a sidechain inject survives its plugin changing', () => {
  const { engine, callsTo } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'bass' });
  sch.setPattern(note('c2*8').synth('Serum 2').fx('Pro-C 2').audio('kick'));
  sch.setPattern(note('c2*8').synth('Serum 2').fx('Kickstart 2').audio('kick'));
  assert.equal(callsTo('injectAudio').length, 1, 'same slot, same source: the aux bus is the track synth\'s');
  assert.equal(callsTo('clearAudioInject').length, 0);
});

// The written name is not the route: `audio("low")` reads the track labeled low while there is
// one, and the bus called low once that track is renamed away. The engine says what a name
// resolves to now (audioSourceRef), and a route whose answer changed is wired again - an unchanged
// one still is not.
function resolvingEngine(answer) {
  const { engine, callsTo } = mockEngine();
  const target = new Proxy(engine, {
    get: (t, p) => (p === 'audioSourceRef' ? (_tid, name) => answer(name) : t[p]),
  });
  return { engine: target, callsTo };
}

test('a head audio input is re-sent when its name resolves to something else', () => {
  let lowIsTrack = true;
  const { engine, callsTo } = resolvingEngine((name) => (name === 'low' && lowIsTrack ? '#4' : name));
  const sch = new Scheduler(engine, { trackId: '#11' });
  sch.setPattern(audio('low'));
  sch.setPattern(audio('low'));
  assert.equal(callsTo('setInputSource').length, 1, 'still the track: nothing to re-wire');
  lowIsTrack = false; // low: renamed to bass:
  sch.setPattern(audio('low'));
  assert.equal(callsTo('setInputSource').length, 2, 'now the bus called low: wired again');
  assert.equal(callsTo('setInputSource')[1].args[2], 'low');
  sch.setPattern(audio('low'));
  assert.equal(callsTo('setInputSource').length, 2);
});

test('a sidechain inject is re-sent when its name resolves to something else', () => {
  let kick = '#2';
  const { engine, callsTo } = resolvingEngine((name) => (name === 'kick' ? kick : name));
  const sch = new Scheduler(engine, { trackId: '#3' });
  const ducked = note('c2*8').synth('Serum 2').fx('Pro-C 2').audio('kick');
  sch.setPattern(ducked);
  sch.setPattern(ducked);
  assert.equal(callsTo('injectAudio').length, 1);
  kick = 'kick';
  sch.setPattern(ducked);
  assert.equal(callsTo('injectAudio').length, 2);
});

test('an audio source patched onto a control is re-sent when its name resolves elsewhere', () => {
  let mod = '#5';
  const { engine, callsTo } = resolvingEngine((name) => (name === 'mod' ? mod : name));
  const sch = new Scheduler(engine, { trackId: '#6' });
  const pat = () => note('c3').synth('Serum 2').param('Osc 1 Phase', audio('mod'));
  sch.setPattern(pat());
  sch.setPattern(pat());
  const sent = () => callsTo('setParamExpr').length;
  assert.equal(sent(), 1);
  mod = 'mod';
  sch.setPattern(pat());
  assert.equal(sent(), 2);
  sch.setPattern(pat());
  assert.equal(sent(), 2);
});
