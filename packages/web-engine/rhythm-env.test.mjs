// A rhythm's env() in the browser (pattern-core's Sig#env): the envelope runs on the parameter,
// opened and closed by the hits the scheduler sends with the lookahead (gateParamEnv), and the
// track's notes leave it alone.

import test from 'node:test';
import assert from 'node:assert/strict';

import { FakeAudioContext, fakeWorkletFor } from './fake-context.mjs';
import { catalog } from './src/catalog.mjs';
import { WebAudioEngine } from './src/engine/web-audio-engine.mjs';
import { EnvConnection } from './src/engine/modulators.mjs';
import { n, mini } from '../pattern-core/src/signal.mjs';
import { seq } from '../pattern-core/src/widgets.mjs';
import { Scheduler } from '../pattern-core/src/scheduler.mjs';

const CPS = 0.5; // a cycle is 2 s; a sixteenth 0.125 s

/**
 * The engine and a scheduler driving it, played up to `sec` as the timer would, 30 ms a tick.
 * `unit(t)` is where the envelope was at `t`, 0..1, read as the clock passed it: the connection
 * keeps only what is still ahead of the clock.
 */
function playing(pattern, sec) {
  const ctx = new FakeAudioContext();
  const engine = new WebAudioEngine(ctx, { registry: catalog, warn: () => {}, AudioWorkletNode: fakeWorkletFor(catalog) });
  const sched = new Scheduler(engine, { trackId: 't1', cps: CPS });
  sched.setPattern(pattern);
  sched._running = true;
  sched._scheduledUntilCycle = 0;
  const env = engine.envelopes.get('t1').get('1:Cutoff');
  const seen = new Map(); // ms -> unit
  for (; ctx.currentTime <= sec; ctx.advance(0.03)) {
    sched._tick();
    for (let ms = Math.ceil(ctx.currentTime * 1e4); ms < (ctx.currentTime + 0.03) * 1e4; ms++) seen.set(ms, env._unitAt(ms / 1e4));
  }
  const unit = (t) => {
    const v = seen.get(Math.round(t * 1e4));
    assert.ok(v != null, `no reading at ${t}`);
    return v;
  };
  return { ctx, engine, sched, env, unit };
}

const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

test('her line: the cutoff rises on each hit and falls through its decay, back-to-back hits each starting again', () => {
  const line = n(0).sc().chord('m9').synth('FM').legato()
    .fx('Filter').param('Mode', 'ladder')
    .param('Cutoff', seq('0 . . . 0 0 0 . . . . . . . . .').env({ attack: 0.005, decay: 0.25, sustain: 0 }).range(0.15, 0.7));
  const { env, unit } = playing(line, 1.5);
  assert.ok(env instanceof EnvConnection, 'an envelope runs on the cutoff');
  assert.equal(env.ir.hits, true);
  // Hits at 0, 0.5, 0.625 and 0.75 s.
  for (const hit of [0, 0.5, 0.625, 0.75]) {
    assert.ok(near(unit(hit + 0.005), 1), `at its peak 5 ms after the hit at ${hit}: ${unit(hit + 0.005)}`);
  }
  // Retriggered: each back-to-back hit starts from the floor, so a moment in it is low.
  assert.ok(unit(0.6251) < 0.1, `the hit at 0.625 starts from the floor: ${unit(0.6251)}`);
  assert.ok(unit(0.62) > 0.1, `the hit before it was still decaying: ${unit(0.62)}`);
  // The step ends at 0.125 s and the 0.2 s release (env()'s default) takes what is left of the
  // decay to the floor by 0.32 s, well before the next hit.
  assert.ok(unit(0.3) < 0.01, `nearly at the floor: ${unit(0.3)}`);
  assert.equal(unit(0.45), 0);
  // In the range it was sent, 0.15 to 0.7 of the cutoff's travel.
  assert.ok(env.ir.max > env.ir.min);
  assert.ok(near(env._scale(1), env.ir.max) && near(env._scale(0), env.ir.min));
});

test('it holds its sustain while the hit lasts and releases from the end of the step', () => {
  // A hit a quarter cycle long: 0 to 0.5 s, ending 5 ms early.
  const { unit } = playing(n(0).synth('FM').fx('Filter').param('Cutoff', mini('1 ~ ~ ~').env({ attack: 0.01, decay: 0.05, sustain: 0.5, release: 0.1, curve: 0 })), 1);
  assert.ok(near(unit(0.005), 0.5), `halfway up the attack: ${unit(0.005)}`);
  assert.ok(near(unit(0.01), 1));
  assert.ok(near(unit(0.035), 0.75), `halfway down the decay: ${unit(0.035)}`);
  assert.ok(near(unit(0.3), 0.5), 'held at the sustain');
  const end = 0.5 - 0.005;
  assert.ok(near(unit(end + 0.05), 0.25), `halfway through the release: ${unit(end + 0.05)}`);
  assert.equal(unit(end + 0.2), 0);
});

test('the notes do not open it', () => {
  const { engine, env, unit } = playing(n(0).synth('FM').fx('Filter').param('Cutoff', mini('~ ~ 1 ~').env({ attack: 0, decay: 0.1, sustain: 0 })), 0.9);
  assert.equal(unit(0.01), 0, 'the note at 0 left it at its floor');
  assert.ok(env._unitAt(1.001) > 0.9, 'the hit at 1 s does');
  engine.noteOn('t1', 60, 1, 1.5);
  engine.noteOff('t1', 60, 1.6);
  assert.ok(env._unitAt(1.51) < 1e-3, 'a note played by hand does not');
});

test('a re-evaluation from the notes to the rhythm makes it again; the notes\' gate goes with the old one', () => {
  const ctx = new FakeAudioContext();
  const engine = new WebAudioEngine(ctx, { registry: catalog, warn: () => {}, AudioWorkletNode: fakeWorkletFor(catalog) });
  engine.createTrack('t1');
  engine.loadInstrument('t1', 'Wavetable');
  engine.loadEffect('t1', 'Filter', 1);
  engine.setParamEnv('t1', 1, 'Cutoff', { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2, min: 0, max: 1 });
  const notes = engine.envelopes.get('t1').get('1:Cutoff');
  engine.noteOn('t1', 60, 1, 0); // held
  engine.setParamEnv('t1', 1, 'Cutoff', { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2, min: 0, max: 1, hits: true });
  const hits = engine.envelopes.get('t1').get('1:Cutoff');
  assert.notEqual(hits, notes, 'another envelope');
  assert.equal(hits._unitAt(0.05), 0, 'born closed, though a note is held');
  engine.gateParamEnv('t1', 1, 'Cutoff', true, 0.1);
  assert.ok(near(hits._unitAt(0.11), 1));
  engine.gateParamEnv('t1', 1, 'Cutoff', false, 0.3);
  assert.ok(hits._unitAt(0.6) < 1e-3, 'closed by its hit, not by the note still held');
  // A hit sent to a note-gated envelope is not one.
  engine.setParamEnv('t1', 1, 'Cutoff', { attack: 0.01, decay: 0.1, sustain: 0.5, release: 0.2, min: 0, max: 1 });
  const back = engine.envelopes.get('t1').get('1:Cutoff');
  const before = back._unitAt(1.01);
  engine.gateParamEnv('t1', 1, 'Cutoff', true, 1);
  assert.equal(back._unitAt(1.01), before);
});
