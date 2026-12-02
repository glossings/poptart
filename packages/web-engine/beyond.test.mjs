// A control that goes beyond its nominal range (descriptor.mjs's `beyond`): a position between 0
// and 1 means what it always meant, a position past either end reaches the rest, and the device
// window's knob, the AudioParam and the desktop all run as far.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { argToValue, clampParam, defineDevice, denormalize, normalize, positionBounds, widestText } from './src/descriptor.mjs';
import { DELAY } from './src/devices/delay.mjs';
import { FILTER } from './src/devices/filter.mjs';
import { buildPanel, valueFromPosition } from './src/panel.mjs';
import { parameterDescriptorsFor } from './src/worklets/shared.mjs';

const require = createRequire(import.meta.url);
const near = (a, b) => Math.abs(a - b) < 1e-9;
const feedback = DELAY.params.find((p) => p.id === 'feedback');
const resonance = FILTER.params.find((p) => p.id === 'resonance');

test('a position from 0 to 1 means what it did; past the ends it reaches the rest', () => {
  for (const n of [0, 0.25, 0.6, 1]) {
    assert.ok(near(argToValue(feedback, n), n), `Feedback ${n}`);
    assert.ok(near(argToValue(resonance, n), n), `Resonance ${n}`);
  }
  assert.ok(near(argToValue(feedback, 1.2), 1.2));
  assert.equal(argToValue(feedback, 9), 1.5, 'and no further');
  assert.equal(argToValue(feedback, -1), 0, 'nor below the min, which it does not go beyond');
  assert.ok(near(argToValue(resonance, -0.6), -0.6));
  assert.equal(argToValue(resonance, -4), -1);
  assert.equal(argToValue(resonance, 3), 1);
  assert.deepEqual(positionBounds(feedback), [0, 1.5]);
  assert.deepEqual(positionBounds(resonance), [-1, 1]);
  assert.ok(near(normalize(feedback, 1.4), 1.4));
  assert.ok(near(denormalize(resonance, normalize(resonance, -0.3)), -0.3));
  assert.equal(clampParam(feedback, 2), 1.5);
});

test('the window\'s knob and the AudioParam run the whole of it', () => {
  assert.ok(near(valueFromPosition(DELAY, 'feedback', 1.3), 1.3));
  assert.ok(near(valueFromPosition(FILTER, 'resonance', -0.8), -0.8));
  const panel = buildPanel(FILTER, { resonance: -0.5 });
  const find = (x) => (x && typeof x === 'object' ? (x.id === 'resonance' && 'reach' in x ? x : Object.values(x).map(find).find(Boolean)) : null);
  const widget = find(panel);
  assert.deepEqual(widget.reach, [-1, 1]);
  assert.ok(near(widget.position, -0.5));
  assert.ok(widestText(resonance) >= '-1.000'.length, 'room for the sign');
  const ap = parameterDescriptorsFor(DELAY).find((d) => d.name === 'feedback');
  assert.deepEqual([ap.minValue, ap.maxValue], [0, 1.5]);
});

test('the desktop reads a position the same way', () => {
  const { paramPosition, nativeDevice } = require('../osc-engine/native-devices.js');
  const delay = nativeDevice('Delay');
  const filter = nativeDevice('Filter');
  assert.deepEqual(delay.params.find((p) => p.id === 'feedback').beyond, { min: 0, max: 1.5 });
  assert.ok(near(paramPosition(delay, 'Feedback', 0.6), 0.6));
  assert.ok(near(paramPosition(delay, 'Feedback', 1.2), 1.2));
  assert.equal(paramPosition(delay, 'Feedback', 3), 1.5);
  assert.ok(near(paramPosition(filter, 'Resonance', -0.7), -0.7));
});

test('beyond is only for a linear control, and must reach past an end', () => {
  const make = (spec) => () => defineDevice({ id: 'X', kind: 'fx', license: 'AGPL-3.0-only', processor: 'x', channels: { in: 2, out: 2 }, params: [{ id: 'a', name: 'A', min: 1, max: 10, default: 2, ...spec }] });
  assert.throws(make({ curve: 'exp', beyond: { max: 20 } }), /beyond/);
  assert.throws(make({ beyond: { max: 5 } }), /beyond/);
  assert.doesNotThrow(make({ beyond: { min: 0 } }));
});
