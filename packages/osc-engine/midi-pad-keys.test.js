'use strict';

// A grid controller poptart drives: in the MIDI input's own path (server/midi-routes.js, which the node
// engine's worker runs) its pads are one track's keys - mapped to the keys layout's notes before the
// route's transpose, scale or defer - and no other midikeys() on it hears them. No engine boots.

const { test } = require('node:test');
const assert = require('node:assert');

const { DirectRoutes } = require('./server/midi-routes');
const { OscEngine } = require('./index.js');

const SRC = 7;
const NOTE_ON = 0x90;
const NOTE_OFF = 0x80;
const table = (map) => Array.from({ length: 128 }, (_, i) => map[i] ?? -1);
const target = { kind: 'vst', node: 3000, index: 18 };
// the notes a handle() call sent to the instrument: [status, d1, d2]
const played = ({ sends }) => sends.filter((m) => m[0] === '/u_cmd' && m[3] === '/midi_msg').map((m) => [...m[4].value]);

function rig(keys = {}) {
  const r = new DirectRoutes();
  r.set('poptart_mk_pad', { kind: 'keys', chan: null, srcID: SRC, transpose: 2, scalePcs: [0, 2, 4, 5, 7, 9, 11], defer: false, target, ...keys });
  r.set('poptart_mk_drone', { kind: 'keys', chan: null, srcID: SRC, transpose: 0, scalePcs: null, defer: false, target: { ...target, node: 3001 } });
  return r;
}

test('a pad plays the layout\'s note on the picked route, through its transpose and scale, with the pad\'s velocity', () => {
  const r = rig();
  r.padKeys(SRC, { route: 'poptart_mk_pad', table: table({ 11: 60, 12: 63 }) });
  const on = r.handle(SRC, NOTE_ON, 11, 100);
  assert.deepStrictEqual(played(on), [[NOTE_ON, 62, 100]], '60 + 2 in C major');
  assert.deepStrictEqual(Object.keys(on.results), ['poptart_mk_pad'], 'the other route hears nothing');
  assert.strictEqual(on.results.poptart_mk_pad.note, 62, 'the record feed gets the note as it sounds');
  assert.deepStrictEqual(played(r.handle(SRC, NOTE_ON, 12, 30)), [[NOTE_ON, 65, 30]]);
  assert.deepStrictEqual(played(r.handle(SRC, NOTE_OFF, 11, 0)), [[NOTE_OFF, 62, 0]]);
  // a running-status note-on of velocity 0 is an off too
  assert.deepStrictEqual(played(r.handle(SRC, NOTE_ON, 12, 0)), [[NOTE_OFF, 65, 0]]);
});

test('a release ends what its press began after the table moved; a pad without a note and the buttons play nothing', () => {
  const r = rig();
  r.padKeys(SRC, { route: 'poptart_mk_drone', table: table({ 11: 60 }) });
  r.handle(SRC, NOTE_ON, 11, 90);
  r.padKeys(SRC, { route: 'poptart_mk_drone', table: table({ 11: 72 }) });
  assert.deepStrictEqual(played(r.handle(SRC, NOTE_OFF, 11, 0)), [[NOTE_OFF, 60, 0]]);
  assert.deepStrictEqual(played(r.handle(SRC, NOTE_ON, 11, 90)), [[NOTE_ON, 72, 90]]);
  assert.deepStrictEqual(r.handle(SRC, NOTE_ON, 50, 90).sends, []);
  assert.deepStrictEqual(r.handle(SRC, 0xB0, 89, 127).sends, [], 'a button\'s CC reaches no instrument');
  assert.deepStrictEqual(r.handle(SRC, 0xD0, 40, 0).sends, [], 'nor pressure');
  assert.deepStrictEqual(r.handle(SRC, 0xE0, 0, 64).sends, [], 'nor bend');
  // poly pressure follows its pad's note
  assert.deepStrictEqual(played(r.handle(SRC, 0xA0, 11, 55)), [[0xA0, 72, 55]]);
});

test('no route picked: every midikeys() on the source is deaf to its pads; another source is untouched', () => {
  const r = rig();
  r.padKeys(SRC, { route: '', table: table({ 11: 60 }) });
  assert.deepStrictEqual(r.handle(SRC, NOTE_ON, 11, 100).sends, []);
  r.set('poptart_mk_other', { kind: 'keys', chan: null, srcID: 8, transpose: 0, scalePcs: null, defer: false, target });
  assert.deepStrictEqual(played(r.handle(8, NOTE_ON, 60, 100)), [[NOTE_ON, 60, 100]]);
});

test('handed back, the routes hear the source exactly as they did', () => {
  const r = rig();
  r.padKeys(SRC, { route: 'poptart_mk_pad', table: table({ 11: 60 }) });
  r.padKeys(SRC, null);
  const on = r.handle(SRC, NOTE_ON, 40, 100);
  assert.deepStrictEqual(played(on).sort(), [[NOTE_ON, 40, 100], [NOTE_ON, 41, 100]].sort());
  assert.deepStrictEqual(played(r.handle(SRC, 0xB0, 1, 20)).length, 2, 'CCs pass again');
});

test('a defer route (a dynamic pitch-op chain) is told the pad\'s note, for Node\'s chain to work on', () => {
  const r = rig({ defer: true });
  r.padKeys(SRC, { route: 'poptart_mk_pad', table: table({ 11: 60 }) });
  const on = r.handle(SRC, NOTE_ON, 11, 100);
  assert.deepStrictEqual(on.results.poptart_mk_pad, { defer: true, note: 60, veloc: 100, on: true });
  assert.deepStrictEqual(r.handle(SRC, NOTE_OFF, 11, 0).results.poptart_mk_pad, { defer: true, note: 60, veloc: 0, on: false });
});

test('the engine tells its MIDI input a controller\'s pads, and hands it back', () => {
  const e = new OscEngine({ sclangPath: '/usr/bin/false' });
  const sent = [];
  e._send = (addr, args) => sent.push({ addr, args });
  e.setPadKeys('Launchpad Pro MK3 LPProMK3 MIDI', 't1', table({ 11: 60 }));
  e.setPadKeys('Launchpad Pro MK3 LPProMK3 MIDI', '', null);
  assert.strictEqual(sent[0].addr, '/poptart/padKeys');
  assert.deepStrictEqual(sent[0].args.slice(0, 3), ['Launchpad Pro MK3 LPProMK3 MIDI', 1, 't1']);
  assert.strictEqual(sent[0].args[3].split(',')[11], '60');
  assert.strictEqual(sent[0].args[3].split(',').length, 128);
  assert.deepStrictEqual(sent[1].args, ['Launchpad Pro MK3 LPProMK3 MIDI', 0, '', '']);
});

test('two midikeys routes on one source: each plays only while it is the one picked', () => {
  const r = rig();
  const only = (pickedRoute, other) => {
    r.padKeys(SRC, { route: pickedRoute, table: table({ 11: 60 }) });
    const on = r.handle(SRC, NOTE_ON, 11, 100);
    const off = r.handle(SRC, NOTE_OFF, 11, 0);
    assert.deepStrictEqual(Object.keys(on.results), [pickedRoute]);
    assert.ok(played(on).length === 1 && played(off).length === 1, `${pickedRoute} sounds`);
    assert.ok(!(other in on.results) && !(other in off.results), `${other} hears nothing`);
  };
  only('poptart_mk_pad', 'poptart_mk_drone');
  only('poptart_mk_drone', 'poptart_mk_pad');
  only('poptart_mk_pad', 'poptart_mk_drone');
});
