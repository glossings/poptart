// switcher() in the editor (public/widgets/inline-widgets.mjs): the pattern playing is lit and the
// rest dimmed, and a plain click inside a pattern that is not playing writes `{ on: n }` into the
// call and evaluates the buffer at once. Driven through a CodeMirror stand-in, with the evaluation
// itself pattern-core's, as the hosts run it.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as calls from '../pattern-core/src/widget-calls.mjs';
import * as core from '../pattern-core/src/index.mjs';
import { createInlineWidgets } from './public/widgets/inline-widgets.mjs';

/**
 * A CodeMirror stand-in over a string, with real `{ line, ch }` positions, bookmarks and marks that
 * move with the edits as CodeMirror's do, and its `mousedown` and `changes` events.
 */
function fakeCm(text) {
  const handlers = {};
  const tracked = new Set(); // { from, to, bookmark, className, cleared }
  const ed = {
    text,
    selected: false,
    gen: 0,
    getValue: () => ed.text,
    lineCount: () => ed.text.split('\n').length,
    getLine: (n) => ed.text.split('\n')[n],
    posFromIndex(i) {
      const before = ed.text.slice(0, Math.max(0, Math.min(ed.text.length, i))).split('\n');
      return { line: before.length - 1, ch: before[before.length - 1].length };
    },
    indexFromPos(p) {
      const lines = ed.text.split('\n');
      let i = 0;
      for (let l = 0; l < Math.min(p.line, lines.length); l++) i += lines[l].length + 1;
      return i + Math.min(p.ch, (lines[p.line] ?? '').length);
    },
    getRange: (a, b) => ed.text.slice(ed.indexFromPos(a), ed.indexFromPos(b)),
    operation: (fn) => fn(),
    changeGeneration: () => ++ed.gen,
    somethingSelected: () => ed.selected,
    coordsChar: ({ left }) => ed.posFromIndex(left), // a click's x is the index it lands on
    on: (ev, fn) => (handlers[ev] ??= []).push(fn),
    fire: (ev, ...args) => (handlers[ev] ?? []).forEach((fn) => fn(ed, ...args)),
    setBookmark(pos) {
      const m = { from: ed.indexFromPos(pos), bookmark: true, find: () => (m.cleared ? undefined : ed.posFromIndex(m.from)), clear: () => { m.cleared = true; tracked.delete(m); } };
      tracked.add(m);
      return m;
    },
    markText(a, b, opts) {
      const m = {
        from: ed.indexFromPos(a), to: ed.indexFromPos(b), className: opts.className,
        find: () => (m.cleared ? undefined : { from: ed.posFromIndex(m.from), to: ed.posFromIndex(m.to) }),
        clear: () => { m.cleared = true; tracked.delete(m); },
      };
      tracked.add(m);
      return m;
    },
    replaceRange(str, a, b = a) {
      const from = ed.indexFromPos(a);
      const to = ed.indexFromPos(b);
      ed.text = ed.text.slice(0, from) + str + ed.text.slice(to);
      const delta = str.length - (to - from);
      const move = (i, right) => (i > to || (i === to && right && to > from) ? i + delta : i > from ? from + (right ? str.length : 0) : i);
      for (const m of tracked) {
        m.from = move(m.from, false);
        if (m.to !== undefined) m.to = move(m.to, true);
      }
      ed.fire('changes');
    },
    // The marks drawn now, as [text, className].
    classes: () => [...tracked].filter((m) => m.className).sort((x, y) => x.from - y.from).map((m) => [ed.text.slice(m.from, m.to), m.className]),
  };
  return ed;
}

function fakeWin() {
  const listeners = {};
  return {
    addEventListener: (type, fn) => (listeners[type] ??= new Set()).add(fn),
    removeEventListener: (type, fn) => listeners[type]?.delete(fn),
    fire: (type) => [...(listeners[type] ?? [])].forEach((fn) => fn({})),
  };
}

// The editor with `code` in it, evaluated: what the hosts report goes through afterEval.
function editorWith(code) {
  const cm = fakeCm(code);
  const win = fakeWin();
  const evals = [];
  const requests = [];
  const iw = createInlineWidgets({
    cm, calls, deck: 'a', doc: null, win,
    api: (method, path, body) => { requests.push([method, path, body]); return Promise.resolve({ value: 1 }); },
    evaluate: () => { evals.push(cm.text); run(); },
  });
  const run = () => {
    const snap = iw.beforeEval(cm.text);
    core.beginWidgets('a');
    const out = core.injectLocations(cm.text, 0);
    const names = Object.keys(core);
    new Function(...names, `return ${out.replace(/^\s*[\w$]+:\s*/, '')}`)(...names.map((n) => core[n]));
    iw.afterEval(snap, core.takeWidgets());
  };
  run();
  // A plain click at the first character of `text` (its `nth` occurrence), let go where it went down.
  const click = (text, { nth = 0, selects = false, on = null, ...mods } = {}) => {
    let at = -1;
    for (let k = 0; k <= nth; k++) at = cm.text.indexOf(text, at + 1);
    assert.ok(at >= 0, `${text} is in the code`);
    cm.fire('mousedown', { button: 0, detail: 1, clientX: at + 1, clientY: 0, target: { closest: (sel) => (on && sel.includes(on) ? {} : null) }, ...mods });
    cm.selected = selects;
    win.fire('mouseup');
    cm.selected = false;
  };
  // A plain click that lands at document index `i`.
  const clickIndex = (i) => {
    cm.fire('mousedown', { button: 0, detail: 1, clientX: i, clientY: 0, target: { closest: () => null } });
    win.fire('mouseup');
  };
  return { cm, iw, evals, requests, click, clickIndex };
}

const MULTI = 'kick: switcher(\n  struct("1.e(3, 8)"),\n  steps(16),\n  steps(8),\n).s("mbd")';

test('the pattern playing is lit, the others dimmed', () => {
  const { cm } = editorWith(MULTI);
  assert.deepEqual(cm.classes(), [
    ['struct("1.e(3, 8)")', 'cm-switcher-on'],
    ['steps(16)', 'cm-switcher-off'],
    ['steps(8)', 'cm-switcher-off'],
  ]);
});

test('a click in a pattern that is not playing writes { on } on a line of its own, evaluates, and the light moves', () => {
  const { cm, evals, click } = editorWith(MULTI);
  click('16');
  const want = 'kick: switcher(\n  struct("1.e(3, 8)"),\n  steps(16),\n  steps(8),\n  { on: 2 },\n).s("mbd")';
  assert.equal(cm.text, want);
  assert.deepEqual(evals, [want], 'evaluated once, at once');
  assert.deepEqual(cm.classes(), [
    ['struct("1.e(3, 8)")', 'cm-switcher-off'],
    ['steps(16)', 'cm-switcher-on'],
    ['steps(8)', 'cm-switcher-off'],
  ]);
  // The number written is replaced, the rest left as it is.
  click('steps(8)');
  assert.match(cm.text, /\n  \{ on: 3 \},\n/);
  assert.equal(evals.length, 2);
  assert.deepEqual(cm.classes().map(([, c]) => c), ['cm-switcher-off', 'cm-switcher-off', 'cm-switcher-on']);
});

test('all on one line: the same, { on } after the last pattern', () => {
  const { cm, evals, click } = editorWith('kick: switcher(struct("1.e(3, 8)"), steps(16), steps(8)).s("mbd")');
  click('steps(16)');
  assert.equal(cm.text, 'kick: switcher(struct("1.e(3, 8)"), steps(16), steps(8), { on: 2 }).s("mbd")');
  assert.equal(evals.length, 1);
  assert.deepEqual(cm.classes().map(([t, c]) => [t, c]), [
    ['struct("1.e(3, 8)")', 'cm-switcher-off'],
    ['steps(16)', 'cm-switcher-on'],
    ['steps(8)', 'cm-switcher-off'],
  ]);
});

test('a pattern\'s place takes in its line: the indentation, the comma, past the end', () => {
  const { cm, evals, clickIndex } = editorWith(MULTI);
  clickIndex(cm.text.indexOf('steps(16),') + 'steps(16),'.length); // past the end of its line
  assert.match(cm.text, /\n  \{ on: 2 \},\n/);
  clickIndex(cm.text.indexOf('  steps(8)') + 1); // in its indentation
  assert.match(cm.text, /\n  \{ on: 3 \},\n/);
  clickIndex(cm.text.indexOf('switcher')); // the call's name is no pattern's
  assert.equal(evals.length, 2);
  // All on one line, where a pattern drawn as cells is all control: the comma after it.
  const one = editorWith('kick: switcher(struct("1.e(3, 8)"), steps(16), steps(8)).s("mbd")');
  one.clickIndex(one.cm.text.indexOf('steps(16)') + 'steps(16)'.length);
  assert.match(one.cm.text, /steps\(8\), \{ on: 2 \}\)/);
});

test('nothing is switched by a click in the pattern playing, a drag that selects, a modifier, or a control drawn in a pattern', () => {
  const { cm, evals, click } = editorWith(MULTI);
  click('struct');
  click('16', { selects: true });
  click('16', { metaKey: true });
  click('16', { on: '.CodeMirror-widget' }); // a steps() row folded into cells: the click is the row's
  click('kick'); // outside every pattern
  assert.equal(cm.text, MULTI);
  assert.deepEqual(evals, []);
});

test('a patterned { on } is written as the number of the pattern clicked', () => {
  const { cm, click, evals } = editorWith('x: switcher("bd*4", "bd*8", { on: "<1 2>" })');
  click('bd*4');
  assert.equal(cm.text, 'x: switcher("bd*4", "bd*8", { on: 1 })');
  assert.equal(evals.length, 1);
});

test('a controller: a pad picks its pattern, a knob steps through them, each written and evaluated', () => {
  const { cm, iw, evals } = editorWith(MULTI);
  const w = iw.switchers[0];
  assert.equal(w.hw.count(), 3);
  w.hw.flip(2);
  assert.match(cm.text, /\{ on: 3 \}/);
  iw.switchers[0].hw.move(0, 0.5);
  assert.match(cm.text, /\{ on: 2 \}/);
  iw.switchers[0].hw.move(0, 0.55); // still the middle one: nothing to write
  assert.equal(evals.length, 2);
  assert.equal(iw.switchers[0].hw.position(), 0.5);
});

test('the right-click menu finds the switcher anywhere in its call', () => {
  const { iw, cm } = editorWith(MULTI);
  assert.equal(iw.switcherAt(cm.text.indexOf('switcher'))?.kind, 'switcher');
  assert.equal(iw.switcherAt(cm.text.indexOf('steps(8)'))?.kind, 'switcher');
  assert.equal(iw.switcherAt(cm.text.indexOf('.s(')), null);
});
