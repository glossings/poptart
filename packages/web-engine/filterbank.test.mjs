// The filter bank under Filterbank and Resonator: the moving picture (scroll, ripple, random), the bands, the
// lists a pattern lays over them, and what the Resonator is tuned to.

import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { SNAPSHOTS_PER_CELL, ShapeField, filterWeight, listLevel, pitchHz } from './src/dsp/filterbank.mjs';
import { FILTERBANK, FilterbankProcessor } from './src/devices/filterbank.mjs';
import { RESONATOR, ResonatorProcessor, resonatorSoftClip } from './src/devices/resonator.mjs';
import { decodeWav } from './src/dsp/wavfile.mjs';
import { spareListSlot } from './src/engine/web-audio-engine.mjs';
import { parseScaleName } from '../pattern-core/src/notes.mjs';

const SR = 48000;

/** A field of n cells run for `seconds`, Shape from `shape(t)`; calls `look(sample, field)` each sample. */
function runField(n, settings, seconds, shape, look, sr = SR) {
  const f = new ShapeField();
  f.ensure(n);
  const { mode = 0, scroll = 0, where = 0, speed = 0, damping = 0, stereo = 0, rate = 0, depth = 0 } = settings;
  f.setup(n, sr, mode, scroll, where, speed, damping, stereo);
  const frames = Math.round(seconds * sr);
  for (let i = 0; i < frames; i++) {
    f.tick(shape(i / sr), rate, depth);
    look?.(i, f);
  }
  return f;
}

/** When each cell first crossed `level`, in seconds (Infinity for one that never did). */
function arrivals(n, settings, seconds, shape, level, side = 'lvL', sr = SR) {
  const when = new Array(n).fill(Infinity);
  runField(n, settings, seconds, shape, (i, f) => {
    for (let k = 0; k < n; k++) if (when[k] === Infinity && f.cells[side][k] >= level) when[k] = i / sr;
  }, sr);
  return when;
}

const defaults = (d) => Object.fromEntries(d.params.map((p) => [p.id, p.default]));

/** A device run over `input` (a function of time, or white noise), block by block. */
function play(Processor, descriptor, params, seconds, { input = null, shapes = [], notes = [], sr = SR, later = null, setup = null } = {}) {
  const fx = new Processor(sr);
  setup?.(fx);
  for (const s of shapes) fx.loadShape(s.param, s.slot, s.table);
  const frames = Math.round(seconds * sr);
  // `later` changes some controls from a block on: { at: seconds, params }.
  let now = { ...defaults(descriptor), ...params };
  const outL = new Float32Array(frames);
  const outR = new Float32Array(frames);
  let seed = 1;
  const noise = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1; };
  let nextNote = 0;
  for (let at = 0; at < frames; at += 128) {
    const n = Math.min(128, frames - at);
    const l = new Float32Array(128);
    const r = new Float32Array(128);
    for (let i = 0; i < n; i++) {
      const v = input ? input((at + i) / sr) : noise() * 0.5;
      l[i] = v;
      r[i] = v;
    }
    while (nextNote < notes.length && notes[nextNote].at * sr < at + n) {
      const one = notes[nextNote++];
      if (one.velocity > 0) fx.noteOn(one.note, one.velocity, one.at);
      else fx.noteOff(one.note, one.at);
    }
    const ol = new Float32Array(128);
    const or = new Float32Array(128);
    if (later && at >= later.at * sr) now = { ...now, ...later.params };
    fx.process([l, r], [ol, or], n, now, null, at / sr);
    outL.set(ol.subarray(0, n), at);
    outR.set(or.subarray(0, n), at);
  }
  return { fx, outL, outR };
}

const rms = (x, from = 0, to = x.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
};

// ---- scroll ------------------------------------------------------------------------------------

test('scroll: band k shows what Shape was k bands ago, at the speed asked for', () => {
  const n = 9;
  const speed = 100; // bands per second
  const t0 = 0.05;
  const when = arrivals(n, { mode: 0, scroll: speed }, 0.2, (t) => (t >= t0 ? 1 : 0), 0.5);
  for (let k = 0; k < n; k++) {
    assert.ok(Math.abs(when[k] - (t0 + k / speed)) < 1.5 / speed, `band ${k} saw the step at ${when[k]}, not ${t0 + k / speed}`);
  }
  for (let k = 1; k < n; k++) assert.ok(when[k] > when[k - 1], 'the step travels upwards in order');
});

test('scroll: a negative speed runs the other way, from the top band down', () => {
  const n = 7;
  const when = arrivals(n, { mode: 0, scroll: -60 }, 0.3, (t) => (t >= 0.02 ? 1 : 0), 0.5);
  assert.ok(when[n - 1] < when[0], 'the top band hears it first');
  for (let k = 0; k < n - 1; k++) assert.ok(when[k] > when[k + 1]);
});

test('scroll: Stereo at 1 mirrors the right side, and at 0 the two sides are one picture', () => {
  const n = 8;
  const shape = (t) => (t >= 0.02 ? 1 : 0);
  const left = arrivals(n, { mode: 0, scroll: 80, stereo: 1 }, 0.25, shape, 0.5, 'lvL');
  const right = arrivals(n, { mode: 0, scroll: 80, stereo: 1 }, 0.25, shape, 0.5, 'lvR');
  for (let k = 0; k < n; k++) assert.equal(right[k], left[n - 1 - k]);
  const same = arrivals(n, { mode: 0, scroll: 80, stereo: 0 }, 0.25, shape, 0.5, 'lvR');
  assert.deepEqual(same, arrivals(n, { mode: 0, scroll: 80 }, 0.25, shape, 0.5, 'lvL'));
});

test('scroll: the past takes the same memory at every speed, so many snapshots a band', () => {
  const slow = runField(16, { mode: 0, scroll: 0.5 }, 0.1, () => 0.3);
  const fast = runField(16, { mode: 0, scroll: 64 }, 0.1, () => 0.3);
  assert.equal(slow.past.cap, fast.past.cap);
  assert.equal(slow.past.cap, 16 * SNAPSHOTS_PER_CELL + 2);
});

/** How far, in dB, cell `k`'s level swings over the last `span` seconds of a run. */
function cellSwing(n, settings, seconds, shape, k, span = 1) {
  let lo = Infinity;
  let hi = 0;
  runField(n, settings, seconds, shape, (i, f) => {
    if (i < (seconds - span) * SR) return;
    lo = Math.min(lo, f.cells.lvL[k]);
    hi = Math.max(hi, f.cells.lvL[k]);
  });
  return 20 * Math.log10(hi / lo);
}

test('scroll: an lfo on Shape moves every band by its whole swing, not folded down to the speed', () => {
  // Shape between 0.1 and 1, 20 dB. At 8 bands a second a 4 Hz lfo was sampled twice a cycle, on
  // the same two points, and the bands did not move at all.
  for (const [hz, least] of [[0.25, 19.5], [1, 19.5], [4, 19.5], [12, 19], [20, 18]]) {
    const lfo = (t) => 0.55 + 0.45 * Math.sin(2 * Math.PI * hz * t);
    for (const k of [3, 10]) {
      const swing = cellSwing(16, { mode: 0, scroll: 8 }, 3 + 1 / hz, lfo, k, Math.max(1, 1 / hz));
      assert.ok(swing > least, `${hz} Hz lfo, band ${k}: ${swing.toFixed(1)} dB`);
    }
  }
  // And at a slow speed too.
  const slow = cellSwing(16, { mode: 0, scroll: 1 }, 18, (t) => 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t), 10);
  assert.ok(slow > 19.5, `4 Hz lfo at 1 band a second: ${slow.toFixed(1)} dB`);
});

// ---- ripple ------------------------------------------------------------------------------------

test('ripple: a strike at the bottom travels up the bank at the wave speed', () => {
  const n = 41;
  const speed = 400;
  const when = arrivals(n, { mode: 1, speed, where: 0, damping: 0 }, 0.12, (t) => (t >= 0.001 && t < 0.005 ? 1 : 0), 0.05);
  for (const k of [10, 20, 30]) {
    const expected = 0.001 + k / speed;
    assert.ok(Math.abs(when[k] - expected) < 0.35 * expected + 0.005, `band ${k}: ${when[k]} against ${expected}`);
  }
  assert.ok(when[10] < when[20] && when[20] < when[30]);
});

test('ripple: the ends reflect - a ripple that reached the top comes back down', () => {
  const n = 61;
  const speed = 400;
  // A smooth bump at the bottom: band 10 sees it go past on the way up, then again once it has
  // bounced off the top, (60 - 10) * 2 bands later.
  const bump = (t) => (t >= 0.001 && t < 0.021 ? 0.5 - 0.5 * Math.cos((2 * Math.PI * (t - 0.001)) / 0.02) : 0);
  const out = { at: 0, v: 0 };
  const back = { at: 0, v: 0 };
  runField(n, { mode: 1, speed, where: 0, damping: 0 }, 0.4, bump, (i, f) => {
    const t = i / SR;
    const v = f.cells.uL[10];
    if (t < 0.1 && v > out.v) { out.v = v; out.at = t; }
    if (t > 0.15 && v > back.v) { back.v = v; back.at = t; }
  });
  const expected = out.at + (2 * (60 - 10)) / speed;
  assert.ok(back.v > 0.3 * out.v, `the echo is ${back.v} against ${out.v}`);
  assert.ok(Math.abs(back.at - expected) < 0.15 * expected, `the echo came back at ${back.at}, not ${expected}`);
});

test('ripple: damping makes ripples die sooner, and a held Shape settles the whole bank', () => {
  const n = 31;
  const swing = (damping) => {
    let peak = 0;
    runField(n, { mode: 1, speed: 300, where: 0, damping }, 0.15, (t) => (t >= 0.001 && t < 0.004 ? 1 : 0), (i, f) => {
      if (i > SR * 0.05) peak = Math.max(peak, Math.abs(f.cells.uL[25]));
    });
    return peak;
  };
  const light = swing(0.01);
  const heavy = swing(0.3);
  assert.ok(heavy < light * 0.5, `damped ${heavy} against ${light}`);
  const f = runField(n, { mode: 1, speed: 300, where: 0.5, damping: 0.2 }, 2, () => 0.6);
  for (let k = 0; k < n; k++) assert.ok(Math.abs(f.cells.lvL[k] - 0.6) < 1e-3, `cell ${k} settled at ${f.cells.lvL[k]}`);
});

test('ripple: Stereo strikes the right side at the mirror of Where', () => {
  const n = 21;
  const shape = (t) => (t >= 0.001 && t < 0.004 ? 1 : 0);
  const right = arrivals(n, { mode: 1, speed: 400, where: 0, damping: 0.05, stereo: 1 }, 0.1, shape, 0.05, 'lvR');
  assert.ok(right[n - 1] < right[0], 'the right side is struck at the top');
});

test('ripple is stable at every extreme: any wave speed, no damping or full, any sample rate', () => {
  for (const sr of [8000, 44100, 192000]) {
    for (const speed of [0, 1, 1e3, 1e5, 1e7]) {
      for (const damping of [0, 0.5, 1]) {
        let worst = 0;
        const f = runField(64, { mode: 1, speed, where: 0.37, damping }, 0.05, (t) => Math.sin(2 * Math.PI * 97 * t) * 0.5 + 0.5, (i, fld) => {
          for (let k = 0; k < 64; k++) worst = Math.max(worst, Math.abs(fld.cells.uL[k]));
        }, sr);
        assert.ok(f.playable(), `sr ${sr} speed ${speed} damping ${damping}: the wave blew up`);
        assert.ok(worst < 50, `sr ${sr} speed ${speed} damping ${damping}: the wave reached ${worst}`);
        // And the step really is under the bound that makes it stable.
        assert.ok(Math.sqrt(f.c2) <= Math.SQRT1_2 + 1e-12);
      }
    }
  }
});

// ---- lists of levels ---------------------------------------------------------------------------

// ---- random ------------------------------------------------------------------------------------

test('random: at Depth 0 every band sits at Shape\'s level', () => {
  runField(12, { mode: 2, rate: 20, depth: 0, stereo: 1 }, 0.2, () => 0.7, (i, f) => {
    for (let k = 0; k < 12; k++) {
      assert.equal(f.cells.lvL[k], 0.7);
      assert.equal(f.cells.lvR[k], 0.7);
    }
  });
});

test('random: at Depth 1 each band moves on its own between silence and Shape\'s level, without a step', () => {
  const n = 16;
  const lo = new Array(n).fill(Infinity);
  const hi = new Array(n).fill(-Infinity);
  const prev = new Float64Array(n);
  let biggestStep = 0;
  const trace = Array.from({ length: n }, () => []);
  runField(n, { mode: 2, rate: 8, depth: 1 }, 4, () => 0.8, (i, f) => {
    for (let k = 0; k < n; k++) {
      const v = f.cells.lvL[k];
      assert.ok(v >= 0 && v <= 0.8 + 1e-12, `band ${k} at ${v}`);
      lo[k] = Math.min(lo[k], v);
      hi[k] = Math.max(hi[k], v);
      if (i > 0) biggestStep = Math.max(biggestStep, Math.abs(v - prev[k]));
      prev[k] = v;
      if (i % 480 === 0) trace[k].push(v);
    }
  });
  for (let k = 0; k < n; k++) assert.ok(hi[k] - lo[k] > 0.5, `band ${k} swung only ${lo[k]}..${hi[k]}`);
  // Smooth: eight points a second moves a band a tiny share of its range in one sample.
  assert.ok(biggestStep < 0.01, `a step of ${biggestStep}`);
  // And each band its own way: no two bands' lines alike.
  for (let a = 0; a < n; a++) {
    for (let b = a + 1; b < n; b++) {
      let d = 0;
      for (let t = 0; t < trace[a].length; t++) d = Math.max(d, Math.abs(trace[a][t] - trace[b][t]));
      assert.ok(d > 0.1, `bands ${a} and ${b} move together`);
    }
  }
});

test('random: Rate is how often a line takes a new point, and the same lines come out every time', () => {
  // Crossings of the middle a second, roughly in proportion to the rate.
  const crossings = (rate) => {
    let count = 0;
    let last = null;
    runField(8, { mode: 2, rate, depth: 1 }, 8, () => 1, (i, f) => {
      const side = f.cells.lvL[3] > 0.5;
      if (last !== null && side !== last) count += 1;
      last = side;
    });
    return count;
  };
  const slow = crossings(1);
  const fast = crossings(8);
  assert.ok(fast > slow * 3, `${slow} crossings at 1 Hz, ${fast} at 8 Hz`);
  const once = runField(8, { mode: 2, rate: 5, depth: 1 }, 1, () => 1);
  const again = runField(8, { mode: 2, rate: 5, depth: 1 }, 1, () => 1);
  assert.deepEqual(Array.from(once.cells.lvL.subarray(0, 8)), Array.from(again.cells.lvL.subarray(0, 8)));
});

test('random: Stereo at 0 is one picture on both sides, at 1 the right side on lines of its own', () => {
  runField(10, { mode: 2, rate: 10, depth: 1, stereo: 0 }, 0.5, () => 1, (i, f) => {
    for (let k = 0; k < 10; k++) assert.equal(f.cells.lvR[k], f.cells.lvL[k]);
  });
  let apart = 0;
  runField(10, { mode: 2, rate: 10, depth: 1, stereo: 1 }, 0.5, () => 1, (i, f) => {
    for (let k = 0; k < 10; k++) apart = Math.max(apart, Math.abs(f.cells.lvR[k] - f.cells.lvL[k]));
  });
  assert.ok(apart > 0.3, `the sides only ${apart} apart`);
});

test('random: Sync takes a new point on a division of the beat, following the tempo', () => {
  // A sixteenth at 120 bpm is 8 points a second: the same lines as Rate at 8 Hz.
  const sync = FILTERBANK.params.find((p) => p.id === 'sync').options.indexOf('1/16');
  const synced = play(FilterbankProcessor, FILTERBANK, { mode: 2, sync, rate: 1, mix: 1 }, 0.3);
  const free = play(FilterbankProcessor, FILTERBANK, { mode: 2, rate: 8, mix: 1 }, 0.3);
  assert.deepEqual(synced.outL, free.outL);
  const slower = play(FilterbankProcessor, FILTERBANK, { mode: 2, rate: 1, mix: 1 }, 0.3);
  assert.notDeepEqual(slower.outL, free.outL);
});

test('a list of levels is one cycle laid across the bank: each band reads the step under its middle', () => {
  const table = Float32Array.from([0, 0.25, 1, 0.25, 0.5, 0, 0.5, 1, 0.5]);
  assert.equal(listLevel(null, 0.3), 1);
  assert.equal(listLevel(table, 0.1), 1);
  assert.equal(listLevel(table, 0.3), 0);
  assert.equal(listLevel(table, 0.9), 0.5);
  assert.equal(listLevel(Float32Array.from([0, 0, 0]), 0.5), 0, 'a cycle of rests is every band at 0');
  // Eight bands under four steps: two each.
  const { fx } = play(FilterbankProcessor, FILTERBANK, { bands: 8, levels: 1 }, 0.01, { shapes: [{ param: 'levels', slot: 1, table: Float32Array.from([0, 0.25, 1, 0.25, 0.5, 0, 0.5, 0.75, 0.5, 0.75, 1, 0.25]) }] });
  assert.deepEqual(Array.from(fx.bank.bands.amp.subarray(0, 8)), [1, 1, 0, 0, 0.5, 0.5, 0.25, 0.25]);
});

test('Filterbank spreads its bands evenly on a log scale and passes a tone at a band more than one between', () => {
  const { fx } = play(FilterbankProcessor, FILTERBANK, { bands: 4, low: 100, high: 1600, width: 0.1 }, 0.01);
  // Four equal shares of 100..1600 Hz: centers at 100 * 16^((k + 0.5) / 4).
  const g = Array.from({ length: 4 }, (_, k) => 100 * 16 ** ((k + 0.5) / 4));
  const tuned = (k) => Math.atan(Math.tan(Math.PI * g[k] / SR)) * SR / Math.PI;
  for (let k = 0; k < 4; k++) assert.ok(Math.abs(tuned(k) - g[k]) < 1e-6);
  const at = (hz) => rms(play(FilterbankProcessor, FILTERBANK, { bands: 4, low: 100, high: 1600, width: 0.1 }, 0.5, { input: (t) => Math.sin(2 * Math.PI * hz * t) }).outL, SR * 0.3);
  assert.ok(at(g[1]) > 5 * at(Math.sqrt(g[1] * g[2])), 'a narrow band rings at its own frequency');
  assert.equal(fx.bank.count, 4);
});

test('Filterbank takes any band count asked for', () => {
  const { fx, outL } = play(FilterbankProcessor, FILTERBANK, { bands: 300 }, 0.02);
  assert.equal(fx.bank.count, 300);
  assert.ok(rms(outL) > 0.01);
});

test('bands added to a running bank carry on from its top band rather than starting silent', () => {
  const f = runField(16, { scroll: 8 }, 0.5, () => 1);
  f.ensure(40);
  f.setup(40, SR, 0, 8, 0, 0, 0, 0);
  f.tick(1);
  for (let k = 0; k < 40; k++) assert.equal(f.cells.lvL[k], 1, `band ${k}`);
});

test('Shape at 0 silences the bank, and Mix 0 is the dry signal exactly', () => {
  const quiet = play(FilterbankProcessor, FILTERBANK, { shape: 0 }, 0.05).outL;
  assert.ok(rms(quiet) < 1e-9);
  const tone = (t) => Math.sin(2 * Math.PI * 440 * t) * 0.5;
  const dry = play(FilterbankProcessor, FILTERBANK, { mix: 0 }, 0.01, { input: tone }).outL;
  for (let i = 0; i < dry.length; i++) assert.equal(dry[i], Math.fround(tone(i / SR)));
});

// ---- the Resonator's tuning --------------------------------------------------------------------

const scaleTable = (name) => {
  const { rootMidi, intervals, period } = parseScaleName(name);
  return Float32Array.from([rootMidi, period, ...intervals]);
};

/** The pitches the Resonator's bands are on this block. */
const bandPitches = (fx) => Array.from(fx.pitch.subarray(0, fx.cellCount));

/** The scale's pitches in the four octaves from C2 (MIDI 36 up to, not including, 84), shifted. */
const inWindow = (classes, shift = 0) => {
  const out = [];
  for (let p = 36; p < 84; p++) if (classes.has(((p % 12) + 12) % 12)) out.push(p + shift);
  return out;
};

test('Resonator: a band on every note of the scale in the four octaves from C2', () => {
  const { fx } = play(ResonatorProcessor, RESONATOR, { scale: 1 }, 0.01, { shapes: [{ param: 'scale', slot: 1, table: scaleTable('D dorian') }] });
  const pitches = bandPitches(fx);
  const dorian = new Set([2, 4, 5, 7, 9, 11, 0]);
  assert.deepEqual(pitches, inWindow(dorian));
  for (let k = 1; k < pitches.length; k++) assert.ok(pitches[k] > pitches[k - 1]);
});

test('Resonator: a microtonal scale is tuned exactly, off the 12-tone grid', () => {
  const table = scaleTable('31edo');
  const { fx } = play(ResonatorProcessor, RESONATOR, { scale: 1 }, 0.01, { shapes: [{ param: 'scale', slot: 1, table }] });
  const pitches = bandPitches(fx);
  // 31 steps to the octave: each band 12/31 of a semitone above the one under it, four octaves of them.
  for (let k = 1; k < pitches.length; k++) assert.ok(Math.abs(pitches[k] - pitches[k - 1] - 12 / 31) < 1e-4);
  assert.equal(pitches.length, 124);
  // Shift moves every band, by a fraction of a semitone too.
  const shifted = bandPitches(play(ResonatorProcessor, RESONATOR, { scale: 1, shift: 0.25 }, 0.01, { shapes: [{ param: 'scale', slot: 1, table }] }).fx);
  const near = shifted.find((p) => p > 60);
  assert.ok(Math.abs(((near - 60.25) / (12 / 31)) - Math.round((near - 60.25) / (12 / 31))) < 1e-3);
});

test('Resonator: with no scale handed over it is on every semitone', () => {
  const pitches = bandPitches(play(ResonatorProcessor, RESONATOR, {}, 0.01).fx);
  for (let k = 1; k < pitches.length; k++) assert.equal(pitches[k] - pitches[k - 1], 1);
});

test('Resonator: as many bands as the scale has notes in four octaves, at any Shift', () => {
  for (const [table, count] of [
    [null, 48],
    [scaleTable('C major'), 28],
    [scaleTable('C minor pentatonic'), 20],
    [Float32Array.from([60, 12, 0, 7]), 8],
  ]) {
    for (const shift of [-24, -7, 0, 0.5, 13, 24]) {
      const shapes = table ? [{ param: 'scale', slot: 1, table }] : [];
      const { fx } = play(ResonatorProcessor, RESONATOR, { scale: table ? 1 : 0, shift }, 0.01, { shapes });
      assert.equal(fx.cellCount, count, `${count} bands at shift ${shift}`);
      assert.equal(fx.bank.count, count);
    }
  }
});

test('Resonator: Shift moves the window with the bands', () => {
  for (const shift of [-20, -5, 12, 24]) {
    const pitches = bandPitches(play(ResonatorProcessor, RESONATOR, { shift }, 0.01).fx);
    assert.deepEqual(pitches, inWindow(new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), shift));
  }
  // -24 would reach under 20 Hz (MIDI 15.49), so the window is slid back up to start there: the
  // same four octaves wide, from E0.
  const low = bandPitches(play(ResonatorProcessor, RESONATOR, { shift: -24 }, 0.01).fx);
  assert.equal(low[0], 16);
  assert.equal(low.length, 48);
  // +24 reaches C4 to the B under C8.
  const top = bandPitches(play(ResonatorProcessor, RESONATOR, { shift: 24 }, 0.01).fx);
  assert.equal(top[0], 60);
  assert.equal(top[top.length - 1], 107);
});

/** Band `i`'s damping (1/Q), back out of a1 = 1 / (1 + g (g + k)). */
const bandDampingOf = (fx, i) => {
  const b = fx.bank.bands;
  const g = b.a2[i] / b.a1[i];
  return (1 / b.a1[i] - 1) / g - g;
};

test('Resonator: every band has the same Q, set by Decay, 1 at the shortest', () => {
  for (const decay of [0.05, 0.4, 1, 4, 10]) {
    const { fx } = play(ResonatorProcessor, RESONATOR, { decay, scale: 1 }, 0.01, { shapes: [{ param: 'scale', slot: 1, table: scaleTable('C major') }] });
    const want = 1 + (Math.PI * pitchHz(60) * (decay - 0.05)) / Math.log(1000);
    for (let i = 0; i < fx.bank.count; i++) {
      const q = 1 / bandDampingOf(fx, i);
      assert.ok(Math.abs(q - want) < 1e-6 * want, `decay ${decay}, band ${i}: Q ${q}, not ${want}`);
    }
  }
});

test('Resonator: middle C rings for about Decay, an octave under it twice as long, an octave over half', () => {
  // Struck by a click, a one-note scale's band: how many seconds it takes to fall 60 dB.
  const ringTime = (note, decay) => {
    const guess = decay * Math.pow(2, (60 - note) / 12);
    const { outL } = play(ResonatorProcessor, RESONATOR, { mix: 1, decay, scale: 1 }, guess * 0.7, {
      input: (t) => (t < 1 / SR ? 1 : 0),
      shapes: [{ param: 'scale', slot: 1, table: Float32Array.from([note, 1200, 0]) }],
    });
    const width = Math.round(0.02 * SR);
    const t1 = 0.1 * guess;
    const t2 = 0.6 * guess;
    const a = rms(outL, Math.round(t1 * SR), Math.round(t1 * SR) + width);
    const b = rms(outL, Math.round(t2 * SR), Math.round(t2 * SR) + width);
    return 60 / ((20 * Math.log10(a / b)) / (t2 - t1));
  };
  for (const decay of [1, 4]) {
    const mid = ringTime(60, decay);
    assert.ok(Math.abs(mid - decay) < 0.06, `decay ${decay}: middle C rings ${mid.toFixed(3)} s`);
    const low = ringTime(48, decay);
    const high = ringTime(72, decay);
    assert.ok(Math.abs(low / mid - 2) < 0.05, `decay ${decay}: an octave under rings ${(low / mid).toFixed(3)} times as long`);
    assert.ok(Math.abs(high / mid - 0.5) < 0.02, `decay ${decay}: an octave over rings ${(high / mid).toFixed(3)} times as long`);
  }
});

test('Resonator: at the shortest Decay the bands are a plain filter - a tone between them passes at about its level', () => {
  for (const [table, note] of [[null, 60.5], [scaleTable('C minor pentatonic'), 61.5], [Float32Array.from([60, 12, 0, 7]), 63.5]]) {
    const freq = pitchHz(note);
    const tone = (t) => 0.25 * Math.sin(2 * Math.PI * freq * t);
    const shapes = table ? [{ param: 'scale', slot: 1, table }] : [];
    const { outL } = play(ResonatorProcessor, RESONATOR, { mix: 1, decay: 0.05, scale: table ? 1 : 0 }, 0.5, { input: tone, shapes });
    const db = 20 * Math.log10(rms(outL, Math.round(0.25 * SR)) / (0.25 * Math.SQRT1_2));
    assert.ok(Math.abs(db) < 4, `a tone at ${note} between ${table ? table.length - 2 : 12} bands an octave comes out at ${db.toFixed(1)} dB`);
  }
  // Longer, the same tone between two bands is rung down hard.
  const freq = pitchHz(60.5);
  const { outL } = play(ResonatorProcessor, RESONATOR, { mix: 1, decay: 2 }, 0.5, { input: (t) => 0.25 * Math.sin(2 * Math.PI * freq * t) });
  assert.ok(20 * Math.log10(rms(outL, Math.round(0.25 * SR)) / (0.25 * Math.SQRT1_2)) < -10);
});

/** Pink noise (a sum of one-pole lows, after the well-known recipe), at about 0.1 rms. */
const pinkNoise = () => {
  let seed = 3;
  const b = [0, 0, 0, 0, 0, 0, 0];
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const w = (seed / 4294967296) * 2 - 1;
    b[0] = 0.99886 * b[0] + w * 0.0555179;
    b[1] = 0.99332 * b[1] + w * 0.0750759;
    b[2] = 0.969 * b[2] + w * 0.153852;
    b[3] = 0.8665 * b[3] + w * 0.3104856;
    b[4] = 0.55 * b[4] + w * 0.5329522;
    b[5] = -0.7616 * b[5] - w * 0.016898;
    const o = b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6] + w * 0.5362;
    b[6] = w * 0.115926;
    return o * 0.11;
  };
};

test('Resonator: as loud on any scale and at any Shift', () => {
  for (const decay of [0.05, 0.5]) {
    const levels = [];
    for (const table of [null, scaleTable('C major'), scaleTable('C minor pentatonic'), Float32Array.from([60, 12, 0, 7])]) {
      for (const shift of [-12, 0, 12]) {
        const noise = pinkNoise();
        const input = () => noise();
        const shapes = table ? [{ param: 'scale', slot: 1, table }] : [];
        const { outL } = play(ResonatorProcessor, RESONATOR, { mix: 1, decay, shift, scale: table ? 1 : 0 }, 3, { input, shapes });
        levels.push(20 * Math.log10(rms(outL, SR)));
      }
    }
    const spread = Math.max(...levels) - Math.min(...levels);
    assert.ok(spread < 2.5, `decay ${decay}: levels ${levels.map((l) => l.toFixed(1)).join(' ')} spread ${spread.toFixed(1)} dB`);
  }
});

test('Resonator: held notes keep their own pitches, outside the window too', () => {
  const { fx } = play(ResonatorProcessor, RESONATOR, {}, 0.05, {
    notes: [{ at: 0, note: 24, velocity: 1 }, { at: 0, note: 100, velocity: 1 }],
  });
  assert.equal(fx.bank.count, 2);
  const b = fx.bank.bands;
  assert.ok(Math.abs(b.hz[0] - pitchHz(24)) < 1e-6);
  assert.ok(Math.abs(b.hz[1] - pitchHz(100)) < 1e-6);
  // And the same Q as the scale's bands.
  const q = 1 + (Math.PI * pitchHz(60) * (1 - 0.05)) / Math.log(1000);
  for (const i of [0, 1]) assert.ok(Math.abs(1 / bandDampingOf(fx, i) - q) < 1e-6 * q);
});

/** A band's tuning on each side, in Hz, solved back from its coefficients. */
const sideHz = (fx, i) => {
  const b = fx.bank.bands;
  return [(Math.atan(b.a2[i] / b.a1[i]) * SR) / Math.PI, (Math.atan(b.b2[i] / b.b1[i]) * SR) / Math.PI];
};

test('Resonator: Drift moves each band around its note, each side its own way, no further than half way to the next', () => {
  const shapes = [{ param: 'scale', slot: 1, table: scaleTable('D dorian') }];
  const still = play(ResonatorProcessor, RESONATOR, { scale: 1 }, 0.01, { shapes }).fx;
  const n = still.cellCount;
  let parted = 0;
  let moved = 0;
  for (const seconds of [0.01, 1.5, 3]) {
    const { fx } = play(ResonatorProcessor, RESONATOR, { scale: 1, drift: 1 }, seconds, { shapes });
    for (let i = 0; i < n; i++) {
      const [l, r] = sideHz(fx, i);
      if (!(r < SR / 2 - 1000)) continue;
      const p = still.pitch[i];
      const up = i < n - 1 ? still.pitch[i + 1] - p : p - still.pitch[i - 1];
      const down = i > 0 ? p - still.pitch[i - 1] : up;
      for (const hz of [l, r]) {
        const off = 69 + 12 * Math.log2(hz / 440) - p;
        assert.ok(off <= up / 2 + 1e-6 && off >= -down / 2 - 1e-6, `band ${i} ${off} semitones off`);
        moved = Math.max(moved, Math.abs(off));
      }
      parted = Math.max(parted, Math.abs(12 * Math.log2(l / r)));
    }
  }
  assert.ok(moved > 0.3, `the furthest a band drifted was ${moved} semitones`);
  assert.ok(parted > 0.3, `the sides parted by ${parted} semitones at most`);
  // Off, both sides are on the note exactly.
  const [l, r] = sideHz(still, 14);
  assert.ok(Math.abs(l - pitchHz(still.pitch[14])) < 1e-6 && l === r);
});

test('Resonator: Drift wanders slowly - a band moves a few cents a block, not a step', () => {
  const shapes = [{ param: 'scale', slot: 1, table: scaleTable('D dorian') }];
  const a = play(ResonatorProcessor, RESONATOR, { scale: 1, drift: 1 }, 1, { shapes }).fx;
  const b = play(ResonatorProcessor, RESONATOR, { scale: 1, drift: 1 }, 1 + 128 / SR, { shapes }).fx;
  for (let i = 0; i < a.cellCount; i++) {
    const [la] = sideHz(a, i);
    const [lb] = sideHz(b, i);
    if (!(la < SR / 2 - 1000)) continue;
    assert.ok(Math.abs(1200 * Math.log2(lb / la)) < 1, `band ${i} moved ${1200 * Math.log2(lb / la)} cents in a block`);
  }
});

test('Resonator: Ring tilt rings the top of the window longer and the bottom shorter, four times at its ends', () => {
  const k = (ringtilt) => {
    const { fx } = play(ResonatorProcessor, RESONATOR, { ringtilt }, 0.01);
    const b = fx.bank.bands;
    const g = (i) => b.a2[i] / b.a1[i];
    // The damping, back out of a1 = 1 / (1 + g (g + k)).
    const damping = (i) => (1 / b.a1[i] - 1) / g(i) - g(i);
    return { low: damping(0), mid: damping(Math.floor(fx.cellCount / 2)), high: damping(fx.cellCount - 1), hz: [b.hz[0], b.hz[fx.cellCount - 1]] };
  };
  const flat = k(0);
  const up = k(1);
  const down = k(-1);
  // A longer ring is a smaller damping, in proportion.
  assert.ok(up.high < flat.high && up.low > flat.low);
  assert.ok(down.high > flat.high && down.low < flat.low);
  // Along the window, C2 (MIDI 36) to C6 (84), about its middle: the lowest band is at its bottom
  // and the highest a semitone under its top.
  const pos = (hz) => (69 + 12 * Math.log2(hz / 440) - 36) / 48;
  const expect = (hz, tilt) => Math.pow(4, tilt * (2 * pos(hz) - 1));
  assert.ok(Math.abs(expect(flat.hz[0], 1) - 0.25) < 1e-9);
  assert.ok(expect(flat.hz[1], 1) > 3.7);
  // And the middle, middle C, rings as Decay says.
  assert.ok(Math.abs(flat.mid / up.mid - 1) < 1e-9);
  for (const [i, hz] of [[0, flat.hz[0]], [1, flat.hz[1]]]) {
    const key = i === 0 ? 'low' : 'high';
    assert.ok(Math.abs(flat[key] / up[key] - expect(hz, 1)) < 1e-6 * expect(hz, 1));
    assert.ok(Math.abs(flat[key] / down[key] - expect(hz, -1)) < 1e-6 * expect(hz, -1));
  }
});

test('Resonator: with notes routed in, the bands are the held notes, and a released one rings out', () => {
  const freq = pitchHz(57);
  const { fx, outL } = play(ResonatorProcessor, RESONATOR, { mix: 1, decay: 0.5 }, 1.2, {
    notes: [{ at: 0, note: 57, velocity: 1 }, { at: 0.5, note: 57, velocity: 0 }],
  });
  assert.equal(fx.slots, 1);
  assert.equal(fx.bank.count, 1);
  const b = fx.bank.bands;
  // Its tuning is the note's: g = tan(pi f / sr) solves back to 220 Hz.
  const g = b.a2[0] / b.a1[0];
  assert.ok(Math.abs((Math.atan(g) * SR) / Math.PI - freq) < 1e-6);
  assert.equal(b.held[0], 0, 'let go');
  const held = rms(outL, Math.round(0.3 * SR), Math.round(0.45 * SR));
  const ringing = rms(outL, Math.round(0.52 * SR), Math.round(0.6 * SR));
  const gone = rms(outL, Math.round(1.1 * SR), Math.round(1.2 * SR));
  assert.ok(ringing > held * 0.05, 'it rings on after the note is let go');
  assert.ok(gone < ringing * 0.1, 'and dies away');
});

test('Resonator: a new note takes a released band, and the same note held again takes its own', () => {
  const { fx } = play(ResonatorProcessor, RESONATOR, {}, 0.1, {
    notes: [
      { at: 0, note: 60, velocity: 1 }, { at: 0, note: 64, velocity: 1 },
      { at: 0.02, note: 60, velocity: 0 }, { at: 0.04, note: 67.5, velocity: 0.5 },
      { at: 0.06, note: 64, velocity: 0.8 },
    ],
  });
  assert.equal(fx.slots, 2);
  const b = fx.bank.bands;
  assert.deepEqual([b.note[0], b.note[1]], [67.5, 64]);
  assert.deepEqual([b.vel[0], b.vel[1]], [0.5, 0.8]);
});

// ---- the Resonator's filter --------------------------------------------------------------------

const octaves = [55, 110, 220, 440, 880, 1760, 3520, 7040, 14080];

test('Resonator filter: a low-pass passes under the cutoff and falls away over it, 12 dB an octave', () => {
  const w = (f) => filterWeight(f, 1000, 0, 0);
  assert.ok(Math.abs(w(55) - 1) < 0.01);
  assert.ok(Math.abs(w(1000) - Math.SQRT1_2) < 1e-9, 'down 3 dB at the cutoff');
  const db = 20 * Math.log10(w(16000) / w(8000));
  assert.ok(Math.abs(db + 12) < 0.2, `${db} dB an octave`);
  for (let k = 1; k < octaves.length; k++) assert.ok(filterWeight(octaves[k], 1000, 0, 0) < filterWeight(octaves[k - 1], 1000, 0, 0));
});

test('Resonator filter: Slope runs low-pass, band-pass, high-pass', () => {
  // Band-pass in the middle: 1 at the cutoff, falling either side.
  assert.ok(Math.abs(filterWeight(1000, 1000, 0, 0.5) - 1) < 1e-9);
  assert.ok(filterWeight(100, 1000, 0, 0.5) < 0.2 && filterWeight(10000, 1000, 0, 0.5) < 0.2);
  // High-pass at the right: the mirror of the low-pass.
  assert.ok(Math.abs(filterWeight(16000, 1000, 0, 1) - 1) < 0.01);
  assert.ok(filterWeight(60, 1000, 0, 1) < 0.01);
  for (let k = 1; k < octaves.length; k++) assert.ok(filterWeight(octaves[k], 1000, 0, 1) > filterWeight(octaves[k - 1], 1000, 0, 1));
  // Between, each band is part way between the two shapes either side.
  const lp = filterWeight(3000, 1000, 0, 0);
  const bp = filterWeight(3000, 1000, 0, 0.5);
  assert.ok(Math.abs(filterWeight(3000, 1000, 0, 0.25) - (lp + bp) / 2) < 1e-12);
});

test('Resonator filter: Resonance weights up the bands around the cutoff, the rest left near where they were', () => {
  for (const slope of [0, 0.5, 1]) {
    const flat = filterWeight(1000, 1000, 0, slope);
    const peak = filterWeight(1000, 1000, 1, slope);
    assert.ok(peak > flat * 8, `slope ${slope}: ${peak} at the cutoff against ${flat}`);
    // The peak is at the cutoff: an octave either side is far under it.
    assert.ok(filterWeight(500, 1000, 1, slope) < peak / 3 && filterWeight(2000, 1000, 1, slope) < peak / 3);
  }
  assert.ok(Math.abs(filterWeight(1000, 1000, 1, 0) - 8) < 1e-9, 'Q of 8 at the top');
});

test('Resonator filter: at 20 kHz the low-pass weighs every band at exactly 1, and the top octave opens to it smoothly', () => {
  for (let f = 20; f < 24000; f *= 1.05) assert.equal(filterWeight(f, 20000, 0, 0), 1);
  // Opening up through the top octave, a band near the top only ever gets louder, never jumps.
  let last = filterWeight(15000, 8000, 0, 0);
  for (let c = 8000; c <= 20000; c *= 1.01) {
    const v = filterWeight(15000, Math.min(c, 20000), 0, 0);
    assert.ok(v >= last - 1e-12 && v - last < 0.05, `at ${c} Hz: ${last} to ${v}`);
    last = v;
  }
  // Under 10 kHz the cutoff is where it says.
  assert.ok(Math.abs(filterWeight(5000, 5000, 0, 0) - Math.SQRT1_2) < 1e-9);
});

test('Resonator filter: at its defaults the Resonator plays exactly as it does with every weight forced to 1', () => {
  const bypass = (fx) => {
    const weigh = fx.weigh.bind(fx);
    fx.weigh = (params) => {
      weigh(params);
      fx.bank.bands.w.fill(1);
      fx.bank.bands.wt.fill(1);
    };
  };
  const shapes = [{ param: 'scale', slot: 1, table: scaleTable('D dorian') }];
  const notes = [{ at: 0, note: 57, velocity: 0.9 }, { at: 0.1, note: 64.3, velocity: 0.6 }, { at: 0.2, note: 57, velocity: 0 }];
  for (const [params, opts] of [[{ scale: 1 }, { shapes }], [{ drift: 1, spread: 0.6, mode: 2, stereo: 1, mix: 1 }, {}], [{ mode: 1 }, { notes }]]) {
    const a = play(ResonatorProcessor, RESONATOR, params, 0.4, opts);
    const b = play(ResonatorProcessor, RESONATOR, params, 0.4, { ...opts, setup: bypass });
    for (let i = 0; i < a.outL.length; i++) {
      assert.ok(Object.is(a.outL[i], b.outL[i]) && Object.is(a.outR[i], b.outR[i]), `sample ${i} differs`);
    }
    assert.deepEqual(a.fx.report(), b.fx.report());
    const w = a.fx.bank.bands.w.subarray(0, a.fx.bank.count);
    assert.ok(w.every((v) => v === 1), 'every weight is exactly 1');
  }
});

test('Resonator filter: closing the cutoff mid-ring, sustain lets the bands ring out and choke silences them', () => {
  // A on every octave, struck by noise; at 0.4 s the cutoff closes right down.
  const shapes = [{ param: 'scale', slot: 1, table: Float32Array.from([69, 12, 0]) }];
  const close = 0.4;
  const ring = (filtermode) => play(ResonatorProcessor, RESONATOR, { scale: 1, mix: 1, decay: 2, filtermode }, 0.6,
    { shapes, later: { at: close, params: { cutoff: 20 } } }).outL;
  const sustain = ring(0);
  const choke = ring(1);
  const at = (t) => Math.round(t * SR);
  const before = rms(sustain, at(0.3), at(0.4));
  // Before the cutoff moves the two are the same sound.
  assert.ok(Math.abs(rms(choke, at(0.3), at(0.4)) - before) < before * 1e-9);
  const sustained = rms(sustain, at(0.45), at(0.55));
  const choked = rms(choke, at(0.45), at(0.55));
  assert.ok(sustained > before * 0.5, `sustain: ${sustained} after against ${before} before`);
  // (The bands an octave or two over 20 Hz are still let through a little.)
  assert.ok(choked < before * 0.03, `choke: ${choked} after against ${before} before`);
  // And sustain is no longer being fed: it falls away over Decay, as a ring does.
  const sustainLater = play(ResonatorProcessor, RESONATOR, { scale: 1, mix: 1, decay: 0.5, filtermode: 0 }, 1.1,
    { shapes, later: { at: close, params: { cutoff: 20 } } }).outL;
  assert.ok(rms(sustainLater, at(0.9), at(1.0)) < rms(sustainLater, at(0.41), at(0.5)) * 0.05);
});

test('Resonator filter: a band follows a new weight over a few milliseconds, not in a step', () => {
  const shapes = [{ param: 'scale', slot: 1, table: Float32Array.from([69, 12, 0]) }];
  const seen = [];
  const fx = new ResonatorProcessor(SR);
  fx.loadShape('scale', 1, shapes[0].table);
  const params = { ...defaults(RESONATOR), scale: 1, shift: 24, filtermode: 1 };
  const block = (p) => fx.process([new Float32Array(128), new Float32Array(128)], [new Float32Array(128), new Float32Array(128)], 128, p, null);
  block(params);
  const band = Array.from(fx.bank.bands.hz.subarray(0, fx.bank.count)).findIndex((hz) => Math.abs(hz - 3520) < 1);
  assert.equal(fx.bank.bands.w[band], 1);
  block({ ...params, cutoff: 100 });
  seen.push(fx.bank.bands.w[band]);
  for (let k = 0; k < 8; k++) block({ ...params, cutoff: 100 });
  seen.push(fx.bank.bands.w[band]);
  const target = fx.bank.bands.wt[band];
  assert.ok(target < 0.001);
  // A block (2.7 ms) in, a little over halfway there; ten blocks in, all but there.
  assert.ok(seen[0] > 0.3 && seen[0] < 0.6, `after a block: ${seen[0]}`);
  assert.ok(seen[1] < 0.01, `after ten: ${seen[1]}`);
});

test('Resonator filter: the bands figure shows each band at its weighted level', () => {
  const { fx } = play(ResonatorProcessor, RESONATOR, { cutoff: 1000, slope: 0.5 }, 0.2);
  const { hz, level } = fx.report().bands;
  for (let k = 0; k < hz.length; k++) {
    const w = filterWeight(hz[k], 1000, 0, 0.5);
    assert.ok(Math.abs(level[k] - w) < 1e-6, `${hz[k]} Hz at ${level[k]}, its weight ${w}`);
  }
});

// ---- where a list goes on the engine -----------------------------------------------------------

test('a new list takes a slot nothing is still due on: never the one in force, never one pointed at for later', () => {
  const held = { at: new Map() };
  assert.equal(spareListSlot(held, 1, 10), 1);
  held.at.set(1, 9);   // in force since 9
  assert.equal(spareListSlot(held, 1, 10), 2);
  held.at.set(2, 12);  // due at 12
  assert.equal(spareListSlot(held, 1, 10), 3);
  // At 13 the one due at 12 is in force, so 1 is free again.
  assert.equal(spareListSlot(held, 1, 13), 1);
});

test('the browser engine hands a list over into its slot and points the control at it on time', async () => {
  const { WebAudioEngine } = await import('./src/engine/web-audio-engine.mjs');
  const loaded = [];
  const pointed = [];
  const filled = { descriptor: FILTERBANK, built: { loadShape: (param, index, table) => loaded.push([param, index, [...table]]) } };
  const track = { slots: new Map([[1, filled]]), setParamValue: (slot, id, value, at) => pointed.push([slot, id, value, at]) };
  const self = { getTime: () => 5, tracks: new Map([['t', track]]) };
  const engine = Object.assign(Object.create(WebAudioEngine.prototype), self);
  const wants = engine.listParams('t', 1);
  assert.deepEqual(wants.map((w) => [w.id, w.takes]), [['levels', 'list']]);
  const levels = FILTERBANK.params.find((p) => p.id === 'levels');
  engine._loadListParam('t', 1, filled, levels, [0, 0.5, 1, 0.5, 1, 0], 6);
  engine._loadListParam('t', 1, filled, levels, [0, 0.5, 1, 0.5, 1, 0], 7);
  engine._loadListParam('t', 1, filled, levels, [0, 1, 0.25], 8);
  assert.deepEqual(loaded.map(([param, index]) => [param, index]), [['levels', 1], ['levels', 2]]);
  assert.deepEqual(loaded[0][2], [0, 0.5, 1, 0.5, 1, 0]);
  assert.deepEqual(pointed, [[1, 'levels', 1, 6], [1, 'levels', 1, 7], [1, 'levels', 2, 8]]);
});

test('a saved state leaves out Levels and Scale, and a restore has the scheduler hand them over again', async () => {
  const { WebAudioEngine } = await import('./src/engine/web-audio-engine.mjs');
  const pointed = [];
  const filled = {
    descriptor: RESONATOR,
    values: { ...defaults(RESONATOR), levels: 2, scale: 1, decay: 3 },
    extras: { levels: { 2: 'pattern' }, scale: { 1: 'D dorian' } },
    built: { loadShape: () => {} },
  };
  const track = { slots: new Map([[1, filled]]), setParamValue: (slot, id, value) => pointed.push(id) };
  const engine = Object.assign(Object.create(WebAudioEngine.prototype), {
    getTime: () => 0, tracks: new Map([['t', track]]), drivenParams: () => new Map(), _warnOnce: () => {},
  });
  const saved = JSON.parse(Buffer.from(await engine.getPluginState('t', 1), 'base64').toString());
  assert.ok(!('levels' in saved.params) && !('scale' in saved.params), 'the lists are the pattern\'s, not the preset\'s');
  assert.deepEqual(saved.files, {});
  const before = engine.listParams('t', 1)[0].epoch;
  await engine.setPluginState('t', 1, { device: 'Resonator', params: { levels: 5, scale: 4, decay: 2 } });
  assert.ok(!pointed.includes('levels') && !pointed.includes('scale'), 'a restore never moves them');
  assert.notEqual(engine.listParams('t', 1)[0].epoch, before, 'and the scheduler is told to send them again');
});

// ---- the Resonator's motion: sustain and choke, step, Even, the window, the output ------------

/** A drum loop from the kit pack: kick and snare on the beats, a closed hat on the off-beats. */
function drumLoop(seconds, bpm = 120) {
  const load = (name) => decodeWav(fs.readFileSync(new URL(`./public/packs/pt_kit/${name}.wav`, import.meta.url))).channels[0];
  const kick = load('kick');
  const snare = load('snare');
  const hat = load('hat');
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  const hits = [];
  const put = (smp, t, g) => {
    const at = Math.round(t * SR);
    hits.push(at);
    for (let i = 0; i < smp.length && at + i < n; i++) x[at + i] += smp[i] * g;
  };
  const beat = 60 / bpm;
  for (let b = 0; b * beat < seconds; b++) {
    put(b % 2 === 0 ? kick : snare, b * beat, b % 2 === 0 ? 0.9 : 0.7);
    put(hat, (b + 0.5) * beat, 0.35);
  }
  return { x, hits: hits.sort((a, b) => a - b) };
}

/**
 * The Resonator over a recorded input, block by block, with what each band puts out on the left
 * (after Even and, in choke, its output level) and the level the window's picture shows for it.
 */
function playBands(params, x, { record = true, shape = null } = {}) {
  const fx = new ResonatorProcessor(SR);
  const p = { ...defaults(RESONATOR), ...params };
  const n = x.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  const out = [];
  const pic = [];
  if (record) {
    const bank = fx.bank;
    const run = bank.run.bind(bank);
    let prev = new Float64Array(0);
    let sample = 0;
    bank.run = (field, xl, xr, o) => {
      const b = bank.bands;
      if (prev.length < bank.count) { const q = new Float64Array(bank.count); q.set(prev); prev = q; }
      run(field, xl, xr, o);
      while (out.length < bank.count) { out.push(new Float32Array(n)); pic.push(new Float32Array(n)); }
      for (let i = 0; i < bank.count; i++) {
        // The state after a step is 2·v1 - before, so v1 is the mean of the two.
        let y = ((b.ic1L[i] + prev[i]) / 2) * b.gL[i];
        if (bank.even > 0) y *= b.gnL[i];
        if (bank.choke) y *= b.oL[i];
        out[i][sample] = y;
        pic[i][sample] = bank.choke ? b.oL[i] * b.feed[i] : field.levelAt(field.cells.lvL, b.x[i]) * b.amp[i] * b.feed[i] * b.w[i];
        prev[i] = b.ic1L[i];
      }
      sample += 1;
    };
  }
  for (let at = 0; at < n; at += 128) {
    const c = Math.min(128, n - at);
    const l = x.subarray(at, at + c);
    const ol = new Float32Array(c);
    const or = new Float32Array(c);
    const block = { ...p };
    if (shape) block.shape = Float32Array.from({ length: c }, (_, i) => shape((at + i) / SR));
    fx.process([l, l], [ol, or], c, block, null, at / SR);
    outL.set(ol, at);
    outR.set(or, at);
  }
  return { fx, outL, outR, out, pic };
}

const dB = (v) => 20 * Math.log10(Math.max(1e-12, v));

/** A signal's level in dB, in windows `win` seconds long every `hop`, over [from, to). */
function envelope(x, win, hop, from, to) {
  const w = Math.round(win * SR);
  const h = Math.round(hop * SR);
  const e = [];
  for (let s = from; s + w <= to; s += h) e.push(dB(rms(x, s, s + w)));
  return e;
}

/** How many bands carry half of all the bands' energy over [from, to). */
function bandsForHalf(out, from, to) {
  const e = out.map((o) => rms(o, from, to) ** 2).sort((a, b) => b - a);
  const total = e.reduce((a, b) => a + b, 0);
  let acc = 0;
  for (let k = 0; k < e.length; k++) {
    acc += e[k];
    if (acc >= total / 2) return k + 1;
  }
  return e.length;
}

test('Resonator: in choke the bands are heard moving as the picture shows them, at any Decay; sustain smears it', () => {
  // A tone on middle C's band, Shape on a 1 Hz lfo from 0.1 to 1 scrolled up the bank.
  const band = 24;
  const hz = pitchHz(60);
  for (const decay of [4, 9]) {
    const settle = decay * 2 + 1;
    const n = Math.round((settle + 3) * SR);
    const x = Float32Array.from({ length: n }, (_, i) => 0.25 * Math.sin((2 * Math.PI * hz * i) / SR));
    const lfo = (t) => 0.55 + 0.45 * Math.sin(2 * Math.PI * t);
    const swing = (filtermode) => {
      const { out, pic } = playBands({ mix: 1, decay, filtermode }, x, { shape: lfo });
      const from = Math.round(settle * SR);
      const env = envelope(out[band], 0.01, 0.005, from, n);
      let lo = Infinity;
      let hi = 0;
      for (let i = from; i < n; i++) { lo = Math.min(lo, pic[band][i]); hi = Math.max(hi, pic[band][i]); }
      return { heard: Math.max(...env) - Math.min(...env), picture: dB(hi) - dB(lo) };
    };
    const choke = swing(1);
    assert.ok(choke.picture > 19, `choke at Decay ${decay}: the picture swings ${choke.picture.toFixed(1)} dB`);
    assert.ok(Math.abs(choke.heard - choke.picture) < 1, `choke at Decay ${decay}: ${choke.heard.toFixed(1)} dB heard, ${choke.picture.toFixed(1)} dB in the picture`);
    const sustain = swing(0);
    assert.ok(sustain.heard < sustain.picture - 10, `sustain at Decay ${decay}: ${sustain.heard.toFixed(1)} dB heard`);
  }
});

test('Resonator: choke moves Levels, Tilt and the filter to the bands\' outputs, over a few milliseconds', () => {
  const { fx } = play(ResonatorProcessor, RESONATOR, { filtermode: 1, tilt: 12, cutoff: 1000 }, 0.1);
  const b = fx.bank.bands;
  for (let i = 0; i < fx.bank.count; i++) {
    // What feeds a scale's band is 1; what it puts out is everything that sets its level.
    assert.equal(b.feed[i], 1);
    assert.ok(Math.abs(b.oL[i] - b.amp[i] * b.wt[i]) < 1e-6 * Math.max(1, b.oL[i]));
  }
  // A step in Shape reaches a band's output over CHOKE_TIME (5 ms), not at once.
  const seen = [];
  const pfx = new ResonatorProcessor(SR);
  // On random lines held still (Depth 0), every band is at Shape's level at once.
  const params = { ...defaults(RESONATOR), filtermode: 1, mode: 2, depth: 0 };
  const block = (p) => pfx.process([new Float32Array(128), new Float32Array(128)], [new Float32Array(128), new Float32Array(128)], 128, p, null);
  block(params);
  block({ ...params, shape: 0 });
  seen.push(pfx.bank.bands.oL[10]);
  for (let k = 0; k < 9; k++) block({ ...params, shape: 0 });
  seen.push(pfx.bank.bands.oL[10]);
  assert.ok(seen[0] > 0.4 && seen[0] < 0.75, `a block in: ${seen[0]}`);
  assert.ok(seen[1] < 0.01, `ten blocks in: ${seen[1]}`);
});

test('Resonator: the picture shows what feeds the bands in sustain and what they put out in choke', () => {
  const lfo = (t) => 0.5 + 0.5 * Math.sin(2 * Math.PI * 3 * t);
  for (const filtermode of [0, 1]) {
    const x = new Float32Array(Math.round(0.5 * SR));
    const { fx } = playBands({ filtermode, mode: 2, rate: 8, cutoff: 3000 }, x, { record: false, shape: lfo });
    const { level } = fx.report().bands;
    const b = fx.bank.bands;
    for (let i = 0; i < fx.bank.count; i++) {
      const want = filtermode === 1
        ? ((b.oL[i] + b.oR[i]) / 2) * b.feed[i]
        : ((fx.field.levelAt(fx.field.cells.lvL, b.x[i]) + fx.field.levelAt(fx.field.cells.lvR, b.x[i])) / 2) * b.amp[i] * b.w[i];
      assert.ok(Math.abs(level[i] - want) < 1e-12);
    }
  }
});

test('step: each band holds a level until its next tick, mostly low and now and then near the top', () => {
  const n = 48;
  const rate = 4;
  const seconds = 30;
  const f = new ShapeField();
  f.ensure(n);
  f.setup(n, SR, 3, 0, 0, 0, 0, 0);
  let changes = 0;
  let samplesWithChange = 0;
  let high = 0;
  let ticks = 0;
  const last = new Float64Array(n).fill(-1);
  for (let i = 0; i < seconds * SR; i++) {
    f.tick(1, rate, 1);
    let changed = 0;
    for (let k = 0; k < n; k++) {
      const v = f.cells.lvL[k];
      if (v !== last[k]) {
        if (last[k] >= 0) { changed += 1; ticks += 1; if (v > 0.5) high += 1; }
        last[k] = v;
      }
    }
    changes += changed;
    if (changed > 0) samplesWithChange += 1;
  }
  // Rate ticks a second on every band, held between: never a slide.
  assert.ok(Math.abs(changes / (n * seconds) - rate) < 0.1, `${changes / (n * seconds)} changes a band a second`);
  // Staggered: the ticks land one or two at a time, not all on one sample.
  assert.ok(changes / samplesWithChange < 1.2, `${(changes / samplesWithChange).toFixed(2)} bands a tick`);
  // One jump in 2n past half way: about Rate/2 a second across the bank.
  const perSecond = high / seconds;
  assert.ok(perSecond > 1.2 && perSecond < 3.2, `${perSecond.toFixed(2)} jumps past half a second`);
  // And the same levels every time.
  const g = new ShapeField();
  g.ensure(n);
  g.setup(n, SR, 3, 0, 0, 0, 0, 0);
  for (let i = 0; i < seconds * SR; i++) g.tick(1, rate, 1);
  assert.deepEqual(Array.from(g.cells.lvL.subarray(0, n)), Array.from(f.cells.lvL.subarray(0, n)));
});

test('Resonator: step in choke plinks single bands between the hits of a loop', () => {
  const { x, hits } = drumLoop(14);
  const from = 4 * SR;
  const to = x.length;
  for (const decay of [3, 6]) {
    const { out, outL } = playBands({ mode: 3, decay, stereo: 1, spread: 0.5, mix: 1, filtermode: 1 }, x);
    const hop = 0.005 * SR;
    const whole = envelope(outL, 0.01, 0.005, from, to);
    const nearHit = (j) => { const t = from + j * hop; return hits.some((h) => t >= h - 0.005 * SR && t < h + 0.06 * SR); };
    // A plink: a band's level rising 12 dB within 30 ms, off the hits, to within 12 dB of everything.
    let plinks = 0;
    for (const o of out) {
      const env = envelope(o, 0.01, 0.005, from, to);
      let lastAt = -100;
      for (let j = 6; j < env.length; j++) {
        if (j - lastAt > 40 && env[j] - Math.min(env[j - 6], env[j - 5], env[j - 4]) >= 12 && !nearHit(j)) {
          let pk = env[j];
          let at = j;
          for (let q = j; q < Math.min(env.length, j + 8); q++) if (env[q] > pk) { pk = env[q]; at = q; }
          if (pk - whole[at] > -12) { plinks += 1; lastAt = j; }
        }
      }
    }
    const perSecond = plinks / ((to - from) / SR);
    assert.ok(perSecond > 2 && perSecond < 9, `Decay ${decay}: ${perSecond.toFixed(1)} plinks a second`);
  }
});

test('Resonator: Even at 0 leaves the bands exactly as they are', () => {
  const noEven = (fx) => { fx.bank.evenOut = () => {}; };
  const notes = [{ at: 0, note: 57, velocity: 0.9 }, { at: 0.1, note: 64.3, velocity: 0.6 }, { at: 0.2, note: 57, velocity: 0 }];
  for (const [params, opts] of [[{ decay: 3 }, {}], [{ filtermode: 1, mode: 2, stereo: 1, mix: 1 }, {}], [{ mode: 1 }, { notes }]]) {
    const a = play(ResonatorProcessor, RESONATOR, { ...params, even: 0 }, 0.4, opts);
    const b = play(ResonatorProcessor, RESONATOR, params, 0.4, { ...opts, setup: noEven });
    assert.equal(b.fx.bank.even, 0);
    for (let i = 0; i < a.outL.length; i++) {
      assert.ok(Object.is(a.outL[i], b.outL[i]) && Object.is(a.outR[i], b.outR[i]), `sample ${i} differs`);
    }
  }
});

test('Resonator: Even rings a chord across the scale from a loop at long Decay, at any tempo, keeping the level', () => {
  for (const bpm of [120, 117]) {
    const { x } = drumLoop(16, bpm);
    const from = 8 * SR;
    const level = {};
    const half = {};
    for (const even of [0, 0.5, 1]) {
      const { out, outL } = playBands({ decay: 10, even, mix: 1 }, x);
      half[even] = bandsForHalf(out, from, x.length);
      level[even] = dB(rms(outL, from, x.length));
    }
    // The tempo picks two or a few bands; Even 1 shares it out over many.
    assert.ok(half[0] <= 6, `${bpm} bpm, Even 0: ${half[0]} bands carry half`);
    assert.ok(half[1] >= 18, `${bpm} bpm, Even 1: ${half[1]} bands carry half`);
    assert.ok(half[0.5] > half[0] && half[0.5] < half[1]);
    assert.ok(Math.abs(level[1] - level[0]) < 1.5, `${bpm} bpm: ${(level[1] - level[0]).toFixed(1)} dB louder at Even 1`);
    assert.ok(Math.abs(level[0.5] - level[0]) < 3, `${bpm} bpm: ${(level[0.5] - level[0]).toFixed(1)} dB louder at Even 0.5`);
  }
});

test('Resonator: Even comes before Tilt, so Tilt still slopes an evened bank', () => {
  const { x } = drumLoop(10);
  const from = 5 * SR;
  for (const filtermode of [0, 1]) {
    const slope = (tilt) => {
      const { out } = playBands({ decay: 3, even: 1, tilt, mix: 1, filtermode }, x);
      const e = out.map((o) => dB(rms(o, from, x.length)));
      // The bottom four bands against the top four.
      const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
      return mean(e.slice(-4)) - mean(e.slice(0, 4));
    };
    const change = slope(24) - slope(-24);
    assert.ok(change > 36, `${filtermode ? 'choke' : 'sustain'}: Tilt ±24 moves the top against the bottom by ${change.toFixed(1)} dB`);
  }
});

test('Resonator: Tilt slopes across the window - its full turn, top band against bottom, at any Shift', () => {
  for (const shift of [0, 12, -9]) {
    const { fx } = play(ResonatorProcessor, RESONATOR, { tilt: 24, shift }, 0.01);
    const b = fx.bank.bands;
    const n = fx.bank.count;
    // From the window's bottom to a semitone under its top: 47/48 of 24 dB.
    assert.ok(Math.abs(dB(b.amp[n - 1] / b.amp[0]) - (24 * 47) / 48) < 1e-9);
    // And level about the middle: middle C plus Shift is at 0 dB.
    const mid = Array.from(b.hz.subarray(0, n)).findIndex((hz) => Math.abs(hz - pitchHz(60 + shift)) < 1e-6);
    assert.ok(Math.abs(b.amp[mid] - 1) < 1e-12);
  }
});

test('Resonator: Octaves sets how many octaves of the scale there are bands on', () => {
  const count = (params, shapes = []) => play(ResonatorProcessor, RESONATOR, params, 0.01, { shapes }).fx.cellCount;
  const penta = [{ param: 'scale', slot: 1, table: scaleTable('C minor pentatonic') }];
  for (const [octaves, chromatic, pentatonic] of [[1, 12, 5], [2, 24, 10], [4, 48, 20], [6, 72, 30]]) {
    assert.equal(count({ octaves }), chromatic, `${octaves} octaves, chromatic`);
    assert.equal(count({ octaves, scale: 1 }, penta), pentatonic, `${octaves} octaves, pentatonic`);
  }
  // One octave about middle C: F#3 up to F#4.
  assert.deepEqual(bandPitches(play(ResonatorProcessor, RESONATOR, { octaves: 1 }, 0.01).fx)[0], 54);
  // At the top, the whole audible range: every semitone from 20 Hz to 20 kHz, about 120 bands.
  const { fx } = play(ResonatorProcessor, RESONATOR, { octaves: 10 }, 0.01);
  const hz = Array.from(fx.bank.bands.hz.subarray(0, fx.bank.count));
  assert.equal(hz.length, 120);
  assert.ok(hz[0] >= 20 && hz[0] < 21.3, `lowest ${hz[0]} Hz`);
  assert.ok(hz[hz.length - 1] <= 20000 && hz[hz.length - 1] > 18800, `highest ${hz[hz.length - 1]} Hz`);
  // Shift cannot push the window out of the audible range: it slides back inside.
  for (const shift of [-24, 24]) {
    const at = play(ResonatorProcessor, RESONATOR, { octaves: 8, shift }, 0.01).fx;
    const h = Array.from(at.bank.bands.hz.subarray(0, at.bank.count));
    assert.equal(h.length, 96);
    assert.ok(h[0] >= 20 && h[h.length - 1] <= 20000);
  }
});

test('Resonator: Octaves 4 is the window it always was, C2 to C6 moved by Shift', () => {
  for (const shift of [0, 7, -12]) {
    const four = play(ResonatorProcessor, RESONATOR, { octaves: 4, shift, tilt: 9, ringtilt: 0.6 }, 0.05);
    assert.deepEqual(bandPitches(four.fx), inWindow(new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), shift));
    // The lift is the four octaves' own: ln(1000) over four octaves, exactly.
    const b = four.fx.bank.bands;
    const lift = Math.log(1000) / ((48 * Math.LN2) / 12);
    const dln = Math.LN2 / 12;
    const pos = 0;
    const q = 1 + (Math.PI * pitchHz(60) * (1 - 0.05)) / Math.log(1000);
    const damping = 1 / (q * Math.pow(4, 0.6 * (2 * pos - 1)));
    const share = lift * dln * Math.min(1, (2 * dln) / (Math.PI * damping));
    assert.equal(b.gL[0], Math.sqrt((2 / Math.PI) * share * damping) * Math.SQRT2 * Math.cos(Math.PI / 4));
    assert.equal(b.amp[0], Math.pow(10, (9 * (pos - 0.5)) / 20));
  }
});

test('Resonator: as loud at any Octaves, on pink noise', () => {
  const level = {};
  for (const octaves of [1, 2.5, 4, 7, 10]) {
    const noise = pinkNoise();
    const { outL } = play(ResonatorProcessor, RESONATOR, { octaves, mix: 1, decay: 1 }, 3, { input: () => noise() });
    level[octaves] = dB(rms(outL, SR, 3 * SR));
  }
  for (const octaves of [1, 2.5, 7, 10]) {
    assert.ok(Math.abs(level[octaves] - level[4]) < 2.5, `${octaves} octaves: ${(level[octaves] - level[4]).toFixed(1)} dB against 4`);
  }
});

test('Resonator: what the bands put out is soft-clipped - untouched low down, never past full scale', () => {
  for (const v of [0, 0.1, -0.3, 0.5, 0.7, -0.7]) assert.equal(resonatorSoftClip(v), v);
  let last = 0;
  for (let v = 0.7; v < 20; v += 0.01) {
    const y = resonatorSoftClip(v);
    assert.ok(y <= 1 && y >= last);
    assert.equal(resonatorSoftClip(-v), -y);
    last = y;
  }
  // Smooth at the knee: its slope is 1 there.
  assert.ok(Math.abs((resonatorSoftClip(0.7 + 1e-6) - 0.7) / 1e-6 - 1) < 1e-3);
  // A loud loop at the longest Decay, every band struck, stays under full scale.
  const { x } = drumLoop(8);
  const loud = x.map((v) => v * 4);
  const { outL, outR } = playBands({ decay: 10, mix: 1, even: 1 }, loud, { record: false });
  for (let i = 0; i < outL.length; i++) assert.ok(Math.abs(outL[i]) <= 1 && Math.abs(outR[i]) <= 1);
});

test('Resonator: every preset stays under full scale on a drum loop, and near the dry level at its Mix', () => {
  const { x } = drumLoop(12);
  const from = 4 * SR;
  const dry = dB(rms(x, from, x.length));
  for (const [name, preset] of [['defaults', {}], ...Object.entries(RESONATOR.presets)]) {
    const { outL, outR } = playBands(preset, x, { record: false });
    let peak = 0;
    for (let i = 0; i < outL.length; i++) peak = Math.max(peak, Math.abs(outL[i]), Math.abs(outR[i]));
    assert.ok(peak <= 1, `${name}: peaks at ${dB(peak).toFixed(1)} dBFS`);
    const off = dB(rms(outL, from, x.length)) - dry;
    assert.ok(Math.abs(off) < 4.5, `${name}: ${off.toFixed(1)} dB against dry`);
  }
});

test('Resonator: as loud at every Even, on a loop and on pink noise, at any Decay', () => {
  // 12 dB down, so the output's soft clip stays out of it: at short Decays an evened loop is far
  // peakier than one left alone (its onsets line up across many bands), and at full level the
  // clip would take the top off its hits - which is the clip's doing, not Even's.
  const { x } = drumLoop(12);
  const loop = x.map((v) => v * 0.25);
  const noise = pinkNoise();
  const pink = Float32Array.from({ length: 12 * SR }, () => noise());
  for (const [what, input] of [['drum loop', loop], ['pink noise', pink]]) {
    for (const decay of [1, 4, 10]) {
      for (const filtermode of [0, 1]) {
        const level = (even) => {
          const { outL } = playBands({ decay, even, mix: 1, filtermode }, input, { record: false });
          return dB(rms(outL, 6 * SR, input.length));
        };
        const none = level(0);
        for (const even of [0.25, 0.5, 0.75, 1]) {
          const off = level(even) - none;
          assert.ok(Math.abs(off) < 0.5, `${what}, Decay ${decay}, ${filtermode ? 'choke' : 'sustain'}: Even ${even} is ${off.toFixed(2)} dB off Even 0`);
        }
      }
    }
  }
});
