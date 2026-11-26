'use strict';

// character()'s voice half on the desktop (engine/character.js): what '/poptart/character' hands on is kept,
// told to every native device open on every track with the browser's own seed for its track and
// slot, and put on the wire to the UGen as /character with the seed's 32 bits signed.

const { test } = require('node:test');
const assert = require('node:assert');
const { install, characterSeed } = require('./engine/character');
const { DeviceController } = require('./server/device');

function fakeE() {
  const handlers = new Map();
  const E = {
    tracks: new Map(),
    isTrack: (t) => t != null && typeof t === 'object',
    on: (address, fn) => handlers.set(address, fn),
  };
  install(E);
  E.send = (address, ...args) => handlers.get(address)([address, ...args]);
  return E;
}

test('the seed is the browser\'s, for the same track and slot', async () => {
  const web = await import('../web-engine/src/dsp/character.mjs');
  for (const [track, slot] of [['t1', 0], ['a long track name', 3], ['déjà', 0], ['', 9]]) {
    assert.equal(characterSeed(track, slot), web.characterSeed(track, slot));
  }
});

test('every device open on every track is told, and a device that opens later can be', () => {
  const E = fakeE();
  const said = [];
  const ctl = (name) => ({ character: (...a) => said.push([name, ...a]) });
  E.tracks.set('a', { loaded: new Map([[0, 'Analog'], [1, 'Delay'], [2, null]]), controllers: new Map([[0, ctl('a0')], [1, ctl('a1')], [2, ctl('a2')]]) });
  E.tracks.set('b', 'pending');
  E.setVoiceCharacter({ drift: 1, spread: 0.5, tracking: 9 });
  assert.deepEqual(said, [
    ['a0', characterSeed('a', 0), 1, 0.5, 4],
    ['a1', characterSeed('a', 1), 1, 0.5, 4],
  ]);
  said.length = 0;
  E.tellCharacter('c', 0, ctl('c0'));
  E.tellCharacter('c', 1, {});   // a plugin has no such call
  assert.deepEqual(said, [['c0', characterSeed('c', 0), 1, 0.5, 4]]);
});

test('the UGen is sent the seed as a signed int and the amounts as floats', () => {
  const sent = [];
  const ctl = new DeviceController({ send: (m) => sent.push(m) }, { nodeID: 1000 }, 2);
  ctl.character(0xdeadbeef, 1, 0, 0.25);
  assert.deepEqual(sent, [['/u_cmd', 1000, 2, '/character',
    { type: 'i', value: 0xdeadbeef | 0 }, { type: 'f', value: 1 }, { type: 'f', value: 0 }, { type: 'f', value: 0.25 }]]);
});
