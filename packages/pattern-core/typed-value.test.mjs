// A value typed into a control's field (double-click a knob, a fader, a number box): read the way
// the code reads a value (units.mjs's typedValue), a bare number being the value in the units the
// control shows, and clamped to the control's range - its beyond range included.

import test from 'node:test';
import assert from 'node:assert/strict';

import { typedValue } from './src/units.mjs';

const shift = { unit: 'st', min: -24, max: 24 };
const cutoff = { unit: 'Hz', min: 20, max: 20000, curve: 'exp' };
const time = { unit: 's', min: 0.001, max: 2, beats: true };
const feedback = { min: 0, max: 1, beyond: { min: 0, max: 1.5 } };

test('a bare number is the value in the units the control shows', () => {
  assert.deepEqual(typedValue('-12', shift), { value: -12 });
  assert.deepEqual(typedValue('880', cutoff), { value: 880 });
  assert.deepEqual(typedValue(' 0.25 ', feedback), { value: 0.25 });
  assert.deepEqual(typedValue('+3', { unit: 'dB', min: -24, max: 24 }), { value: 3 }, 'a readout prints its sign');
});

test('a value in units is converted to the control\'s own', () => {
  assert.deepEqual(typedValue('-12st', shift), { value: -12 });
  assert.deepEqual(typedValue('-1200ct', shift), { value: -12 });
  assert.deepEqual(typedValue('880hz', cutoff), { value: 880 });
  assert.deepEqual(typedValue('1.5khz', cutoff), { value: 1500 });
  assert.deepEqual(typedValue('250ms', time), { value: 0.25 });
  assert.deepEqual(typedValue('-12.00 st', shift), { value: -12 }, 'the readout\'s own text, as it opens');
  assert.equal(typedValue('880hz', shift), null, 'a unit of another kind');
});

test('a division of the beat on a time that takes beats, at the tempo', () => {
  // 120 bpm is 0.5 cycles a second: a beat is half a second, an eighth a quarter of one.
  assert.deepEqual(typedValue('1/8', time, 0.5), { value: 0.25 });
  assert.deepEqual(typedValue('1/4', time, 0.5), { value: 0.5 });
  assert.equal(typedValue('1/8', { ...time, beats: false }), null, 'not on a time that does not sync');
});

test('an option by name, or by index', () => {
  const mode = { options: ['svf', 'ladder', 'comb'] };
  assert.deepEqual(typedValue('ladder', mode), { value: 1 });
  assert.deepEqual(typedValue('LADDER', mode), { value: 1 });
  assert.deepEqual(typedValue('2', mode), { value: 2 });
  assert.equal(typedValue('7', mode), null);
  assert.equal(typedValue('moog', mode), null);
});

test('a note on a control in hertz is its frequency', () => {
  assert.equal(Math.round(typedValue('a4', cutoff).value), 880);
});

test('values clamp to the range, the beyond range included, and step', () => {
  assert.deepEqual(typedValue('-40', shift), { value: -24 });
  assert.deepEqual(typedValue('1.5', feedback), { value: 1.5 }, 'Feedback goes to 1.5');
  assert.deepEqual(typedValue('2', feedback), { value: 1.5 });
  assert.deepEqual(typedValue('-1', { min: 0, max: 1, beyond: { min: -1, max: 1 } }), { value: -1 }, 'a resonance below 0');
  assert.deepEqual(typedValue('7.4', { min: 1, max: 8, step: 1 }), { value: 7 });
  assert.deepEqual(typedValue('300', { min: 1, max: 8, step: 1, open: true }), { value: 300 }, 'an open count has no top');
});

test("the control's own unit where the code has none for it", () => {
  assert.deepEqual(typedValue('50%', { unit: '%', min: 0, max: 100 }), { value: 50 });
  assert.deepEqual(typedValue('12 bits', { unit: 'bits', min: 2, max: 24 }), { value: 12 });
  assert.deepEqual(typedValue('1.5 oct', { unit: 'oct', min: 0.25, max: 3 }), { value: 1.5 });
});

test('a second reading converts along the travel', () => {
  const click = { min: 0, max: 1, alt: { unit: 'st', min: -24, max: 24 } };
  assert.deepEqual(typedValue('12st', click), { position: 0.75 });
  assert.deepEqual(typedValue('0.3', click), { value: 0.3 }, 'a bare number is the knob\'s own while the reading is off');
  assert.deepEqual(typedValue('12', { ...click, altOn: true }), { position: 0.75 }, '...and the reading\'s while it is on');
});

test('text the control cannot take is null', () => {
  for (const text of ['', '   ', 'abc', '12 apples', '--3', '1/0x']) assert.equal(typedValue(text, shift), null, text);
  assert.equal(typedValue('3', null), null);
});
