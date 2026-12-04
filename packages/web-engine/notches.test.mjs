// The Filter's notch bank: six notches in series, spaced by one ratio.
//
// What has to hold: the notches sit where Cutoff and Morph put them; Resonance makes them narrow
// and deep from wide and shallow, without the level moving with it; Drive at its bottom is a
// linear filter and above it a loud notch tightens and fills, bounded; a notch swept past the top
// leaves rather than folding back; and every control moved at audio rate - the ripping sound - moves
// the notches smoothly, which is held against the same motion handed over once a block.

import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultValues } from './src/descriptor.mjs';
import { FILTER, FilterProcessor } from './src/devices/filter.mjs';
import { FILTER_MODES, MultiFilter } from './src/dsp/filters.mjs';
import { NOTCH_RATIO_CLOSE, NOTCH_RATIO_MIDDLE, NOTCH_RATIO_OCTAVE, notchRatio } from './src/dsp/notch-shape.mjs';
import { NOTCH_TABLES_H, NOTCH_TABLES_MJS, computeNotchTables, renderNotchTables } from './build/notch-tables.mjs';
import { buildFigures } from './src/figures.mjs';

const SR = 48000;
const BLOCK = 128;
const NOTCHES = FILTER_MODES.indexOf('notches');

/**
 * The bank's gain on a steady sine, in decibels, once it has settled: the last quarter of a
 * second, after three quarters - eleven time constants of the slowest notch here (60 Hz at a Q of
 * 12.5), whose start-up ringing otherwise reads as a notch thirty decibels shallow.
 */
function gainDb(hz, { cutoff, resonance, morph, drive = 1, amp = 0.1 }) {
  const f = new MultiFilter(SR);
  f.drive = drive;
  f.morph = morph;
  f.setCutoff(cutoff, resonance, NOTCHES);
  const n = SR;
  let out = 0;
  let inp = 0;
  for (let i = 0; i < n; i++) {
    const x = amp * Math.sin((2 * Math.PI * hz * i) / SR);
    const y = f.next(x, NOTCHES);
    if (i >= (3 * n) / 4) {
      out += y * y;
      inp += x * x;
    }
  }
  return 10 * Math.log10(out / inp);
}

/** Pink noise (Kellet's filter on a fixed-seed generator), so every run hears the same sound. */
function pink(n) {
  let s = 1;
  const white = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
  let b0 = 0; let b1 = 0; let b2 = 0; let b3 = 0; let b4 = 0; let b5 = 0; let b6 = 0;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = white();
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return out;
}

const rms = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);

test('Morph spaces the notches from 1.2 through 1.61 in the middle to an octave, rising all the way', () => {
  assert.ok(Math.abs(notchRatio(0) - NOTCH_RATIO_CLOSE) < 1e-12);
  assert.ok(Math.abs(notchRatio(0.5) - NOTCH_RATIO_MIDDLE) < 1e-12);
  assert.ok(Math.abs(notchRatio(1) - NOTCH_RATIO_OCTAVE) < 1e-12);
  for (let m = 0.01; m <= 1; m += 0.01) assert.ok(notchRatio(m) > notchRatio(m - 0.01), `the ratio rises at ${m.toFixed(2)}`);
});

test('the notches sit on Cutoff and every step of the ratio above it', () => {
  // Sixty decibels down is only reached at the center itself - a fraction of a percent off it, a
  // notch of the narrowest width is twenty decibels shallower - so a hole this deep where the ratio
  // puts it is the notch being there, not near there.
  for (const cutoff of [60, 250, 1000]) {
    for (const morph of [0, 0.5, 1]) {
      const ratio = notchRatio(morph);
      for (let i = 0; i < 6; i++) {
        const at = cutoff * Math.pow(ratio, i);
        const center = gainDb(at, { cutoff, resonance: 1, morph });
        assert.ok(center < -50, `cutoff ${cutoff}, morph ${morph}: notch ${i} at ${at.toFixed(0)} Hz is ${center.toFixed(1)} dB`);
      }
      // And between two notches spaced wide enough to have a gap, the sound passes.
      if (morph > 0) {
        const between = gainDb(cutoff * Math.pow(ratio, 2.5), { cutoff, resonance: 1, morph });
        assert.ok(between > -4, `cutoff ${cutoff}, morph ${morph}: between notches ${between.toFixed(1)} dB`);
      }
    }
  }
});

test('every notch is deep at every Resonance, and Resonance sets how wide it is', () => {
  const morph = 1;
  const cutoff = 200;
  const at = cutoff * 4;
  for (const resonance of [0, 0.25, 0.5, 0.75, 1]) {
    const center = gainDb(at, { cutoff, resonance, morph });
    assert.ok(center < -45, `resonance ${resonance}: the notch is ${center.toFixed(1)} dB at its center`);
  }
  // Wider at zero: ten percent off the center the notch still cuts hard, and less the higher
  // Resonance is.
  const beside = [0, 0.5, 1].map((resonance) => gainDb(at * 1.1, { cutoff, resonance, morph }));
  assert.ok(beside[0] < beside[1] - 6 && beside[1] < beside[2] - 3, `narrower as Resonance rises: ${beside.map((v) => v.toFixed(1)).join(', ')} dB ten percent off the center`);
  // Half an octave off the center, a wide notch still cuts and a narrow one does not.
  assert.ok(gainDb(at * Math.SQRT2, { cutoff, resonance: 0, morph }) < -10, 'a wide notch reaches half an octave');
  assert.ok(gainDb(at * Math.SQRT2, { cutoff, resonance: 1, morph }) > -2, 'a narrow one does not');
});

test('the notches take a saw\'s harmonics out, at every Resonance', () => {
  // A 110 Hz saw with the notches an octave apart from its second harmonic: harmonics 2, 4, 8, 16
  // and 32 sit in them. Each has to come out - not dip - at every width, and at the narrowest the
  // harmonics between them have to stay, or the bank is a lowpass and not notches.
  const f0 = 110;
  const n = SR;
  const saw = new Float64Array(n);
  for (let i = 0, p = 0; i < n; i++) { saw[i] = 0.5 * (2 * p - 1); p += f0 / SR; p -= Math.floor(p); }
  const level = (x, hz) => {
    const c = 2 * Math.cos((2 * Math.PI * hz) / SR);
    let s1 = 0;
    let s2 = 0;
    for (let i = n / 2; i < n; i++) {
      const s0 = x[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * (i - n / 2)) / (n / 2 - 1))) + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return 10 * Math.log10(s1 * s1 + s2 * s2 - c * s1 * s2);
  };
  for (const resonance of [0, 0.5, 1]) {
    const f = new MultiFilter(SR);
    f.morph = 1;
    f.setCutoff(2 * f0, resonance, NOTCHES);
    const out = saw.map((x) => f.next(x, NOTCHES));
    const makeup = 20 * Math.log10(f.notchMakeup);
    for (const h of [2, 4, 8, 16, 32]) {
      const removed = level(saw, h * f0) - level(out, h * f0) + makeup;
      assert.ok(removed > 40, `resonance ${resonance}: harmonic ${h} only ${removed.toFixed(1)} dB down`);
    }
    if (resonance === 1) {
      for (const h of [3, 6, 12, 24]) {
        const kept = level(out, h * f0) - level(saw, h * f0) - makeup;
        assert.ok(kept > -6, `resonance 1: harmonic ${h}, between the notches, is ${kept.toFixed(1)} dB`);
      }
    }
  }
});

test('a broad sound comes out at one level wherever Resonance and Morph are', () => {
  const noise = pink(SR);
  const ref = rms(noise.subarray(SR / 10));
  for (const cutoff of [56, 200, 800]) {
    for (const morph of [0, 0.5, 1]) {
      const levels = [0, 0.25, 0.5, 0.75, 1].map((resonance) => {
        const f = new MultiFilter(SR);
        f.drive = 1;
        f.morph = morph;
        f.setCutoff(cutoff, resonance, NOTCHES);
        const out = noise.map((x) => f.next(x, NOTCHES));
        return 20 * Math.log10(rms(out.subarray(SR / 10)) / ref);
      });
      for (const db of levels) assert.ok(Math.abs(db) < 3, `cutoff ${cutoff}, morph ${morph}: ${levels.map((v) => v.toFixed(1)).join(', ')} dB`);
      assert.ok(Math.max(...levels) - Math.min(...levels) < 3, `cutoff ${cutoff}, morph ${morph}: Resonance moved the level ${levels.map((v) => v.toFixed(1)).join(', ')} dB`);
    }
  }
});

test('at Drive one the bank is linear; past it a loud notch tightens and fills, and the level holds', () => {
  const settings = { cutoff: 400, resonance: 0.8, morph: 0.5 };
  const center = (drive, amp) => gainDb(400, { ...settings, drive, amp });
  const beside = (drive, amp) => gainDb(420, { ...settings, drive, amp });
  // No grab and no saturation at one, even full scale.
  assert.ok(Math.abs(center(1, 1) - center(1, 0.01)) < 0.1, `at Drive one a loud notch is the quiet one: ${center(1, 0.01).toFixed(1)} against ${center(1, 1).toFixed(1)} dB`);
  assert.ok(Math.abs(beside(1, 1) - beside(1, 0.01)) < 0.1, 'and so is the sound beside it');
  // A quiet sound does not reach the threshold at any Drive: the passband holds its level too.
  assert.ok(Math.abs(beside(8, 0.01) - beside(1, 0.01)) < 0.1, `a quiet sound beside the notch at Drive eight: ${beside(8, 0.01).toFixed(1)} dB`);
  // A loud one grabs: the notch narrows round it (more passes beside it) and fills in.
  assert.ok(beside(4, 0.5) > beside(1, 0.5) + 1, `grabbing narrows the notch: ${beside(1, 0.5).toFixed(1)} then ${beside(4, 0.5).toFixed(1)} dB beside it`);
  assert.ok(center(4, 0.5) > center(1, 0.5) + 10, `and fills it: ${center(1, 0.5).toFixed(1)} then ${center(4, 0.5).toFixed(1)} dB at it`);
});

test('driven as hard as it goes, swept and ringing, the bank stays bounded', () => {
  const fx = new FilterProcessor(SR);
  const values = { ...defaultValues(FILTER), mode: NOTCHES, resonance: 1, drive: 8, morph: 0 };
  const L = new Float32Array(BLOCK);
  const R = new Float32Array(BLOCK);
  const input = new Float32Array(BLOCK);
  let peak = 0;
  let s = 7;
  for (let b = 0; b < 1500; b++) {
    const cutoff = new Float64Array(BLOCK);
    const morph = new Float64Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      const n = b * BLOCK + i;
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      // A full-scale square on a low note with noise on it: every harmonic loud.
      input[i] = 0.7 * Math.sign(Math.sin((2 * Math.PI * 55 * n) / SR)) + 0.3 * ((s / 4294967296) * 2 - 1);
      cutoff[i] = 30 * Math.pow(600, 0.5 + 0.5 * Math.sin((2 * Math.PI * 0.7 * n) / SR));
      morph[i] = 0.5 + 0.5 * Math.sin((2 * Math.PI * 3 * n) / SR);
    }
    fx.process([input, input], [L, R], BLOCK, { ...values, cutoff, morph });
    for (let i = 0; i < BLOCK; i++) {
      assert.ok(Number.isFinite(L[i]) && Number.isFinite(R[i]), `block ${b}: ${L[i]}, ${R[i]}`);
      peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
    }
  }
  assert.ok(peak < 4, `peaked at ${peak.toFixed(2)}`);
  assert.ok(peak > 0.1, 'and something came out');
});

test('a notch swept past the top fades out rather than folding back down', () => {
  // At 9 kHz an octave apart: 9 and 18 kHz are notches, 36 kHz and up are past the top. A notch
  // that folded would turn up mirrored under Nyquist - 36 kHz at 12 kHz.
  const settings = { cutoff: 9000, resonance: 1, morph: 1 };
  assert.ok(gainDb(9000, settings) < -50, 'the first notch is there');
  assert.ok(gainDb(18000, settings) < -50, 'and the second');
  for (const hz of [12000, 14000, 21000, 23000]) {
    const db = gainDb(hz, settings);
    assert.ok(Math.abs(db) < 2, `nothing at ${hz} Hz: ${db.toFixed(1)} dB`);
  }
  const f = new MultiFilter(SR);
  f.morph = 1;
  f.setCutoff(9000, 1, NOTCHES);
  assert.deepEqual([...f.notchDepth].slice(2), [0, 0, 0, 0], 'the notches past the top are faded out');
  // Inside the fade a notch is partly there: 20 kHz is between 0.4 and 0.45 of the rate.
  f.setCutoff(20000 / 2, 1, NOTCHES);
  assert.ok(f.notchDepth[1] > 0 && f.notchDepth[1] < f.notchDepth[0], `a notch in the fade is shallower: ${f.notchDepth[1]}`);
});

/**
 * The ripping test: a harmonic tone (110 Hz, harmonics to 4 kHz) through the bank with one control
 * swung at 150 Hz, per sample or once a block. Motion this fast puts sidebands round every harmonic,
 * which is the sound; what it must not do is spray energy far above the tone - a click or a stepped
 * retune is broadband. Measured as the energy from 14 to 20 kHz against 0.1 to 4 kHz.
 */
function rip(id, swing, fixed, stepped) {
  const fx = new FilterProcessor(SR);
  const values = { ...defaultValues(FILTER), mode: NOTCHES, ...fixed };
  const blocks = 300;
  const out = new Float64Array(BLOCK * blocks);
  const L = new Float32Array(BLOCK);
  const R = new Float32Array(BLOCK);
  const input = new Float32Array(BLOCK);
  for (let b = 0; b < blocks; b++) {
    const moving = new Float64Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      const n = b * BLOCK + i;
      let x = 0;
      for (let h = 1; h * 110 < 4000; h++) x += Math.sin((2 * Math.PI * 110 * h * n) / SR) / h;
      input[i] = 0.3 * x;
      moving[i] = swing((stepped ? b * BLOCK : n) / SR);
    }
    fx.process([input, input], [L, R], BLOCK, { ...values, [id]: moving });
    out.set(L, b * BLOCK);
  }
  return out.subarray(BLOCK * 20);
}

function bandPower(x, lo, hi) {
  let sum = 0;
  let count = 0;
  for (let hz = lo; hz < hi; hz += 97) {
    const c = 2 * Math.cos((2 * Math.PI * hz) / SR);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < x.length; i++) {
      const s = x[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (x.length - 1))) + c * s1 - s2;
      s2 = s1;
      s1 = s;
    }
    sum += s1 * s1 + s2 * s2 - c * s1 * s2;
    count++;
  }
  return sum / count;
}

const RIPS = {
  cutoff: [(t) => 200 * Math.pow(8, 0.5 + 0.5 * Math.sin(2 * Math.PI * 150 * t)), { resonance: 0.8, morph: 0.5 }],
  morph: [(t) => 0.5 + 0.5 * Math.sin(2 * Math.PI * 150 * t), { cutoff: 150, resonance: 0.8 }],
  resonance: [(t) => 0.5 + 0.5 * Math.sin(2 * Math.PI * 150 * t), { cutoff: 150, morph: 0.5 }],
};

for (const [id, [swing, fixed]] of Object.entries(RIPS)) {
  test(`${id} moved at audio rate rips without clicking`, () => {
    const smooth = rip(id, swing, fixed, false);
    const stepped = rip(id, swing, fixed, true);
    const low = bandPower(smooth, 100, 4000);
    const high = 10 * Math.log10(bandPower(smooth, 14000, 20000) / low);
    const steppedHigh = 10 * Math.log10(bandPower(stepped, 14000, 20000) / bandPower(stepped, 100, 4000));
    assert.ok(high < -60, `${id}: ${high.toFixed(1)} dB of energy far above the tone`);
    assert.ok(high < steppedHigh - 20, `${id}: ${high.toFixed(1)} dB against ${steppedHigh.toFixed(1)} handed over once a block - the measurement cannot tell them apart`);
    const peak = Math.max(...smooth.map(Math.abs));
    assert.ok(peak < 1.5, `${id}: peaked at ${peak.toFixed(2)}`);
    // Driven, the saturation makes harmonics of its own; it is held to staying bounded.
    const driven = rip(id, swing, { ...fixed, drive: 6 }, false);
    assert.ok(driven.every(Number.isFinite), `${id} driven: not finite`);
    assert.ok(Math.max(...driven.map(Math.abs)) < 2, `${id} driven: peaked at ${Math.max(...driven.map(Math.abs)).toFixed(2)}`);
  });
}

test('the panel draws the notches where the filter puts them', () => {
  for (const morph of [0, 0.5, 1]) {
    const [figure] = buildFigures(FILTER, { ...defaultValues(FILTER), mode: NOTCHES, cutoff: 100, resonance: 0.8, morph }, { sampleRate: SR });
    assert.equal(figure.modeName, 'notches');
    assert.ok(Math.abs(figure.corner - 100) < 1, `the line marks the lowest notch: ${figure.corner.toFixed(1)} Hz`);
    const dips = figure.points.filter((p, i, all) => i > 0 && i < all.length - 1 && p.db < all[i - 1].db && p.db <= all[i + 1].db && p.db < -10);
    assert.equal(dips.length, 6, `morph ${morph}: six notches drawn, at ${dips.map((p) => p.hz.toFixed(0)).join(', ')}`);
    const ratio = notchRatio(morph);
    dips.forEach((p, i) => {
      const want = 100 * Math.pow(ratio, i);
      assert.ok(Math.abs(Math.log(p.hz / want)) < 0.03, `morph ${morph}: notch ${i} drawn at ${p.hz.toFixed(0)} Hz, played at ${want.toFixed(0)}`);
    });
  }
});

test('the notch presets are on the notch bank and play bounded', () => {
  for (const name of ['octaves', 'staggered', 'rip', 'snarl']) {
    const preset = FILTER.presets[name];
    assert.ok(preset, `${name} ships`);
    assert.equal(FILTER_MODES[preset.mode], 'notches', `${name} is on the notch bank`);
    const fx = new FilterProcessor(SR);
    const values = { ...defaultValues(FILTER), ...preset };
    const L = new Float32Array(BLOCK);
    const R = new Float32Array(BLOCK);
    const input = new Float32Array(BLOCK);
    let peak = 0;
    for (let b = 0; b < 200; b++) {
      for (let i = 0; i < BLOCK; i++) input[i] = 0.9 * Math.sign(Math.sin((2 * Math.PI * 82.4 * (b * BLOCK + i)) / SR));
      fx.process([input, input], [L, R], BLOCK, values);
      for (let i = 0; i < BLOCK; i++) peak = Math.max(peak, Math.abs(L[i]));
    }
    assert.ok(Number.isFinite(peak) && peak < 3 && peak > 0.05, `${name} peaked at ${peak}`);
  }
});

test('every device with the Filter\'s modes shows Morph and Drive on notches, and not Open', async () => {
  const { ANALOG } = await import('./src/devices/analog.mjs');
  const { DRONE } = await import('./src/devices/drone.mjs');
  for (const [device, modeId] of [[FILTER, 'mode'], [ANALOG, 'filter.type'], [DRONE, 'filter.type']]) {
    const options = device.params.find((p) => p.id === modeId).options;
    assert.ok(options.includes('notches'), `${device.id} offers notches`);
    const shown = (id) => device.params.find((p) => p.id === id).active.is.map((m) => (typeof m === 'number' ? options[m] : m)).includes('notches');
    assert.ok(shown('morph'), `${device.id}: Morph is shown on notches`);
    assert.ok(shown('drive'), `${device.id}: Drive is shown on notches`);
    assert.ok(!shown('open'), `${device.id}: Open is not`);
  }
});

test('the committed notch tables are what the formulas give, in both engines, to the bit', () => {
  // The tables are worked out at build time (build/notch-tables.mjs) so nothing computes them on an
  // audio thread. A change to notch-shape.mjs that is not followed by running that script leaves
  // the filter playing with stale numbers; this is what catches it.
  const { mjs, h } = renderNotchTables(computeNotchTables());
  assert.equal(fs.readFileSync(NOTCH_TABLES_MJS, 'utf8'), mjs, 'src/dsp/notch-tables.mjs is stale - run node build/notch-tables.mjs');
  assert.equal(fs.readFileSync(NOTCH_TABLES_H, 'utf8'), h, 'osc-engine/native/devices/own/dsp/notch-tables.h is stale - run node build/notch-tables.mjs');
});

test('the drawn bottom of a notch holds still while Cutoff moves in small steps', () => {
  // Each point of the curve stands for its span: a notch center between two points used to be
  // drawn as deep as the nearer point's place on its slope, so the bottom jumped as Cutoff moved -
  // the flicker at the bottom of the notches. Held for the bank and for the single notch.
  for (const [mode, resonance] of [['notches', 0.2], ['notches', 0.8], ['notches', 1], ['notch', 0.95]]) {
    const bottoms = [];
    for (let cutoff = 200; cutoff <= 230; cutoff += 0.25) {
      const [figure] = buildFigures(FILTER, { ...defaultValues(FILTER), mode: FILTER_MODES.indexOf(mode), cutoff, resonance, morph: 0.5 }, { sampleRate: SR });
      const near = figure.points.filter((p) => p.hz > cutoff * 0.85 && p.hz < cutoff * 1.18);
      bottoms.push(Math.min(...near.map((p) => p.db)));
    }
    for (const db of bottoms) assert.ok(db < -50, `${mode} at ${resonance}: the notch drawn only ${db.toFixed(1)} dB deep`);
  }
});
