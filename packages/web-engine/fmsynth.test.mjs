// The FM synth renders without making garbage.
//
// A voice renders every block for as long as it sounds, on the audio thread, where an allocation
// is a pause the collector takes later at a moment nobody chose. So the steady state - a note
// held, block after block - makes no new arrays and builds no settings objects for its
// envelopes; it writes into what the voice already owns.

import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultValues, findParam } from './src/descriptor.mjs';
import { FMSYNTH, FmSynth } from './src/devices/fmsynth.mjs';
import { Adsr } from './src/dsp/adsr.mjs';

const SR = 48000;
const BLOCK = 128;

test('a held FM note renders block after block without allocating', () => {
  const synth = new FmSynth(SR);
  synth.setParams(defaultValues(FMSYNTH));
  synth.queueNoteOn(60, 1, 0);
  synth.queueNoteOn(67, 1, 0);
  const l = new Float32Array(BLOCK);
  const r = new Float32Array(BLOCK);
  synth.process(l, r, BLOCK);

  const Original = globalThis.Float64Array;
  const set = Adsr.prototype.set;
  let arrays = 0;
  let objects = 0;
  globalThis.Float64Array = new Proxy(Original, { construct(target, args) { arrays++; return new target(...args); } });
  Adsr.prototype.set = function (...args) { objects++; return set.apply(this, args); };
  try {
    for (let b = 0; b < 20; b++) { l.fill(0); r.fill(0); synth.process(l, r, BLOCK); }
  } finally {
    globalThis.Float64Array = Original;
    Adsr.prototype.set = set;
  }
  assert.equal(arrays, 0, `${arrays} arrays were made while the notes were held`);
  assert.equal(objects, 0, `the envelopes were handed ${objects} settings objects`);
  assert.ok(l.some((v) => v !== 0), 'the notes should be sounding');
});

test('setting the stages as arguments is the same as setting them as an object', () => {
  const a = new Adsr(SR);
  const b = new Adsr(SR);
  a.set({ attack: 0.1, decay: 0.2, sustain: 1.4, release: -1, attackCurve: 2, decayCurve: -3, releaseCurve: 5, scale: 2 });
  b.setStages(0.1, 0.2, 1.4, -1, 2, -3, 5, 2);
  for (const key of ['attack', 'decay', 'sustain', 'release', 'attackCurve', 'decayCurve', 'releaseCurve']) {
    assert.equal(b[key], a[key], key);
  }
});

// ---- the operator's feedback is the matrix's diagonal ----------------------------------------

test('there is no feedback knob beside the diagonal, which is the same thing', () => {
  assert.equal(findParam(FMSYNTH, 'Op 1 Feedback'), null);
  assert.match(findParam(FMSYNTH, 'Mod 3 to 3').description, /feedback/);
});

test('the velocity amount says what it does in its name', () => {
  assert.equal(findParam(FMSYNTH, 'op2.velocity').name, 'Op 2 Vel > Level');
});

test("a fresh device's first note starts at its ratio rather than sweeping up from 1x", () => {
  const SR = 48000;
  const values = {
    ...defaultValues(FMSYNTH), 'op1.fixed': 1, 'op1.ratio': 10, 'op1.level': 1,
    'op1.attack': 0, 'op1.decay': 0, 'op1.sustain': 1, 'op1.velocity': 0,
  };
  const synth = new FmSynth(SR);
  synth.setParams(values);
  synth.queueNoteOn(60, 1, 0);
  const l = new Float32Array(128);
  const r = new Float32Array(128);
  synth.process(l, r, 128);
  // A fixed 1000 Hz sine from the first sample: count its zero crossings in the block.
  let crossings = 0;
  for (let i = 1; i < l.length; i++) if ((l[i - 1] < 0) !== (l[i] < 0) && l[i - 1] !== 0) crossings++;
  const want = 2 * 1000 * (128 / SR);
  assert.ok(Math.abs(crossings - want) <= 1, `${crossings} zero crossings in the first block, ${want.toFixed(1)} at 1000 Hz`);
});

test("a fresh device's first note is at full level and full modulation from its first sample", () => {
  const SR = 48000;
  const values = {
    ...defaultValues(FMSYNTH), 'op1.fixed': 1, 'op1.ratio': 10, 'op1.level': 1,
    'op1.attack': 0, 'op1.decay': 0, 'op1.sustain': 1, 'op1.velocity': 0,
    'op2.fixed': 1, 'op2.ratio': 5, 'op2.attack': 0, 'op2.decay': 0, 'op2.sustain': 1, 'op2.velocity': 0,
    'mod.2.1': 0.5, depth: 0.9,
  };
  // The same note on a device that has just been made, and on one that has already run a block.
  const render = (warm) => {
    const synth = new FmSynth(SR);
    const l = new Float32Array(128);
    const r = new Float32Array(128);
    synth.setParams(values);
    if (warm) { synth.process(l, r, 128); l.fill(0); r.fill(0); synth.setParams(values); }
    synth.queueNoteOn(60, 1, 0);
    synth.process(l, r, 128);
    return l;
  };
  const fresh = render(false);
  const warm = render(true);
  for (let i = 0; i < 128; i++) assert.ok(Math.abs(fresh[i] - warm[i]) < 1e-6, `sample ${i}: ${fresh[i]} fresh, ${warm[i]} warmed up`);
});

test('a ratio written as a number lands on that number exactly, through the knob\'s curve and a 32-bit position', async () => {
  const { exactRatio, FMSYNTH_PRESETS } = await import('./src/devices/fmsynth.mjs');
  const { normalize, denormalize } = await import('./src/descriptor.mjs');
  const p = findParam(FMSYNTH, 'op2.ratio');
  assert.equal(p.curve, 'exp');
  assert.equal(p.step, null, 'no step on the audio thread: a swept ratio is not quantized');
  const written = new Set([0.25, 0.5, 1, 2, 3, 3.5, 4, 7, 8, 16, 32]);
  for (const preset of Object.values(FMSYNTH_PRESETS)) {
    for (const [id, v] of Object.entries(preset)) if (/^op\d\.ratio$/.test(id)) written.add(v);
  }
  for (const v of written) {
    const position = Math.fround(normalize(p, v));
    // Both shapes a value arrives in: a still control as a number, a moving one as a 32-bit sample.
    assert.equal(exactRatio(denormalize(p, position)), v, `${v}x as a still control`);
    assert.equal(exactRatio(Math.fround(denormalize(p, position))), v, `${v}x as a moving one`);
  }
});
