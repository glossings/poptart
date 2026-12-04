// A bare name read as audio that is both a track label and a bus something sends to reads the
// track (track first, on both engines) - and whatever was sent to the bus goes unheard. That is
// said, once, with how to choose. See src/bus-shadow.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';

import { audio, midi, mini, note, s, synth } from './src/signal.mjs';
import { Scheduler } from './src/scheduler.mjs';
import { audioReadsOf, busShadowWarner, evalBusShadows } from './src/bus-shadow.mjs';

const block = (label, sig) => ({ label, kind: 'labeled', sig });

// What one evaluation says, with each playing block's reads as its scheduler records them.
function evaluate(warn, blocks, groups = new Set()) {
  const engine = new Proxy({ getTime: () => 0 }, { get: (t, p) => (p in t ? t[p] : () => {}) });
  const reads = new Map(blocks.map((b) => {
    const sch = new Scheduler(engine, { trackId: b.label });
    sch.setPattern(b.sig);
    return [b, sch.audioReads];
  }));
  return evalBusShadows(warn, { blocks, readsOf: (b) => reads.get(b), groups });
}

const kick = block('kick', s('bd*4').bsend('low'));

test('a bare name that is a track and a bus something sends to is warned about', () => {
  const said = evaluate(busShadowWarner(), [block('low', s('hh*8')), kick, block('lowBus', audio('low'))]);
  assert.equal(said.length, 1);
  assert.equal(said[0].text, '[lowBus] audio("low") reads the track low, not the bus low');
  assert.match(said[0].detail, /kick sends to the bus low/);
  assert.match(said[0].detail, /audio\("bus:low"\) reads the bus, and audio\("track:low"\) the track/);
});

test('a sidechain and a control patch are warned about the same way', () => {
  const said = evaluate(busShadowWarner(), [
    block('low', s('hh*8')), kick,
    block('bass', note('c2').synth('Serum 2').fx('Pro-C 2').audio('low').param('Osc 1 Phase', audio('low'))),
  ]);
  assert.deepEqual(said.map((w) => w.text), [
    '[bass] .audio("low") reads the track low, not the bus low',
    '[bass] audio("low") on a control reads the track low, not the bus low',
  ]);
  assert.match(said[0].detail, /\.audio\("bus:low"\) reads the bus/);
});

test('nothing is said when nothing sends to a bus of that name', () => {
  assert.deepEqual(evaluate(busShadowWarner(), [block('low', s('hh*8')), block('lowBus', audio('low'))]), []);
});

test('nothing is said when no track has the name: it reads the bus', () => {
  assert.deepEqual(evaluate(busShadowWarner(), [kick, block('lowBus', audio('low'))]), []);
});

test('nothing is said for an explicit bus: or track:', () => {
  for (const name of ['bus:low', 'track:low']) {
    assert.deepEqual(evaluate(busShadowWarner(), [block('low', s('hh*8')), kick, block('lowBus', audio(name))]), [], name);
  }
});

test('a track reading its own name reads the bus, and is not warned about', () => {
  assert.deepEqual(evaluate(busShadowWarner(), [kick, block('low', audio('low'))]), []);
});

test('MIDI reads are left alone: a bus carries no notes', () => {
  assert.deepEqual(audioReadsOf(midi('low').synth('Serum 2')), []);
  assert.deepEqual(evaluate(busShadowWarner(), [block('low', s('hh*8')), kick, block('keys', midi('low').synth('Serum 2'))]), []);
});

test('said once, and again only after it stopped holding and came back', () => {
  const warn = busShadowWarner();
  const trap = [block('low', s('hh*8')), kick, block('lowBus', audio('low'))];
  assert.equal(evaluate(warn, trap).length, 1);
  assert.equal(evaluate(warn, trap).length, 0, 'not on every evaluation');
  assert.equal(evaluate(warn, [block('bass', s('hh*8')), kick, block('lowBus', audio('low'))]).length, 0, 'renamed: it reads the bus');
  assert.equal(evaluate(warn, trap).length, 1, 'the trap set again is said again');
});

test('a group\'s own bus is the group, not a collision', () => {
  const said = evaluate(busShadowWarner(), [block('drums', synth('W')), block('hat', s('hh*8').bus('drums')), block('rev', audio('drums'))], new Set(['drums']));
  assert.deepEqual(said, []);
});

test('a send name the editor wrapped in mini() counts; a pattern of names does not', () => {
  const reader = block('lowBus', audio('low'));
  const low = block('low', s('hh*8'));
  assert.equal(evaluate(busShadowWarner(), [low, block('kick', s('bd*4').bsend(mini('low'))), reader]).length, 1);
  assert.deepEqual(evaluate(busShadowWarner(), [low, block('kick', s('bd*4').bsend(mini('<low high>'))), reader]), []);
});
