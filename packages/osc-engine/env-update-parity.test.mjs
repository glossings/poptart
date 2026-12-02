// An env() whose settings change while it sounds - a knob on its decay - on both engines.
//
// The desktop's envelope is an EnvGen (poptart_env_ar), and a re-sent env() sets its controls in
// place. EnvGen reads a segment's time and target as the segment STARTS: a decay turned during
// the attack is the decay this note falls with, one turned during the decay waits for the next
// note, and a release time turned while the note is still held is the release it ends with. The
// browser's EnvConnection has to land a change the same way, so the desktop's def is rendered
// offline (scsynth NRT) with the changes sent at their times, the browser's connection is given
// the same changes at the same times, and the two are read side by side.
//
// Skipped, not failed, where scsynth cannot run.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { EnvConnection } from '../web-engine/src/engine/modulators.mjs';

const require = createRequire(import.meta.url);
const { renderNRT } = require('./test-support/nrt');
const synthdef = require('./synthdef');
const { locateServer } = require('./server/locate');
const { extensionFlags } = require('./server/defs');
const bootDef = (name) => synthdef.defsFor(extensionFlags(locateServer().extensionsDir)).find((d) => d.name === name).def;

const SR = 48000;
const f = (v) => ({ type: 'f', value: v });

// Each case: the settings it starts with, the gate's edges, and the changes sent while it plays.
const CASES = [
  { what: 'a decay turned during the attack is this note\'s decay',
    ir: { attack: 0.2, decay: 1, sustain: 0, release: 0.2 }, edges: [[0, 1]], sets: [[0.1, { decay: 0.1 }]] },
  { what: 'a decay turned during the decay waits for the next note',
    ir: { attack: 0.2, decay: 1, sustain: 0, release: 0.2 }, edges: [[0, 1], [1.5, 0], [1.6, 1]], sets: [[0.5, { decay: 0.1 }]] },
  { what: 'a release turned while the note is held is the release it ends with',
    ir: { attack: 0.05, decay: 0.1, sustain: 0.5, release: 0.2 }, edges: [[0, 1], [1.2, 0]], sets: [[0.6, { release: 1 }]] },
  { what: 'a sustain turned during the attack is where this note settles',
    ir: { attack: 0.3, decay: 0.2, sustain: 0.2, release: 0.2 }, edges: [[0, 1]], sets: [[0.1, { sustain: 0.8 }]] },
  { what: 'a new range moves the envelope at once, the segment under way included',
    ir: { attack: 0.2, decay: 1, sustain: 0, release: 0.2 }, edges: [[0, 1]], sets: [[0.6, { max: 0.5 }]] },
];
const KEY = { attack: 'atk', decay: 'dec', sustain: 'sus', release: 'rel', max: 'hi' };

// The browser's connection, played the case: every edge is sent at once (as the scheduler sends
// them a lookahead early) and every change at its own time, and it is read on a clock that moves.
function browser(c, times) {
  const ctx = { currentTime: 0 };
  const param = { value: 0, cancelScheduledValues() {}, cancelAndHoldAtTime() {}, setValueAtTime() {}, linearRampToValueAtTime() {} };
  const env = new EnvConnection(ctx, param, { ...c.ir, curve: 0, min: 0, max: 1, retrigger: false });
  const events = [...c.edges.map(([t, on]) => ({ t: Math.max(0, t - 0.1), edge: [t, on] })), ...c.sets.map(([t, set]) => ({ t, set }))]
    .sort((a, b) => a.t - b.t);
  const out = [];
  let i = 0;
  for (const t of times) {
    while (i < events.length && events[i].t <= t) {
      const e = events[i++];
      ctx.currentTime = e.t;
      if (e.edge) (e.edge[1] ? env.gateOn(e.edge[0]) : env.gateOff(e.edge[0]));
      else env.update({ ...env.ir, ...e.set });
    }
    ctx.currentTime = t;
    out.push(env.valueAt(t));
  }
  return out;
}

test('a change to an envelope\'s settings lands on the same segments on both engines', (t) => {
  const cmds = [[0, ['/d_recv', bootDef('poptart_env_ar')]]];
  CASES.forEach((c, k) => {
    const id = 1000 + k;
    const ir = c.ir;
    cmds.push([0, ['/s_new', 'poptart_env_ar', id, 0, 0, 'out', 2 * k, 'atk', f(ir.attack), 'dec', f(ir.decay), 'sus', f(ir.sustain), 'rel', f(ir.release), 'curve', 0, 'gate', 0]]);
    for (const [at, on] of c.edges) cmds.push([at, ['/n_set', id, 'gate', on]]);
    for (const [at, set] of c.sets) cmds.push([at, ['/n_set', id, ...Object.entries(set).flatMap(([key, v]) => [KEY[key], f(v)])]]);
  });
  cmds.sort((a, b) => a[0] - b[0]);
  const r = renderNRT(cmds, { duration: 3, sampleRate: SR, outChannels: 2 * CASES.length });
  if (!r.data) { t.skip(r.why); return; }

  // Read between the changes' own instants: a control set lands on the desktop at its block.
  const times = Array.from({ length: 290 }, (_, i) => 0.01 * (i + 1) + 0.005);
  CASES.forEach((c, k) => {
    const web = browser(c, times);
    let worst = 0;
    let at = 0;
    times.forEach((time, i) => {
      const desk = r.at(2 * k, Math.round(time * SR));
      const d = Math.abs(desk - web[i]);
      if (d > worst) { worst = d; at = time; }
    });
    // A control set lands on the desktop at its block, the browser's at its time: a block's worth.
    assert.ok(worst < 0.01, `${c.what}: the engines differ by ${worst.toFixed(4)} at ${at.toFixed(2)} s`);
  });
});

test('the browser lands each change where the desktop would', () => {
  const times = [0.25, 0.35, 0.7, 1.4, 1.7, 1.85];
  const [early, late, release, sustain] = CASES.map((c) => browser(c, [...times].sort((a, b) => a - b)));
  const at = (vals, time) => vals[[...times].sort((a, b) => a - b).indexOf(time)];
  assert.ok(Math.abs(at(early, 0.25) - 0.5) < 1e-6, 'halfway down the new 0.1 s decay');
  assert.equal(at(early, 0.35), 0);
  assert.ok(Math.abs(at(late, 0.7) - 0.5) < 1e-6, 'still on the 1 s decay it started');
  assert.ok(Math.abs(at(late, 1.85) - 0.5) < 1e-6, 'the next note falls with the new one');
  assert.ok(Math.abs(at(release, 1.7) - 0.25) < 1e-6, 'halfway down the new 1 s release');
  assert.ok(Math.abs(at(sustain, 1.4) - 0.8) < 1e-6, 'settled on the new sustain');
});
