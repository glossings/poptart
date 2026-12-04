// The Grain Echo effect: a delay whose repeats are grains.
//
// A grain pitched up reads the buffer faster than it is being written, so it gains on the write
// head for its whole life. If it started too close, it would pass the head and go on reading
// what was written a whole buffer ago - four seconds of the past, heard as a ghost of something
// long gone. And nothing that cannot be played may stay in the buffer to come round again.

import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultValues } from './src/descriptor.mjs';
import { GRAINECHO, GrainEchoProcessor, grainEchoCloud, snapToScale } from './src/devices/grainecho.mjs';
import { parseScaleName } from '../pattern-core/src/notes.mjs';

const SR = 48000;
const BLOCK = 128;

function run(input, params, scale = null) {
  const fx = new GrainEchoProcessor(SR);
  if (scale) fx.loadShape('scale', 1, scale);
  const full = { ...defaultValues(GRAINECHO), ...params, ...(scale ? { scale: 1 } : {}) };
  const outL = new Float32Array(input.length);
  const outR = new Float32Array(input.length);
  for (let at = 0; at < input.length; at += BLOCK) {
    const n = Math.min(BLOCK, input.length - at);
    const x = input.subarray(at, at + n);
    fx.process([x, x], [outL.subarray(at, at + n), outR.subarray(at, at + n)], n, full);
  }
  return outL;
}

const peakIn = (x, from, to) => {
  let m = 0;
  for (let i = from; i < to; i++) m = Math.max(m, Math.abs(x[i]));
  return m;
};

test('a grain pitched up never reads past the write head into audio seconds old', () => {
  // Half a second of sound, then silence. Two octaves up with half-second grains, each one
  // covers two seconds of buffer in half a second of time; it has to start far enough back to
  // finish behind the head. Once the sound is further back than any grain reaches, the echo is
  // silent - it must not come back from the far end of the buffer.
  const input = new Float32Array(7 * SR);
  for (let i = 0; i < SR / 2; i++) input[i] = Math.sin((2 * Math.PI * 330 * i) / SR) * 0.8;
  const out = run(input, { pitch: 24, random: 0, size: 500, time: 0.01, spray: 0, feedback: 0, mix: 1 });
  assert.ok(peakIn(out, 0, 2 * SR) > 0.01, 'the sound should have been echoed at all');
  const ghost = peakIn(out, Math.round(2.6 * SR), 7 * SR);
  assert.ok(ghost < 1e-6, `after the sound has gone, the echo still reads ${ghost.toFixed(4)} from the far end of the buffer`);
});

test('a number nobody can play does not stay in the feedback', () => {
  const input = new Float32Array(3 * SR);
  for (let i = 0; i < input.length; i++) input[i] = Math.sin((2 * Math.PI * 220 * i) / SR) * 0.5;
  input[1000] = NaN;
  const out = run(input, { feedback: 0.9, mix: 0.5 });
  for (let i = SR; i < input.length; i++) assert.ok(Number.isFinite(out[i]), `sample ${i} was ${out[i]}`);
});

/** Two seconds of a pulsed tone, then four of silence. */
function pulses() {
  const input = new Float32Array(6 * SR);
  for (let i = 0; i < 2 * SR; i++) {
    const t = i / SR;
    input[i] = 0.5 * Math.sin(2 * Math.PI * 220 * t) * (Math.sin(2 * Math.PI * 2 * t) > 0 ? 1 : 0);
  }
  return input;
}

const stats = (x, from, to) => {
  let sum = 0;
  let energy = 0;
  for (let i = from; i < to; i++) { sum += x[i]; energy += x[i] * x[i]; }
  return { dc: sum / (to - from), rms: Math.sqrt(energy / (to - from)) };
};

test('a dense cloud fed back hard stays bounded, carries no offset and dies away', () => {
  const input = pulses();
  for (const params of [
    { size: 500, density: 200, feedback: 0.95 },
    { size: 300, density: 100, feedback: 0.8, mix: 1 },
    { size: 200, density: 50, feedback: 0.95, pitch: -12 },
  ]) {
    const out = run(input, params);
    const what = JSON.stringify(params);
    assert.ok(peakIn(out, 0, out.length) < 0.98, `${what} peaked at ${peakIn(out, 0, out.length)}`);
    assert.ok(Math.abs(stats(out, 0, out.length).dc) < 0.005, `${what} left an offset`);
    assert.ok(peakIn(out, 5 * SR, 6 * SR) < 1e-3, `${what} is still sounding seconds after its input stopped`);
  }
});

test('more grains overlapping is not a louder echo', () => {
  const input = pulses();
  const wet = (density) => stats(run(input, { size: 200, density, spray: 0, feedback: 0, mix: 1 }), 0, 2 * SR).rms;
  const sparse = wet(10);
  for (const density of [40, 100, 200]) assert.ok(wet(density) <= sparse * 1.1, `at ${density} Hz the wet is ${wet(density)} against ${sparse}`);
});

test('a dense cloud repitched is as loud as it is at no pitch', () => {
  // Thirty grains overlapping, all reading the same place at no pitch. Any pitch sets them
  // drifting apart and they cancel - a tenth of a semitone was enough to lose most of the echo.
  const input = new Float32Array(3 * SR);
  for (let i = 0; i < input.length; i++) input[i] = 0.3 * (((i * 220 / SR) % 1) * 2 - 1);
  const wet = (pitch) => stats(run(input, { time: 0.02, size: 300, density: 97, spray: 0, feedback: 0, mix: 1, pitch }), SR, 3 * SR).rms;
  const level = wet(0);
  for (const pitch of [0.05, 0.1, 0.5, 1, 3, 12, -0.1, -12]) {
    const db = 20 * Math.log10(wet(pitch) / level);
    assert.ok(Math.abs(db) < 3, `at ${pitch} st the echo is ${db.toFixed(1)} dB from its level at no pitch`);
  }
});

// ---- Scale and Random Size ---------------------------------------------------------------------

/** A scale as the scheduler hands one over: [root, period, interval...], as floats. */
const scaleTable = (name) => {
  const { rootMidi, intervals, period } = parseScaleName(name);
  return Float32Array.from([rootMidi, period, ...intervals]);
};

/** Whether `st` is a step of the scale, counted from its root, give or take rounding. */
const onScale = (st, table) => {
  const period = table[1];
  for (let i = 2; i < table.length; i++) {
    const k = Math.round((st - table[i]) / period);
    if (Math.abs(table[i] + k * period - st) < 1e-6) return true;
  }
  return false;
};

/** Runs a sample at a time, handing every grain to `seen` as it starts: its length and rate. */
function grainsOf(input, params, scale, seen) {
  const fx = new GrainEchoProcessor(SR);
  if (scale) fx.loadShape('scale', 1, scale);
  const full = { ...defaultValues(GRAINECHO), ...params, ...(scale ? { scale: 1 } : {}) };
  const out = [new Float32Array(1), new Float32Array(1)];
  for (let i = 0; i < input.length; i++) {
    const x = input.subarray(i, i + 1);
    fx.process([x, x], out, 1, full);
    for (const g of fx.grains) if (g.on && g.at === 1) seen(g);
  }
}

/** FNV-1a over the bytes of the output, to hold it to what it was. */
function hash(arrays) {
  let h = 0x811c9dc5;
  for (const a of arrays) {
    for (const b of new Uint8Array(a.buffer, a.byteOffset, a.byteLength)) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h.toString(16);
}

test('with no scale and no Random Size, the echo is sample for sample what it was before either', () => {
  // The hashes are of the output of the processor as it stood before Scale and Random Size.
  const input = new Float32Array(2 * SR);
  for (let i = 0; i < input.length; i++) input[i] = 0.4 * Math.sin(2 * Math.PI * 220 * i / SR) * (i % 24000 < 6000 ? 1 : 0);
  for (const [params, before] of [
    [{}, 'd112c2a5'],
    [{ pitch: 7, random: 12, spray: 0.5, feedback: 0.7, spread: 1, mix: 1 }, 'f82101d8'],
  ]) {
    // And a scale loaded but not pointed at, or a slot nothing was loaded into, is no scale.
    for (const [loaded, scale] of [[false, 0], [true, 0], [false, 1]]) {
      const fx = new GrainEchoProcessor(SR);
      if (loaded) fx.loadShape('scale', 1, Float32Array.from([60, 12, 0, 2, 3, 5, 7, 8, 10]));
      const full = { ...defaultValues(GRAINECHO), ...params, scale, randomsize: 0 };
      const L = new Float32Array(input.length);
      const R = new Float32Array(input.length);
      for (let at = 0; at < input.length; at += BLOCK) {
        const x = input.subarray(at, at + BLOCK);
        fx.process([x, x], [L.subarray(at, at + BLOCK), R.subarray(at, at + BLOCK)], BLOCK, full);
      }
      assert.equal(hash([L, R]), before, `${JSON.stringify(params)}  with a scale ${loaded ? '' : 'not '}loaded and Scale at ${scale}`);
    }
  }
});

test('a transposition snaps to the nearest step of the scale from its root, the lower one on a tie', () => {
  const minor = scaleTable('c minor');
  for (const [st, want] of [[0, 0], [1, 0], [1.01, 2], [4, 3], [6, 5], [6.2, 7], [9, 8], [11, 10], [11.01, 12], [-1, -2], [-3.4, -4], [13, 12], [23.9, 24], [-12, -12]]) {
    assert.equal(snapToScale(st, minor), want, `${st} st in C minor`);
  }
  // The root's own note does not move it: D minor is the same intervals.
  assert.equal(snapToScale(4, scaleTable('d minor')), 3);
  // Off the 12-tone grid: 31 steps to the octave, and fifths alone.
  const edo = scaleTable('31edo major');
  assert.ok(Math.abs(snapToScale(2, edo) - 1.935483870967742) < 1e-6);
  assert.ok(Math.abs(snapToScale(-1, edo) - (10.838709677419354 - 12)) < 1e-6);
  const fifths = scaleTable('702. 1200.');
  assert.ok(Math.abs(snapToScale(6, fifths) - 7.02) < 1e-6);
  assert.ok(Math.abs(snapToScale(-6, fifths) - (7.02 - 12)) < 1e-6);
  // Anything that is not a scale leaves it alone.
  for (const t of [null, Float32Array.from([60, 12]), Float32Array.from([60, 0, 0, 7])]) assert.equal(snapToScale(4.3, t), 4.3);
});

test('on a scale every grain, fed back or not, is transposed to a step of it, on the 12-tone grid and off it', () => {
  const input = new Float32Array(3 * SR);
  for (let i = 0; i < SR / 2; i++) input[i] = 0.4 * Math.sin(2 * Math.PI * 220 * i / SR);
  for (const [name, params] of [
    ['c minor', { pitch: 0, random: 12 }],
    ['c minor', { pitch: 12, random: 12, feedback: 0.6 }],
    ['e minor pentatonic', { pitch: -5, random: 7, feedback: 0.4 }],
    ['31edo major', { pitch: 3, random: 12, feedback: 0.6 }],
    ['702. 1200.', { random: 12 }],
  ]) {
    const table = scaleTable(name);
    const steps = new Set();
    let n = 0;
    grainsOf(input, { ...params, size: 60, density: 60, time: 0.05 }, table, (g) => {
      const st = 12 * Math.log2(g.rate);
      assert.ok(onScale(st, table), `${name}: a grain at ${st.toFixed(4)} st`);
      steps.add(st.toFixed(3));
      n += 1;
    });
    assert.ok(n > 100, `${name}: only ${n} grains`);
    assert.ok(steps.size >= 3, `${name}: the grains landed on only ${[...steps]}`);
  }
});

test('Random Size spreads the grains evenly on a log scale from Size / (1 + 3r) to Size * (1 + 3r)', () => {
  const input = new Float32Array(20 * SR);
  const size = 100;
  const even = Math.round(size * 0.001 * SR);
  const at0 = [];
  grainsOf(input.subarray(0, 2 * SR), { size, density: 40 }, null, (g) => at0.push(g.len));
  assert.ok(at0.length > 50 && at0.every((len) => len === even), 'at 0 every grain is Size long');
  for (const r of [0.5, 1]) {
    const reach = 1 + 3 * r;
    const lens = [];
    grainsOf(input, { size, density: 40, randomsize: r }, null, (g) => lens.push(g.len));
    const logs = lens.map((len) => Math.log(len / even) / Math.log(reach));
    const lo = Math.min(...logs);
    const hi = Math.max(...logs);
    assert.ok(lo >= -1 - 1e-3 && hi <= 1 + 1e-3, `at ${r}: from ${lo} to ${hi} of the reach`);
    assert.ok(lo < -0.97 && hi > 0.97, `at ${r}: the lengths only reached ${lo} to ${hi}`);
    // Even on the log scale: a quarter of them in each quarter of it.
    for (let q = 0; q < 4; q++) {
      const share = logs.filter((x) => x >= -1 + q * 0.5 && x < -0.5 + q * 0.5).length / logs.length;
      assert.ok(Math.abs(share - 0.25) < 0.05, `at ${r}: ${share} of the grains in quarter ${q}`);
    }
  }
});

test('Random Size does not make the echo louder or quieter', () => {
  const input = new Float32Array(12 * SR);
  for (let i = 0; i < input.length; i++) input[i] = 0.3 * (((i * 220 / SR) % 1) * 2 - 1);
  for (const base of [
    { size: 30, density: 10 },
    { size: 80, density: 20 },
    { size: 150, density: 20, pitch: 7 },
    { size: 300, density: 40 },
    { size: 500, density: 10, random: 12 },
    { time: 0.02, size: 300, density: 97, spray: 0 },
  ]) {
    const wet = (randomsize) => stats(run(input, { ...base, randomsize, feedback: 0, mix: 1 }), SR, input.length).rms;
    const level = wet(0);
    for (const r of [0.25, 0.5, 0.75, 1]) {
      const db = 20 * Math.log10(wet(r) / level);
      assert.ok(Math.abs(db) < 1.5, `${JSON.stringify(base)} at Random Size ${r}: ${db.toFixed(2)} dB`);
    }
  }
});

test('the cloud figure draws the grains on the scale and their lengths varied', () => {
  const base = { time: 0.25, size: 80, density: 20, pitch: 0, random: 12, spray: 0.2, feedback: 0.5, spread: 0.5 };
  // With neither, the picture is the one it always was.
  assert.deepEqual(grainEchoCloud({ ...base, randomsize: 0, scale: null }), grainEchoCloud(base));
  const table = scaleTable('c minor');
  const cloud = grainEchoCloud({ ...base, scale: table, randomsize: 1 });
  const first = cloud.grains.filter((g) => g.repeat === 1);
  assert.ok(first.length > 0 && first.every((g) => onScale(g.st, table)), 'the first repeat is on the scale');
  const lengths = cloud.grains.map((g) => g.length);
  assert.ok(Math.min(...lengths) >= 0.08 / 4 - 1e-9 && Math.max(...lengths) <= 0.08 * 4 + 1e-9);
  assert.ok(Math.max(...lengths) / Math.min(...lengths) > 4, 'the lengths are varied');
});

test('the window\'s cloud reads the scale the Scale control points at', async () => {
  const { figuresFor } = await import('./src/figures.mjs');
  const table = Array.from(scaleTable('c minor'));
  const values = { ...defaultValues(GRAINECHO), random: 12, scale: 1 };
  const [on] = figuresFor(GRAINECHO, 'random', values, { lists: { scale: { 1: table } } });
  const [off] = figuresFor(GRAINECHO, 'random', { ...values, scale: 0 }, { lists: { scale: { 1: table } } });
  const first = (f) => f.grains.filter((g) => g.repeat === 1);
  assert.ok(first(on).every((g) => onScale(g.st, table)), 'pointed at the scale, the grains are on it');
  assert.ok(!first(off).every((g) => onScale(g.st, table)), 'at none, they are left as drawn');
});

// ---- Follow Pitch ------------------------------------------------------------------------------

import { yinLag } from './src/dsp/yin.mjs';

/** A plain run with the scale in slot 1 and the Scale control on it, both channels out. */
function runScaled(input, params, table) {
  const fx = new GrainEchoProcessor(SR);
  fx.loadShape('scale', 1, table);
  const full = { ...defaultValues(GRAINECHO), ...params, scale: 1 };
  const L = new Float32Array(input.length);
  const R = new Float32Array(input.length);
  for (let at = 0; at < input.length; at += BLOCK) {
    const n = Math.min(BLOCK, input.length - at);
    const x = input.subarray(at, at + n);
    fx.process([x, x], [L.subarray(at, at + n), R.subarray(at, at + n)], n, full);
  }
  return [L, R];
}

/** The pitches heard from `from` to `to`, as MIDI notes, by YIN every 10 ms: the 10th and 90th percentile. */
function heardRange(x, from, to) {
  const L = 1000;
  const ring = new Float64Array(4096);
  const cm = new Float64Array(L + 1);
  const win = new Float64Array(2 * L);
  const got = [];
  for (let c = from + 2 * L; c < to; c += 480) {
    for (let j = 0; j < 2 * L; j++) ring[(c - 2 * L + j) & 4095] = x[c - 2 * L + j];
    const lag = yinLag(ring, 4095, c, L, 20, cm, win);
    if (lag > 0) got.push(69 + 12 * Math.log2(SR / lag / 440));
  }
  got.sort((a, b) => a - b);
  return got.length ? [got[Math.floor(0.1 * (got.length - 1))], got[Math.floor(0.9 * (got.length - 1))]] : null;
}

/** Whether a MIDI note is within a third of a semitone of a note of the scale, absolute. */
const inKey = (midi, table) => {
  const st = midi - table[0];
  return Math.abs(snapToScale(st, table) - st) < 0.33;
};

test('Follow Pitch keeps every pass of the feedback in key, from a note off the root', () => {
  // D, which is not in C minor pentatonic, a fifth of a second, then fed back at 0.7 a third (or
  // a tone down) at a time. Snapping the interval, the passes go D F Ab B D - out of key from the
  // second. Following, each pass lands on the scale's notes: F G Bb C Eb, and F Eb C Bb G.
  const table = scaleTable('c minor pentatonic');
  for (const [note, pitch] of [[74, 3], [79, -2]]) {
    const input = new Float32Array(3 * SR);
    const f0 = 440 * Math.pow(2, (note - 69) / 12);
    for (let i = 0; i < 0.2 * SR; i++) input[i] = 0.4 * Math.sin(2 * Math.PI * f0 * i / SR) * Math.sin(Math.PI * i / (0.2 * SR));
    const passes = (followpitch) => {
      const [out] = runScaled(input, { time: 0.3, size: 100, density: 10, pitch, random: 0, spray: 0, feedback: 0.7, mix: 1, followpitch }, table);
      return [1, 2, 3, 4, 5].map((g) => heardRange(out, Math.round(g * 0.35 * SR), Math.round((g * 0.35 + 0.2) * SR)));
    };
    const following = passes(1);
    following.forEach((range, g) => {
      assert.ok(range, `${note} ${pitch}: pass ${g + 1} is silent`);
      for (const midi of range) assert.ok(inKey(midi, table), `${note} by ${pitch}: pass ${g + 1} is at ${range.map((m) => m.toFixed(2))}`);
    });
    // And snapping only the interval would not have been.
    assert.ok(passes(0).some((range) => range && !inKey(range[0], table)), `${note} by ${pitch}: the intervals stayed in key anyway`);
  }
});

test('Follow Pitch falls back to snapping the interval on sound with no pitch', () => {
  // Noise, and hits that are mostly noise: no grain finds a pitch, so the echo is the one that
  // snapping the interval makes, sample for sample.
  let seed = 1;
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed / 4294967296) * 2 - 1; };
  const noise = new Float32Array(3 * SR);
  for (let i = 0; i < noise.length; i++) noise[i] = 0.3 * rnd();
  const hits = new Float32Array(3 * SR);
  for (let i = 0; i < hits.length; i++) {
    const k = i % 24000;
    hits[i] = k < 4800 ? 0.6 * Math.exp(-k / 1500) * (rnd() + Math.sin(2 * Math.PI * 60 * (k / SR) * Math.exp(-k / 3000))) : 0;
  }
  const table = scaleTable('c minor');
  for (const input of [noise, hits]) {
    const params = { random: 12, feedback: 0.6 };
    const [onL, onR] = runScaled(input, { ...params, followpitch: 1 }, table);
    const [offL, offR] = runScaled(input, { ...params, followpitch: 0 }, table);
    assert.equal(hash([onL, onR]), hash([offL, offR]));
  }
});

test('with Follow Pitch off, the echo is sample for sample the interval snapping', () => {
  // The hash of the output with interval snapping alone, before Follow Pitch was added.
  const input = new Float32Array(3 * SR);
  for (let i = 0; i < input.length; i++) input[i] = 0.4 * Math.sin(2 * Math.PI * 293.66 * i / SR) * (i % 24000 < 8000 ? 1 : 0);
  const [L, R] = runScaled(input, { random: 12, feedback: 0.7, randomsize: 0.5, followpitch: 0 }, scaleTable('c minor'));
  assert.equal(hash([L, R]), 'ba463d22');
});
