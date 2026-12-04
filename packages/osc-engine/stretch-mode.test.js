'use strict';

// How a stretched sample is stretched (Sig#stretchmode) on the Node engine's playSample handler,
// with no scsynth behind it: msg[28] 0 is the clean voices (the keylock's stretcher), 1 the grain
// ones, as poptart.scd and the direct path (direct.js) choose. An unstretched event takes neither.

const { test } = require('node:test');
const assert = require('node:assert');
const { fakeEngine } = require('./test-support/fake-engine');
const { Group, Bus, Buffer: ScBuffer } = require('./server/objects');

function rig() {
  const fe = fakeEngine({ sections: ['tracks', 'routing', 'loads', 'ids', 'notes', 'sampler'] });
  const { E, S } = fe;
  const buf = new ScBuffer(S);
  buf.numChannels = 2;
  buf.numFrames = 48000;
  E.samplePacks.set('loops', [buf]);
  E.tracks.set('t', {
    key: 't', group: Group.basicNew(S, S.nextNodeID()), inBus: Bus.audio(S, 2), bendBus: Bus.control(S, 1),
    envs: new Map(), lfos: new Map(), held: 0, controllers: new Map(), loaded: new Map(),
  });
  return fe;
}

/** The def a playSample message spawns, given its stretch and its stretch mode. */
function defFor(stretch, mode) {
  const { E, sent } = rig();
  const msg = ['t', 'loops', 0, 0, 1, 0, 1, stretch, 1, 0, 1, 1, 0, 0, 0, 1, 0.05, 0, 1, 0, 0, 0, 0.08, 20, 0, 0, ''];
  if (mode != null) msg.push(mode);
  E.dispatch('/poptart/playSample', msg);
  return sent.find((m) => m[0] === '/s_new')?.[1];
}

test('a stretched sample plays the clean voice unless it asks for grains', () => {
  assert.strictEqual(defFor(2, 0), 'poptart_sample_clean_2');
  assert.strictEqual(defFor(2, undefined), 'poptart_sample_clean_2', 'no mode is the clean one');
  assert.strictEqual(defFor(2, 1), 'poptart_sample_warp_2');
  assert.strictEqual(defFor(1, 1), 'poptart_sample_2', 'an unstretched event is neither');
});
