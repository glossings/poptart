// character()'s finish on the browser engine: where it sits in the graph, that off is no finish at
// all, and the stages' measured behavior (level, harmonics, hiss, wow and flutter).

import test from 'node:test';
import assert from 'node:assert/strict';

import { FakeAudioContext, fakeWorkletFor } from './fake-context.mjs';
import { catalog } from './src/catalog.mjs';
import { WebAudioEngine } from './src/engine/web-audio-engine.mjs';
import { CHARACTER_DEVICE, CharacterProcessor } from './src/devices/character.mjs';
import { denormalize } from './src/descriptor.mjs';
import { Prng, hash32 } from './src/dsp/prng.mjs';
import { Biquad, BIQUAD_TYPES } from './src/dsp/biquad.mjs';

const HIGHPASS = BIQUAD_TYPES.indexOf('highpass');
const LOWPASS = BIQUAD_TYPES.indexOf('lowpass');
import { saturationGain, SATURATION_K, SATURATION_E } from './src/dsp/saturation.mjs';
import { CHARACTER_KNOBS, CHARACTER_PRESETS, CHARACTER_OFF, resolveCharacter } from '../pattern-core/src/character.mjs';

function makeEngine() {
  const ctx = new FakeAudioContext();
  const engine = new WebAudioEngine(ctx, { registry: catalog, warn: () => {}, AudioWorkletNode: fakeWorkletFor(catalog) });
  return { ctx, engine };
}

const finishNodes = (ctx) => ctx.created.filter((n) => n.processorName === CHARACTER_DEVICE.processor);

test('off, the master goes straight to what is heard, with no finish built', () => {
  const { ctx, engine } = makeEngine();
  assert.deepEqual(engine.master.outputs, [engine.finished]);
  assert.ok(engine.finished.outputs.includes(ctx.destination));
  engine.setCharacter(CHARACTER_OFF);
  assert.deepEqual(engine.master.outputs, [engine.finished]);
  assert.equal(finishNodes(ctx).length, 0);
  engine.setCharacter(null);
  assert.equal(finishNodes(ctx).length, 0);
});

test('on, the finish sits between the master and what is heard, at the settings asked for', () => {
  const { ctx, engine } = makeEngine();
  engine.setCharacter(CHARACTER_PRESETS.analog);
  const [node] = finishNodes(ctx);
  assert.ok(node, 'no finish was built');
  assert.deepEqual(engine.master.outputs, [node]);
  assert.deepEqual(node.outputs, [engine.finished]);
  for (const p of CHARACTER_DEVICE.params) {
    const v = denormalize(p, node.parameters.get(p.id).value);
    assert.ok(Math.abs(v - CHARACTER_PRESETS.analog[p.id]) < 1e-6 * Math.max(1, Math.abs(v)), `${p.id} is ${v}`);
  }
  // Another setting is the same node, re-set; off takes it out.
  engine.setCharacter(CHARACTER_PRESETS.lofi);
  assert.equal(finishNodes(ctx).length, 1);
  engine.setCharacter(null);
  assert.deepEqual(engine.master.outputs, [engine.finished]);
  assert.equal(node.outputs.length, 0);
});

test('voice keys alone build no finish, and reach the voices\' hand-off', () => {
  const { ctx, engine } = makeEngine();
  engine.setCharacter({ ...CHARACTER_OFF, drift: 1, spread: 2 });
  assert.equal(finishNodes(ctx).length, 0);
  assert.deepEqual(engine.voiceCharacter, { drift: 1, spread: 2, tracking: 0 });
});

test('the meters, the headphones and a master recording read what is heard', () => {
  const { engine } = makeEngine();
  assert.equal(engine.desk.master, engine.finished);
  assert.equal(engine.analysis.master, engine.finished);
});

test('with more outputs, only the main pair goes through the finish', () => {
  const { ctx, engine } = makeEngine();
  ctx.destination.maxChannelCount = 4;
  engine.setOutputChannels(4);
  engine.setCharacter(CHARACTER_PRESETS.analog);
  const [node] = finishNodes(ctx);
  const split = engine.master.outputs[0];
  assert.equal(split.kind, 'splitter');
  const direct = split.links.filter((l) => l.output >= 2).map((l) => l.output);
  assert.deepEqual(direct, [2, 3]);
  assert.ok(node.outputs.length === 1);
});

test('the finish\'s controls are character()\'s output knobs, with the same ranges and offs', () => {
  for (const p of CHARACTER_DEVICE.params) {
    const knob = CHARACTER_KNOBS.find((k) => k.key === p.id);
    assert.ok(knob && knob.group === 'output', `${p.id} is not an output knob`);
    assert.equal(p.min, knob.min);
    assert.equal(p.max, knob.max);
    assert.equal(p.default, knob.off);
  }
  assert.equal(CHARACTER_KNOBS.filter((k) => k.group === 'output').length, CHARACTER_DEVICE.params.length);
});

// ---- the DSP, measured ----------------------------------------------------------------------

const SR = 48000;

function run(settings, left, right) {
  const p = new CharacterProcessor(SR);
  const params = Object.fromEntries(CHARACTER_DEVICE.params.map((q) => [q.id, Math.fround(settings[q.id])]));
  const n = left.length;
  const oL = new Float32Array(n);
  const oR = new Float32Array(n);
  for (let at = 0; at < n; at += 128) {
    const c = Math.min(128, n - at);
    const o = [new Float32Array(c), new Float32Array(c)];
    p.process([left.subarray(at, at + c), right.subarray(at, at + c)], o, c, params);
    oL.set(o[0], at);
    oR.set(o[1], at);
  }
  return [oL, oR];
}

const rms = (a, from = 0) => { let s = 0; for (let i = from; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / (a.length - from)); };
const db = (x) => 20 * Math.log10(x);

/** Pink noise, 20 Hz to 20 kHz, at -18 dBFS RMS. */
function pink(n, seed) {
  const r = new Prng(seed);
  const b = new Float64Array(7);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const w = r.bipolar();
    b[0] = 0.99886 * b[0] + w * 0.0555179; b[1] = 0.99332 * b[1] + w * 0.0750759; b[2] = 0.969 * b[2] + w * 0.153852;
    b[3] = 0.8665 * b[3] + w * 0.3104856; b[4] = 0.55 * b[4] + w * 0.5329522; b[5] = -0.7616 * b[5] - w * 0.016898;
    out[i] = b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6] + w * 0.5362;
    b[6] = w * 0.115926;
  }
  // 20 Hz to 20 kHz: a second-order highpass and a fourth-order Butterworth lowpass.
  const bands = [[HIGHPASS, 20, Math.SQRT1_2], [LOWPASS, 20000, 0.5411961], [LOWPASS, 20000, 1.306563]];
  for (const [type, hz, q] of bands) {
    const f = new Biquad();
    f.set(type, hz, 0, q, SR);
    for (let i = 0; i < n; i++) out[i] = f.next(out[i]);
  }
  const g = Math.pow(10, -18 / 20) / rms(out);
  for (let i = 0; i < n; i++) out[i] *= g;
  return out;
}

test('the PRNG is a fixed stream', () => {
  assert.equal(hash32(0), 0);
  const r = new Prng(1);
  const a = [r.nextU32(), r.nextU32(), r.nextU32()];
  r.reset();
  assert.deepEqual([r.nextU32(), r.nextU32(), r.nextU32()], a);
});

test('the saturation is level-neutral at -18 dBFS on Gaussian noise', () => {
  for (const d of [0.1, 0.3, 1]) {
    const k = SATURATION_K * d;
    const e = SATURATION_E * d;
    assert.ok(saturationGain(k, e) < 1.0001 && saturationGain(k, e) > 0.5);
  }
});

test('analog is within 0.1 dB of off on pink noise at -18 dBFS', () => {
  const n = SR * 6;
  const l = pink(n, 1);
  const r = pink(n, 2);
  const [ol, or] = run(resolveCharacter('analog'), l, r);
  const change = db((rms(ol, SR) + rms(or, SR)) / 2) - db((rms(l, SR) + rms(r, SR)) / 2);
  assert.ok(Math.abs(change) <= 0.1, `analog moves the level by ${change.toFixed(3)} dB`);
});

function harmonics(drive, levelRms) {
  const n = SR * 2;
  const a = Math.pow(10, levelRms / 20) * Math.SQRT2;
  const x = Float32Array.from({ length: n }, (_, i) => a * Math.sin((2 * Math.PI * 1000 * i) / SR));
  const [y] = run({ ...CHARACTER_OFF, drive }, x, x);
  const h = [];
  for (let k = 1; k <= 3; k++) {
    let re = 0; let im = 0;
    for (let i = SR; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i - SR)) / SR);
      re += y[i] * w * Math.cos((2 * Math.PI * k * 1000 * i) / SR);
      im += y[i] * w * Math.sin((2 * Math.PI * k * 1000 * i) / SR);
    }
    h.push(Math.hypot(re, im));
  }
  return [db(h[1] / h[0]), db(h[2] / h[0])];
}

test('analog\'s drive: 3rd harmonic about -55 dB, 2nd about -65 dB at -18 dBFS RMS, more when louder', () => {
  const [h2, h3] = harmonics(CHARACTER_PRESETS.analog.drive, -18);
  assert.ok(Math.abs(h3 + 55) < 2, `3rd harmonic at ${h3.toFixed(1)} dB`);
  assert.ok(Math.abs(h2 + 65) < 2, `2nd harmonic at ${h2.toFixed(1)} dB`);
  const [, loud] = harmonics(CHARACTER_PRESETS.analog.drive, -6);
  assert.ok(loud > h3 + 15, 'the distortion should grow with level');
});

test('hiss comes out at its level, with nothing playing', () => {
  const z = new Float32Array(SR * 4);
  const [l, r] = run({ ...CHARACTER_OFF, hiss: -88 }, z, z);
  assert.ok(Math.abs(db(rms(l, SR)) + 88) < 0.3, `left hiss at ${db(rms(l, SR)).toFixed(2)}`);
  assert.ok(Math.abs(db(rms(r, SR)) + 88) < 0.3);
  assert.notEqual(l[SR], r[SR], 'the two sides should be separate streams');
});

function pitchDeviation(settings) {
  const n = SR * 20;
  const x = Float32Array.from({ length: n }, (_, i) => 0.25 * Math.sin((2 * Math.PI * 3150 * i) / SR));
  const [y] = run(settings, x, x);
  const f = [];
  let last = -1;
  for (let i = SR * 2; i < n; i++) {
    if (y[i - 1] < 0 && y[i] >= 0) {
      const t = i - 1 + (-y[i - 1]) / (y[i] - y[i - 1]);
      if (last >= 0) f.push(SR / (t - last));
      last = t;
    }
  }
  const sm = [];
  for (let i = 0; i + 10 <= f.length; i += 10) sm.push(f.slice(i, i + 10).reduce((a, b) => a + b, 0) / 10);
  const mean = sm.reduce((a, b) => a + b, 0) / sm.length;
  return (100 * Math.sqrt(sm.reduce((a, b) => a + (b - mean) ** 2, 0) / sm.length)) / 3150;
}

test('wow and flutter come out at the RMS pitch deviation asked for', () => {
  const wow = pitchDeviation({ ...CHARACTER_OFF, wow: 0.25 });
  assert.ok(Math.abs(wow - 0.25) / 0.25 < 0.15, `wow at ${wow.toFixed(4)}%`);
  const flutter = pitchDeviation({ ...CHARACTER_OFF, flutter: 0.12 });
  assert.ok(Math.abs(flutter - 0.12) / 0.12 < 0.1, `flutter at ${flutter.toFixed(4)}%`);
});

test('every stage off passes the input through untouched', () => {
  const l = pink(SR, 5);
  const r = pink(SR, 6);
  const [ol, or] = run(CHARACTER_OFF, l, r);
  assert.deepEqual(ol, l);
  assert.deepEqual(or, r);
});
