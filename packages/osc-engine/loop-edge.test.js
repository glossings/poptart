'use strict';

// Feedback between tracks (engine/tracks.js's trackLevels and reorderTracks): the edge that closes a
// loop reads the block before (poptart_busread with fb 1, an InFeedback), and every other edge this
// block's audio. Which edge is chosen is in node-order.test.js; this renders both readers on a real
// scsynth, both run BEFORE the writer of the bus they read, as a closing edge does: the closing one
// carries the signal, an ordinary one would hear silence.
//
// Needs scsynth and an audio device; skipped without them. Nothing sounds - all private buses.

const { test } = require('node:test');
const assert = require('node:assert');
const { bootEngine, skipReason } = require('./test-support/scsynth');
const { captureBus } = require('./test-support/capture');
const { Synth, Bus } = require('./server/objects');

test('a closing edge plays the block before; an ordinary one would hear silence', async (t) => {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  const { S, E, quit } = await bootEngine({ port: 57475, sections: [] });
  try {
    const src = Bus.audio(S, 2);
    const fbOut = Bus.audio(S, 2);
    const plainOut = Bus.audio(S, 2);
    const g = E.levelGroups[0];
    // Readers first, then the writer of `src` after them: 0.5 on both sides.
    Synth.new(S, 'poptart_busread', ['out', fbOut.index, 'in', src.index, 'fb', 1], g, 'addToTail');
    Synth.new(S, 'poptart_busread', ['out', plainOut.index, 'in', src.index, 'fb', 0], g, 'addToTail');
    Synth.new(S, 'poptart_lfo_square_ar', ['out', src.index, 'lo', 0.5, 'hi', 0.5], g, 'addToTail');
    await S.sync();
    const fb = await captureBus(S, fbOut.index, 0.3, { target: E.recGroup });
    const plain = await captureBus(S, plainOut.index, 0.3, { target: E.recGroup });
    assert.ok(fb.frames > 4800, `recorded ${fb.frames} frames`);
    const mid = Math.floor(fb.frames / 2);
    assert.ok(Math.abs(fb.at(0, mid) - 0.5) < 1e-6, `the loop's closing edge is silent (${fb.at(0, mid)})`);
    assert.ok(Math.abs(fb.at(1, mid) - 0.5) < 1e-6);
    assert.ok(Math.abs(plain.at(0, Math.floor(plain.frames / 2))) < 1e-6, 'an ordinary read of a later writer hears nothing');
  } finally {
    await quit();
  }
});

test("a track's own output onto its own control plays round its loop of one", async (t) => {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  const { S, E, quit, output } = await bootEngine({ port: 57479, sections: ['tracks', 'routing', 'loads', 'ids', 'params', 'expr'] });
  try {
    E.dispatch('/poptart/createTrack', ['a', 'dry', 0]);
    let a = null;
    for (let i = 0; i < 100 && !E.isTrack(a); i++) { a = E.tracks.get('a'); await new Promise((r) => setTimeout(r, 20)); }
    await S.sync();
    // A steady 0.25 into a's input, and a's postgain patched with its own output:
    // audio("a").mul(2).add(1). Each block is 0.25 * (1 + 2 * the block before), which settles
    // at 0.5 - and only does if the loop runs, a block late.
    Synth.new(S, 'poptart_lfo_square_ar', ['out', a.inBus.index, 'lo', 0.25, 'hi', 0.25], a.voices, 'addToHead');
    const self = { k: 'in', i: 0, rate: 'ar', source: 'a' };
    E.dispatch('/poptart/setParamExpr', ['a', -1, 'postgain', JSON.stringify({ k: 'op', op: 'add', a: [{ k: 'op', op: 'mul', a: [self, { k: 'const', v: 2 }] }, { k: 'const', v: 1 }] })]);
    let feed = null;
    for (let i = 0; i < 100 && !feed; i++) { feed = E.sourceFeeds.get('a'); await new Promise((r) => setTimeout(r, 20)); }
    assert.ok(feed, "a's own output is offered on its feed");
    assert.deepEqual([...E.loopEdges], ['a|a']);
    await new Promise((r) => setTimeout(r, 300));
    const cap = await captureBus(S, feed.bus.index, 0.3, { target: E.recGroup });
    const mid = Math.floor(cap.frames / 2);
    assert.ok(Math.abs(cap.at(0, mid) - 0.5) < 1e-5, `the loop settles at 0.5 (${cap.at(0, mid)})`);
    assert.ok(!/FAILURE IN SERVER/.test(output), 'the server failed a command');
  } finally {
    await quit();
  }
});

test('a loop that runs away stays finite, and so does the mix it plays into', async (t) => {
  const why = skipReason();
  if (why) { t.skip(why); return; }
  const { S, E, quit, output } = await bootEngine({ port: 57480, sections: ['tracks', 'routing', 'loads', 'ids', 'params', 'expr'] });
  const wait = (s) => new Promise((r) => setTimeout(r, s * 1000));
  const built = async (key) => {
    for (let i = 0; i < 100; i++) { const tr = E.tracks.get(key); if (E.isTrack(tr)) return tr; await wait(0.02); }
    throw new Error(`track ${key} was never built`);
  };
  const finite = (cap) => {
    let bad = 0;
    let peak = 0;
    for (let i = 0; i < cap.frames; i++) {
      const v = cap.at(0, i);
      if (Number.isFinite(v)) peak = Math.max(peak, Math.abs(v)); else bad += 1;
    }
    return { bad, peak };
  };
  // audio(src).mul(100).add(1): far past what any loop through it can hold.
  const runaway = (src) => JSON.stringify({ k: 'op', op: 'add', a: [{ k: 'op', op: 'mul', a: [{ k: 'in', i: 0, rate: 'ar', source: src }, { k: 'const', v: 100 }] }, { k: 'const', v: 1 }] });
  try {
    // a and c play into the main pair; b only reads a. c is a steady 0.1 the whole time.
    for (const [key, dry] of [['a', 1], ['b', 0], ['c', 1], ['s', 0]]) E.dispatch('/poptart/createTrack', [key, 'dry', dry]);
    const [a, , c, s] = [await built('a'), await built('b'), await built('c'), await built('s')];
    await S.sync();
    Synth.new(S, 'poptart_lfo_square_ar', ['out', a.inBus.index, 'lo', 0.25, 'hi', 0.25], a.voices, 'addToHead');
    Synth.new(S, 'poptart_lfo_square_ar', ['out', c.inBus.index, 'lo', 0.1, 'hi', 0.1], c.voices, 'addToHead');
    Synth.new(S, 'poptart_lfo_square_ar', ['out', s.inBus.index, 'lo', 0.25, 'hi', 0.25], s.voices, 'addToHead');
    // Between tracks: a's postgain off b, b reading a.
    E.dispatch('/poptart/setParamExpr', ['a', -1, 'postgain', runaway('b')]);
    E.dispatch('/poptart/setAudioInput', ['b', 'a']);
    // And a track on its own: s's postgain off itself.
    E.dispatch('/poptart/setParamExpr', ['s', -1, 'postgain', runaway('s')]);
    let feeds = null;
    for (let i = 0; i < 100 && !(E.sourceFeeds.get('a') && E.sourceFeeds.get('s')); i++) await wait(0.02);
    feeds = [E.sourceFeeds.get('a'), E.sourceFeeds.get('s')];
    await wait(0.5);
    const pair = finite(await captureBus(S, feeds[0].bus.index, 0.3, { target: E.recGroup }));
    const self = finite(await captureBus(S, feeds[1].bus.index, 0.3, { target: E.recGroup }));
    const main = finite(await captureBus(S, 0, 0.3, { target: E.recGroup }));
    assert.equal(pair.bad, 0, 'a loop between tracks that runs away never leaves a track as Inf or NaN');
    assert.equal(self.bad, 0, 'nor does one round a single track');
    assert.ok(pair.peak > 1 && self.peak > 1, `nothing caps a finite level (${pair.peak}, ${self.peak})`);
    assert.equal(main.bad, 0, 'and the main pair, which c plays into too, stays a number');

    // An expression with no finite value: a level reads 0, width its resting 1.
    const inf = JSON.stringify({ k: 'op', op: 'mul', a: [{ k: 'const', v: 1e30 }, { k: 'const', v: 1e30 }] });
    E.dispatch('/poptart/setParamExpr', ['c', -1, 'postgain', inf]);
    E.dispatch('/poptart/setParamExpr', ['c', -1, 'width', inf]);
    let exprs = null;
    for (let i = 0; i < 100; i++) {
      exprs = [E.exprsOf(c).get('slot-1_postgain'), E.exprsOf(c).get('slot-1_width')];
      if (exprs.every(Boolean)) break;
      await wait(0.02);
    }
    await wait(0.15);
    assert.deepEqual([(await exprs[0].out.get())[0], (await exprs[1].out.get())[0]], [0, 1]);
    assert.ok(!/FAILURE IN SERVER/.test(output), 'the server failed a command');
  } finally {
    await quit();
  }
});
