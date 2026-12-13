'use strict';

// The highlight grid ships two different things per cycle, computed from the same steps the
// scheduler plays: the atom spans to LIGHT, and the track's note GATES. The gates are what a
// note-synced lfo() restarts on engine-side (poptart.scd gates every lfo on the track from
// noteOn/playSample), so the shape editor's playhead counts from them - which means they have to
// be the onsets that will really fire, not everything the grid happens to know about.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// server.js spawns an engine on require, so highlightGrid is read out of the source and given its
// own dependencies - the same trick preset-holds.test.js uses for patternSigs.
function loadHighlightGrid(patternSigs, songSteps = null) {
  const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const at = src.indexOf('function highlightGrid(');
  assert.ok(at > 0, 'highlightGrid not found in server.js - this test needs updating');
  let depth = 0;
  let end = src.indexOf('{', at);
  for (let i = end; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  // Stand-ins for the pattern-core helpers (ESM, and not what is under test here): no clip, and a
  // step carries its own shift so the "heard position" path can be exercised.
  const patternCore = {
    stepLocs: (s) => s.locs ?? [],
    soundingEnd: (s) => s.end,
    endEdgeStep: (s) => s,
    timeShift: (s) => s.shift ?? 0,
    // No song clock unless a test brings the real one: every step is where the pattern has it.
    songSteps: songSteps ?? ((stepsForCycle, from) => stepsForCycle(from).map((step) => ({ step, cycle: from, delta: 0 }))),
  };
  // eslint-disable-next-line no-new-func
  return new Function('patternCore', 'patternSigs', `${src.slice(at, end)}; return highlightGrid;`)(patternCore, patternSigs);
}

// A sig whose steps are the same every cycle. `locs` are document-absolute, as the real ones are.
const sigOf = (steps) => ({ stepsForCycle: () => steps, noteChannels: {} });

const gridOf = (sig, subs = []) => {
  const highlightGrid = loadHighlightGrid((s) => [s, ...subs]);
  return highlightGrid(sig, 0, 1000, 0, 2);
};

test('the gates are the track sig\'s own onsets, at the position they are heard', () => {
  const sig = sigOf([
    { start: 0, end: 0.5, value: 'bd', locs: [[10, 12]] },
    { start: 0.5, end: 1, value: 'sd', shift: 0.05, locs: [[13, 15]] }, // swung/nudged
  ]);
  assert.deepEqual(gridOf(sig)[0].gates, [0, 0.55]);
});

test('a rest and a tie are not gates', () => {
  // The same two tests the scheduler makes before it emits a note edge: a rest plays nothing, and
  // a tie is the tail of an onset that already happened.
  const sig = sigOf([
    { start: 0, end: 0.25, value: 'bd', locs: [[10, 12]] },
    { start: 0.25, end: 0.5, value: null, locs: [[13, 15]] },
    { start: 0.5, end: 1, value: 'bd', cont: true, locs: [[16, 18]] },
  ]);
  assert.deepEqual(gridOf(sig)[0].gates, [0]);
});

test('a control pattern lights up but gates nothing', () => {
  // `.param("x", "0 1")` has a step grid of its own and is on screen, so it highlights - but it is
  // not a trigger of anything. What it does to the note structure is already cross-merged into the
  // track sig, so counting its steps too would reset a retriggered lfo() twice as often as the
  // sound does.
  const sig = sigOf([{ start: 0, end: 1, value: 'bd', locs: [[10, 12]] }]);
  const param = sigOf([
    { start: 0, end: 0.5, value: 0, locs: [[20, 21]] },
    { start: 0.5, end: 1, value: 1, locs: [[22, 23]] },
  ]);
  const grid = gridOf(sig, [param]);
  assert.deepEqual(grid[0].gates, [0]);
  assert.equal(grid[0].steps.length, 3); // all three still light
});

test('a note whose source is outside the block still gates', () => {
  // Locations that can't be placed in this block are dropped from the highlight (a prebake-defined
  // pattern, a dynamic string) - but the note sounds, and what sounds gates the modulator.
  const sig = sigOf([{ start: 0.25, end: 1, value: 'bd', locs: [[5000, 5002]] }]);
  const grid = gridOf(sig);
  assert.deepEqual(grid[0].steps, []);
  assert.deepEqual(grid[0].gates, [0.25]);
});

test('a track with no note structure of its own has no gates', () => {
  // A bare modulator track: the scheduler emits no note edges for it either.
  const param = sigOf([{ start: 0, end: 1, value: 0, locs: [[20, 21]] }]);
  const highlightGrid = loadHighlightGrid(() => [param]);
  const grid = highlightGrid({ /* no stepsForCycle */ }, 0, 1000, 0, 1);
  assert.equal(grid[0].gates, undefined);
  assert.equal(grid[0].steps.length, 1);
});

test('every cycle of the window carries its own gates', () => {
  const sig = sigOf([{ start: 0, end: 1, value: 'bd', locs: [[10, 12]] }]);
  const grid = gridOf(sig);
  assert.deepEqual(grid.map((g) => g.cycle), [0, 1]);
  for (const g of grid) assert.deepEqual(g.gates, [0]);
});

test('with a song clock, each transport cycle lights the bar the song is on', async () => {
  // Started from the painter's marker at bar 2: transport cycle 0 plays - and so lights - bar 2.
  const { ArrangeClock, songSteps } = await import('../pattern-core/src/arrange.mjs');
  const clock = new ArrangeClock({ end: 4 });
  clock.seek(0, 2);
  const sig = {
    stepsForCycle: (cycle) => [{ start: 0.5, end: 1, value: 'bd', locs: [[10 + cycle, 11 + cycle]] }],
    noteChannels: {},
  };
  const highlightGrid = loadHighlightGrid((s) => [s], songSteps);
  const grid = highlightGrid(sig, 0, 1000, 0, 2, clock);
  assert.deepEqual(grid.map((g) => [g.cycle, g.steps[0].locs[0][0], g.steps[0].start, g.steps[0].end]), [[0, 12, 0.5, 1], [1, 13, 0.5, 1]]);
  assert.deepEqual(grid[0].gates, [0.5]);
});

// --- what a sliced sampler step chops (the slice editor's playback follow) -----------------------
//
// A sampler track that slices tags each step with the slice it plays and the file it plays it from,
// so the slice editor can light the marker that is sounding without a per-event feed from the
// engine. Resolved the way the scheduler resolves them: the step's own cfg first, then the track's
// channel.

const constSig = (v) => ({ sample: () => v });

test('a sliced sampler step says which slice, and which file, it plays', () => {
  const sig = sigOf([{ start: 0, end: 1, value: 'breaks', locs: [[10, 12]] }]);
  sig.sampler = { slice: constSig(3), index: constSig(19) };
  assert.deepEqual(gridOf(sig)[0].steps[0].chop, { slice: 3, i: 19 });
});

test('a step\'s own config wins over the track\'s channel, as it does in the scheduler', () => {
  const sig = sigOf([{ start: 0, end: 1, value: 'breaks', cfg: { slice: 2 }, locs: [[10, 12]] }]);
  sig.sampler = { slice: constSig(0), index: constSig(1) };
  assert.deepEqual(gridOf(sig)[0].steps[0].chop, { slice: 2, i: 1 });
});

test('a pack with no index says nothing about one - the panel then lights whatever it drew', () => {
  const sig = sigOf([{ start: 0, end: 1, value: 'breaks', locs: [[10, 12]] }]);
  sig.sampler = { slice: constSig(0) };
  assert.deepEqual(gridOf(sig)[0].steps[0].chop, { slice: 0 });
});

test('a track that does not slice carries no chop at all, and neither do its params', () => {
  const sig = sigOf([{ start: 0, end: 1, value: 'breaks', locs: [[10, 12]] }]);
  sig.sampler = { index: constSig(2) }; // a sampler, but nothing is chopping it
  assert.equal(gridOf(sig)[0].steps[0].chop, undefined);
  // ...and neither does a track that isn't a sampler at all
  const synth = sigOf([{ start: 0, end: 1, value: 60, locs: [[10, 12]] }]);
  assert.equal(gridOf(synth)[0].steps[0].chop, undefined);

  // A param pattern's steps are not triggers of anything, so they are never tagged either.
  const sliced = sigOf([{ start: 0, end: 1, value: 'breaks', locs: [[10, 12]] }]);
  sliced.sampler = { slice: constSig(1) };
  const param = sigOf([{ start: 0, end: 1, value: 0.5, locs: [[20, 21]] }]);
  const steps = gridOf(sliced, [param])[0].steps;
  assert.deepEqual(steps.map((s) => s.chop?.slice), [1, undefined]);
});

test('a pack that numbers the file in its own name still says which file', () => {
  // s("breaks:19") puts the index in the VALUE - there is no .i() channel to read - and
  // s("breaks:<19 20>") makes it a different one each cycle. The slice editor asks the grid which
  // file is sounding, so a grid that only looked at the channel had it opening on the wrong break
  // (reported 2026-09-04).
  const sig = sigOf([{ start: 0, end: 1, value: 'breaks:20', locs: [[10, 12]] }]);
  sig.sampler = { slice: constSig(0) };
  assert.deepEqual(gridOf(sig)[0].steps[0].chop, { slice: 0, i: 20 });
});

test('...but an explicit .i() still wins over it, as it does in the scheduler', () => {
  const sig = sigOf([{ start: 0, end: 1, value: 'breaks:20', locs: [[10, 12]] }]);
  sig.sampler = { slice: constSig(0), index: constSig(3) };
  assert.deepEqual(gridOf(sig)[0].steps[0].chop, { slice: 0, i: 3 });
});

test('a one-file source keeps a colon in its name rather than reading it as an index', () => {
  // se()/sr() address one file, so ":" belongs to the name - the same rule the scheduler applies.
  const sig = sigOf([{ start: 0, end: 1, value: 'odd:name.wav', locs: [[10, 12]] }]);
  sig.sampler = { slice: constSig(1) };
  sig.samplerKind = 'file';
  assert.deepEqual(gridOf(sig)[0].steps[0].chop, { slice: 1 });
});

test('a roll in slice mode chops on its EVENTS, with no channel to read at all', () => {
  // A pianoroll drawn on the slice axis carries each chop on the event (step.cfg) and sets no
  // `.slice()` channel - so a grid that only tagged tracks with a channel left the panel with
  // nothing to follow on exactly the rolls it most wants to follow.
  const sig = sigOf([
    { start: 0, end: 0.5, value: 'breaks', cfg: { index: 4, slice: 2 }, locs: [[10, 12]] },
    { start: 0.5, end: 1, value: 'breaks', cfg: { index: 4, slice: 5 }, locs: [[10, 12]] },
  ]);
  sig.sampler = {}; // a sampler with no controls set on it - what `pianoroll(...).s("breaks")` is
  assert.deepEqual(gridOf(sig)[0].steps.map((s) => s.chop), [{ slice: 2, i: 4 }, { slice: 5, i: 4 }]);
  // A roll that chops only some of its hits tags only those - the rest play the sample whole.
  const some = sigOf([
    { start: 0, end: 0.5, value: 'breaks', cfg: { slice: 1 }, locs: [[10, 12]] },
    { start: 0.5, end: 1, value: 'breaks', locs: [[10, 12]] },
  ]);
  some.sampler = {};
  assert.deepEqual(gridOf(some)[0].steps.map((s) => s.chop?.slice), [1, undefined]);
});

// client.js's side of the grid: a function read out of the page script, as above.
function clientFn(name) {
  const src = fs.readFileSync(path.join(__dirname, 'public', 'client.js'), 'utf8');
  const at = src.indexOf(`function ${name}(`);
  assert.ok(at > 0, `${name} not found in client.js - this test needs updating`);
  let depth = 0;
  let end = src.indexOf('{', at);
  for (let i = end; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  return src.slice(at, end);
}

test('every atom the grid can light is split off when the grid arrives, not when it sounds', () => {
  // Lighting an atom gives it a span of its own, and a new span shifts the rest of the line by a
  // fraction of a pixel - a steps() row after it hopped on every hit. So the split is made once,
  // up front, and a hit only adds a class to a span that is already there.
  // eslint-disable-next-line no-new-func
  const ingestGrid = new Function(`${clientFn('ingestGrid')}; ${clientFn('markAtom')}; return ingestGrid;`)();
  const made = [];
  const cm = {
    operation: (f) => f(),
    indexFromPos: (p) => p,
    posFromIndex: (i) => i,
    markText: (from, to, opts) => { made.push([from, to, opts.className]); return { clear() {} }; },
  };
  const region = { cm, anchor: { find: () => ({ from: 100 }) }, grid: new Map(), gates: new Map(), probed: new Map(), maxEnd: 1, probedEnd: 1, atoms: new Map() };
  ingestGrid(region, [
    { cycle: 0, steps: [{ start: 0, end: 0.5, locs: [[3, 6], [20, 21]] }, { start: 0.5, end: 1, locs: [[3, 6]] }] },
  ]);
  ingestGrid(region, [{ cycle: 1, steps: [{ start: 0, end: 1, locs: [[3, 6], [24, 25]] }] }]);
  assert.deepEqual(made, [[103, 106, 'cm-atom'], [120, 121, 'cm-atom'], [124, 125, 'cm-atom']]);
});
