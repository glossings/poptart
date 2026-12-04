'use strict';

// A program loaded into one of poptart's own devices after a control was set from outside the
// pattern - a turn in the device's window, or a file picked onto a Click Sample - on the Node
// engine (engine/state.js and engine/params.js's dropHandRamps), with no scsynth behind it.
//
// Such a set goes out through rampTo like any polled value, so the control ends up mapped onto a
// ramp's bus, and a program load puts every mapped control back on its bus (the device
// controller's readProgram). Without dropHandRamps that ramp, still writing the old value, won over
// every preset loaded afterwards: a Kick given a long Click Sample kept playing it under every
// preset, while its panel (drawn from the program) said "none". What this guards, as
// device-hand-ramp-sclang.test.js does for poptart.scd: (1) a ramp nothing polls is dropped before
// the load and its control set where it was, so the program moves it and nothing maps it back;
// (2) a ramp the pattern polls (held for it) stays and is mapped back, as a driven control is.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fakeEngine } = require('./test-support/fake-engine');
const { DeviceController, DeviceDesc } = require('./server/device');
const { Group, Synth } = require('./server/objects');

const PARAMS = [
  { id: 'tone', name: 'Tone', default: 0.45 },
  { id: 'clicksample', name: 'Click Sample', default: 0 },
];
const TONE = 0;
const CLICK = 1;

function rig() {
  const fe = fakeEngine({ sections: ['tracks', 'routing', 'loads', 'ids', 'params', 'expr', 'state'] });
  const { E, S } = fe;
  const head = Synth.basicNew('poptart_head', S, S.nextNodeID());
  const ctl = new DeviceController(S, head, 10);
  ctl.deviceName = 'Kick';
  ctl.info = new DeviceDesc('Kick', PARAMS);
  ctl._positions = PARAMS.map((p) => p.default);
  const track = {
    key: 't', group: Group.basicNew(S, S.nextNodeID()), chain: Group.basicNew(S, S.nextNodeID()), head,
    controllers: new Map([[0, ctl]]), loaded: new Map([[0, 'Kick']]), wanted: new Map(),
    nodes: new Map(), wet: new Map(), lfos: new Map(), envs: new Map(), ramps: new Map(), resting: new Map(),
    taps: new Map(), held: 0, gains: new Map(), xos: new Map(),
  };
  E.tracks.set('t', track);
  return { ...fe, ctl, track };
}

async function load(fe, params, seq) {
  const p = path.join(os.tmpdir(), `poptart-hand-ramp-${process.pid}-${seq}.json`);
  fs.writeFileSync(p, JSON.stringify({ device: 'Kick', params }));
  fe.E.dispatch('/poptart/setPluginState', ['t', 0, p, 0, seq]);
  for (let i = 0; i < 100; i++) {
    const m = fe.told.find((x) => x.address === '/poptart/stateLanded' && x.args[2] === seq);
    if (m) return m.args[3];
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('the program never landed');
}

test('a file picked onto a control outside the pattern does not outlast the next preset', async () => {
  const fe = rig();
  const { E, ctl, track } = fe;
  // The file lands in option slot 1 and the control is pointed at it (osc-engine's
  // _loadDeviceSample): a setParam nothing polls.
  E.dispatch('/poptart/setParam', ['t', 0, 'clicksample', 1, 0]);
  assert.ok(track.ramps.has('slot0_clicksample'), 'the set rides a ramp');
  assert.strictEqual(ctl._buses.has(CLICK), true, 'and the control is mapped onto it');

  // A shipped preset, which names Click Sample at "none".
  assert.strictEqual(await load(fe, { tone: 0.6, clicksample: 0 }, 1), 1);
  assert.ok(!track.ramps.has('slot0_clicksample'), 'the ramp still writing the old file was left behind');
  assert.strictEqual(ctl._buses.has(CLICK), false, 'Click Sample was mapped back onto the ramp, so the file keeps playing');
  assert.strictEqual(ctl._positions[CLICK], 0, 'the program did not move Click Sample');
});

test('a control the pattern polls stays on its ramp through a program', async () => {
  const fe = rig();
  const { E, ctl, track } = fe;
  E.dispatch('/poptart/holdParam', ['t', 0, 'tone']);
  E.dispatch('/poptart/setParam', ['t', 0, 'tone', 0.3, 0]);
  const bus = track.ramps.get('slot0_tone')?.bus.index;
  assert.ok(bus != null);
  assert.strictEqual(await load(fe, { tone: 0.9, clicksample: 0 }, 2), 1);
  assert.ok(track.ramps.has('slot0_tone'), 'the pattern lost its ramp');
  assert.strictEqual(ctl._buses.get(TONE), bus, 'the polled control was not mapped back after the load');
});
