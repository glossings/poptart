// steps({ pulses, rotate }): a row of cells the euclid writes, the hand edits on top of, and that
// plays what is written. The editor does the writing (see web-app's inline-widgets.mjs) with
// euclidRow; this is the language side of it.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, setPatternWarn, euclidRow, restRow, parseCells, toggleCell, mutateRow,
  mini, steps, EUCLID_ADDED, EUCLID_HIT,
} = core;

function evalLines(code, base = 0, deck = 'a') {
  const out = injectLocations(code, base);
  const names = Object.keys(core);
  const values = names.map((n) => core[n]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { out, sigs, widgets: takeWidgets() };
}

const onsetsOf = (sig) => sig.stepsForCycle(0).filter((s) => s.value != null).map((s) => s.start);
const hitsOf = (text) => parseCells(text).map((c) => (c.on ? 1 : 0)).join('');

test('the row a euclid writes is the one .euclid() plays, every pulses, length and turn', () => {
  for (let n = 1; n <= 16; n++) {
    for (let p = -n - 1; p <= n + 1; p++) {
      for (const r of [0, 1, 3, -2, n + 1]) {
        const row = euclidRow(restRow(n), p, r).text;
        const want = onsetsOf(mini('x').euclid(p, n, r)).map((s) => Math.round(s * n));
        const got = parseCells(row).flatMap((c, i) => (c.on ? [i] : []));
        assert.deepEqual(got, want, `(${p},${n},${r}): ${row}`);
      }
    }
  }
  // ...and as mini's own .e() lays it out.
  assert.deepEqual(onsetsOf(steps(euclidRow(restRow(8), 3, 2).text)), onsetsOf(mini('x.e(3,8,2)')));
});

test('a euclid writes its own hits as x, and the row keeps its spacing', () => {
  assert.equal(euclidRow('. . . . . . . .', 3).text, 'x . . x . . x .');
  assert.equal(euclidRow('........', 3, 1).text, '.x..x..x');
  assert.equal(euclidRow('x . . x . . x . x . . x . . x .', 5).text, 'x . . x . . x . . x . . x . . .');
  // A row written as a count has no spacing to keep: its rests are spaced.
  assert.equal(euclidRow(restRow(4), 2).text, 'x . x .');
  // Pulses that are not a number leave it as it is.
  assert.equal(euclidRow('x . x .', NaN).text, 'x . x .');
});

test('hits the hand added stay through every turn of the knobs; hits it took out come back', () => {
  let row = euclidRow(restRow(8), 3).text; // x . . x . . x .
  // A click on a rest adds a hit the euclid does not own...
  row = toggleCell(row, 1, EUCLID_ADDED);
  assert.equal(row, `x ${EUCLID_ADDED} . x . . x .`);
  // ...and a click on one of its hits takes it out.
  row = toggleCell(row, 3, EUCLID_ADDED);
  assert.equal(row, `x ${EUCLID_ADDED} . . . . x .`);
  // The knobs move: the added hit stays where it was, the taken one is the euclid's to write again.
  assert.equal(euclidRow(row, 3, 0).text, `x ${EUCLID_ADDED} . x . . x .`);
  assert.equal(euclidRow(row, 3, 2).text, `x ${EUCLID_ADDED} x . . x . .`);
  assert.equal(euclidRow(row, 5, 1).text, `. ${EUCLID_ADDED} . x x . x x`);
  assert.equal(euclidRow(row, 0).text, `. ${EUCLID_ADDED} . . . . . .`);
  // Every cell the hand wrote is the hand's: a number, a word, a hit spelled another way.
  assert.equal(euclidRow('0.5 . bd . . .', 2).text, '0.5 . bd x . .');
  assert.equal(euclidRow('0.5 . bd . . .', 2).edits.length, 1);
  // One character a step: the added hit fits it.
  assert.equal(euclidRow(toggleCell('x...x...', 2, EUCLID_ADDED), 2, 1).text, `.xX..x..`);
  // Taking an added hit out leaves a rest the euclid may fill.
  assert.equal(euclidRow(toggleCell(`x ${EUCLID_ADDED} . .`, 1, EUCLID_ADDED), 1, 1).text, '. x . .');
});

test('mutation in a euclid row adds hits the euclid owns: the next turn writes over them', () => {
  const row = mutateRow(`x . ${EUCLID_ADDED} .`, 1, () => 0, EUCLID_HIT).text;
  assert.equal(row, `. x . x`);
  // Without a hit token, mutation copies its neighbor as it always has.
  assert.equal(mutateRow('bd . . .', 1, () => 0).text, '.  bd bd bd');
});

test('pulses and rotate are row options: numbers, knobs, patterns and signals, as mutate is read', () => {
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const code = [
      'steps("x . . x . . x . x . . x . . x .", { pulses: knob(5, 0, 16, 1), rotate: knob(0, 0, 15, 1) })',
      'steps("x . x .", { pulses: 3 })',
      'steps(8, { pulses: "<3 5>", rotate: -1 })',
      'steps("x . x .", { pulses: sine().range(0, 4) })',
    ].join('\n');
    const { widgets } = evalLines(code, 0);
    assert.deepEqual(said, []);
    const rows = widgets.inputs.filter((w) => w.kind === 'steps');
    const knobs = widgets.inputs.filter((w) => w.kind === 'knob');
    assert.deepEqual(rows[0].opts, { pulses: 5, pulsesFrom: knobs[0].at, rotate: 0, rotateFrom: knobs[1].at });
    assert.deepEqual(rows[1].opts, { pulses: 3 });
    assert.equal(rows[2].opts.pulsesLive, true);
    assert.equal(rows[2].opts.rotate, -1);
    assert.deepEqual([0, 1, 2].map((c) => core.widgetOption('a', rows[2].at, 'pulses', c)), [3, 5, 3]);
    assert.equal(rows[3].opts.pulsesLive, true);
    assert.ok(Math.abs(core.widgetOption('a', rows[3].at, 'pulses', 0.25) - 4) < 1e-9);
  } finally {
    setPatternWarn(null);
  }
});

test('pulses as userland writes a number in quotes: "4" is 4, and mini("4", 0) reads 4 at each pass', () => {
  // The transpile leaves a string in an options object as it is (see widgets.mjs's rowOption).
  assert.match(injectLocations('steps("x . x .", { pulses: "4" })', 0), /\{ pulses: "4" \}/);
  const { widgets } = evalLines('steps("x . x .", { pulses: "4", rotate: "1" })\nsteps("x . x .", { pulses: mini("4", 0) })', 0);
  assert.deepEqual(widgets.inputs[0].opts, { pulses: 4, rotate: 1 });
  assert.equal(core.widgetOption('a', widgets.inputs[1].at, 'pulses', 0), 4);
});

test('a turn with no pulses is taken without a word: the euclid is the pulses, so the row is as written', () => {
  const said = [];
  setPatternWarn((line) => said.push(line));
  try {
    const { sigs, widgets } = evalLines('steps("x . x .", { rotate: 2 })', 0);
    assert.deepEqual(said, []);
    assert.deepEqual(widgets.inputs[0].opts, { rotate: 2 });
    assert.equal(sigs[0].rowText(), 'x . x .');
  } finally {
    setPatternWarn(null);
  }
});

test('the row plays what is written: generated, added and taken out, through an evaluation', () => {
  const written = `x ${EUCLID_ADDED} . . . . x .`;
  const { sigs } = evalLines(`steps("${written}", { pulses: knob(3, 0, 16, 1) })`, 0);
  const played = sigs[0].stepsForCycle(0).filter((s) => s.value != null);
  assert.deepEqual(played.map((s) => [s.start * 8, s.value]), [[0, 1], [1, 1], [6, 1]]);
  // The evaluation does not write the row: the code is the truth (the editor writes it when a knob turns).
  assert.equal(hitsOf(sigs[0].rowText()), '11000010');
});

test('steps() with no pulses or rotate is the row as written: X is a plain hit, as always', () => {
  const { sigs, widgets } = evalLines('steps("x X . x")\nsteps("x X . x", { mutate: 0.1 })', 0);
  assert.deepEqual(widgets.inputs.map((w) => w.opts), [{}, { mutate: 0.1 }]);
  for (const sig of sigs) {
    assert.deepEqual(sig.stepsForCycle(0).filter((s) => s.value != null).map((s) => [s.start * 4, s.value]), [[0, 1], [1, 1], [3, 1]]);
  }
  // ...and a click on a rest copies its neighbor's token, as it did.
  assert.equal(toggleCell('x X . x', 2), 'x X X x');
});
