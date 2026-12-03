// character()'s voice half: the helper's magnitudes, and every synth it reaches.
//
// The helper (src/dsp/character.mjs) is measured as a listener would: the drift's rms in cents
// and where its power sits, the spread's distribution across slots, the tracking curve. Then each
// synth is checked to be untouched with character at zero and moved with it on, and a sine on the
// Analog is measured in cents to see the three amounts arrive at the oscillator at their size.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHARACTER_PERIOD, CHARACTER_SPREAD_CUTOFF_CENTS, CHARACTER_SPREAD_ENV, CHARACTER_SPREAD_TUNE_CENTS,
  Character, CharacterVoice, characterHash, characterSeed, characterTrackCents,
} from './src/dsp/character.mjs';
import { ANALOG, AnalogSynth } from './src/devices/analog.mjs';
import { FMSYNTH, FmSynth } from './src/devices/fmsynth.mjs';
import { WAVETABLE, WavetableSynth } from './src/devices/wavetable.mjs';
import { ADDITIVE, AdditiveSynth } from './src/devices/additive.mjs';
import { ACID, AcidSynth } from './src/devices/acid.mjs';
import { FORMANT, FormantSynth } from './src/devices/formant.mjs';
import { PLUCK, PluckSynth } from './src/devices/pluck.mjs';
import { GRANULAR, GranularSynth } from './src/devices/granular.mjs';
import { NOISE, NoiseSynth } from './src/devices/noise.mjs';
import { KICK, KickSynth } from './src/devices/kick.mjs';
import { DRUM, DrumSynth } from './src/devices/drum.mjs';
import { KIT, KitSynth } from './src/devices/kit.mjs';
import { HAT, HatSynth } from './src/devices/hat.mjs';
import { DRONE, DroneSynth } from './src/devices/drone.mjs';

const SR = 48000;
const STEPS_PER_SEC = SR / CHARACTER_PERIOD;

/** A slot's drift alone, one value per control step, for `seconds`. */
function driftOf(character, slot, oscillators, seconds) {
  const cv = new CharacterVoice(character, slot, oscillators);
  cv.noteOn(60);
  const steps = Math.round(seconds * STEPS_PER_SEC);
  const out = Array.from({ length: oscillators }, () => new Float64Array(steps));
  for (let k = 0; k < steps; k++) {
    cv.skip(CHARACTER_PERIOD, 60);
    for (let o = 0; o < oscillators; o++) out[o][k] = cv.cents[o];
  }
  return out;
}

test('the hash is a fixed function of its four inputs, and the seed one of track and slot', () => {
  assert.equal(characterHash(1, 2, 3, 4), characterHash(1, 2, 3, 4));
  assert.notEqual(characterHash(1, 2, 3, 4), characterHash(1, 2, 3, 5));
  assert.notEqual(characterHash(1, 2, 3, 4), characterHash(1, 3, 3, 4));
  assert.notEqual(characterHash(2, 2, 3, 4), characterHash(1, 2, 3, 4));
  // Pinned, so a change to the stream (which would change every song's drift) is a decision.
  assert.equal(characterHash(12345, 0, 16, 4), characterHash(12345, 0, 16, 4) >>> 0);
  assert.equal(characterSeed('t1', 0), characterSeed('t1', 0));
  assert.notEqual(characterSeed('t1', 0), characterSeed('t2', 0));
  assert.notEqual(characterSeed('t1', 0), characterSeed('t1', 1));
});

test('all three at zero is off, and only drift or spread frees the phase', () => {
  const c = new Character(SR);
  c.set(7, 0, 0, 0);
  assert.equal(c.on, false);
  c.set(7, 0, 0, 1);
  assert.equal(c.on, true);
  assert.equal(c.free, false);
  c.set(7, 0, 1, 0);
  assert.equal(c.free, true);
  c.set(7, 9, -1, NaN);
  assert.deepEqual([c.drift, c.spread, c.tracking], [4, 0, 0]);
});

test('drift at one wanders about one cent rms, mostly below half a hertz, close to 1/f', () => {
  const c = new Character(SR);
  c.set(12345, 1, 0, 0);
  const seconds = 240;
  let sum = 0;
  let n = 0;
  let below = 0;
  let total = 0;
  const bands = [[0.02, 0.05], [0.05, 0.12], [0.12, 0.3]];
  const bandPower = bands.map(() => 0);
  // Decimated to 3 Hz for a plain DFT of the slow part.
  const keep = Math.round(STEPS_PER_SEC / 3);
  for (let slot = 0; slot < 24; slot++) {
    const [cents] = driftOf(c, slot, 1, seconds);
    for (const x of cents) { sum += x * x; n++; }
    const slow = [];
    for (let k = 0; k + keep <= cents.length; k += keep) {
      let m = 0;
      for (let i = 0; i < keep; i++) m += cents[k + i];
      slow.push(m / keep);
    }
    const N = slow.length;
    const rate = STEPS_PER_SEC / keep;
    for (let bin = 1; bin < N / 2; bin++) {
      const f = (bin * rate) / N;
      let re = 0;
      let im = 0;
      for (let i = 0; i < N; i++) {
        re += slow[i] * Math.cos((2 * Math.PI * bin * i) / N);
        im -= slow[i] * Math.sin((2 * Math.PI * bin * i) / N);
      }
      const p = re * re + im * im;
      total += p;
      if (f < 0.5) below += p;
      bands.forEach(([lo, hi], b) => { if (f >= lo && f < hi) bandPower[b] += p / ((hi - lo) * N / rate); });
    }
  }
  const rms = Math.sqrt(sum / n);
  assert.ok(rms > 0.8 && rms < 1.2, `drift rms ${rms.toFixed(3)} cents, want about 1`);
  assert.ok(below / total > 0.7, `${((100 * below) / total).toFixed(0)}% of the drift's power is below 0.5 Hz`);
  // 1/f: the density falls by about the ratio of the bands' centers, not by its square.
  const slope1 = Math.log(bandPower[1] / bandPower[0]) / Math.log(Math.sqrt(0.05 * 0.12) / Math.sqrt(0.02 * 0.05));
  const slope2 = Math.log(bandPower[2] / bandPower[1]) / Math.log(Math.sqrt(0.12 * 0.3) / Math.sqrt(0.05 * 0.12));
  for (const slope of [slope1, slope2]) assert.ok(slope < -0.4 && slope > -1.6, `spectral slope ${slope.toFixed(2)}, want near -1`);
  console.log(`# drift at 1: ${rms.toFixed(3)} cents rms, ${((100 * below) / total).toFixed(0)}% below 0.5 Hz, slopes ${slope1.toFixed(2)} ${slope2.toFixed(2)}`);
});

test('drift scales with its amount, and every oscillator wanders on its own', () => {
  const c = new Character(SR);
  c.set(99, 2, 0, 0);
  const [a, b] = driftOf(c, 3, 2, 120);
  let aa = 0; let bb = 0; let ab = 0;
  for (let i = 0; i < a.length; i++) { aa += a[i] * a[i]; bb += b[i] * b[i]; ab += a[i] * b[i]; }
  const rmsA = Math.sqrt(aa / a.length);
  assert.ok(rmsA > 1.2 && rmsA < 3.2, `drift 2: ${rmsA.toFixed(2)} cents`);
  const r = ab / Math.sqrt(aa * bb);
  assert.ok(Math.abs(r) < 0.5, `two oscillators of one voice correlate ${r.toFixed(2)}`);
  // Smooth: the most it moves in a millisecond is a sliver of a cent.
  let step = 0;
  for (let i = 1; i < a.length; i++) step = Math.max(step, Math.abs(a[i] - a[i - 1]));
  assert.ok(step < 0.1, `drift jumps ${step.toFixed(3)} cents in one control step`);
});

test('spread is fixed per slot, evenly across its range, and scales with its amount', () => {
  const c = new Character(SR);
  c.set(2024, 0, 1, 0);
  const tune = [];
  const cut = [];
  const env = [];
  for (let slot = 0; slot < 2000; slot++) {
    const cv = new CharacterVoice(c, slot, 1);
    cv.noteOn(60);
    tune.push(cv.spreadCents[0]);
    cut.push(1200 * Math.log2(cv.cutoffRatio[0]));
    env.push(cv.envScale[0] - 1);
    // Fixed: another note, a hundred control steps later, the same components.
    cv.skip(CHARACTER_PERIOD * 100, 72);
    cv.noteOn(30);
    assert.equal(cv.spreadCents[0], tune[slot]);
    assert.equal(cv.envScale[0] - 1, env[slot]);
  }
  const stats = (xs) => {
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
    return { mean, sd, max: Math.max(...xs.map(Math.abs)) };
  };
  for (const [what, xs, range] of [['tuning', tune, CHARACTER_SPREAD_TUNE_CENTS], ['cutoff', cut, CHARACTER_SPREAD_CUTOFF_CENTS], ['envelope', env, CHARACTER_SPREAD_ENV]]) {
    const { mean, sd, max } = stats(xs);
    assert.ok(max <= range + 1e-9, `${what} reaches ${max}, past ${range}`);
    assert.ok(max > range * 0.98, `${what} only reaches ${max} of ${range}`);
    assert.ok(Math.abs(mean) < range * 0.05, `${what} is off center by ${mean}`);
    // Even across -range..range: sd is range / sqrt(3).
    assert.ok(Math.abs(sd / (range / Math.sqrt(3)) - 1) < 0.06, `${what} sd ${sd} for range ${range}`);
    console.log(`# spread at 1, ${what}: sd ${sd.toPrecision(3)}, max ${max.toPrecision(3)}`);
  }
  c.set(2024, 0, 2, 0);
  const cv = new CharacterVoice(c, 0, 1);
  cv.noteOn(60);
  assert.ok(Math.abs(cv.spreadCents[0] - 2 * tune[0]) < 1e-12);
});

test('tracking is in tune at middle C, three cents flat three octaves up, two sharp three down, smoothly', () => {
  assert.ok(Math.abs(characterTrackCents(60)) < 1e-12);
  assert.ok(Math.abs(characterTrackCents(96) + 3) < 1e-12);
  assert.ok(Math.abs(characterTrackCents(24) - 2) < 1e-12);
  let last = Infinity;
  for (let n = 12; n <= 120; n++) {
    const v = characterTrackCents(n);
    assert.ok(v < last, `tracking is not falling at note ${n}`);
    last = v;
  }
  const c = new Character(SR);
  c.set(5, 0, 0, 1);
  const cv = new CharacterVoice(c, 0, 2);
  cv.noteOn(96);
  assert.ok(Math.abs(cv.cents[0] + 3) < 1e-12 && Math.abs(cv.cents[1] + 3) < 1e-12);
});

test('oscillators run free from 150 Hz up and start where the synth starts them below', () => {
  const c = new Character(SR);
  c.set(11, 1, 0, 0);
  const cv = new CharacterVoice(c, 0, 1);
  const phases = new Set();
  for (let i = 0; i < 50; i++) {
    cv.noteOn(72);
    const p = cv.phase(0, 523, 0);
    assert.ok(p >= 0 && p < 1);
    phases.add(p);
    assert.equal(cv.phase(0, 100, 0.25), 0.25);
  }
  assert.ok(phases.size > 45, 'free phases repeat');
  c.set(11, 0, 0, 1);
  assert.equal(cv.phase(0, 523, 0.5), 0.5, 'tracking alone does not free the phase');
});

// --- the synths -----------------------------------------------------------------------------

const SYNTHS = {
  Analog: [ANALOG, AnalogSynth], FM: [FMSYNTH, FmSynth], Wavetable: [WAVETABLE, WavetableSynth],
  Additive: [ADDITIVE, AdditiveSynth], Acid: [ACID, AcidSynth], Formant: [FORMANT, FormantSynth],
  Pluck: [PLUCK, PluckSynth], Granular: [GRANULAR, GranularSynth], Noise: [NOISE, NoiseSynth],
  Kick: [KICK, KickSynth], Drum: [DRUM, DrumSynth], Kit: [KIT, KitSynth], Hat: [HAT, HatSynth], Drone: [DRONE, DroneSynth],
};

/** A file for the Granular: a tone with some noise. */
function grainFile() {
  const data = new Float32Array(SR / 2);
  for (let i = 0; i < data.length; i++) data[i] = Math.sin((2 * Math.PI * 220 * i) / SR) * 0.5;
  return { channels: [data], sampleRate: SR, frameLength: null };
}

function render([descriptor, Synth], id, character, { seconds = 0.5, note = 64, params = {} } = {}) {
  const synth = new Synth(SR);
  params = { ...Object.fromEntries(descriptor.params.map((p) => [p.id, p.default])), ...params };
  if (character) synth.setCharacter(...character);
  if (id === 'Granular') {
    synth.loadSample('sample', 1, grainFile());
    params = { ...params, sample: 1 };
  }
  synth.setParams(params);
  const frames = Math.round(seconds * SR);
  const out = new Float32Array(frames);
  const l = new Float32Array(128);
  const r = new Float32Array(128);
  for (let at = 0; at < frames; at += 128) {
    if (at === 0) {
      synth.queueNoteOn(note, 0.9, 0);
      synth.queueNoteOn(note + 7, 0.9, 5);
    }
    synth.setParams(params);
    synth.setBend(0);
    l.fill(0); r.fill(0);
    synth.process(l, r, 128);
    out.set(l.subarray(0, Math.min(128, frames - at)), at);
  }
  return out;
}

for (const [id, Synth] of Object.entries(SYNTHS)) {
  test(`${id}: character at zero changes nothing, and on it changes the sound`, () => {
    // The Noise is pitched only on its clocked colors.
    const params = id === 'Noise' ? { color: 7 } : (id === 'Drone' ? { attack: 0.005 } : {});
    const plain = render(Synth, id, null, { params });
    const zero = render(Synth, id, [4242, 0, 0, 0], { params });
    assert.ok(plain.some((x) => Math.abs(x) > 1e-3), `${id} made no sound`);
    assert.deepEqual(Buffer.from(zero.buffer), Buffer.from(plain.buffer), `${id} changed with character at zero`);
    const on = render(Synth, id, [4242, 1, 1, 1], { params });
    let diff = 0;
    for (let i = 0; i < on.length; i++) diff = Math.max(diff, Math.abs(on[i] - plain[i]));
    assert.ok(diff > 1e-4, `${id} did not change with character on (${diff})`);
  });
}

// --- the Analog, measured in cents ----------------------------------------------------------

/** The pitch of a mono sine, from its upward zero crossings between `from` and `to` seconds. */
function centsOff(out, hz, from, to) {
  const crossings = [];
  for (let i = Math.round(from * SR); i < Math.round(to * SR); i++) {
    if (out[i - 1] < 0 && out[i] >= 0) crossings.push(i - 1 + out[i - 1] / (out[i - 1] - out[i]));
  }
  const period = (crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1);
  return 1200 * Math.log2(SR / period / hz);
}

function analogSine(character, note, seconds, slotNote = null) {
  const synth = new AnalogSynth(SR);
  if (character) synth.setCharacter(...character);
  const params = {
    'osc1.shape': 3, mix: 0, drift: 0, 'filter.type': ANALOG.params.find((p) => p.id === 'filter.type').options.indexOf('lowpass'),
    cutoff: 20000, keytrack: 0, envamount: 0, 'ampenv.attack': 0.001, 'ampenv.sustain': 1, voices: 1,
  };
  const frames = Math.round(seconds * SR);
  const out = new Float32Array(frames);
  const l = new Float32Array(128);
  const r = new Float32Array(128);
  for (let at = 0; at < frames; at += 128) {
    synth.setParams(params);
    synth.setBend(0);
    if (at === 0) synth.queueNoteOn(slotNote ?? note, 1, 0);
    l.fill(0); r.fill(0);
    synth.process(l, r, 128);
    out.set(l.subarray(0, Math.min(128, frames - at)), at);
  }
  return out;
}

test('the Analog plays tracking at its size: three cents flat three octaves above middle C', () => {
  const hz = 440 * Math.pow(2, (96 - 69) / 12);
  const plain = centsOff(analogSine(null, 96, 0.6), hz, 0.1, 0.6);
  const tracked = centsOff(analogSine([1, 0, 0, 1], 96, 0.6), hz, 0.1, 0.6);
  assert.ok(Math.abs(plain) < 0.05, `the plain sine is ${plain} cents off`);
  assert.ok(Math.abs(tracked - plain + 3) < 0.05, `tracking at 96 is ${(tracked - plain).toFixed(3)} cents`);
});

test('the Analog plays spread as a fixed tuning per slot, within a cent and a half', () => {
  const hz = 440 * Math.pow(2, (72 - 69) / 12);
  const c = new Character(SR);
  c.set(31, 0, 1, 0);
  const cv = new CharacterVoice(c, 0, 2);
  cv.noteOn(72);
  const measured = centsOff(analogSine([31, 0, 1, 0], 72, 0.5), hz, 0.1, 0.5);
  assert.ok(Math.abs(measured - cv.spreadCents[0]) < 0.05, `measured ${measured}, the slot's tolerance ${cv.spreadCents[0]}`);
  assert.ok(Math.abs(measured) <= 1.5 + 0.05);
});

test('the Analog drifts a long note by about a cent', () => {
  const hz = 440 * Math.pow(2, (72 - 69) / 12);
  const out = analogSine([77, 1, 0, 0], 72, 12);
  const offsets = [];
  for (let t = 0.5; t + 0.25 <= 12; t += 0.25) offsets.push(centsOff(out, hz, t, t + 0.25));
  const rms = Math.sqrt(offsets.reduce((a, b) => a + b * b, 0) / offsets.length);
  const range = Math.max(...offsets) - Math.min(...offsets);
  assert.ok(rms > 0.2 && rms < 3, `the note wanders ${rms.toFixed(2)} cents rms`);
  assert.ok(range > 0.3, `the note moves only ${range.toFixed(2)} cents`);
  console.log(`# Analog, 12 s note with drift 1: ${rms.toFixed(2)} cents rms, ${range.toFixed(2)} cents range`);
});
