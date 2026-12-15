// A rhythm's env(): `seq("0 . . 0").env({ ... })` is an env() gated by the rhythm's hits instead
// of the track's notes (see Sig#env). The scheduler sends the engine each hit's opening and closing
// with the lookahead, as it sends notes (_scheduleEnvHits); the engine runs the envelope natively.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from './src/index.mjs';
import * as envctl from './src/envctl.mjs';
import { env, mini, n, s, sine, setPatternWarn } from './src/signal.mjs';
import { Scheduler } from './src/scheduler.mjs';
import { registerDeviceParams } from './src/units.mjs';
import { seq, steps } from './src/widgets.mjs';

registerDeviceParams([
  { id: 'Filter', name: 'Filter', params: [{ id: 'cutoff', name: 'Cutoff', min: 0, max: 1 }] },
]);

const CYCLE = 2; // seconds, at 0.5 cps
const EARLY = 0.005; // the scheduler's NOTE_OFF_EARLY_SEC
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

/** A scheduler on a clock the test moves, ticked every 30 ms as the real timer does. */
function clocked() {
  const calls = [];
  let now = 0;
  const engine = new Proxy({ getTime: () => now }, {
    get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }),
  });
  const sched = new Scheduler(engine, { trackId: 't', cps: 0.5 });
  const of = (m) => calls.filter((c) => c.method === m).map((c) => c.args);
  return {
    sched,
    of,
    calls,
    gates: (name = 'Cutoff', before = Infinity) => of('gateParamEnv').filter((a) => a[2] === name && a[4] < before).map((a) => [a[3], Math.round(a[4] * 1e6) / 1e6]),
    /** The edges of the first cycle, played far enough on that its last end has been sent. */
    firstCycle(name = 'Cutoff') {
      this.play(CYCLE + 0.1);
      return this.gates(name, CYCLE);
    },
    play(sec) {
      if (!sched._running) { sched._running = true; sched._scheduledUntilCycle = 0; }
      for (; now <= sec + 1e-9; now += 0.03) sched._tick();
    },
  };
}

/** The [on, atSec] edges a rhythm's hits should send: each step index's onset and its early end. */
function edgesFor(hits, stepsPerCycle, len = 1) {
  const step = CYCLE / stepsPerCycle;
  const out = [];
  for (const i of hits) out.push([true, i * step], [false, (i + len) * step - EARLY]);
  return out.sort((a, b) => a[1] - b[1] || Number(a[0]) - Number(b[0])).map(([on, t]) => [on, Math.round(t * 1e6) / 1e6]);
}

const FIG = '0 . . . 0 0 0 . . . . . . . . .';

test('her line: the engine is told it is gated by hits, and each hit opens and closes it, back-to-back ones included', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('Filter').param('Cutoff', seq(FIG).env({ attack: 0.005, decay: 0.25, sustain: 0 }).range(0.15, 0.7)));
  const [set] = r.of('setParamEnv');
  assert.deepEqual(set.slice(0, 3), ['t', 1, 'Cutoff']);
  const ir = set[3];
  assert.equal(ir.hits, true, 'the engine is told, and handed no pattern');
  assert.equal(ir.attack, 0.005);
  assert.equal(ir.decay, 0.25);
  assert.equal(ir.sustain, 0);
  assert.equal(ir.release, 0.2, 'env()\'s default');
  assert.equal(ir.curve, -4, 'env()\'s default');
  assert.equal(ir.retrigger, true, 'env()\'s default');
  assert.equal(ir.min, 0.15);
  assert.equal(ir.max, 0.7);
  r.play(CYCLE - 0.2);
  assert.deepEqual(r.gates(), edgesFor([0, 4, 5, 6], 16));
  // The rhythm runs natively: nothing about it is polled onto the control.
  assert.equal(r.of('setParam').filter((a) => a[2] === 'Cutoff').length, 0);
  assert.equal(r.of('noteOn').length > 0, true, 'the track still plays its notes');
});

test('the next cycle opens it again, at the same steps', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').fx('Filter').param('Cutoff', seq(FIG).env({ decay: 0.25, sustain: 0 })));
  r.play(2 * CYCLE - 0.2);
  const ons = r.gates().filter(([on]) => on).map(([, t]) => t);
  assert.deepEqual(ons, [0, 0.5, 0.625, 0.75, 2, 2.5, 2.625, 2.75]);
});

test('a rest opens nothing; in a mini string or steps() neither does 0, but in n() a 0 is a note', () => {
  const cases = [
    ['"1 0 1 1"', mini('1 0 1 1'), [0, 2, 3], 4],
    ['"1 ~ 1 1"', mini('1 ~ 1 1'), [0, 2, 3], 4],
    ['steps("x . x x")', steps('x . x x'), [0, 2, 3], 4],
    ['n("0 ~ 0")', n('0 ~ 0'), [0, 2], 3],
  ];
  for (const [what, rhythm, hits, per] of cases) {
    const r = clocked();
    r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', rhythm.env()));
    assert.deepEqual(r.firstCycle(), edgesFor(hits, per), what);
  }
});

test('a step with velocity 0 opens nothing; velocity does not scale the envelope, as it does not env()\'s', () => {
  const r = clocked();
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', mini('1 1 1 1').vel('1 0 0.5 1').env()));
  assert.deepEqual(r.firstCycle(), edgesFor([0, 2, 3], 4));
  assert.ok(r.of('setParamEnv').every((a) => a[3].max === 1), 'its peak is its max');
});

test('it composes as env() does: .range() and .mul() rewrite its bounds, .mul(sine(4)) makes it an input', () => {
  const r = clocked();
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', seq(FIG).env({ sustain: 0 }).range(0.2, 0.6).mul(0.5)));
  const ir = r.of('setParamEnv')[0][3];
  assert.ok(near(ir.min, 0.1) && near(ir.max, 0.3), `bounds ${ir.min}..${ir.max}`);
  assert.equal(ir.hits, true);

  const x = clocked();
  x.sched.setPattern(s('bd').fx('Filter').param('Cutoff', seq(FIG).env({ sustain: 0 }).mul(sine(4))));
  assert.equal(x.of('setParamExpr').length, 1, 'the product is an expression the engine evaluates');
  const leaf = x.of('setParamEnv')[0];
  assert.equal(leaf[2], '~0~Cutoff', 'the envelope is its input');
  assert.equal(leaf[3].hits, true);
  assert.deepEqual(x.firstCycle('~0~Cutoff'), edgesFor([0, 4, 5, 6], 16), 'and its input is gated by the hits');

  const g = clocked();
  g.sched.setPattern(s('bd').gain(mini('1 ~ 1 1').env({ decay: 0.1, sustain: 0 })));
  assert.equal(g.of('setParamEnv')[0][2], 'gain', 'a channel control takes one too');
  assert.deepEqual(g.firstCycle('gain'), edgesFor([0, 2, 3], 4));
});

test('on an effect in a .split() branch', () => {
  const r = clocked();
  r.sched.setPattern(n(0).synth('FM').split((b) => b.fx('Filter').param('Cutoff', mini('1 ~ 1 ~').env({ sustain: 0 }))));
  const set = r.of('setParamEnv')[0];
  assert.ok(set, 'the envelope is programmed');
  assert.deepEqual(r.firstCycle(), edgesFor([0, 2], 4));
});

test('hits that overlap hold the gate: retrigger restarts the attack on each, retrigger: false only on the first', () => {
  // Two layers: a hit on every half, and one held all cycle.
  const run = (retrigger) => {
    const r = clocked();
    r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', mini('[1 1, 1]').env({ retrigger })));
    return r.firstCycle();
  };
  const end = Math.round((CYCLE - EARLY) * 1e6) / 1e6;
  assert.deepEqual(run(true), [[true, 0], [true, 0], [true, 1], [false, end]], 'every hit restarts it; it closes when the last ends');
  assert.deepEqual(run(false), [[true, 0], [false, end]], 'opened once, closed once');
});

test('the notes do not gate it, and it does not gate on the notes when the rhythm rests', () => {
  const r = clocked();
  r.sched.setPattern(note60('c3 c3 c3 c3').fx('Filter').param('Cutoff', mini('~ ~ 1 ~').env()));
  assert.deepEqual(r.firstCycle(), edgesFor([2], 4));
  assert.equal(r.of('noteOn').filter((a) => a[3] < CYCLE).length, 4);
});

function note60(text) {
  return core.note(text).synth('FM');
}

test('re-evaluated: kept, it carries on and closes what it opened; switched or dropped, it is cleared', () => {
  const r = clocked();
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', mini('1').env({ decay: 0.3 })));
  r.play(0.1); // opened at 0, its end (at 2 s) not yet sent
  assert.deepEqual(r.gates(), [[true, 0]]);
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', mini('1').env({ decay: 0.5 })));
  assert.equal(r.of('clearParamEnv').length, 0, 'the same envelope, updated in place');
  assert.equal(r.of('setParamEnv').at(-1)[3].decay, 0.5);
  r.play(CYCLE + 0.1);
  const g = r.gates();
  assert.deepEqual(g.slice(0, 2), [[true, 0], [false, CYCLE - EARLY]], 'the hit sent before the edit still closes');

  // From the rhythm to the notes: another synth, so it is cleared and made again.
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', env({ decay: 0.5 })));
  assert.deepEqual(r.of('clearParamEnv').at(-1), ['t', 1, 'Cutoff']);
  assert.equal(r.of('setParamEnv').at(-1)[3].hits, undefined);
  const before = r.of('gateParamEnv').length;
  r.play(3 * CYCLE);
  assert.equal(r.of('gateParamEnv').length, before, 'a note-gated env() is sent no hits');

  // ...and back, then dropped.
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', mini('1 1').env()));
  assert.equal(r.of('clearParamEnv').length, 2);
  assert.equal(r.of('setParamEnv').at(-1)[3].hits, true);
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', 0.5));
  assert.equal(r.of('clearParamEnv').length, 3);
  const after = r.of('gateParamEnv').length;
  r.play(5 * CYCLE);
  assert.equal(r.of('gateParamEnv').length, after, 'nothing more once it is gone');
});

test('stopping the track clears it', () => {
  const r = clocked();
  r.sched.setPattern(s('bd').fx('Filter').param('Cutoff', mini('1 1').env()));
  r.sched.stop();
  assert.deepEqual(r.of('clearParamEnv').at(-1), ['t', 1, 'Cutoff']);
});

test('an engine without gateParamEnv is sent the envelope and no hits, and nothing breaks', () => {
  const calls = [];
  let now = 0;
  const engine = { getTime: () => now };
  for (const m of ['createTrack', 'loadInstrument', 'loadEffect', 'unloadEffect', 'setParam', 'setParamEnv', 'clearParamEnv', 'playSample', 'noteOn', 'noteOff']) {
    engine[m] = (...a) => calls.push([m, ...a]);
  }
  const sched = new Scheduler(new Proxy(engine, { get: (t, p) => (p in t ? t[p] : () => {}) }), { trackId: 't', cps: 0.5 });
  sched.setPattern(s('bd').fx('Filter').param('Cutoff', mini('1 1').env()));
  sched._running = true;
  sched._scheduledUntilCycle = 0;
  for (; now < 1; now += 0.03) sched._tick();
  assert.ok(calls.some((c) => c[0] === 'setParamEnv'));
});

// --- read in JavaScript: the same envelope, off the rhythm's own steps ----------------------

test('read here, it rises at each hit and follows its decay, sustain and release', () => {
  const e = mini('1 ~ 1 1').env({ attack: 0, decay: 0.1, sustain: 0.5, release: 0.1, curve: 0 });
  const at = (pos) => e.sample(pos, 1, pos);
  assert.equal(at(0), 1, 'the attack is instant');
  assert.ok(near(at(0.05), 0.75), `halfway down the decay: ${at(0.05)}`);
  assert.ok(near(at(0.2), 0.5), 'held at the sustain');
  assert.ok(near(at(0.26), 0.45), `releasing from the step's end: ${at(0.26)}`);
  assert.equal(at(0.4), 0, 'released');
  assert.equal(at(0.5), 1, 'the next hit');
  assert.ok(at(0.751) > 0.9, `back-to-back: the third hit starts again, ${at(0.751)}`);
  assert.equal(at(0.74), 0.5);
  // .range() reads in its units.
  const r = mini('1 ~ 1 1').env({ attack: 0, decay: 0.1, sustain: 0.5, release: 0.1, curve: 0 }).range(100, 300);
  assert.equal(r.sample(0.2, 1, 0.2), 200);
});

test('retrigger: false holds through overlapping hits, read here as on the engine', () => {
  const ir = { attack: 0.2, decay: 0.1, sustain: 0.5, release: 0.1, curve: 0 };
  const held = mini('[1 1, 1]').env({ ...ir, retrigger: false });
  const again = mini('[1 1, 1]').env(ir);
  // At 0.6 s: one long attack is past its peak and into the decay; restarted at 0.5 it is still climbing.
  assert.ok(near(held.sample(0.6, 1, 0.6), 0.5), `held: ${held.sample(0.6, 1, 0.6)}`);
  assert.ok(near(again.sample(0.6, 1, 0.6), 0.5), `restarted from the floor at 0.5: ${again.sample(0.6, 1, 0.6)}`);
  assert.ok(near(held.sample(0.55, 1, 0.55), 0.5), 'held: sustaining');
  assert.ok(near(again.sample(0.55, 1, 0.55), 0.25), `restarted: a quarter up its attack, ${again.sample(0.55, 1, 0.55)}`);
});

test('without steps it warns and rests at its floor', () => {
  const said = [];
  setPatternWarn((m) => said.push(m));
  try {
    const e = sine(1).env({ min: 0.3 });
    assert.equal(e.sample(0.25, 1, 0.25), 0.3);
    assert.equal(said.length, 1);
    assert.match(said[0], /\.env\(\) needs a rhythm/);
  } finally {
    setPatternWarn(null);
  }
});

test('a pitched line\'s 0 is a hit: seq() heights and acid()-style notes open it', () => {
  const e = seq('0 . 0 .').env({ attack: 0, decay: 0, sustain: 1, release: 0 });
  assert.equal(e.sample(0.1, 1, 0.1), 1);
  assert.equal(e.sample(0.3, 1, 0.3), 0);
  assert.equal(e.sample(0.6, 1, 0.6), 1);
});

// --- its settings take what env()'s take, and a control drawn in them is live ---------------

const { injectLocations, beginWidgets, takeWidgets, setWidgetValue, captureMotion, clearCaptureHistory, Transport } = core;

function evalCode(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets(deck);
  const sig = new Function(...names, `return ${out}`)(...names.map((k) => core[k]));
  return { sig, widgets: takeWidgets() };
}

test('every setting takes a pattern, a signal or a knob(), sent as the number it stands at, again when it moves', () => {
  const code = 's("bd").fx("Filter").param("Cutoff", seq("0 . 0 .").env({ attack: "<0.01 0.02>", decay: knob(0.18), sustain: sine(1).range(0, 0.5), release: 0.3, curve: knob(-2, -8, 8) }))';
  const { sig, widgets } = evalCode(code);
  const r = clocked();
  r.sched.setPattern(sig);
  r.play(0.1);
  const first = r.of('setParamEnv')[0][3];
  for (const key of ['attack', 'decay', 'sustain', 'release', 'curve']) assert.equal(typeof first[key], 'number', key);
  assert.equal(first.attack, 0.01);
  assert.equal(first.decay, 0.18);
  assert.equal(first.curve, -2);
  assert.equal(first.hits, true);
  const decayKnob = widgets.inputs.find((w) => w.kind === 'knob' && w.value === 0.18);
  assert.ok(decayKnob, 'the knob in its options is drawn like any other');
  assert.equal(setWidgetValue('a', decayKnob.at, 0.6), true);
  r.play(0.2);
  assert.equal(r.of('setParamEnv').at(-1)[3].decay, 0.6, 'a turn reaches the engine');
  assert.equal(r.of('setParamEnv').at(-1)[3].hits, true);
  r.play(CYCLE + 0.1);
  assert.ok(r.of('setParamEnv').some((a) => a[3].attack === 0.02), 'the pattern moves on the next cycle');
  assert.ok(new Set(r.of('setParamEnv').map((a) => a[3].sustain)).size > 2, 'the sine moves the sustain');
});

test('a knob in its options is learned to MIDI like any drawn knob', () => {
  const { widgets } = evalCode('s("bd").fx("Filter").param("Cutoff", steps("x . x .").env({ decay: knob(0.2, { midi: { cc: 74 } }) }))');
  const k = widgets.inputs.find((w) => w.kind === 'knob');
  assert.deepEqual(k.opts.hardware, { cc: [74], note: null, channel: null, pickup: false, kind: 'knob' });
  evalCode('');
});

test('a knob in its options is recorded by the header\'s capture as any knob is', () => {
  clearCaptureHistory();
  const code = 's("bd").fx("Filter").param("Cutoff", seq("0 . 0 .").env({ decay: knob(0.2, 0, 1) }))';
  const { sig, widgets } = evalCode(code);
  const k = widgets.inputs.find((w) => w.kind === 'knob');
  const CPS = 0.5;
  let now = 100;
  const engine = new Proxy({ getTime: () => now }, { get: (t, p) => (p in t ? t[p] : () => {}) });
  const transport = new Transport(() => now, { cps: CPS, paused: true });
  transport.stop();
  transport.start();
  const sched = new Scheduler(engine, { transport, trackId: 't' });
  sched.setPattern(sig);
  sched.start(0);
  clearInterval(sched._timer);
  // Held at 0.2, swept to 0.8 through cycle 1, then left there for a phrase.
  for (; now < 100 + 6 / CPS; now += 0.03) {
    const p = transport.cycleAt(now);
    if (p >= 1 && p < 1.5) setWidgetValue('a', k.at, 0.2 + (p - 1) * 1.2);
    else if (p >= 1.5) setWidgetValue('a', k.at, 0.8);
    sched._tick();
  }
  sched.stop();
  transport.dispose();
  const takes = captureMotion();
  assert.equal(takes.length, 1, 'the move is kept');
  assert.equal(takes[0].at, k.at, 'and filed under the knob in the options');
  assert.equal(takes[0].kind, 'knob');
});


test('env editor moves are kept for capture: the take comes back as that setting of the call, together when one gesture moved two', () => {
  let sec = 0;
  core.clearCaptureHistory();
  core.setMotionClock({ now: () => sec, cycleAt: (deck, s) => (deck === 'a' ? s / 2 : null) });
  for (const [t, v] of [[10, 0.45], [10.5, 0.8], [11, 0.2]]) {
    sec = t;
    core.feedEnvMoves({ deck: 'a', at: 40, moves: [{ key: 'sustain', min: 0, max: 1, value: v }] });
  }
  sec = 20;
  const [t] = core.captureMotion();
  assert.equal(t.source, 'param');
  assert.deepEqual(t.env, { at: 40, key: 'sustain' });
  assert.deepEqual([t.min, t.max, t.value], [0, 1, 0.2]);
  assert.equal(t.shapes.length, 1);
  // The decay point is a time and a level: one gesture, two takes over the same cycles.
  for (const [s1, d, l] of [[30, 0.1, 0.5], [31, 0.4, 0.3]]) {
    sec = s1;
    core.feedEnvMoves({ deck: 'a', at: 40, moves: [
      { key: 'decay', min: 0, max: 10, curve: 'pow', curveExp: 3, value: d },
      { key: 'sustain', min: 0, max: 1, value: l },
    ] });
  }
  sec = 40;
  const both = core.captureMotion();
  assert.deepEqual(both.map((x) => x.env.key).sort(), ['decay', 'sustain']);
  assert.equal(new Set(both.map((x) => x.cycles)).size, 1);
  core.setMotionClock(null);
  core.clearCaptureHistory();
});

test('envCallEdits writes a setting given as code text in place of its number, or adds it', () => {
  const { findEnvCallAt, envCallEdits, applyEnvEdits } = envctl;
  const code = 'seq("0 . 0").env({ attack: 0, sustain: 0.45 })';
  const call = findEnvCallAt(code, code.indexOf('env'));
  const text = 'knob(0.2).record({ cycles: 4, take: "t" })';
  assert.equal(applyEnvEdits(code, envCallEdits(code, call, { sustain: { text } }).edits), `seq("0 . 0").env({ attack: 0, sustain: ${text} })`);
  assert.equal(applyEnvEdits(code, envCallEdits(code, call, { decay: { text } }).edits), `seq("0 . 0").env({ attack: 0, sustain: 0.45, decay: ${text} })`);
});
