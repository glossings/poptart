// The editor's inline widgets, language side: how a call is found and tagged, what each control
// returns and how a moved control reaches it, what a display registers, and what the host ships.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  injectLocations, findWidgetCalls, callArgs, parseCells, toggleCell, setCellValue, randomRow, randomValues, formatNumber, matrixRows,
  beginWidgets, takeWidgets, abandonWidgets, setWidgetValue, widgetValue, displayWindow, createWidgetHost, setPatternWarn,
} = core;

// Evaluates a buffer the way the hosts do: transpiled at `base`, every builder in scope, one value
// per line (a `label:` prefix is dropped).
function evalLines(code, base = 0, deck = 'a') {
  const out = injectLocations(code, base);
  const names = Object.keys(core);
  const values = names.map((n) => core[n]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { out, sigs, widgets: takeWidgets() };
}

test('the transpile tags each widget call with where it is', () => {
  const code = 'a: note("c3").gain(slider(0.5, 0, 1)).scope()';
  const out = injectLocations(code, 100);
  assert.match(out, /_input\(\[119, -1\], 'slider', 0\.5, 0, 1\)/);
  assert.match(out, /\._display\(138, 'scope', \)/);
  assert.match(out, /note\(mini\("c3", 109\)\)/);
});

test('calls in comments and strings are not widgets, and neither is a dotted input', () => {
  const code = '// slider(1)\nconst t = "scope()";\nx.slider(2)\nfunction plot(a) {}\nmyslider(3)\nknob(1)';
  const found = findWidgetCalls(code);
  assert.deepEqual(found.map((c) => c.kind), ['knob']);
});

test('a bare display is the master; a dotted one is the pattern it is called on', () => {
  const found = findWidgetCalls('scope()\nnote("c").spectrum()\n  .meter()');
  assert.deepEqual(found.map((c) => [c.kind, c.method]), [['scope', false], ['spectrum', true], ['meter', true]]);
});

test('the data widgets keep their text raw, and know where it starts', () => {
  const code = 'b: s("bd").struct(steps("x . x ."))';
  const out = injectLocations(code, 0);
  assert.match(out, /_input\(\[18, 25\], 'steps', "x \. x \."\)/);
});

test('a matrix knows where each row\'s text starts, so its cells carry spans', () => {
  const code = 'b: matrix({ bd: "x . x .", sd: 4, "hh": "x x" })';
  const out = injectLocations(code, 100);
  // 'b: matrix({ bd: "' is 17 characters; sd is a count (no text); "hh" is quoted.
  assert.match(out, /_input\(\[103, -1, \{"bd":117,"hh":141\}\], 'matrix', /);
  const { sigs } = evalLines(code, 100);
  const steps = sigs[0].stepsForCycle(0);
  assert.deepEqual(steps.find((s) => s.value === 'bd' && s.start === 0.5).loc, [121, 122]);
  assert.deepEqual(steps.find((s) => s.value === 'hh' && s.start === 0.5).loc, [143, 144]);
});

test('a set can say where the row\'s text is now, so a count written out lights without an evaluation', () => {
  const { sigs, widgets } = evalLines('a: steps(4)\nb: matrix({ bd: 4 })', 0);
  assert.equal(sigs[0].stepsForCycle(0).length, 0);
  // The editor wrote 'a: steps("x . . .")' - the text now starts at 10.
  assert.equal(setWidgetValue('a', widgets.inputs[0].at, 'x . . .', 10), true);
  assert.deepEqual(sigs[0].stepsForCycle(0).map((s) => s.loc), [[10, 11]]);
  assert.equal(setWidgetValue('a', widgets.inputs[1].at, { row: 'bd', text: '. x . .' }, { bd: 30 }), true);
  assert.deepEqual(sigs[1].stepsForCycle(0).map((s) => s.loc), [[32, 33]]);
  // A set without a position keeps the one it had.
  assert.equal(setWidgetValue('a', widgets.inputs[0].at, '. . x .'), true);
  assert.deepEqual(sigs[0].stepsForCycle(0).map((s) => s.loc), [[14, 15]]);
});

test('a slider is its value, live: a moved control is read without an evaluation', () => {
  const { sigs, widgets } = evalLines('a: slider(0.25, 0, 10)', 50);
  const [w] = widgets.inputs;
  assert.deepEqual({ kind: w.kind, value: w.value, min: w.min, max: w.max }, { kind: 'slider', value: 0.25, min: 0, max: 10 });
  assert.equal(sigs[0].sample(0, 0.5, 0), 0.25);
  assert.equal(setWidgetValue('a', w.at, 7.5), true);
  assert.equal(sigs[0].sample(1, 0.5, 0.5), 7.5);
  // ...and the buffer is the truth: the next evaluation seeds the value from the code again.
  evalLines('a: slider(0.25, 0, 10)', 50);
  assert.equal(widgetValue('a', w.at), 0.25);
});

test('every argument may be a pattern: a mini literal is read as the number it says', () => {
  const { widgets } = evalLines('a: slider("0.5", "100", 900)');
  assert.deepEqual([widgets.inputs[0].value, widgets.inputs[0].min, widgets.inputs[0].max], [0.5, 100, 900]);
});

test('a moved control that no longer exists is refused', () => {
  evalLines('a: knob(0.5)');
  const { widgets } = evalLines('b: note("c")\na: toggle(1)');
  assert.equal(setWidgetValue('a', 3, 0.9), false); // knob's key is gone
  assert.equal(setWidgetValue('a', widgets.inputs[0].at, 0), true);
});

test('the two decks keep separate controls at the same position', () => {
  const a = evalLines('a: slider(0.1)', 0, 'a');
  evalLines('a: slider(0.9)', 0, 'b');
  assert.equal(widgetValue('a', a.widgets.inputs[0].at), 0.1);
  assert.equal(widgetValue('b', a.widgets.inputs[0].at), 0.9);
});

test('toggle and button are 0/1; xy has two axes', () => {
  const { sigs, widgets } = evalLines('a: toggle(1)\nb: button()\nc: xy(0.2, 0.8)');
  assert.equal(sigs[0].sample(0, 1, 0), 1);
  assert.equal(sigs[1].sample(0, 1, 0), 0);
  setWidgetValue('a', widgets.inputs[1].at, 1);
  assert.equal(sigs[1].sample(0, 1, 0), 1);
  assert.equal(sigs[2].sample(0, 1, 0), 0.2);
  assert.equal(sigs[2].y.sample(0, 1, 0), 0.8);
  assert.equal(setWidgetValue('a', widgets.inputs[2].at, [0.6, 0.1]), true);
  assert.equal(sigs[2].x.sample(0, 1, 0), 0.6);
  assert.equal(sigs[2].y.sample(0, 1, 0), 0.1);
  assert.equal(setWidgetValue('a', widgets.inputs[2].at, 3), false); // not a pair
});

test('steps() is a step pattern of its hits, with the spans the highlighter lights', () => {
  const { sigs, widgets } = evalLines('a: steps("x . 3 bd")', 10);
  const steps = sigs[0].stepsForCycle(0);
  assert.deepEqual(steps.map((s) => [s.start, s.value]), [[0, 1], [0.5, 3], [0.75, 'bd']]);
  // 'a: steps("' is 10 characters, so the content starts at 10 + 10.
  assert.deepEqual(steps[0].loc, [20, 21]);
  setWidgetValue('a', widgets.inputs[0].at, '. x . .');
  assert.deepEqual(sigs[0].stepsForCycle(5).map((s) => [s.start, s.value]), [[0.25, 1]]);
});

test('steps() reads one character per step when the row has no spaces', () => {
  assert.deepEqual(core.steps('x..x').stepsForCycle(0).map((s) => s.start), [0, 0.75]);
});

test('sliders() plays its numbers; matrix() plays its rows\' names', () => {
  const { sigs, widgets } = evalLines('a: sliders("0.2 0.9 . 0.5")\nb: matrix({ bd: "x . x .", sd: ". x . x", 60: "x..." })');
  assert.deepEqual(sigs[0].stepsForCycle(0).map((s) => s.value), [0.2, 0.9, 0.5]);
  const m = sigs[1].stepsForCycle(0).map((s) => [s.start, s.value]);
  assert.deepEqual(m.sort((x, y) => x[0] - y[0] || String(x[1]).localeCompare(String(y[1]))), [[0, 60], [0, 'bd'], [0.25, 'sd'], [0.5, 'bd'], [0.75, 'sd']]);
  assert.equal(setWidgetValue('a', widgets.inputs[1].at, { row: 'sd', text: 'x . . .' }), true);
  assert.deepEqual(sigs[1].stepsForCycle(0).filter((s) => s.value === 'sd').map((s) => s.start), [0]);
  assert.equal(setWidgetValue('a', widgets.inputs[1].at, { row: 'hh', text: 'x' }), false); // no such row
  // Several rows at once, as randomizing a grid sends them - every one has to be a row it has.
  assert.equal(setWidgetValue('a', widgets.inputs[1].at, { bd: '. . . x', sd: 'x . . .' }), true);
  assert.deepEqual(sigs[1].stepsForCycle(0).filter((s) => s.value === 'bd').map((s) => s.start), [0.75]);
  assert.equal(setWidgetValue('a', widgets.inputs[1].at, { bd: 'x . . .', hh: 'x' }), false); // one it hasn't
  assert.equal(setWidgetValue('a', widgets.inputs[1].at, {}), false);
});

test('a display registers what it is called on and returns it untouched', () => {
  const { sigs, widgets } = evalLines('a: note("c3 e3").punchcard({ cycles: 2 })\nscope()');
  assert.equal(sigs[0].stepsForCycle(0).length, 2);
  assert.deepEqual(widgets.views.map((v) => [v.kind, !!v.sig, v.audio, v.opts]), [['punchcard', true, false, { cycles: 2 }], ['scope', false, true, {}]]);
});

test('a display\'s unknown option is said once and the display is drawn its default way', () => {
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const { widgets } = evalLines('a: note("c3").plot({ thickness: 1, height: 9999 })');
    assert.deepEqual(widgets.views[0].opts, { height: 240 });
    assert.match(said.join('\n'), /no option "thickness"/);
  } finally {
    setPatternWarn(null);
  }
});

test('copy() building a block twice registers its widgets once', () => {
  beginWidgets('a');
  core._input([5, -1], 'slider', 0.5);
  core._input([5, -1], 'slider', 0.5);
  assert.equal(takeWidgets().inputs.length, 1);
});

test('a failed evaluation keeps every control', () => {
  const { widgets } = evalLines('a: slider(0.3)');
  beginWidgets('a');
  abandonWidgets();
  assert.equal(setWidgetValue('a', widgets.inputs[0].at, 0.6), true);
});

test('punchcard data: events as heard, in cycles', () => {
  const { widgets } = evalLines('a: note("c3 e3").clip(0.5).punchcard()');
  const data = displayWindow(widgets.views[0], 0, 2);
  assert.deepEqual(data.events, [[0, 0.25, 60, 1], [0.5, 0.75, 64, 1], [1, 1.25, 60, 1], [1.5, 1.75, 64, 1]]);
});

test('plot data: runs for a step pattern, points for a continuous one, and a live control says so', () => {
  const { widgets } = evalLines('a: mini("1 3").plot()\nb: sine(1).plot()\nc: slider(0.4).plot()');
  assert.deepEqual(displayWindow(widgets.views[0], 0, 1).runs, [[0, 0.5, 1], [0.5, 1, 3]]);
  const pts = displayWindow(widgets.views[1], 0, 1).points;
  assert.equal(pts.length, core.PLOT_POINTS_PER_CYCLE);
  assert.ok(pts.every(([, v]) => v >= 0 && v <= 1));
  assert.equal(displayWindow(widgets.views[2], 0, 1).live, true);
});

test('callArgs splits a call at its top-level commas', () => {
  const code = 'slider(0.5, f(1, 2), "a,b") + 1';
  const r = callArgs(code, 6);
  assert.deepEqual(r.args.map((a) => a.text), ['0.5', 'f(1, 2)', '"a,b"']);
  assert.equal(code[r.close], ')');
  assert.deepEqual(callArgs('knob()', 4).args, []);
});

test('cells toggle without moving the rest of the row', () => {
  assert.equal(toggleCell('x . x .', 1), 'x x x .');
  assert.equal(toggleCell('bd . sd .', 3), 'bd . sd sd');
  assert.equal(toggleCell('bd . sd .', 0), '.  . sd .');
  assert.equal(toggleCell('x..x', 1), 'xx.x');
  assert.deepEqual(parseCells(' x . ').map((c) => [c.token, c.from, c.on]), [['x', 1, true], ['.', 3, false]]);
});

test('a cell value is written with fixed decimals and the row left as it was', () => {
  assert.equal(setCellValue('0.2 0.5  0.8', 1, 0.333), '0.2 0.33  0.8');
  assert.equal(formatNumber(2, 2), '2');
  assert.equal(formatNumber(-0.0001, 2), '0');
  assert.equal(formatNumber(440.004, 1), '440');
});

test('a row randomized keeps its count of hits and its own tokens', () => {
  const seq = (...vals) => { let i = 0; return () => vals[i++ % vals.length]; };
  // Two hits of eight stay two: the places come from the first draws, the tokens from the next.
  assert.equal(randomRow('0 . 3 . . . . .', seq(0.99, 0.5, 0.1, 0.9)), '. . . . 0 . . 3');
  const hitsOf = (row) => parseCells(row).filter((c) => c.on);
  // A one-character row stays one character per step.
  const compact = randomRow('x..x....');
  assert.equal(compact.length, 8);
  assert.equal(hitsOf(compact).length, 2);
  // An empty row, or a full one, gets half its cells; an empty row's hits are x.
  assert.equal(hitsOf(randomRow('. . . .')).length, 2);
  assert.equal(hitsOf(randomRow('x x x x')).length, 2);
  assert.ok(hitsOf(randomRow('. . . . .')).every((c) => c.token === 'x'));
  assert.equal(hitsOf(randomRow('. . . . .')).length, 3);
  // Space around the row is kept, and a row with nothing in it is left alone.
  assert.match(randomRow(' x . '), /^ [x.] [x.] $/);
  assert.equal(randomRow(''), '');
});

test('values randomized stay in range, with the decimals asked for', () => {
  assert.equal(randomValues('0.2 0.5 0.8', 10, 20, 1, () => 0.25), '12.5 12.5 12.5');
  const cells = parseCells(randomValues('0 0 0 0', -1, 1, 2));
  assert.equal(cells.length, 4);
  assert.ok(cells.every((c) => Number(c.token) >= -1 && Number(c.token) <= 1));
  assert.equal(randomValues('  ', 0, 1), '  ');
});

test('matrix rows are found with their keys, quoted or not', () => {
  const code = 'matrix({ bd: "x...", "c#3": "..x.", 60: "x" })';
  const rows = matrixRows(code, code.indexOf('{'));
  assert.deepEqual(rows.map((r) => [r.key, r.text, code.slice(r.from, r.to)]), [['bd', 'x...', 'x...'], ['c#3', '..x.', '..x.'], ['60', 'x', 'x']]);
});

// ---------------------------------------------------------------------------- the host

function fakeEngine() {
  const calls = [];
  return {
    calls,
    over: [],
    viewTaps(list) {
      calls.push(list);
      const armed = list.slice(0, 1).map((w) => w.id);
      return { armed, over: list.slice(1).filter((w) => w.id !== '*').map((w) => w.id) };
    },
    viewRead() {
      return { '#1': { level: { pl: 0.5, rl: 0.2, pr: 0.5, rr: 0.2 } }, '*': { level: { pl: 1, rl: 0.5, pr: 1, rr: 0.5 } } };
    },
  };
}

test('the host finds what each display shows: its track, the master, or nothing', () => {
  const code = 'kick: s("bd*4").scope()\nnote("c").spectrum()\nscope()\nlead: note("c3 e3").punchcard()';
  const blocks = [{ label: 'kick', start: 0, end: 23 }, { label: 'lead', start: code.indexOf('lead'), end: code.length }];
  const { widgets } = evalLines(code);
  const eng = fakeEngine();
  const ids = { kick: '#1', lead: '#2' };
  const host = createWidgetHost({ engine: () => eng, engineId: (_d, key) => ids[key] ?? null, setTimer: () => 0, clearTimer: () => {} });
  const report = host.afterEval('a', widgets, blocks, { from: 0, count: 2 });
  assert.deepEqual(report.views.map((v) => [v.kind, v.target]), [['scope', 'kick'], ['spectrum', null], ['scope', '*'], ['punchcard', 'lead']]);
  assert.equal(report.views[3].data.events.length, 4);
  // Nothing is tapped until the editor asks for frames.
  assert.equal(eng.calls.length, 0);
  const f = host.frames('a');
  assert.deepEqual(eng.calls[0], [{ id: '#1', fft: false }, { id: '*', fft: false }]);
  assert.deepEqual(Object.keys(f.frames).sort(), ['*', 'kick']);
  // Asking again for the same set arms nothing new.
  host.frames('a');
  assert.equal(eng.calls.length, 1);
});

test("a display on a group's member shows that member, not the group", () => {
  // Two members, one line each; the group's block holds both, and comes first, as the evaluator
  // lists a group before its members.
  const code = 'one: s("bd").scope()\ntwo: s("sd").scope()';
  const two = code.indexOf('two');
  const blocks = [{ label: 'loopers', start: 0, end: code.length }, { label: 'one', start: 0, end: two }, { label: 'two', start: two, end: code.length }];
  const { widgets } = evalLines(code);
  const host = createWidgetHost({ engine: () => fakeEngine(), engineId: (_d, key) => `#${key}`, setTimer: () => 0, clearTimer: () => {} });
  const report = host.afterEval('a', widgets, blocks);
  assert.deepEqual(report.views.map((v) => v.target), ['one', 'two']);
});

test('past the engine\'s budget a display is reported as left out', () => {
  const code = 'a: s("bd").scope()\nb: s("sd").spectrum()';
  const blocks = [{ label: 'a', start: 0, end: 18 }, { label: 'b', start: 19, end: code.length }];
  const { widgets } = evalLines(code);
  const eng = fakeEngine();
  const host = createWidgetHost({ engine: () => eng, engineId: (_d, key) => `#${key}`, setTimer: () => 0, clearTimer: () => {} });
  host.afterEval('a', widgets, blocks);
  const f = host.frames('a');
  assert.deepEqual(eng.calls[0], [{ id: '#a', fft: false }, { id: '#b', fft: true }]);
  assert.deepEqual(f.over, ['b']);
});

test('the taps come down when the editor stops asking', () => {
  const code = 'a: s("bd").scope()';
  const { widgets } = evalLines(code);
  const eng = fakeEngine();
  let fire = null;
  const host = createWidgetHost({ engine: () => eng, engineId: () => '#1', setTimer: (fn) => { fire = fn; return 1; }, clearTimer: () => {} });
  host.afterEval('a', widgets, [{ label: 'a', start: 0, end: code.length }]);
  host.frames('a');
  assert.deepEqual(eng.calls.at(-1), [{ id: '#1', fft: false }]);
  fire();
  assert.deepEqual(eng.calls.at(-1), []);
});

test('a live control\'s plot reports its value with every frame', () => {
  const code = 'a: slider(0.3).plot()';
  const { widgets } = evalLines(code);
  const host = createWidgetHost({ engine: () => null, setTimer: () => 0, clearTimer: () => {} });
  host.afterEval('a', widgets, [{ label: 'a', start: 0, end: code.length }]);
  setWidgetValue('a', widgets.inputs[0].at, 0.7);
  assert.deepEqual(Object.values(host.frames('a').now), [0.7]);
});

test('an input\'s options object is how it is drawn, not one of its values', () => {
  const warned = [];
  setPatternWarn((m) => warned.push(m));
  try {
    const { widgets } = evalLines('a: knob(0.8, { size: 48 })\nb: matrix({ bd: "x . x ." }, { size: 1000 })\nc: slider(0.2, 0, 1, { colour: 2 })');
    const [knob, matrix, slider] = widgets.inputs;
    assert.equal(knob.value, 0.8);
    assert.deepEqual(knob.opts, { size: 48 });
    assert.equal(knob.min, 0); // the object did not land in min's place
    assert.deepEqual(matrix.opts, { size: core.INPUT_SIZES.matrix.max });
    assert.deepEqual(matrix.value, { bd: 'x . x .' });
    assert.deepEqual(slider.opts, {});
    assert.ok(warned.some((m) => /slider\(\) has no option "colour"/.test(m)));
  } finally {
    setPatternWarn(null);
  }
});

test('a count is that many empty cells: steps(8), sliders(8) and a matrix row of 8', () => {
  const warned = [];
  setPatternWarn((m) => warned.push(m));
  try {
    const { widgets, sigs } = evalLines('a: steps(4)\nb: sliders(3, 0, 2)\nc: matrix({ bd: "x . . .", sd: 4 })\nd: steps()\ne: sliders()');
    assert.equal(widgets.inputs[0].value, '. . . .');
    assert.equal(widgets.inputs[1].value, '1 1 1');
    assert.deepEqual(widgets.inputs[2].value, { bd: 'x . . .', sd: '. . . .' });
    assert.equal(widgets.inputs[3].value, core.restRow(core.DEFAULT_CELL_COUNT));
    assert.equal(widgets.inputs[4].value, '0.5 0.5 0.5 0.5 0.5 0.5 0.5 0.5');
    assert.deepEqual(warned, []);
    assert.deepEqual(sigs[0].stepsForCycle(0), []); // all rests: silent until a cell is clicked
    // A click writes the row as text; the host takes it under the same key.
    assert.equal(setWidgetValue('a', widgets.inputs[0].at, 'x . . .'), true);
    assert.equal(sigs[0].stepsForCycle(0).length, 1);
    assert.equal(setWidgetValue('a', widgets.inputs[2].at, { row: 'sd', text: '. . x .' }), true);
  } finally {
    setPatternWarn(null);
  }
});

test('a malformed row warns and is still drawn as cells to click into', () => {
  const warned = [];
  setPatternWarn((m) => warned.push(m));
  try {
    const { widgets } = evalLines('a: matrix({ bd: "x . . .", sd: 2.5, hh: [1] })\nb: steps(0)\nc: sliders(true)\nd: matrix("x . x .")');
    assert.deepEqual(widgets.inputs[0].value, { bd: 'x . . .', sd: core.restRow(8) });
    assert.equal(widgets.inputs[1].value, core.restRow(8));
    assert.equal(widgets.inputs[2].value.split(' ').length, 8);
    assert.deepEqual(widgets.inputs[3].value, {});
    assert.equal(warned.length, 5);
  } finally {
    setPatternWarn(null);
  }
});

test('the editor reads a row as text, a count, nothing, or code it leaves unfolded', () => {
  assert.deepEqual(core.rowSource('"x . x"'), { form: 'text', from: 1, to: 6, text: 'x . x' });
  assert.deepEqual(core.rowSource("'x.x.'"), { form: 'text', from: 1, to: 5, text: 'x.x.' });
  assert.deepEqual(core.rowSource('8'), { form: 'count', count: 8, valid: true });
  assert.deepEqual(core.rowSource('0'), { form: 'count', count: core.DEFAULT_CELL_COUNT, valid: false });
  assert.deepEqual(core.rowSource(null), { form: 'none' });
  assert.deepEqual(core.rowSource('pat'), { form: 'code' });
  assert.deepEqual(core.rowSource('`x ${n}`'), { form: 'code' });
  const args = (code) => callArgs(code, code.indexOf('(')).args;
  assert.equal(core.foldable('steps', args('steps(8)')), true);
  assert.equal(core.foldable('steps', args('steps()')), true);
  assert.equal(core.foldable('steps', args('steps({ size: 20 })')), true);
  assert.equal(core.foldable('steps', args('steps(myRow)')), false);
  assert.equal(core.foldable('matrix', args('matrix({ bd: 8, sd: "x . . ." })')), true);
  assert.equal(core.foldable('matrix', args('matrix()')), true, 'its rows are written in once evaluated');
  assert.equal(core.foldable('matrix', args('matrix({})')), false);
  assert.equal(core.foldable('matrix', args('matrix({ bd: row })')), false);
  assert.equal(core.foldable('matrix', args('matrix(rows)')), false);
  const code = 'matrix({ bd: 4, sd: "x . . ." })';
  const rows = matrixRows(code, code.indexOf('{'));
  assert.deepEqual(rows.map((r) => [r.key, r.form, r.text, code.slice(r.from, r.to)]), [['bd', 'count', '. . . .', '4'], ['sd', 'text', 'x . . .', 'x . . .']]);
});

test('setting one option rewrites only that option, keeping the rest of the call as written', () => {
  const set = (code, kind, key, value) => {
    const open = code.indexOf('(');
    const e = core.optionEdit(kind, callArgs(code, open), key, value);
    return code.slice(0, e.from) + e.text + code.slice(e.to);
  };
  assert.equal(set('knob(0.8)', 'knob', 'size', 48), 'knob(0.8, { size: 48 })');
  assert.equal(set('knob(0.8, 0, 1, { size: 30 })', 'knob', 'size', 48), 'knob(0.8, 0, 1, { size: 48 })');
  assert.equal(set('knob()', 'knob', 'size', 40), 'knob({ size: 40 })');
  assert.equal(set('matrix({ bd: "x . . ." })', 'matrix', 'size', 20), 'matrix({ bd: "x . . ." }, { size: 20 })');
  assert.equal(set('matrix({ bd: "x" }, { other: 1 })', 'matrix', 'size', 20), 'matrix({ bd: "x" }, { other: 1, size: 20 })');
  assert.equal(set('scope({})', 'scope', 'height', 80), 'scope({ height: 80 })');
  assert.equal(set('steps("x . x .", {size:12})', 'steps', 'size', 20), 'steps("x . x .", {size:20})');
  assert.equal(core.optionNumber('{ size: 48, height: 2 }', 'height'), 2);
  assert.equal(core.optionNumber('{ xsize: 4 }', 'size'), null);
  assert.equal(core.optionNumber('{ label: "size: 9" }', 'size'), null); // not inside a string
  const args = callArgs('knob(0.8, { size: 4 }, 2)', 4).args;
  assert.deepEqual(core.positionalArgs('knob', args).map((a) => a.text), ['0.8', '2']);
});

test('a trailing comma ends the arguments: it is not an empty one after them', () => {
  const code = 'cat(\n  steps("x . x ."),\n  steps("x x x ."),\n)';
  assert.deepEqual(callArgs(code, 3).args.map((a) => a.text), ['steps("x . x .")', 'steps("x x x .")']);
  assert.equal(callArgs(code, 3).close, code.length - 1);
  assert.deepEqual(callArgs('f(a, , b)', 1).args.map((a) => a.text), ['a', '', 'b'], 'a hole in the middle is still one');
});

test('a widget is drawn at its kind\'s size unless the call asks for one inside its range', () => {
  assert.equal(core.widgetSize('knob', null), core.INPUT_SIZES.knob.size);
  assert.equal(core.widgetSize('knob', 48), 48);
  assert.equal(core.widgetSize('knob', 2), core.INPUT_SIZES.knob.min);
  assert.equal(core.widgetSize('matrix', 'x'), core.INPUT_SIZES.matrix.size);
  for (const kind of core.FOLDED_WIDGETS) assert.ok(core.INPUT_WIDGETS.includes(kind));
});

test('a box kind is drawn at { width, height }; a lone size or height still sets what it did', () => {
  const read = (o) => (k) => (k in o ? o[k] : null);
  const B = core.WIDGET_BOXES;
  assert.deepEqual(core.widgetBox('scope', read({})), { width: B.scope.width.size, height: B.scope.height.size });
  assert.deepEqual(core.widgetBox('scope', read({ height: 80 })), { width: B.scope.width.size, height: 80 });
  assert.deepEqual(core.widgetBox('scope', read({ width: 500, height: 80 })), { width: 500, height: 80 });
  assert.deepEqual(core.widgetBox('steps', read({ size: 20 })), { width: 20, height: 20 });
  assert.deepEqual(core.widgetBox('steps', read({ size: 20, height: 30 })), { width: 20, height: 30 });
  assert.deepEqual(core.widgetBox('sliders', read({ size: 100 })), { width: B.sliders.width.size, height: 100 });
  assert.deepEqual(core.widgetBox('slider', read({ size: 120 })), { width: 120, height: null });
  assert.deepEqual(core.widgetBox('meter', read({ width: 10, height: 9999 })), { width: 10, height: B.meter.height.max });
  assert.equal(core.widgetBox('knob', read({})), null);
  assert.deepEqual(core.sizeKeys('knob'), { write: ['size'], drop: [] });
  assert.deepEqual(core.sizeKeys('imager'), { write: ['size'], drop: [] });
  assert.deepEqual(core.sizeKeys('steps'), { write: ['width', 'height'], drop: ['size'] });
  assert.deepEqual(core.sizeKeys('scope'), { write: ['width', 'height'], drop: [] });
  const drop = (code, kind, key) => {
    const e = core.optionDrop(kind, callArgs(code, code.indexOf('(')), key);
    return e ? code.slice(0, e.from) + e.text + code.slice(e.to) : code;
  };
  assert.equal(drop('steps("x", { size: 20, width: 30, height: 30 })', 'steps', 'size'), 'steps("x", { width: 30, height: 30 })');
  assert.equal(drop('steps("x", { width: 30, height: 30, size: 20 })', 'steps', 'size'), 'steps("x", { width: 30, height: 30 })');
  assert.equal(drop('steps("x", { width: 30 })', 'steps', 'size'), 'steps("x", { width: 30 })');
});

test('width and height are options of the box kinds, the meter included', () => {
  const warned = [];
  setPatternWarn((m) => warned.push(m));
  try {
    const { widgets } = evalLines('a: steps("x", { width: 20, height: 9999 })\nb: s("bd").scope({ width: 400, height: 60 })\nc: s("bd").meter({ width: 12, height: 80 })\nd: knob(0.5, { width: 3 })');
    assert.deepEqual(widgets.inputs[0].opts, { width: 20, height: core.WIDGET_BOXES.steps.height.max });
    assert.deepEqual(widgets.views[0].opts, { width: 400, height: 60 });
    assert.deepEqual(widgets.views[1].opts, { width: 12, height: 80 });
    assert.equal(warned.length, 1);
    assert.match(warned[0], /knob\(\) has no option "width"/);
  } finally {
    setPatternWarn(null);
  }
});


test('a display on a line of its own is drawn behind the code: the master, or every track', () => {
  const warned = [];
  setPatternWarn((m) => warned.push(m));
  try {
    const code = 'punchcard()\nspectrum({ min: -90 })\nchroma()\nplot()\nkick: s("bd*4").color("pink")\nlead: note("c3 e3")';
    const { widgets } = evalLines(code);
    assert.deepEqual(widgets.views.map((v) => [v.kind, !!v.background]), [['punchcard', true], ['spectrum', true], ['chroma', true]]);
    assert.equal(warned.length, 1); // plot() draws a pattern: it has to be called on one
    const kickAt = code.indexOf('kick');
    const leadAt = code.indexOf('lead');
    const sigs = evalLines(code).sigs;
    const blocks = [{ label: 'kick', start: kickAt, end: leadAt, sig: sigs[4] }, { label: 'lead', start: leadAt, end: code.length, sig: sigs[5] }];
    const host = createWidgetHost({ engine: () => fakeEngine(), setTimer: () => 0, clearTimer: () => {} });
    const report = host.afterEval('a', widgets, blocks, { from: 0, count: 1 });
    assert.deepEqual(report.views.map((v) => [v.kind, v.target, v.background]), [['punchcard', null, true], ['spectrum', '*', true], ['chroma', null, true]]);
    const tracks = report.views[0].data.tracks;
    assert.deepEqual(tracks.map((t) => [t.label, t.color, t.events.length]), [['kick', 'pink', 4], ['lead', null, 2]]);
    assert.equal(tracks[1].notes, true);
    assert.deepEqual(host.window('a', 1, 1).views[0].data.tracks.map((t) => t.events.length), [4, 2]);
    // The line taken out and the buffer evaluated again: nothing is drawn behind it.
    const again = evalLines('kick: s("bd*4")');
    assert.deepEqual(host.afterEval('a', again.widgets, []).views, []);
  } finally {
    setPatternWarn(null);
  }
});

test('an inline display reports the track it belongs to and that track\'s .color()', () => {
  const code = 'kick: s("bd*4").scope().color("Tomato")';
  const { widgets, sigs } = evalLines(code);
  const host = createWidgetHost({ engine: () => fakeEngine(), setTimer: () => 0, clearTimer: () => {} });
  const report = host.afterEval('a', widgets, [{ label: 'kick', start: 0, end: code.length, sig: sigs[0] }]);
  assert.deepEqual(report.views[0].track, { label: 'kick', color: 'tomato' });
});

test('.color() is metadata: a CSS name or hex, carried down the chain, never in the sound', () => {
  const warned = [];
  setPatternWarn((m) => warned.push(m));
  try {
    assert.equal(core.trackColorOf('#FF7A9C'), '#ff7a9c');
    assert.equal(core.trackColorOf('#abc'), '#abc');
    assert.equal(core.trackColorOf('RebeccaPurple'), 'rebeccapurple');
    assert.equal(core.trackColorOf('pinkish'), null);
    assert.equal(core.trackColorOf('#12'), null);
    assert.equal(core.trackColorOf(3), null);
    const plain = core.s('bd sd');
    const colored = plain.color('pink').fast(2).gain(0.5);
    assert.equal(colored.trackColor, 'pink');
    assert.deepEqual(plain.fast(2).gain(0.5).stepsForCycle(0), colored.stepsForCycle(0));
    const bad = plain.color('nope');
    assert.equal(bad.trackColor, null);
  } finally {
    setPatternWarn(null);
  }
});

test('a matrix written as nothing starts with eight empty rows, named for notes from 36; one of no rows says so', () => {
  const warned = [];
  setPatternWarn((m) => warned.push(m));
  try {
    const { widgets, sigs } = evalLines('a: s(matrix())\nb: s(matrix({}))');
    assert.deepEqual(Object.keys(widgets.inputs[0].value), ['36', '37', '38', '39', '40', '41', '42', '43']);
    assert.ok(Object.values(widgets.inputs[0].value).every((t) => t === Array(16).fill('.').join(' ')));
    assert.deepEqual(widgets.inputs[1].value, {});
    assert.deepEqual(sigs.map((x) => x.stepsForCycle(0)), [[], []], 'all rests: nothing plays');
    assert.equal(warned.length, 1);
    assert.match(warned[0], /matrix\(\) needs at least one row, like matrix\(\{ bd: 8 \}\)/);
  } finally {
    setPatternWarn(null);
  }
});


test('a knob or slider turns on a curve: { curve: "exp" } (above zero), pow and sym with their exponent', () => {
  const said = [];
  core.setPatternWarn((m) => said.push(m));
  try {
    const { widgets } = evalLines('a: knob(880, 20, 20000, { curve: "exp" })\nb: slider(0.2, 0, 1, { curve: "pow", curveExp: 3 })\nc: knob(0.5, 0, 1, { curve: "exp" })\nd: knob(0.5, 0, 1, { curve: "wavy" })\ne: toggle(1, { curve: "exp" })');
    const [a, b, c, d, e] = widgets.inputs;
    assert.deepEqual(a.opts, { curve: 'exp' });
    assert.deepEqual(b.opts, { curve: 'pow', curveExp: 3 });
    assert.deepEqual(c.opts, {}, 'an exp knob needs a range above zero');
    assert.deepEqual(d.opts, {});
    assert.deepEqual(e.opts, {}, 'a toggle has no curve');
    assert.equal(said.filter((m) => /curve/.test(m)).length, 3, said.join('\n'));
  } finally {
    core.setPatternWarn(null);
  }
});

test('the curve maths: a position on each curve and back', () => {
  const { positionOnCurve, valueOnCurve } = core;
  const exp = { min: 20, max: 20000, curve: 'exp' };
  assert.ok(Math.abs(positionOnCurve(exp, 632.4555) - 0.5) < 1e-3);
  assert.ok(Math.abs(valueOnCurve(exp, 0.5) - 632.4555) < 1e-2);
  const pow = { min: 0, max: 1, curve: 'pow', curveExp: 2 };
  assert.equal(valueOnCurve(pow, 0.5), 0.25);
  assert.equal(positionOnCurve(pow, 0.25), 0.5);
  const sym = { min: -1, max: 1, curve: 'sym', curveExp: 2 };
  assert.equal(valueOnCurve(sym, 0.5), 0);
  assert.equal(valueOnCurve(sym, 0.75), 0.25);
  assert.equal(positionOnCurve(sym, 0.25), 0.75);
  assert.equal(valueOnCurve({ min: 0, max: 10, curve: 'lin' }, 0.3), 3);
  assert.equal(positionOnCurve({ min: 0, max: 10 }, 30), 1, 'clamped');
});

test('a row folds whole when the cells are all its call has, else only the cells', () => {
  const fold = (code) => {
    const c = findWidgetCalls(code)[0];
    const r = core.foldRange(c.kind, c, callArgs(code, c.open));
    return [code.slice(r.from, r.to), r.whole];
  };
  assert.deepEqual(fold('steps("x . x .")'), ['steps("x . x .")', true]);
  assert.deepEqual(fold('steps(8)'), ['steps(8)', true]);
  assert.deepEqual(fold('steps()'), ['steps()', true]);
  assert.deepEqual(fold('steps("x . x .", { mutate: 0.05 })'), ['"x . x ."', false]);
  assert.deepEqual(fold('shiftreg(16, 0.05)'), ['16', false]);
  assert.deepEqual(fold('sliders("0.2 0.8", 0, 10)'), ['"0.2 0.8"', false]);
  assert.deepEqual(fold('matrix({ bd: "x..." }, { mutate: 1 })'), ['{ bd: "x..." }', false]);
  assert.deepEqual(fold('steps(\n  "x . x .",\n  { mutate: 0.1 })'), ['"x . x ."', false]);
  // No cells written, only options: the name and its paren fold, and the options stay.
  assert.deepEqual(fold('steps({ mutate: 0.1 })'), ['steps(', false]);
});

test('coarser: each pair of cells becomes one, a hit when either was; an odd last cell stands alone', () => {
  assert.equal(core.coarserRow('x . x x . . x .'), 'x x . x');
  assert.equal(core.coarserRow('. x . . x x . x'), 'x . x x'); // a hit on the second of a pair moves a step earlier
  assert.equal(core.coarserRow('x . x'), 'x x');
  assert.equal(core.coarserRow('. . . . x'), '. . x');
  // One character a step stays so; a word plays on, the first hit of its pair.
  assert.equal(core.coarserRow('x..xx.'), 'xxx');
  assert.equal(core.coarserRow('. sd bd .'), 'sd bd');
  // The space around the row is kept, and a row of one cell has nothing to halve.
  assert.equal(core.coarserRow('  x . x .  '), '  x x  ');
  assert.equal(core.coarserRow('x'), 'x');
  assert.equal(core.coarserRow(''), '');
});

test('finer: each cell becomes itself followed by a rest', () => {
  assert.equal(core.finerRow('x . x x'), 'x . . . x . x .');
  assert.equal(core.finerRow('x.x'), 'x...x.');
  assert.equal(core.finerRow('bd sd'), 'bd . sd .');
  assert.equal(core.finerRow('x'), 'x.');
});

test('finer then coarser is the row as it was; coarser then finer keeps every hit on its pair', () => {
  for (const row of ['x . x x . . x . x x . . . x . x', 'x.xx', 'bd . sd .', '. x', 'x', 'x . x']) {
    assert.equal(core.coarserRow(core.finerRow(row)), row, row);
  }
  const row = 'x . x x . . x .';
  const hitsIn = (r) => parseCells(r).map((c) => c.on);
  const back = hitsIn(core.finerRow(core.coarserRow(row)));
  hitsIn(row).forEach((on, i) => { if (on) assert.ok(back[i - (i % 2)], `cell ${i}`); });
});

test('coarser and finer on a matrix: every row together, each by the same rule', () => {
  const rows = { bd: 'x . . . x . . .', sd: '. . . . x . . .', hh: 'x x x x x x x x' };
  const coarse = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, core.coarserRow(v)]));
  assert.deepEqual(coarse, { bd: 'x . x .', sd: '. . x .', hh: 'x x x x' });
  for (const [k, v] of Object.entries(rows)) assert.equal(core.coarserRow(core.finerRow(v)), v, k);
});

test('mutate is set from the menu without opening the row: written, changed, and taken out again', () => {
  const apply = (code, p) => {
    const kind = code.slice(0, code.indexOf('('));
    const e = core.mutateEdit(kind, callArgs(code, code.indexOf('(')), p);
    return e ? code.slice(0, e.from) + e.text + code.slice(e.to) : code;
  };
  const said = (code) => core.mutateWritten(code.slice(0, code.indexOf('(')), callArgs(code, code.indexOf('(')));
  assert.equal(apply('sliders("0.1 0.5")', 0.05), 'sliders("0.1 0.5", { mutate: 0.05 })');
  assert.equal(apply('sliders("0.1 0.5", { mutate: 0.05 })', 0.25), 'sliders("0.1 0.5", { mutate: 0.25 })');
  assert.equal(apply('steps("x . x .", { size: 20 })', 0.1), 'steps("x . x .", { size: 20, mutate: 0.1 })');
  assert.equal(apply('matrix({ bd: "x . . ." })', 0.1), 'matrix({ bd: "x . . ." }, { mutate: 0.1 })');
  // Off: the key goes, and an options object with nothing else in it goes too.
  assert.equal(apply('sliders("0.1 0.5", { mutate: 0.05 })', null), 'sliders("0.1 0.5")');
  assert.equal(apply('steps("x .", { size: 20, mutate: 0.1 })', null), 'steps("x .", { size: 20 })');
  assert.equal(apply('matrix({ bd: "x" }, { mutate: 0.1 })', null), 'matrix({ bd: "x" })');
  assert.equal(apply('steps("x .")', null), 'steps("x .")');
  // A shiftreg()'s is its second argument.
  assert.equal(apply('shiftreg("x . x .")', 0.05), 'shiftreg("x . x .", 0.05)');
  assert.equal(apply('shiftreg("x . x .", 0.05)', 0.5), 'shiftreg("x . x .", 0.5)');
  assert.equal(apply('shiftreg("x . x .", 0.05)', null), 'shiftreg("x . x .", 0)');
  // What the call says now, and a mutate written as a signal, which the menu leaves alone.
  assert.deepEqual(said('sliders("0.1")'), { value: null });
  assert.deepEqual(said('sliders("0.1", { mutate: 0.25 })'), { value: 0.25 });
  assert.deepEqual(said('sliders("0.1", { mutate: cc(12) })'), { driven: true });
  assert.deepEqual(said('shiftreg(16, 0.05)'), { value: 0.05 });
  assert.deepEqual(said('shiftreg(16, "<0 0.1>")'), { driven: true });
});

test('punchcard draws a note moved by .octave() where it plays', () => {
  const sig = core.note('c3 c3 c3').octave('0 1 -1');
  assert.deepEqual(core.displayWindow({ kind: 'punchcard', sig }, 0, 1).events.map((e) => e[2]), [60, 72, 48]);
});
