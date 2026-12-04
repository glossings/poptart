import test from 'node:test';
import assert from 'node:assert/strict';

import { DRONE, DRONE_CHORDS, DRONE_DELAY_MODES, DroneSynth } from './src/devices/drone.mjs';
import { fft } from './src/dsp/fft.mjs';
import { midiToHz } from './src/dsp/voice.mjs';

const SR = 48000;
const BLOCK = 128;

const defaults = () => Object.fromEntries(DRONE.params.map((p) => [p.id, p.default]));

/**
 * Plays the synth at `settings` over the defaults for `seconds`: `notes` are [second, note,
 * velocity] (velocity 0 is the note's end), `change(second)` may return controls to move from
 * that block on. Returns both channels and the synth.
 */
function play(settings, seconds, notes = [[0, 36, 0.9]], change = null) {
  const synth = new DroneSynth(SR);
  const values = { ...defaults(), ...settings };
  const frames = Math.round(seconds * SR);
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  const l = new Float32Array(BLOCK);
  const r = new Float32Array(BLOCK);
  const queue = notes.map(([at, note, velocity]) => ({ frame: Math.round(at * SR), note, velocity })).sort((a, b) => a.frame - b.frame);
  let k = 0;
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    const moved = change?.(at / SR);
    if (moved) Object.assign(values, moved);
    synth.setParams(values);
    synth.setBend(0);
    while (k < queue.length && queue[k].frame < at + n) {
      const e = queue[k++];
      if (e.velocity > 0) synth.queueNoteOn(e.note, e.velocity, e.frame - at);
      else synth.queueNoteOff(e.note, e.frame - at);
    }
    l.fill(0);
    r.fill(0);
    synth.process(l, r, n);
    L.set(l.subarray(0, n), at);
    R.set(r.subarray(0, n), at);
  }
  return { L, R, synth };
}

const rms = (x, from = 0, to = x.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / Math.max(1, to - from));
};

const peak = (x, from = 0, to = x.length) => {
  let p = 0;
  for (let i = from; i < to; i++) p = Math.max(p, Math.abs(x[i]));
  return p;
};

const finite = (x) => x.every((v) => Number.isFinite(v));

/** The magnitude spectrum of `n` samples from `from`, Hann-windowed. */
function spectrum(x, from, n = 1 << 14) {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = x[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
  fft(re, im);
  return Float64Array.from({ length: n / 2 }, (_, b) => Math.hypot(re[b], im[b]));
}

/** The spectrum's centroid in Hz. */
function centroid(mag, n = 1 << 14) {
  let num = 0;
  let den = 0;
  for (let b = 1; b < mag.length; b++) { num += mag[b] * ((b * SR) / n); den += mag[b]; }
  return den > 0 ? num / den : 0;
}

/** Everything that makes a voice move or modulate, off: one plain oscillator into a wide filter. */
const PLAIN = {
  stack: 1, chord: 0, detune: 0, drift: 0, sub: 0, cross: 0, feedback: 0, envfm: 0, attack: 0.005, release: 0.05,
  'filter.type': 1, cutoff: 20000, resonance: 0, noise: 0, motion: 0, 'delay.mix': 0, wash: 0,
};

test('the controls are the approved ones, in their groups', () => {
  assert.deepEqual(DRONE.params.map((p) => p.name), [
    'Shape', 'Stack', 'Chord', 'Detune', 'Drift', 'Sub',
    'Cross', 'Ring', 'Feedback', 'Env > FM',
    'Attack', 'Release',
    'Filter Type', 'Cutoff', 'Resonance', 'Drive', 'Morph', 'Open',
    'Noise', 'Noise Width',
    'Motion', 'Motion Rate',
    'Delay Mode', 'Delay Time', 'Delay Feedback', 'Delay Tone', 'Delay Mod', 'Delay Mix',
    'Wash', 'Shimmer', 'Size',
    'Width', 'Level', 'Voices',
  ]);
  assert.deepEqual([...DRONE_CHORDS], ['unison', 'octaves', 'fifths', 'fourths', 'major', 'minor', 'sus', 'cluster']);
  assert.deepEqual([...DRONE_DELAY_MODES], ['clean', 'bbd', 'lofi']);
  const attack = DRONE.params.find((p) => p.id === 'attack');
  const release = DRONE.params.find((p) => p.id === 'release');
  assert.ok(attack.max >= 30 && release.max >= 30, 'the envelope reaches at least 30 s');
  const rate = DRONE.params.find((p) => p.id === 'motion.rate');
  assert.ok(rate.min <= 0.005);
});

test('the presets are one lowercase word each, name real controls, and leave Level and Voices alone', () => {
  const ids = new Set(DRONE.params.map((p) => p.id));
  const names = Object.keys(DRONE.presets);
  assert.ok(names.length >= 18, `${names.length} presets`);
  for (const [name, preset] of Object.entries(DRONE.presets)) {
    assert.match(name, /^[a-z]+$/, name);
    for (const id of Object.keys(preset)) assert.ok(ids.has(id), `${name}: ${id} is not a control`);
    assert.ok(!('level' in preset) && !('voices' in preset), `${name} sets Level or Voices`);
  }
});

test('a held low note at the defaults swells in and keeps changing', () => {
  const { L } = play({}, 40);
  assert.ok(finite(L));
  assert.ok(rms(L, 0, SR * 0.5) < rms(L, SR * 4, SR * 6), 'it swells in');
  assert.ok(rms(L, SR * 4, SR * 40) > 0.02, 'and is heard');
  // The spectrum is somewhere else every few seconds: the drift, the modulators and the loop.
  const centroids = [];
  for (let s = 5; s < 38; s += 3) centroids.push(centroid(spectrum(L, s * SR)));
  const spread = Math.max(...centroids) / Math.min(...centroids);
  assert.ok(spread > 1.15, `the centroid stays between ${Math.min(...centroids).toFixed(0)} and ${Math.max(...centroids).toFixed(0)} Hz`);
  const levels = [];
  for (let s = 5; s < 38; s += 3) levels.push(rms(L, s * SR, (s + 1) * SR));
  assert.ok(Math.max(...levels) / Math.min(...levels) > 1.1, 'the level moves too');
});

test('every shape is band-limited: a high saw and square fold nothing back', () => {
  for (const shape of [2, 3]) {
    const note = 96;   // C7, 2093 Hz: ten harmonics under the Nyquist rate
    const { L } = play({ ...PLAIN, shape }, 1, [[0, note, 1]]);
    const n = 1 << 14;
    const mag = spectrum(L, SR * 0.5, n);
    const f0 = midiToHz(note);
    let harmonic = 0;
    let other = 0;
    for (let b = 2; b < mag.length; b++) {
      const hz = (b * SR) / n;
      const h = hz / f0;
      const near = Math.abs(h - Math.round(h)) * f0 < 30;
      if (near) harmonic = Math.max(harmonic, mag[b]); else other = Math.max(other, mag[b]);
    }
    const db = 20 * Math.log10(other / harmonic);
    assert.ok(db < -60, `shape ${shape}: the loudest fold-back is ${db.toFixed(1)} dB under the harmonics`);
  }
});

test('Shape moves the tone and not the level', () => {
  const levels = [0, 1, 2, 3].map((shape) => rms(play({ ...PLAIN, shape }, 0.5, [[0, 48, 1]]).L, SR * 0.1));
  const db = levels.map((x) => 20 * Math.log10(x / levels[0]));
  for (const d of db) assert.ok(Math.abs(d) < 1, `levels against the sine: ${db.map((x) => x.toFixed(2)).join(', ')} dB`);
  const tones = [0, 3].map((shape) => centroid(spectrum(play({ ...PLAIN, shape }, 1, [[0, 48, 1]]).L, SR * 0.5)));
  assert.ok(tones[1] > tones[0] * 2, 'a square is brighter than a sine');
});

test('Chord tunes the stack above the note, and Stack takes the first of its notes', () => {
  const { L } = play({ ...PLAIN, shape: 0, stack: 3, chord: DRONE_CHORDS.indexOf('fifths') }, 1, [[0, 48, 1]]);
  const n = 1 << 14;
  const mag = spectrum(L, SR * 0.5, n);
  const at = (hz) => Math.max(...[-1, 0, 1].map((d) => mag[Math.round((hz * n) / SR) + d]));
  const root = at(midiToHz(48));
  for (const semis of [7, 12]) assert.ok(at(midiToHz(48 + semis)) > root * 0.5, `the note ${semis} above is there`);
  assert.ok(at(midiToHz(48 + 19)) < root * 0.01, 'the fourth note of the chord is not');
});

test('Cross is deeper on low notes', () => {
  // The same Cross widens a low note's spectrum, in harmonics of its own, more than a high one's.
  const widthAt = (note) => {
    const { L } = play({ ...PLAIN, shape: 0, stack: 2, chord: 0, cross: 0.3 }, 1, [[0, note, 1]]);
    return centroid(spectrum(L, SR * 0.5)) / midiToHz(note);
  };
  const low = widthAt(36);
  const high = widthAt(72);
  assert.ok(low > high * 1.3, `${low.toFixed(2)} harmonics low against ${high.toFixed(2)} high`);
});

test('Ring wires the stack round a ring rather than in pairs', () => {
  const pairs = play({ ...PLAIN, stack: 3, chord: 2, cross: 0.3, ring: 0 }, 0.5, [[0, 48, 1]]).L;
  const ring = play({ ...PLAIN, stack: 3, chord: 2, cross: 0.3, ring: 1 }, 0.5, [[0, 48, 1]]).L;
  let differs = 0;
  for (let i = 0; i < pairs.length; i++) differs = Math.max(differs, Math.abs(pairs[i] - ring[i]));
  assert.ok(differs > 0.01);
});

test('Feedback modulates the oscillators with what the delay and the wash put out', () => {
  const loop = { ...PLAIN, stack: 2, chord: 2, 'delay.time': 0.05, 'delay.mix': 0.5, 'delay.feedback': 0.7, wash: 0.5 };
  const off = play({ ...loop, feedback: 0 }, 2).L;
  const on = play({ ...loop, feedback: 1 }, 2).L;
  const a = centroid(spectrum(off, SR));
  const b = centroid(spectrum(on, SR));
  assert.ok(b > a * 1.2, `${a.toFixed(0)} Hz without, ${b.toFixed(0)} Hz with`);
});

test('the noise band sits around the note: narrow is a flutter, wide is air', () => {
  const note = 69;
  const bandAround = (width) => {
    const { L } = play({ ...PLAIN, shape: 0, noise: 1, 'noise.width': width }, 2, [[0, note, 1]]);
    const n = 1 << 14;
    const mag = spectrum(L, SR, n);
    const center = Math.round((midiToHz(note) * n) / SR);
    // Energy away from the note's own bin, within an octave of it.
    let near = 0;
    for (let b = center + 4; b < center * 2; b++) near += mag[b] * mag[b];
    return near;
  };
  assert.ok(bandAround(1) > bandAround(0) * 10, 'a wide band spreads further from the note than a narrow one');
});

test('a note played again while it sounds carries on from its level', () => {
  const { L } = play({ attack: 0.5, release: 2 }, 3, [[0, 48, 0.9], [1.5, 48, 0], [1.5, 48, 0.9]]);
  const before = rms(L, SR * 1.4, SR * 1.5);
  const after = rms(L, SR * 1.5, SR * 1.6);
  assert.ok(after > before * 0.8, `${before.toFixed(3)} before, ${after.toFixed(3)} after`);
});

test('the delay and the wash ring on after the last voice, then the synth sleeps', () => {
  for (let mode = 0; mode < DRONE_DELAY_MODES.length; mode++) {
    const settings = { attack: 0.01, release: 0.2, 'delay.mode': mode, 'delay.mix': 0.5, 'delay.feedback': 0.6, wash: 0.6, size: 0.3 };
    const { L, synth } = play(settings, 40, [[0, 48, 1], [1, 48, 0]]);
    const what = DRONE_DELAY_MODES[mode];
    assert.equal(synth.activeVoices, 0);
    assert.ok(rms(L, SR * 2, SR * 3) > 1e-3, `${what}: the tail is heard after the voice has gone`);
    assert.equal(synth.ringing, false, `${what}: and is over in the end`);
    assert.equal(peak(L, SR * 38), 0, `${what}: leaving silence`);
  }
});

test('Voices caps how many notes sound at once', () => {
  const notes = [48, 50, 52, 53, 55, 57].map((note) => [0, note, 0.8]);
  const { synth } = play({ voices: 3, attack: 0.01 }, 0.2, notes);
  assert.equal(synth.activeVoices, 3);
});

/** The worst jump from one sample's slope to the next's in `x[from..to)`. */
function roughness(x, from, to) {
  let worst = 0;
  for (let i = from + 2; i < to; i++) worst = Math.max(worst, Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]));
  return worst;
}

test('a control moved in a step does not click', () => {
  // A held chord, steady, then one control jumped between two blocks: around the jump the signal
  // is no rougher than it is steady on either side of it.
  // A smooth chord, so a step would stand out: an unramped jump of Level inside a block reads more
  // than ten times its steady roughness here.
  const base = { attack: 0.01, motion: 0, drift: 0, cross: 0, feedback: 0, noise: 0, shape: 0.5, sub: 0, cutoff: 1500, 'delay.mode': 0 };
  const jumps = [
    ['cutoff', 300, 8000], ['resonance', 0, 0.9], ['shape', 0, 3], ['sub', 0, 1], ['cross', 0, 0.2],
    ['feedback', 0, 1], ['envfm', 0, 1], ['level', 0.2, 1], ['delay.mix', 0, 1], ['wash', 0, 1],
    ['shimmer', 0, 1], ['width', 0, 1], ['noise', 0, 1], ['stack', 1, 5], ['chord', 0, 7], ['ring', 0, 1],
    ['delay.mod', 0, 1], ['detune', 0, 50], ['delay.time', 0.55, 0.7],
  ];
  for (const [id, from, to] of jumps) {
    const at = 2;
    const { L } = play({ ...base, [id]: from }, 3, [[0, 48, 0.9], [0, 55, 0.9]], (sec) => (sec >= at ? { [id]: to } : null));
    const jump = Math.ceil((at * SR) / BLOCK) * BLOCK;
    const steady = Math.max(roughness(L, SR * 1.5, jump - BLOCK), roughness(L, jump + SR * 0.3, SR * 3));
    const around = roughness(L, jump - 4, jump + BLOCK * 4);
    assert.ok(around < Math.max(steady * 3, 1e-3), `${id} ${from} to ${to}: ${around.toExponential(2)} at the jump, ${steady.toExponential(2)} steady`);
  }
});

test('the loop at full Feedback, Delay Feedback, Wash and Shimmer stays bounded for minutes', () => {
  const worst = {
    feedback: 1, 'delay.feedback': 1, wash: 1, shimmer: 1, size: 1, cross: 1, ring: 1, resonance: 1, drive: 8, stack: 5,
    noise: 1, 'noise.width': 1, 'delay.mod': 1, 'delay.mix': 0.7, motion: 1, 'motion.rate': 2, attack: 0.05, release: 2,
    level: 1, sub: 1, envfm: 0,
  };
  const chord = [24, 31, 36, 43, 48, 55, 60, 67];
  const run = (settings, seconds) => {
    const { L, R } = play(settings, seconds, [...chord.map((n) => [0, n, 1]), ...chord.map((n) => [seconds - 20, n, 0])]);
    assert.ok(finite(L) && finite(R), 'nothing went non-finite');
    const p = Math.max(peak(L), peak(R));
    assert.ok(p < 1.5, `peaked at ${p.toFixed(2)}`);
    // Still going, not stuck or silent, a minute in.
    assert.ok(rms(L, (seconds - 25) * SR, (seconds - 20) * SR) > 0.01);
    return p;
  };
  run(worst, 120);
  for (let mode = 0; mode < DRONE_DELAY_MODES.length; mode++) {
    run({ ...worst, 'delay.mode': mode, 'delay.time': 0.01 }, 25);
    run({ ...worst, 'delay.mode': mode, 'delay.time': 2, 'delay.tone': 1 }, 25);
  }
});

test('every preset plays a held chord at a sane level', () => {
  for (const [name, preset] of Object.entries(DRONE.presets)) {
    const { L, R } = play(preset, 12, [48, 51, 55, 58].map((n) => [0, n, 0.9]));
    assert.ok(finite(L) && finite(R), `${name}: non-finite`);
    const p = Math.max(peak(L), peak(R));
    const level = 20 * Math.log10(rms(L, SR * 8, SR * 12));
    assert.ok(p < 1, `${name}: peaked at ${p.toFixed(2)}`);
    assert.ok(level > -35 && level < -9, `${name}: ${level.toFixed(1)} dB`);
  }
});

// --- character() ------------------------------------------------------------------------------

/** One plain sine held on `note`, played with character() set to `character` (or never told). */
function characterSine(character, note, seconds) {
  const synth = new DroneSynth(SR);
  if (character) synth.setCharacter(...character);
  const values = { ...defaults(), ...PLAIN, shape: 0 };
  const frames = Math.round(seconds * SR);
  const out = new Float32Array(frames);
  const l = new Float32Array(BLOCK);
  const r = new Float32Array(BLOCK);
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    synth.setParams(values);
    synth.setBend(0);
    if (at === 0) synth.queueNoteOn(note, 1, 0);
    l.fill(0);
    r.fill(0);
    synth.process(l, r, n);
    out.set(l.subarray(0, n), at);
  }
  return out;
}

/** The pitch of a sine against `hz`, in cents, from its upward zero crossings after `from` seconds. */
function centsOff(out, hz, from) {
  const crossings = [];
  for (let i = Math.round(from * SR); i < out.length; i++) {
    if (out[i - 1] < 0 && out[i] >= 0) crossings.push(i - 1 + out[i - 1] / (out[i - 1] - out[i]));
  }
  const period = (crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1);
  return 1200 * Math.log2(SR / period / hz);
}

test('character() at zero leaves the Drone as it was, and tracking moves a held voice by its cents', () => {
  const plain = characterSine(null, 96, 0.8);
  const zero = characterSine([4242, 0, 0, 0], 96, 0.8);
  assert.deepEqual(Buffer.from(zero.buffer), Buffer.from(plain.buffer));
  const hz = midiToHz(96);
  assert.ok(Math.abs(centsOff(plain, hz, 0.2)) < 0.1, 'the plain sine is in tune');
  // Tracking at one: three cents flat three octaves above middle C.
  const tracked = centsOff(characterSine([1, 0, 0, 1], 96, 0.8), hz, 0.2);
  assert.ok(Math.abs(tracked + 3) < 0.3, `tracking moved it ${tracked} cents, not about -3`);
});
