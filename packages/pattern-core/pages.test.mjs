// `{ pages: n }` on seq() and steps(): the row split into n pages, a page each cycle (see src/seq.mjs's
// rowPages) - its timing, its checking, the editor's add page and remove page (src/widget-calls.mjs's
// pageEdits) and a grid controller's buttons, pads and lights for them (src/widget-lights.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, setPatternWarn, steps, seq, rowPages, seqPlayStep, seqStepAt, seqTapPress,
  seqTapRelease, callArgs, pageEdits, applyCallEdits, setFocus, setFocusTracks, feedMidiCC, feedMidiNote, onWidgetMidi,
  desiredLights, profileOf, controllerMap, tapCell, widgetPages, rowCellSpans, PLAYHEAD_COLOR, focusStepScroll,
} = core;
import { withRowProbe } from './src/row-probe.mjs';

const MINI = 'LPMiniMK3 MIDI';
const PRO = 'LPProMK3 MIDI';
const GRID = profileOf(MINI).grid;
const pad = (row, col) => GRID.note(row, col);

// Evaluates `code` a line at a time, as the editor's transpile has it: the signals, and the widgets.
function evalLines(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets(deck);
  const sigs = [];
  for (const l of out.split('\n').filter((x) => x.trim())) sigs.push(new Function(...names, `return ${l}`)(...names.map((n) => core[n])));
  return { sigs, widgets: takeWidgets() };
}

function warnings(fn) {
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    fn();
  } finally {
    setPatternWarn(null);
  }
  return said;
}

const times = (sig, c) => sig.stepsForCycle(c).filter((s) => s.value != null && !s.cont).map((s) => [s.start, s.end, s.value]);
const row = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join(' ');

// ----------------------------------------------------------------------------------------- timing

test('32 steps on 2 pages play 16 a cycle over 2 cycles, each step a 16th', () => {
  // steps 0..15 are 1, steps 16..31 are 2: every step a hit, so every time shows
  const text = row(32, (i) => (i < 16 ? '1' : '2'));
  const s = steps(text, { pages: 2 });
  const sixteenths = Array.from({ length: 16 }, (_, i) => [i / 16, (i + 1) / 16]);
  assert.deepEqual(times(s, 0), sixteenths.map(([a, b]) => [a, b, 1]));
  assert.deepEqual(times(s, 1), sixteenths.map(([a, b]) => [a, b, 2]));
  assert.deepEqual(times(s, 2), times(s, 0), 'round again');
  assert.deepEqual(times(s, 5), times(s, 1));
  // seq(): heights, the second page higher
  const q = seq(row(32, (i) => (i < 16 ? '0' : '1')), { pages: 2, mono: false });
  const raw = (c) => q.stepsForCycle(c).filter((st) => st.value != null && !st.cont).map((st) => [st.start, st.end]);
  assert.deepEqual(raw(0), sixteenths);
  assert.deepEqual(raw(1), sixteenths);
  // the same step spacing as a one-page row of 16
  const one = seq(row(16, () => '0'), { mono: false });
  assert.deepEqual(raw(0), one.stepsForCycle(0).map((st) => [st.start, st.end]));
});

test('a seq() hit held over a page edge rings into the next cycle', () => {
  const q = seq(`${row(15, () => '.')} 0.5:2 ${row(16, () => '.')}`, { pages: 2, mono: false });
  const c0 = q.stepsForCycle(0).filter((st) => st.value != null);
  const c1 = q.stepsForCycle(1).filter((st) => st.value != null);
  assert.deepEqual(c0.map((st) => [st.start, st.end]), [[15 / 16, 17 / 16]]);
  assert.deepEqual(c1.map((st) => [st.start, st.end, !!st.cont]), [[0, 1 / 16, true]]);
});

test('pages: 1, or none, plays as it always has', () => {
  const texts = ['x . x x . . x .', 'x . . | x x | . .', 'x'];
  for (const t of texts) {
    for (let c = 0; c < 3; c++) assert.deepEqual(steps(t, { pages: 1 }).stepsForCycle(c), steps(t).stepsForCycle(c), t);
  }
  const seqs = ['0 . 0.4:3 . 0.7*2', '0 . | 0.5 . 1 | .', '0 0.5:5 . 1'];
  for (const t of seqs) {
    for (const mono of [true, false]) {
      for (let c = 0; c < 4; c++) assert.deepEqual(seq(t, { pages: 1, mono }).stepsForCycle(c), seq(t, { mono }).stepsForCycle(c), `${t} ${mono}`);
    }
  }
  // the editor's playhead and tap read the same
  for (const pos of [0, 0.3, 1.7]) assert.equal(seqPlayStep('0 . 0.4:3 .', pos, true, { pages: 1 }), seqPlayStep('0 . 0.4:3 .', pos, true));
  assert.deepEqual(seqStepAt('0 . 0.4:3 .', 0.6, true, { pages: 1 }), seqStepAt('0 . 0.4:3 .', 0.6, true));
});

test('steps(16) and seq(16), the count forms, take pages too', () => {
  const s = steps(16, { pages: 2 });
  assert.equal(s.stepsForCycle(0).length, 0, 'all rests');
  const { sigs } = evalLines('seq(32, { pages: 2 })');
  assert.ok(sigs[0]);
  assert.deepEqual(rowPages(32, 2), { pages: 2, per: 16, len: 32 });
});

test('a row on pages counts a page\'s steps: .pace() and .bits() read a cycle', () => {
  const s = steps(row(32, () => 'x'), { pages: 2 });
  assert.equal(s.stepCount, 16);
  assert.equal(steps(row(32, () => 'x')).stepCount, 32, 'one page: the whole row');
  assert.equal(s.gridSize(), 16);
  assert.equal(s.sameEveryCycle, false);
});

test('a count that does not split: pages of ceil(n / pages) steps, the last shorter and the rest of its cycle silent', () => {
  const s = steps('1 2 3 4 5', { pages: 2 }); // pages of 3 and 2
  assert.deepEqual(times(s, 0), [[0, 1 / 3, 1], [1 / 3, 2 / 3, 2], [2 / 3, 1, 3]]);
  assert.deepEqual(times(s, 1), [[0, 1 / 3, 4], [1 / 3, 2 / 3, 5]]);
  assert.deepEqual(times(s, 2), times(s, 0));
  const q = seq('0 0.2 0.4 0.6 0.8', { pages: 2, mono: false });
  assert.equal(q.stepsForCycle(1).filter((st) => st.value != null).length, 2);
  assert.deepEqual(q.stepsForCycle(2).map((st) => st.start), q.stepsForCycle(0).map((st) => st.start));
  // the playhead sits in the silence on nothing
  assert.equal(seqPlayStep('0 0.2 0.4 0.6 0.8', 1 + 2.5 / 3, false, { pages: 2 }), null);
  assert.equal(seqPlayStep('0 0.2 0.4 0.6 0.8', 1 + 0.5 / 3, false, { pages: 2 }), 3);
});

test('the editor\'s playhead, tap and tap length count a page a cycle', () => {
  const text = row(32, () => '.');
  assert.equal(seqPlayStep(text, 0.5, true, { pages: 2 }), 8);
  assert.equal(seqPlayStep(text, 1.5, true, { pages: 2 }), 24);
  assert.equal(seqStepAt(text, 1.25, false, { pages: 2 }).step, 20);
  const press = seqTapPress(text, 1.25, { live: { pages: 2 } });
  assert.equal(press.step, 20);
  const released = seqTapRelease(press.text, 1.25 + 3 / 16, press.held);
  assert.match(released, /0:3/, 'held three sixteenths: three steps');
});

test('a tap in performance mode snaps to a page as a bar', () => {
  // a 32-step row on 2 pages heard at step 21 and a bit, quantized to 1/4 of a page (4 steps)
  assert.equal(tapCell({ col: 21, frac: 0.2, len: 32 }, 32, 4, 2), 20);
  assert.equal(tapCell({ col: 21, frac: 0.2, len: 32 }, 32, 4), 24, 'on one page the row is the bar: 1/4 is 8 steps');
});

// ------------------------------------------------------------------------------------- checking

test('{ pages } is a whole number from 1: anything else is said and plays one page', () => {
  for (const [given, shown] of [[1.5, '1.5'], [0, '0'], [-2, '-2'], ['two', '"two"']]) {
    const said = warnings(() => evalLines(`seq("0 . 0 .", { pages: ${JSON.stringify(given)} })`));
    assert.ok(said.some((l) => l.includes(`seq({ pages }) is a whole number from 1 - got ${shown}, playing one page`)), said.join('\n'));
  }
  const said = warnings(() => evalLines('steps("x . x .", { pages: 0.5 })'));
  assert.ok(said.some((l) => l.includes('steps({ pages }) is a whole number from 1')), said.join('\n'));
  const { widgets } = evalLines('steps("x . x .", { pages: 0 })');
  assert.equal(widgets.inputs[0].opts.pages, undefined);
  assert.equal(widgetPages('a', widgets.inputs[0].at), 1);
  assert.deepEqual(warnings(() => evalLines('seq("0 . 0 .", { pages: 2 })\nsteps("x x", { pages: 1 })')), [], 'a good one says nothing');
});

test('a count of steps that does not split into the pages is said, with what plays', () => {
  const said = warnings(() => evalLines('seq("0 . 0 . 0", { pages: 2 })'));
  assert.ok(said.some((l) => l.includes('seq({ pages: 2 }): 5 steps do not split into 2 equal pages - each page is 3 steps and the last 2, the rest of its cycle silent')), said.join('\n'));
  const s2 = warnings(() => evalLines('steps(10, { pages: 4 })'));
  assert.ok(s2.some((l) => l.includes('steps({ pages: 4 }): 10 steps do not split into 4 equal pages - each page is 3 steps and the last 1')), s2.join('\n'));
});

// ------------------------------------------------------------------------------- add and remove

const page = (code, op, kind = code.startsWith('seq') ? 'seq' : 'steps') => {
  const r = pageEdits(kind, code, callArgs(code, code.indexOf('(')), op);
  return r ? applyCallEdits(code, r.edits) : null;
};

test('add page copies the last page onto the end and writes { pages }; remove page takes it back off', () => {
  const sixteen = 'seq("0 . 0.5 . 1 . . . 0.25:2 . . . 0.75*2 . . .")';
  const added = page(sixteen, 'add');
  assert.equal(added, 'seq("0 . 0.5 . 1 . . . 0.25:2 . . . 0.75*2 . . . 0 . 0.5 . 1 . . . 0.25:2 . . . 0.75*2 . . .", { pages: 2 })');
  assert.equal(page(added, 'add'), 'seq("0 . 0.5 . 1 . . . 0.25:2 . . . 0.75*2 . . . 0 . 0.5 . 1 . . . 0.25:2 . . . 0.75*2 . . . 0 . 0.5 . 1 . . . 0.25:2 . . . 0.75*2 . . .", { pages: 3 })', 'the LAST page is copied');
  assert.equal(page(added, 'remove'), sixteen, 'back to one page: { pages } taken out with its object');
  assert.equal(page(sixteen, 'remove'), null, 'never below one page');
  // the last page of two different pages
  assert.equal(page('steps("x . . . o . o .", { pages: 2 })', 'add'), 'steps("x . . . o . o . o . o .", { pages: 3 })');
  assert.equal(page('steps("x . . . o . o . o . o .", { pages: 3 })', 'remove'), 'steps("x . . . o . o .", { pages: 2 })');
  // other options stay; a compact row stays compact; the gap between pages is kept
  assert.equal(page('seq("0 . . .", { root: 48, mono: false })', 'add'), 'seq("0 . . . 0 . . .", { root: 48, mono: false, pages: 2 })');
  assert.equal(page('seq("0 . . . 0 . . .", { root: 48, pages: 2 })', 'remove'), 'seq("0 . . .", { root: 48 })');
  assert.equal(page('steps("x.x.")', 'add'), 'steps("x.x.x.x.", { pages: 2 })');
  assert.equal(page('steps("x . . .  x . x .", { pages: 2 })', 'add'), 'steps("x . . .  x . x .  x . x .", { pages: 3 })');
});

test('a count stays a count, a call with no row gets its default count, and loop marks are not copied', () => {
  assert.equal(page('seq(16)', 'add'), 'seq(32, { pages: 2 })');
  assert.equal(page('seq(32, { pages: 2 })', 'remove'), 'seq(16)');
  assert.equal(page('steps(8)', 'add'), 'steps(16, { pages: 2 })');
  assert.equal(page('seq()', 'add'), 'seq(32, { pages: 2 })');
  assert.equal(page('steps({ size: 12 })', 'add'), 'steps(16, { size: 12, pages: 2 })');
  assert.equal(page('seq("0 . | 1 . |")', 'add'), 'seq("0 . | 1 . 0 . 1 . |", { pages: 2 })');
  assert.equal(page('seq("0 . | 1 . 0 . 1 . |", { pages: 2 })', 'remove'), 'seq("0 . | 1 . |")');
  assert.equal(page('seq("0 .", { pages: "<1 2>" })', 'add'), null, 'pages the code drives is not rewritten');
  assert.equal(page('steps(row)', 'add'), null, 'a row only an evaluation can read');
});

// ------------------------------------------------------------------------------------ controller

function told(fn) {
  const got = [];
  const off = onWidgetMidi((m) => { if (m.type === 'pageEdit') got.push(m); });
  try { fn(); } finally { off(); }
  return got;
}

function reset() {
  evalLines('', 'a');
  evalLines('', 'b');
  setFocus(null);
  setFocusTracks('a', []);
  setFocusTracks('b', []);
}

test('the Pro\'s CC 95 and 94 are add page and remove page for a focused seq() or steps()', () => {
  reset();
  const p = profileOf(PRO).buttons;
  assert.equal(p.addPage, 95);
  assert.equal(p.removePage, 94);
  const { widgets } = evalLines('seq("0 . 0 . 0 . 0 .")\nsteps("x . x . x . x .", { pages: 2 })\nacid("0 . 0 .")');
  const [s, st, ac] = widgets.inputs;
  setFocus({ deck: 'a', at: s.at, kind: 'seq' });
  assert.deepEqual(told(() => { feedMidiCC(PRO, 1, 95, 127); feedMidiCC(PRO, 1, 95, 0); }), [{ type: 'pageEdit', deck: 'a', at: s.at, op: 'add' }]);
  assert.deepEqual(told(() => feedMidiCC(PRO, 1, 94, 127)), [], 'one page: nothing to remove');
  setFocus({ deck: 'a', at: st.at, kind: 'steps' });
  assert.deepEqual(told(() => feedMidiCC(PRO, 1, 94, 127)), [{ type: 'pageEdit', deck: 'a', at: st.at, op: 'remove' }]);
  setFocus({ deck: 'a', at: ac.at, kind: 'acid' });
  assert.deepEqual(told(() => feedMidiCC(PRO, 1, 95, 127)), [], 'acid() takes no pages');
  reset();
});

test('the Mini, its top row full, has them on the last two pads of the bottom free row', () => {
  reset();
  assert.equal(profileOf(MINI).buttons.addPage, undefined);
  const { widgets } = evalLines('steps("x . x . x . x .", { pages: 2 })');
  const at = widgets.inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps' });
  const got = told(() => {
    feedMidiNote(MINI, 1, pad(7, 7), 1);
    feedMidiNote(MINI, 1, pad(7, 7), 0);
    feedMidiNote(MINI, 1, pad(7, 6), 1);
    feedMidiNote(MINI, 1, pad(7, 6), 0);
  });
  assert.deepEqual(got, [{ type: 'pageEdit', deck: 'a', at, op: 'add' }, { type: 'pageEdit', deck: 'a', at, op: 'remove' }]);
  reset();
});

test('the controller map labels them add page and remove page', () => {
  reset();
  const { widgets } = evalLines('seq("0 . 0 . 0 . 0 .", { pages: 2 })');
  setFocus({ deck: 'a', at: widgets.inputs[0].at, kind: 'seq' });
  const [pro, mini] = controllerMap([PRO, MINI]);
  const label = (m, x, y) => m.cells.find((c) => c.x === x && c.y === y)?.label;
  // the Pro's top row: CC 95 and 94 are columns 4 and 5
  assert.equal(label(pro, 4, 0), 'remove page');
  assert.equal(label(pro, 5, 0), 'add page');
  // the Mini's bottom pad row, its last two pads
  assert.equal(label(mini, 6, 8), 'remove page');
  assert.equal(label(mini, 7, 8), 'add page');
  setFocus(null);
  const [none] = controllerMap([PRO]);
  assert.equal(label(none, 5, 0), '', 'nothing in focus: no page buttons');
  reset();
});

test('remove page is dark on one page and lit on more', () => {
  reset();
  const { widgets } = evalLines('seq("0 . 0 .")\nseq("0 . 0 .", { pages: 2 })');
  const [one, two] = widgets.inputs;
  const light = (cc) => desiredLights({ focusDevices: [PRO] }).get(`${PRO}|1|${cc}`);
  setFocus({ deck: 'a', at: one.at, kind: 'seq' });
  assert.equal(light(94).vel, 0);
  assert.ok(light(95).vel > 0);
  setFocus({ deck: 'a', at: two.at, kind: 'seq' });
  assert.ok(light(94).vel > 0);
  reset();
});

test('the playhead lands on the second page in the second cycle, and the pads show it there', () => {
  reset();
  const text = row(32, (i) => (i % 4 ? '.' : '0.5'));
  const { sigs, widgets } = evalLines(`seq("${text}", { pages: 2, mono: false })`);
  const at = widgets.inputs[0].at;
  const key = `a:${at}`;
  const items = new Map(rowCellSpans('a', at).map(([a, b, item]) => [`${a}|${b}`, item]));
  // the track's own reading, every step filled in, as a scheduler's probe reads it (see row-probe.mjs)
  const heard = (c) => withRowProbe(new Set([key]), () => sigs[0].stepsForCycle(c))
    .filter((st) => st.value != null && !st.cont && st.loc)
    .map((st) => [st.start, items.get(`${st.loc[0]}|${st.loc[1]}`)]);
  assert.deepEqual(heard(0).map(([, i]) => i), Array.from({ length: 16 }, (_, i) => i));
  assert.deepEqual(heard(1).map(([, i]) => i), Array.from({ length: 16 }, (_, i) => 16 + i));
  assert.deepEqual(heard(1).map(([t]) => t), Array.from({ length: 16 }, (_, i) => i / 16));
  // on the pads: rolled right twice, the step rows show steps 16 to 31, step 20 playing
  setFocus({ deck: 'a', at, kind: 'seq', color: '#ff0000' });
  feedMidiCC(PRO, 1, 92, 127);
  feedMidiCC(PRO, 1, 92, 127);
  assert.equal(focusStepScroll(), 2);
  const want = desiredLights({ focusDevices: [PRO], playhead: (k) => (k === key ? 20 : null) });
  assert.equal(want.get(`${PRO}|1|${GRID.note(0, 4)}`).vel, PLAYHEAD_COLOR);
  reset();
});

test('a steps() row on pages: its playhead item is on the right pad row', () => {
  reset();
  const { widgets } = evalLines(`steps("${row(32, (i) => (i % 2 ? '.' : 'x'))}", { pages: 2 })`);
  const at = widgets.inputs[0].at;
  setFocus({ deck: 'a', at, kind: 'steps', color: '#00ff00' });
  const want = desiredLights({ focusDevices: [PRO], playhead: (k) => (k === `a:${at}` ? 20 : null) });
  assert.equal(want.get(`${PRO}|1|${GRID.note(2, 4)}`).vel, PLAYHEAD_COLOR, 'step 21 is the third pad row\'s fifth');
  reset();
});
