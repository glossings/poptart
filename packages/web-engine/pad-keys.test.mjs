// A grid controller poptart drives: its pads are one track's keys (src/engine/midi-routes.mjs's padKeys),
// played through that route's own transpose, scale and note map like any key, and no other midikeys()
// on the device hears them. The browser's side of what the desktop's MIDI input does the same.

import test from 'node:test';
import assert from 'node:assert/strict';

import { MidiRoutes } from './src/engine/midi-routes.mjs';

const PAD = 'Launchpad Pro MK3 LPProMK3 MIDI';
const table = (map) => Array.from({ length: 128 }, (_, i) => map[i] ?? -1);

function rig() {
  const out = [];
  const routes = new MidiRoutes({ deliver: (...edge) => out.push(edge) });
  return { routes, out };
}

test('a driven controller\'s pad plays the layout\'s note on the picked track through its transpose and scale', () => {
  const { routes, out } = rig();
  routes.add(`dev:${PAD}`, 'pad', 0, { transpose: 2, pcs: [0, 2, 4, 5, 7, 9, 11] });
  routes.add(`dev:${PAD}`, 'drone', 0, {});
  routes.padKeys(PAD, 'pad', table({ 11: 60, 12: 63 }));
  routes.deviceEdge(PAD, 1, 11, 100 / 127, 1, true);
  routes.deviceEdge(PAD, 1, 12, 0.5, 1, true);
  // 60 + 2 = 62 (in C major); 63 + 2 = 65 (in C major) - what a key would play on this route
  assert.deepEqual(out, [[true, 'pad', 0, 62, 100 / 127, 1], [true, 'pad', 0, 65, 0.5, 1]]);
});

test('the other midikeys() on the device hears nothing, and a pad with no note plays nothing', () => {
  const { routes, out } = rig();
  routes.add(`dev:${PAD}`, 'pad', 0, {});
  routes.add(`dev:${PAD}`, 'drone', 0, {});
  routes.padKeys(PAD, 'pad', table({ 11: 60 }));
  routes.deviceEdge(PAD, 1, 99, 1, 1, true);
  assert.deepEqual(out, []);
  routes.deviceEdge(PAD, 1, 11, 1, 1, true);
  assert.deepEqual(out.map((e) => e[1]), ['pad']);
  routes.padKeys(PAD, '', table({ 11: 60 }));
  out.length = 0;
  routes.deviceEdge(PAD, 1, 11, 1, 1, true);
  assert.deepEqual(out, [], 'no track picked: every midikeys() on it is deaf to the pads');
});

test('a release ends the note its press began, whatever the table says by then', () => {
  const { routes, out } = rig();
  routes.add(`dev:${PAD}`, 'pad', 0, {});
  routes.padKeys(PAD, 'pad', table({ 11: 60 }));
  routes.deviceEdge(PAD, 1, 11, 1, 1, true);
  routes.padKeys(PAD, 'pad', table({ 11: 72 })); // an octave up while held
  routes.deviceEdge(PAD, 1, 11, 0, 2, false);
  routes.deviceEdge(PAD, 1, 11, 1, 3, true);
  routes.deviceEdge(PAD, 1, 11, 0, 4, false);
  assert.deepEqual(out.map((e) => [e[0], e[3]]), [[true, 60], [false, 60], [true, 72], [false, 72]]);
});

test('handed back, the device plays its routes as it always did; another device is never gated', () => {
  const { routes, out } = rig();
  routes.add(`dev:${PAD}`, 'pad', 0, { transpose: 12 });
  routes.add('dev:KeyStep', 'keys', 0, {});
  routes.padKeys(PAD, '', table({}));
  routes.deviceEdge('Arturia KeyStep 32', 1, 60, 1, 1, true);
  assert.deepEqual(out.map((e) => [e[1], e[3]]), [['keys', 60]], 'a keyboard keeps playing');
  routes.padKeys(PAD, null, null);
  out.length = 0;
  routes.deviceEdge(PAD, 1, 40, 1, 1, true);
  assert.deepEqual(out.map((e) => [e[1], e[3]]), [['pad', 52]]);
});

test('two midikeys routes on one device: each plays only while it is the one picked', () => {
  const { routes, out } = rig();
  routes.add(`dev:${PAD}`, 'pad', 0, {});
  routes.add(`dev:${PAD}`, 'drone', 0, {});
  for (const [picked, other] of [['pad', 'drone'], ['drone', 'pad'], ['pad', 'drone']]) {
    routes.padKeys(PAD, picked, table({ 11: 60 }));
    out.length = 0;
    routes.deviceEdge(PAD, 1, 11, 1, 1, true);
    routes.deviceEdge(PAD, 1, 11, 0, 2, false);
    assert.deepEqual(out.map((e) => [e[0], e[1]]), [[true, picked], [false, picked]], `${other} hears nothing`);
  }
});

test('the note logged for a key is the note as it sounded, after the route\'s transpose and scale', () => {
  const { routes } = rig();
  routes.add(`dev:${PAD}`, 'pad', 0, { transpose: 7, pcs: [0, 2, 3, 5, 7, 8, 10] });
  const logged = [];
  routes.deviceEdge(PAD, 1, 60, 1, 1, true, (track, slot, note, vel, on) => logged.push([track, note, on]));
  routes.deviceEdge(PAD, 1, 60, 0, 2, false, (track, slot, note, vel, on) => logged.push([track, note, on]));
  assert.deepEqual(logged, [['pad', 67, true], ['pad', 67, false]]); // 60 + 7 = 67, a note of C minor
});
