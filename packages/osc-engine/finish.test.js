'use strict';

// character()'s finish on the desktop: the poptart_finish def (the main pair read back through
// the Character device and replaced), what OscEngine sends for a settings object, and the node
// engine putting the finish in, setting it, and taking it out.

const { test } = require('node:test');
const assert = require('node:assert');
const synthdef = require('./synthdef');
const { decodeScgf } = require('./synthdef/decode');
const { characterArgs, internalDevice } = require('./native-devices');
const { fakeEngine, META } = require('./test-support/fake-engine');

const OUTS = new Set(['Out', 'ReplaceOut', 'OffsetOut', 'XOut', 'LocalOut']);
const finishDef = (nativeDevices) => synthdef.defsFor({ numOutputBusChannels: 4, cueOffset: 2, nativeDevices })
  .find((d) => d.name === 'poptart_finish');

test('the finish reads the main pair and replaces it, through one device', () => {
  const e = finishDef(true);
  assert.ok(e, 'no poptart_finish def');
  const d = decodeScgf(e.bytes)[0];
  const outs = d.ugens.filter((u) => OUTS.has(u.name)).map((u) => `${u.name}x${u.inputs.length - 1}`);
  assert.deepStrictEqual(outs, ['ReplaceOutx2'], 'the finish must replace the pair it reads and write nothing else');
  assert.strictEqual(d.ugens.filter((u) => u.name === 'PoptartDevice').length, 1);
  assert.deepStrictEqual(d.paramNames.map((p) => p.name), ['out']);
  assert.ok(e.meta?.poptartDevices?.nslot != null, 'the device slot should be findable by its id');
});

test('an engine without poptart\'s devices builds no finish', () => {
  assert.strictEqual(finishDef(false), undefined);
});

const ANALOG = { drift: 1, spread: 1, tracking: 1, drive: 0.1, tone: 18000, bump: 0, wow: 0.015, flutter: 0.01, hiss: -88, bits: 24, rate: 48000 };

test('what the engine is sent: on, the voice keys, the positions, then the controls', () => {
  const device = internalDevice('Character');
  assert.ok(device, 'the catalog has no Character device - rebuild with build/devices/native.mjs');
  const args = characterArgs(device, ANALOG);
  assert.deepStrictEqual(args.slice(0, 5), [1, 1, 1, 1, device.params.length]);
  const positions = args.slice(5, 5 + device.params.length);
  assert.ok(Math.abs(positions[device.params.findIndex((p) => p.id === 'drive')] - 0.1) < 1e-12);
  assert.strictEqual(positions[device.params.findIndex((p) => p.id === 'bits')], 1);
  assert.strictEqual(args.length, 5 + device.params.length * 4);
  // Off - every control at its default - is off, whatever the voice keys say.
  assert.strictEqual(characterArgs(device, { drift: 1 })[0], 0);
  assert.strictEqual(characterArgs(device, null)[0], 0);
  assert.deepStrictEqual(characterArgs(null, ANALOG), [0, 1, 1, 1, 0]);
});

test('the node engine puts the finish ahead of the recorder taps, sets it, and frees it', () => {
  const { E, sent } = fakeEngine({ sections: ['character', 'finish'], meta: { ...META, poptart_finish: { poptartDevices: { nslot: 4 } } } });
  const device = internalDevice('Character');
  E.dispatch('/poptart/character', characterArgs(device, ANALOG));
  const made = sent.find((m) => m[0] === '/s_new' && m[1] === 'poptart_finish');
  assert.ok(made, 'no finish was made');
  // addBefore (2) the recorder group.
  assert.deepStrictEqual([made[3], made[4]], [2, E.recGroup.nodeID]);
  assert.deepStrictEqual(E.voiceCharacter, { drift: 1, spread: 1, tracking: 1 });
  // Again while it is there: no second one.
  E.dispatch('/poptart/character', characterArgs(device, { ...ANALOG, hiss: -70 }));
  assert.strictEqual(sent.filter((m) => m[0] === '/s_new' && m[1] === 'poptart_finish').length, 1);
  // Off: freed.
  E.dispatch('/poptart/character', characterArgs(device, null));
  assert.ok(sent.some((m) => m[0] === '/n_free' && m[1] === made[2]), 'the finish was not freed');
  assert.strictEqual(E.finishSynth, null);
});

test('end to end on the node engine: character(\'analog\') reaches an open synth\'s voices and the finish', async () => {
  const { resolveCharacter } = await import('../pattern-core/src/character.mjs');
  const { OscEngine } = require('./index.js');
  const { DeviceController } = require('./server/device');
  const { characterSeed } = require('./engine/character');
  // What OscEngine sends for it: one message, both halves.
  const osc = new OscEngine({ sclangPath: '/usr/bin/false' });
  const out = [];
  osc._send = (addr, args) => out.push({ addr, args });
  osc._warnOnce = () => {};
  osc.setCharacter(resolveCharacter('analog'));
  assert.deepStrictEqual(out.map((m) => m.addr), ['/poptart/character']);
  // The engine, with one track whose instrument slot holds an open native synth.
  const { E, sent } = fakeEngine({ sections: ['character', 'finish'], meta: { ...META, poptart_finish: { poptartDevices: { nslot: 4 } } } });
  const synth = new DeviceController(E.S, { nodeID: 1100 }, 10);
  E.tracks.set('#1', { loaded: new Map([[0, 'Analog']]), controllers: new Map([[0, synth]]) });
  E.dispatch('/poptart/character', out[0].args);
  const told = sent.find((m) => m[0] === '/u_cmd' && m[1] === 1100 && m[3] === '/character');
  assert.ok(told, 'the synth was never told its character');
  assert.strictEqual(told[4] >>> 0, characterSeed('#1', 0));
  assert.deepStrictEqual(told.slice(5), [1, 1, 1]);
  const made = sent.find((m) => m[0] === '/s_new' && m[1] === 'poptart_finish');
  assert.ok(made, 'no finish was made');
  assert.ok(sent.some((m) => m[0] === '/u_cmd' && m[1] === made[2] && m[3] === '/open' && m[4] === 'Character'));
});
