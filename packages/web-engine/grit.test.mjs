// The Grit effect: noise that follows the signal, a smear around every partial, then drive, crush
// and compression.
//
// What has to hold: silence in is silence out at every setting (the noise follows, it is never a
// bed of hiss), the noise hangs on for as long as Noise Decay says and no longer, each one-knob
// stage is off at zero and does what it says above it, Tilt moves the dirt between the bands
// without moving the level, and nothing it ships clips.

import test from 'node:test';
import assert from 'node:assert/strict';

import { GRIT, GritProcessor } from './src/devices/grit.mjs';
import { HissPink } from './src/dsp/hiss.mjs';

const SR = 48000;

const sine = (hz, amp, n) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * i) / SR) * amp);

/** Runs a stereo pair (or one channel, sent to both) through the device and returns both outputs. */
function run(params, left, right = left, block = 128) {
  const fx = new GritProcessor(SR);
  const full = {};
  for (const p of GRIT.params) full[p.id] = params[p.id] ?? p.default;
  const n = left.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  for (let at = 0; at < n; at += block) {
    const k = Math.min(block, n - at);
    fx.process([left.subarray(at, at + k), right.subarray(at, at + k)], [outL.subarray(at, at + k), outR.subarray(at, at + k)], k, full);
  }
  return [outL, outR];
}

const rms = (x, from = 0, to = x.length) => {
  let e = 0;
  for (let i = from; i < to; i++) e += x[i] * x[i];
  return Math.sqrt(e / Math.max(1, to - from));
};
const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const db = (x) => 20 * Math.log10(Math.max(1e-12, x));

/** The ends of every knob at once, and each stage at its top on its own. */
const EXTREMES = {
  everything: { noise: 1, noisetype: 2, noisedecay: 2, drive: 36, crush: 1, compress: 1, tilt: 1, smear: 1, smearwidth: 3000 },
  noise: { noise: 1, noisedecay: 2, noisetone: 100, compress: 1, drive: 0 },
  dust: { noise: 1, noisetype: 2, noisetone: 100, compress: 1, drive: 0 },
  smear: { smear: 1, smearwidth: 3, drive: 0, compress: 0, noise: 0 },
  compress: { compress: 1, drive: 0, noise: 0 },
  lowtilt: { tilt: -1, drive: 36, compress: 1 },
};

test('silence in is silence out, at the defaults, every preset and every extreme', () => {
  const quiet = new Float32Array(SR / 2);
  for (const [name, values] of Object.entries({ defaults: {}, ...GRIT.presets, ...EXTREMES })) {
    const [l, r] = run(values, quiet);
    assert.equal(peak(l) + peak(r), 0, `${name} made a sound from silence`);
  }
});

test('the noise follows the signal: it hangs on for Noise Decay and then stops', () => {
  // A quarter second of tone, then silence.
  const n = SR;
  const input = new Float32Array(n);
  input.set(sine(220, 0.25, SR / 4));
  const only = { noise: 1, drive: 0, compress: 0 };
  const [short] = run({ ...only, noisedecay: 0.01 }, input);
  const [long] = run({ ...only, noisedecay: 1 }, input);
  // 250 ms after the tone stops: gone with a short decay, still there with a long one.
  const after = [SR / 2, SR / 2 + SR / 10];
  assert.ok(rms(short, ...after) < 1e-6, `a 10 ms decay left noise at ${db(rms(short, ...after)).toFixed(1)} dB`);
  assert.ok(rms(long, ...after) > 0.01, `a 1 s decay left only ${db(rms(long, ...after)).toFixed(1)} dB`);
  // And the noise is there while the tone is: more than the tone alone.
  const [clean] = run({ ...only, noise: 0 }, input);
  assert.ok(rms(short, 2000, SR / 4) > rms(clean, 2000, SR / 4) * 1.05);
});

test('each noise type is a different noise, and dust gets denser as the signal gets louder', () => {
  const input = sine(220, 0.25, SR / 2);
  const [clean] = run({ noise: 0, drive: 0, compress: 0 }, input);
  const noiseOf = (values, x = input) => {
    const [out] = run({ noise: 1, drive: 0, compress: 0, ...values }, x);
    const [dry] = run({ noise: 0, drive: 0, compress: 0 }, x);
    return out.map((v, i) => v - dry[i]);
  };
  const types = [0, 1, 2].map((noisetype) => noiseOf({ noisetype }));
  for (const t of types) assert.ok(rms(t) > 1e-3, 'a noise type was silent');
  for (let a = 0; a < 3; a++) for (let b = a + 1; b < 3; b++) {
    let differs = 0;
    for (let i = 0; i < clean.length; i++) differs = Math.max(differs, Math.abs(types[a][i] - types[b][i]));
    assert.ok(differs > 1e-2, `noise types ${a} and ${b} are the same noise`);
  }
  // Dust: four times the signal, more than four times the noise - the clicks come more often too.
  const quiet = noiseOf({ noisetype: 2 }, sine(220, 0.05, SR / 2));
  const loud = noiseOf({ noisetype: 2 }, sine(220, 0.2, SR / 2));
  assert.ok(rms(loud) / rms(quiet) > 6, `dust rose only ${(rms(loud) / rms(quiet)).toFixed(2)}x for 4x the signal`);
});

test('the smear spreads the signal into noise, with a line of its own on each side', () => {
  const input = sine(440, 0.25, SR / 2);
  const [l, r] = run({ smear: 1, smearwidth: 200, noise: 0, drive: 0, compress: 0 }, input);
  const [dry] = run({ smear: 0, noise: 0, drive: 0, compress: 0 }, input);
  let differs = 0;
  let sides = 0;
  for (let i = 0; i < l.length; i++) {
    differs = Math.max(differs, Math.abs(l[i] - dry[i]));
    sides = Math.max(sides, Math.abs(l[i] - r[i]));
  }
  assert.ok(differs > 0.05, 'Smear at one changed nothing');
  assert.ok(sides > 0.05, 'the two sides were smeared by the same line');
});

test('Crush is off at zero, and each mode throws away what it says', () => {
  const input = sine(101, 0.5, SR / 2);
  const base = { noise: 0, compress: 0, drive: 0 };
  const [off] = run({ ...base, crush: 0 }, input);
  const [offOther] = run({ ...base, crush: 0, crushmode: 0 }, input);
  assert.deepEqual(off, offOther, 'Crush Mode changed the sound with Crush at zero');
  const outs = [0, 1, 2].map((crushmode) => run({ ...base, crush: 1, crushmode }, input)[0]);
  for (const out of outs) {
    let differs = 0;
    for (let i = 0; i < out.length; i++) differs = Math.max(differs, Math.abs(out[i] - off[i]));
    assert.ok(differs > 0.05, 'a crush mode changed nothing');
  }
  // The rate mode at the top holds at about 1 kHz: a step every forty-eight samples or so.
  const rate = outs[1];
  let steps = 0;
  for (let i = SR / 4; i < SR / 2; i++) if (Math.abs(rate[i] - rate[i - 1]) > 2e-3) steps++;
  const perSecond = steps * 4;
  assert.ok(perSecond > 700 && perSecond < 1400, `expected about 1000 steps a second, measured ${perSecond}`);
});

test('Compress is off at zero, and above it brings the quiet up toward the loud', () => {
  // Loud and quiet halves.
  const n = SR;
  const input = Float32Array.from(sine(220, 1, n), (v, i) => v * (i < n / 2 ? 0.5 : 0.05));
  const base = { noise: 0, drive: 0 };
  const spread = (values) => {
    const [out] = run({ ...base, ...values }, input);
    return db(rms(out, SR / 10, n / 2)) - db(rms(out, n / 2 + SR / 10, n));
  };
  const open = spread({ compress: 0 });
  const squeezed = spread({ compress: 1 });
  assert.ok(open > 19, `uncompressed, the halves were only ${open.toFixed(1)} dB apart`);
  assert.ok(squeezed < open - 10, `compressed, the halves were still ${squeezed.toFixed(1)} dB apart`);
});

test('Tilt moves the dirt between the bands, not the level', () => {
  const pinkSource = new HissPink(5);
  const pink = Float32Array.from({ length: SR }, () => (pinkSource.next() / 1.72) * 0.15);
  const levels = [-1, -0.5, 0, 0.5, 1].map((tilt) => db(rms(run({ tilt, noise: 0, compress: 0 }, pink)[0], SR / 4)));
  const range = Math.max(...levels) - Math.min(...levels);
  assert.ok(range < 1.5, `pink noise moved ${range.toFixed(2)} dB across Tilt: ${levels.map((l) => l.toFixed(1)).join(', ')}`);
  // On a bass alone, up eases it and down pushes it.
  const bass = sine(80, 0.25, SR);
  const at = (tilt) => db(rms(run({ tilt, noise: 0, compress: 0, drive: 0 }, bass)[0], SR / 4));
  assert.ok(at(1) < at(0) - 6 && at(-1) > at(0) + 1, 'Tilt did not move the low band');
});

// The defaults and the presets stay a decibel under full scale on a full-scale input. The extremes
// are allowed to touch it: Smear at one adds level by design, the curve holds it at about full
// scale, and the oversampler's filter rings a little past that - half a decibel at most.
test('nothing it ships clips on a hot signal, and the extremes stay near full scale', () => {
  // A full-scale bass, and hits with noise in them.
  const n = SR;
  const bass = sine(55, 0.99, n);
  const hits = Float32Array.from({ length: n }, (_, i) => {
    const t = (i / SR) % 0.25;
    return Math.exp(-t * 30) * Math.sin((2 * Math.PI * 60 * i) / SR) * 0.95;
  });
  const shipped = { defaults: {}, ...GRIT.presets };
  for (const [name, values] of Object.entries({ ...shipped, ...EXTREMES })) {
    const ceiling = name in shipped ? -1 : 1;
    for (const [what, input] of [['bass', bass], ['hits', hits]]) {
      const [l, r] = run(values, input, Float32Array.from(input, (v) => v * 0.9));
      const loudest = db(Math.max(peak(l), peak(r)));
      assert.ok(loudest < ceiling, `${name} on ${what} peaked at ${loudest.toFixed(1)} dBFS`);
    }
  }
});

test('a number that cannot be played is let go of, and the device plays on', () => {
  const fx = new GritProcessor(SR);
  const params = {};
  for (const p of GRIT.params) params[p.id] = p.default;
  const bad = new Float32Array(128).fill(NaN);
  const good = sine(220, 0.25, 128);
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  fx.process([bad, bad], [outL, outR], 128, params);
  for (let k = 0; k < 4; k++) fx.process([good, good], [outL, outR], 128, params);
  assert.ok(outL.every(Number.isFinite) && outR.every(Number.isFinite), 'still putting out NaN after the input recovered');
  assert.ok(peak(outL) > 1e-3, 'silent after the input recovered');
});
