// The editor's row of states, Temp's snapshot written back, and cycles mode's rewrite of a value
// into an M-slot alternation (public/editor-states.mjs). The rewrite runs on a real CodeMirror 5
// document, as the editor's own beforeChange hook, so what is tested is what a keystroke, a
// control's write or a picker's write does to the buffer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  newRow, forkRow, stepRow, rowLabel, adoptRow, minimalEdit, keepState,
  miniItems, alternationSlots, alternate, setSlot, cyclesRewrite, catGesture, installCycles,
} from './public/editor-states.mjs';

const require = createRequire(import.meta.url);
const core = path.dirname(require.resolve('@poptart/pattern-core'));
const calls = await import(pathToFileURL(path.join(core, 'widget-calls.mjs')).href);
const { isPatternPosition } = await import(pathToFileURL(path.join(core, 'locations.mjs')).href);
const { mini } = await import(pathToFileURL(path.join(core, 'signal.mjs')).href);

const deps = {
  maskCode: calls.maskCode,
  callArgs: calls.callArgs,
  optionsIndex: calls.optionsIndex,
  inputWidgets: calls.INPUT_WIDGETS,
  isPatternPosition,
};

// CodeMirror 5's Doc needs no DOM to edit, keep history and fire beforeChange - only a document
// object to exist while the library loads.
globalThis.document ??= { createRange: null, documentElement: { style: {} }, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }), addEventListener() {} };
globalThis.window ??= globalThis;
const CodeMirror = require('codemirror');

// ---------------------------------------------------------------------------------------------
// The row
// ---------------------------------------------------------------------------------------------

test('fork keeps the buffer as a state and goes on in a copy after it', () => {
  let row = newRow('a');
  assert.equal(rowLabel(row), '', 'one state shows nothing');
  row = forkRow(row, 'a2');
  assert.deepEqual(row, { states: ['a2', 'a2'], at: 1 });
  assert.equal(rowLabel(row), '2/2');
});

test('fork from Temp: the state keeps the snapshot, the new one holds the edits', () => {
  const row = forkRow(newRow('a'), 'a + temp edits', 'a');
  assert.deepEqual(row, { states: ['a', 'a + temp edits'], at: 1 });
});

test('forking from an earlier state inserts right after it', () => {
  let row = { states: ['a', 'b', 'c'], at: 0 };
  row = forkRow(row, 'a edited');
  assert.deepEqual(row, { states: ['a edited', 'a edited', 'b', 'c'], at: 1 });
});

test('stepping keeps the edits of the state left, and stops at both ends', () => {
  let row = { states: ['a', 'b', 'c'], at: 1 };
  row = stepRow(row, 'b edited', -1);
  assert.deepEqual(row, { states: ['a', 'b edited', 'c'], at: 0 });
  assert.equal(stepRow(row, 'a', -1), null);
  row = stepRow(stepRow(row, 'a', 1), 'b edited', 1);
  assert.equal(row.at, 2);
  assert.equal(stepRow(row, 'c', 1), null);
});

test('a stored row comes back with the buffer as its current state', () => {
  assert.deepEqual(adoptRow({ states: ['a', 'b'], at: 1 }, 'b, autosaved later'), { states: ['a', 'b, autosaved later'], at: 1 });
  assert.equal(adoptRow({ states: ['a'], at: 0 }, 'a'), null, 'one state is no row');
  assert.equal(adoptRow(null, 'a'), null);
  assert.equal(adoptRow({ states: ['a', 7], at: 0 }, 'a'), null);
});

// ---------------------------------------------------------------------------------------------
// Temp: the snapshot written back
// ---------------------------------------------------------------------------------------------

test('a snapshot goes back as one edit of only what changed, and undo brings the edits back', () => {
  const before = 'kick: s("bd*4").gain(0.8)\nhat: s("hh*8").gain(slider(0.4))\n';
  const doc = new CodeMirror.Doc(before);
  doc.replaceRange('0.6', doc.posFromIndex(before.indexOf('0.8')), doc.posFromIndex(before.indexOf('0.8') + 3), '+input');
  doc.replaceRange('0.9', doc.posFromIndex(before.indexOf('0.4')), doc.posFromIndex(before.indexOf('0.4') + 3), '+widget');
  const edited = doc.getValue();
  const e = minimalEdit(edited, before);
  assert.ok(e.from >= edited.indexOf('0.6') && e.to <= edited.indexOf('0.9') + 3, 'nothing outside the edits is rewritten');
  doc.replaceRange(e.text, doc.posFromIndex(e.from), doc.posFromIndex(e.to), 'states');
  assert.equal(doc.getValue(), before);
  doc.undo();
  assert.equal(doc.getValue(), edited);
  assert.equal(minimalEdit('same', 'same'), null);
});

// ---------------------------------------------------------------------------------------------
// Mini alternations
// ---------------------------------------------------------------------------------------------

// Keep this state on a real document: `persisted` is what client.js's persistRow would write
// (wip/<session>.states.json: a row of two or more, or null, which takes the file away).
function kept(text, row) {
  const doc = new CodeMirror.Doc(text);
  const st = { row };
  const persisted = [];
  const keep = () => keepState(doc, () => st.row, (r) => {
    st.row = r;
    persisted.push(r && r.states.length > 1 ? { at: r.at, states: r.states.slice() } : null);
  });
  return { doc, st, persisted, keep };
}

test('keep this state drops the others; the badge goes and the stored row with it', () => {
  const { st, persisted, keep } = kept('b', { states: ['a', 'b', 'c', 'd', 'e'], at: 1 });
  assert.equal(rowLabel(st.row), '2/5');
  assert.equal(keep(), true);
  assert.equal(st.row, null);
  assert.equal(rowLabel(st.row), '', 'one state: no counter');
  assert.deepEqual(persisted, [null]);
  assert.equal(keep(), false, 'one state: nothing to drop');
});

test('an undo right after keep brings the row back, the buffer as the state being edited', () => {
  const { doc, st, persisted, keep } = kept('b', { states: ['a', 'b', 'c'], at: 1 });
  doc.replaceRange('2', { line: 0, ch: 1 }); // typed before the keep: 'b2'
  keep();
  doc.undo();
  assert.deepEqual(st.row, { states: ['a', 'b2', 'c'], at: 1 });
  assert.equal(doc.getValue(), 'b2', 'no text was undone');
  assert.deepEqual(persisted.at(-1), { at: 1, states: ['a', 'b2', 'c'] });
  doc.undo();
  assert.equal(doc.getValue(), 'b', 'the next undo is an ordinary one');
  assert.deepEqual(st.row, { states: ['a', 'b2', 'c'], at: 1 });
});

test('after typing, or a fork, an undo is the ordinary one: the dropped states stay dropped', () => {
  const typed = kept('b', { states: ['a', 'b'], at: 1 });
  typed.keep();
  typed.doc.replaceRange('!', { line: 0, ch: 1 });
  typed.doc.undo();
  assert.equal(typed.doc.getValue(), 'b');
  assert.equal(typed.st.row, null);
  const forked = kept('b', { states: ['a', 'b'], at: 1 });
  forked.keep();
  forked.st.row = forkRow(newRow('b'), 'b');
  forked.doc.undo();
  assert.deepEqual(forked.st.row, { states: ['b', 'b'], at: 1 }, 'the fork made since is not replaced');
});

test('items, slots and the alternation written', () => {
  assert.deepEqual(miniItems('bd [sd sd] <a b>, hh').map((i) => i.text), ['bd', '[sd sd]', '<a b>', ',', 'hh']);
  assert.deepEqual(alternationSlots(' <a a!2 [b c] d@2> '), ['a', 'a', 'a', '[b c]', 'd', 'd']);
  assert.equal(alternationSlots('a <b c>'), null);
  assert.equal(alternationSlots('<a, b>'), null);
  assert.deepEqual(alternate('0.5', '0.7', 3, 4), { text: '<0.5 0.5 0.7 0.5>', at: 9 });
  assert.equal(alternate('c e g', 'c f', 2, 2).text, '<[c e g] [c f]>');
  assert.equal(alternate('7', '', 1, 2).text, '<[] 7>');
  assert.deepEqual(setSlot(['a', 'b', 'a', 'b'], 2, 2, 'x'), ['a', 'x', 'a', 'x']);
});

// What a mini string plays, cycle by cycle - to check a rewrite means what it should.
const plays = (s, cycles) => Array.from({ length: cycles }, (_, c) => mini(s).stepsForCycle(c).map((x) => x.value).join(' '));

// ---------------------------------------------------------------------------------------------
// Cycles: the rewrite, on a real document
// ---------------------------------------------------------------------------------------------

function editor(text, n = 3, m = 4) {
  const doc = new CodeMirror.Doc(text);
  const deferred = [];
  const opts = { n, m, deps };
  installCycles(doc, () => opts, (_ed, d) => deferred.push(d));
  return { doc, deferred, opts };
}
const at = (doc, s, k = 0) => doc.posFromIndex(doc.getValue().indexOf(s) + k);
// A bare Doc hears its 'change' after a timeout (an editor hears it at the end of the operation),
// and that is when the hook puts the caret where the typing goes on - so a keystroke is awaited.
const tick = () => new Promise((r) => setTimeout(r, 0));
const type = async (doc, chars) => {
  for (const ch of chars) {
    await tick();
    doc.replaceRange(ch, doc.getCursor(), doc.getCursor(), '+input');
  }
  await tick();
};

test('a bare number becomes a mini alternation, and typing goes on in slot N', async () => {
  const { doc } = editor('kick: s("bd*4").gain(0.5)\n');
  // select the 5 and type 7, 5: two keystrokes
  doc.setSelection(at(doc, '0.5', 2), at(doc, '0.5', 3));
  doc.replaceSelection('7', 'end', '+input');
  assert.equal(doc.getValue(), 'kick: s("bd*4").gain("<0.5 0.5 0.7 0.5>")\n');
  await type(doc, '5');
  assert.equal(doc.getValue(), 'kick: s("bd*4").gain("<0.5 0.5 0.75 0.5>")\n');
  assert.deepEqual(plays('<0.5 0.5 0.75 0.5>', 4), ['0.5', '0.5', '0.75', '0.5']);
});

test('a number deleted whole leaves an empty slot N to type into', async () => {
  const { doc } = editor('a: s("bd").gain(0.5)\n', 1, 2);
  doc.replaceRange('', at(doc, '0.5'), at(doc, '0.5', 3), '+delete');
  assert.equal(doc.getValue(), 'a: s("bd").gain("<[] 0.5>")\n');
  await type(doc, '7');
  assert.equal(doc.getValue(), 'a: s("bd").gain("<[7] 0.5>")\n');
  assert.deepEqual(plays('<[] 0.5>', 2), ['', '0.5'], 'an empty slot is silence until something is typed');
});

test('one step of a mini string alternates on its own', async () => {
  const { doc } = editor('lead: note("c3 e3 g3")\n');
  doc.setSelection(at(doc, 'e3'), at(doc, 'e3', 1));
  doc.replaceSelection('f', 'end', '+input');
  assert.equal(doc.getValue(), 'lead: note("c3 <e3 e3 f3 e3> g3")\n');
  assert.deepEqual(plays('c3 <e3 e3 f3 e3> g3', 4), ['c3 e3 g3', 'c3 e3 g3', 'c3 f3 g3', 'c3 e3 g3']);
  // the caret is in slot 3, after the f: the next key edits that slot only
  await type(doc, '#');
  assert.equal(doc.getValue(), 'lead: note("c3 <e3 e3 f#3 e3> g3")\n');
});

test('a step added or taken away alternates the whole string', () => {
  const { doc } = editor('lead: note("c3 e3 g3")\n', 2, 2);
  doc.replaceRange(' b3', at(doc, 'g3', 2), at(doc, 'g3', 2), '+input');
  assert.equal(doc.getValue(), 'lead: note("<[c3 e3 g3] [c3 e3 g3 b3]>")\n');
});

test('a string with its own alternation alternates as cat(), keeping its cycles', () => {
  const { doc } = editor('lead: note("c <e g>")\n', 2, 2);
  doc.replaceRange(' b', at(doc, '>")', 1), at(doc, '>")', 1), '+input');
  assert.equal(doc.getValue(), 'lead: note(cat("c <e g>", "c <e g> b"))\n');
});

test('typing inside an alternation with M slots edits that slot as typed', () => {
  const { doc } = editor('lead: note("c3 <e3 e3 f3 e3> g3")\n');
  doc.replaceRange('#', at(doc, 'e3 e3', 1), at(doc, 'e3 e3', 1), '+input');
  assert.equal(doc.getValue(), 'lead: note("c3 <e#3 e3 f3 e3> g3")\n');
  // ...and one of 2 slots under M = 4 is not M per variation: it alternates again, exactly
  const two = editor('lead: note("<a b>")\n', 2, 4).doc;
  two.replaceRange('c', at(two, 'b'), at(two, 'b', 1), '+input');
  assert.equal(two.getValue(), 'lead: note(cat("<a b>", "<a c>", "<a b>", "<a b>"))\n');
});

test('a preset picked by name goes into slot N, first as an alternation, then slot by slot', () => {
  const { doc } = editor('bass: note("c2").synth("Serum 2").preset("dark")\n', 4, 4);
  // the picker writes the whole name
  doc.replaceRange('bright', at(doc, 'dark'), at(doc, 'dark', 4), 'devicePreset');
  assert.equal(doc.getValue(), 'bass: note("c2").synth("Serum 2").preset("<dark dark dark bright>")\n');
  // a second pick, with variation 2 being edited, replaces the whole literal again
  const lit = '"<dark dark dark bright>"';
  const run = editor(doc.getValue(), 2, 4);
  run.doc.replaceRange('"wide"', at(run.doc, lit), at(run.doc, lit, lit.length), 'devicePreset');
  assert.equal(run.doc.getValue(), 'bass: note("c2").synth("Serum 2").preset("<dark wide dark bright>")\n');
  // the plugin's own name is never a pattern
  const named = editor('bass: note("c2").synth("Serum 2")\n');
  named.doc.replaceRange('3', at(named.doc, 'm 2', 2), at(named.doc, 'm 2', 3), '+input');
  assert.equal(named.doc.getValue(), 'bass: note("c2").synth("Serum 3")\n');
});

test('a device window writing its .param() value back writes slot N', () => {
  const { doc } = editor('pad: note("c").synth("Wavetable").param("Cutoff", 0.4)\n', 2, 2);
  // the writer puts back " 0.55" over " 0.4", leading space and all
  doc.replaceRange(' 0.55', at(doc, ' 0.4'), at(doc, ' 0.4', 4), '+param');
  assert.equal(doc.getValue(), 'pad: note("c").synth("Wavetable").param("Cutoff", "<0.4 0.55>")\n');
  // ...and again, now over the alternation, as a number
  const lit = '"<0.4 0.55>"';
  doc.replaceRange(` 0.6`, doc.posFromIndex(doc.getValue().indexOf(lit) - 1), at(doc, lit, lit.length), '+param');
  assert.equal(doc.getValue(), 'pad: note("c").synth("Wavetable").param("Cutoff", "<0.4 0.6>")\n');
});

test('a knob default typed by hand alternates the knob as cat() of M copies', async () => {
  const { doc } = editor('a: s("bd").gain(knob(0.5))\n', 2, 2);
  doc.setSelection(at(doc, '0.5', 2), at(doc, '0.5', 3));
  doc.replaceSelection('8', 'end', '+input');
  assert.equal(doc.getValue(), 'a: s("bd").gain(cat(knob(0.5), knob(0.8)))\n');
  await type(doc, '5');
  assert.equal(doc.getValue(), 'a: s("bd").gain(cat(knob(0.5), knob(0.85)))\n', 'the caret is in copy N');
});

test('a widget dragged is rewritten when the hand lets go, not under it', () => {
  const { doc, deferred } = editor('h: s("hh").struct(steps("x . x ."))\n', 2, 2);
  const row = '"x . x ."';
  doc.replaceRange('x x x .', at(doc, row, 1), at(doc, row, row.length - 1), '+widget');
  assert.equal(doc.getValue(), 'h: s("hh").struct(steps("x x x ."))\n', 'the write goes through');
  assert.equal(deferred.length, 1);
  const d = deferred[0];
  assert.equal(d.oldCall, 'steps("x . x .")');
  const out = catGesture(doc.getValue(), d.start, d.end, d.oldCall, 2, 2);
  assert.equal(out.text, 'cat(steps("x . x ."), steps("x x x ."))');
  // a widget's size or binding is how it is drawn, not a value: never alternated
  const sized = editor('a: s("bd").gain(knob(0.5, { size: 40 }))\n');
  sized.doc.replaceRange('60', at(sized.doc, '40'), at(sized.doc, '40', 2), '+widget');
  assert.equal(sized.doc.getValue(), 'a: s("bd").gain(knob(0.5, { size: 60 }))\n');
  assert.equal(sized.deferred.length, 0);
  // a copy inside a cat() of M is already a variation: dragging it just edits it
  const inCat = editor('a: s("bd").gain(cat(knob(0.5), knob(0.8)))\n', 1, 2);
  inCat.doc.replaceRange('0.9', at(inCat.doc, '0.8'), at(inCat.doc, '0.8', 3), '+widget');
  assert.equal(inCat.doc.getValue(), 'a: s("bd").gain(cat(knob(0.5), knob(0.9)))\n');
  assert.equal(inCat.deferred.length, 0);
});

test('a euclid row\'s knob turned under cycles: the row and its knobs alternate as one call', () => {
  const call = 'steps("x . . x . . x .", { pulses: knob(3, 0, 8, 1) })';
  const { doc, deferred } = editor(`k: ${call}.s("bd")\n`, 2, 2);
  // The knob's write, then the row its euclid writes, as the editor makes them in one gesture.
  doc.replaceRange('5', at(doc, 'knob(3', 5), at(doc, 'knob(3', 6), '+widget');
  doc.replaceRange('x . x x . x x .', at(doc, '"x . .', 1), at(doc, '"x . .', 16), '+widget');
  assert.equal(doc.getValue(), 'k: steps("x . x x . x x .", { pulses: knob(5, 0, 8, 1) }).s("bd")\n', 'the writes go through');
  assert.equal(deferred.length, 2);
  // Both are the row's call; the editor keeps the first, which holds the call as it was.
  assert.deepEqual(deferred.map((d) => d.start), [3, 3]);
  assert.equal(deferred[0].oldCall, call);
  const d = deferred[0];
  const end = d.start + doc.getValue().slice(d.start).indexOf('.s(');
  const out = catGesture(doc.getValue(), d.start, end, d.oldCall, 2, 2);
  assert.equal(out.text, `cat(\n  ${call},\n  steps("x . x x . x x .", { pulses: knob(5, 0, 8, 1) }),\n)`);
  // A knob in the options of a row with no euclid alternates on its own, as it did.
  const plain = editor('k: steps("x . x .", { mutate: knob(0.1) })\n', 2, 2);
  plain.doc.replaceRange('0.2', at(plain.doc, '0.1'), at(plain.doc, '0.1', 3), '+widget');
  assert.equal(plain.deferred[0].oldCall, 'knob(0.1)');
});

test('a long cat() goes one slot per line, trailing commas, one level in from its line', () => {
  const row = 'steps("x . . . x . . x x . x . x . x .")';
  const { doc, deferred } = editor(`kick: ${row}.s("mbd")\n`, 2, 4);
  doc.replaceRange('x x x .', at(doc, '"x . . . x', 1), at(doc, '"x . . . x', 8), '+widget');
  const d = deferred[0];
  const out = catGesture(doc.getValue(), d.start, d.end, d.oldCall, 2, 4);
  doc.replaceRange(out.text, doc.posFromIndex(out.from), doc.posFromIndex(out.to), 'cycles');
  assert.equal(doc.getValue(), [
    'kick: cat(',
    '  steps("x . . . x . . x x . x . x . x ."),',
    '  steps("x x x . x . . x x . x . x . x ."),',
    '  steps("x . . . x . . x x . x . x . x ."),',
    '  steps("x . . . x . . x x . x . x . x ."),',
    ').s("mbd")',
    '',
  ].join('\n'));
  // the line's own indent is the base: a call inside an indented line goes one level past it
  const deep = '  .struct(steps("x . . . x . . x x . x . x . x ."))';
  const s = deep.indexOf('steps');
  const call = 'steps("x . . . x . . x x . x . x . x .")';
  const res = catGesture(`a: s("hh")\n${deep}\n`.replace(call, call.replace('x .', 'x x')), 11 + s, 11 + s + call.length, call, 1, 2);
  assert.equal(res.text, `cat(\n    ${call.replace('x .', 'x x')},\n    ${call},\n  )`);
});

test('a cat() that fits stays inline; one that would push its line past 80 columns does not', () => {
  assert.equal(catGesture('a: s("bd").gain(knob(0.6))', 16, 25, 'knob(0.5)', 2, 4).text, 'cat(knob(0.5), knob(0.6), knob(0.5), knob(0.5))');
  const pad = 'x'.repeat(40);
  const doc = `${pad}: s("bd").gain(knob(0.6))`;
  const at0 = doc.indexOf('knob');
  assert.equal(catGesture(doc, at0, at0 + 9, 'knob(0.5)', 2, 4).text, 'cat(\n  knob(0.5),\n  knob(0.6),\n  knob(0.5),\n  knob(0.5),\n)');
});

test('typing a value in a long row writes the multi-line cat() and goes on typing in slot N', async () => {
  const { doc } = editor('kick: steps("x . . . x . . x x . x . x . x .").s("mbd")\n', 3, 4);
  const row = '"x . . . x';
  doc.setSelection(at(doc, row, 3), at(doc, row, 4));
  doc.replaceSelection('x', 'end', '+input');
  const slot3 = 'steps("x x . . x . . x x . x . x . x .")';
  assert.ok(doc.getValue().includes(`,\n  ${slot3},\n  steps(`), doc.getValue());
  await type(doc, ' x');
  assert.ok(doc.getValue().includes('steps("x x x . . x . . x x . x . x . x .")'), 'the caret went on in slot 3');
  assert.equal(doc.getValue().split('\n').length, 7);
});

test('a slot of a multi-line cat() is edited in place, keeping the layout, typed or dragged', () => {
  const text = [
    'kick: cat(',
    '  steps("x . . . x . . x x . x . x . x ."),',
    '  steps("x x x . x . . . x . x . x . . ."),',
    ').s("mbd")',
    '',
  ].join('\n');
  const typed = editor(text, 2, 2);
  typed.doc.replaceRange('x', at(typed.doc, 'x x x . x . . .', 10), at(typed.doc, 'x x x . x . . .', 11), '+input');
  assert.equal(typed.doc.getValue(), text.replace('x x x . x . . .', 'x x x . x x . .'));
  const dragged = editor(text, 1, 2);
  dragged.doc.replaceRange('x', at(dragged.doc, '. . . x . . x x'), at(dragged.doc, '. . . x . . x x', 1), '+widget');
  assert.equal(dragged.doc.getValue(), text.replace('x . . . x . . x', 'x x . . x . . x'));
  assert.equal(dragged.deferred.length, 0, 'already a slot: nothing to rewrite');
});

test('what is not a value is left alone: sums, names, comments, mutation, undo, the mode off', () => {
  const sum = editor('a: s("bd").gain(0.5 * 2)\n');
  sum.doc.replaceRange('3', at(sum.doc, '2)'), at(sum.doc, '2)', 1), '+input');
  assert.equal(sum.doc.getValue(), 'a: s("bd").gain(0.5 * 3)\n');
  const comment = editor('a: s("bd") // gain 0.5\n');
  comment.doc.replaceRange('7', at(comment.doc, '5'), at(comment.doc, '5', 1), '+input');
  assert.equal(comment.doc.getValue(), 'a: s("bd") // gain 0.7\n');
  const mutate = editor('h: s("hh").struct(steps("x . x ."))\n');
  mutate.doc.replaceRange('x', at(mutate.doc, '. x'), at(mutate.doc, '. x', 1), 'mutate');
  assert.equal(mutate.doc.getValue(), 'h: s("hh").struct(steps("x x x ."))\n');
  const off = new CodeMirror.Doc('a: s("bd").gain(0.5)\n');
  installCycles(off, () => null);
  off.replaceRange('7', at(off, '5'), at(off, '5', 1), '+input');
  assert.equal(off.getValue(), 'a: s("bd").gain(0.7)\n', 'the mode off');
  const { doc } = editor('a: s("bd").gain(0.5)\n');
  doc.replaceRange('7', at(doc, '5'), at(doc, '5', 1), '+input');
  doc.undo();
  assert.equal(doc.getValue(), 'a: s("bd").gain(0.5)\n', 'undo takes the whole rewrite back');
  assert.equal(cyclesRewrite('a: s("bd").gain(0.5)', { from: 18, to: 19, text: '7' }, { n: 1, m: 1, deps }), null, 'one variation is no variation');
  assert.equal(cyclesRewrite('a: s("bd").gain(0.5)', { from: 18, to: 19, text: '5' }, { n: 1, m: 2, deps }), null, 'nothing changed');
});
