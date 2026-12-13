// seq()'s head sliders in the editor (public/widgets/inline-widgets.mjs): a drag of pulses, rotate,
// root or span draws and plays each value it passes through while the hand is on it - not only at
// the let-go - and each move reaches the host's capture, so a recorded drag is the whole of it.
// Driven through a CodeMirror stand-in and a small DOM stand-in, with the host's seqMove route and
// the evaluation pattern-core's own, as the hosts run them.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as calls from '../pattern-core/src/widget-calls.mjs';
import * as core from '../pattern-core/src/index.mjs';
import { createInlineWidgets } from './public/widgets/inline-widgets.mjs';

// An element: enough of one for the seq() builder - classes, style, children, events, a box.
class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.parentNode = null;
    this.className = '';
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.listeners = {};
    this.hidden = false;
    this.title = '';
    this.text = '';
    this.offsetLeft = 0;
    this.offsetWidth = 0;
    this.offsetHeight = 0;
    const self = this;
    this.classList = {
      list: () => self.className.split(/\s+/).filter(Boolean),
      add: (...c) => { self.className = [...new Set([...self.classList.list(), ...c])].join(' '); },
      remove: (...c) => { self.className = self.classList.list().filter((x) => !c.includes(x)).join(' '); },
      contains: (c) => self.classList.list().includes(c),
      toggle: (c, on = !self.classList.contains(c)) => (on ? self.classList.add(c) : self.classList.remove(c), on),
    };
  }
  get firstChild() { return this.children[0] ?? null; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this.children = []; this.text = String(v); }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') { this.text += n; continue; }
      if (n.parentNode) n.parentNode.children = n.parentNode.children.filter((c) => c !== n);
      n.parentNode = this;
      this.children.push(n);
    }
  }
  prepend(...nodes) {
    const rest = this.children;
    this.children = [];
    this.append(...nodes);
    this.children.push(...rest);
  }
  replaceChildren(...nodes) { this.children = []; this.text = ''; this.append(...nodes); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  closest(sel) {
    for (let x = this; x; x = x.parentNode) if (sel === '[data-c]' && x.dataset.c !== undefined) return x;
    return null;
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  fire(type, e = {}) {
    const ev = { button: 0, target: this, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...e };
    for (const fn of [...(this.listeners[type] ?? [])]) fn(ev);
  }
  // Every element under this one, this one first.
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}

function fakeDoc() {
  const doc = new El('#document');
  doc.createElement = (tag) => new El(tag);
  doc.createTextNode = (t) => String(t);
  doc.body = new El('body');
  doc.documentElement = new El('html');
  doc.elementFromPoint = () => null;
  doc.getSelection = () => null;
  doc.querySelector = () => null;
  return doc;
}

// A CodeMirror stand-in over a string: positions, bookmarks and marks that move with edits.
function fakeCm(text) {
  const handlers = {};
  const tracked = new Set();
  const ed = {
    text,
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
    changeGeneration: () => 0,
    somethingSelected: () => false,
    focus() {},
    on: (ev, fn) => (handlers[ev] ??= []).push(fn),
    fire: (ev, ...args) => (handlers[ev] ?? []).forEach((fn) => fn(ed, ...args)),
    setBookmark(pos) {
      const m = { from: ed.indexFromPos(pos), find: () => (m.cleared ? undefined : ed.posFromIndex(m.from)), clear: () => { m.cleared = true; tracked.delete(m); } };
      tracked.add(m);
      return m;
    },
    markText(a, b) {
      const m = {
        from: ed.indexFromPos(a), to: ed.indexFromPos(b),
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
      for (const m of tracked) {
        const inc = m.inclusiveRight;
        if (m.from > to || (m.from === to && to > from)) m.from += delta;
        if (m.to !== undefined && (m.to > to || (m.to === to && (inc || to > from)))) m.to += delta;
      }
      ed.fire('changes');
    },
  };
  return ed;
}

/**
 * An editor holding `code`, its seq() folded as the client folds it and evaluated. The host is
 * pattern-core itself: a row's set goes into its store, a head slider's move into seqMove's route
 * (played now and kept for the capture), as both hosts' routes do.
 */
function editorWith(code) {
  const cm = fakeCm(code);
  const doc = fakeDoc();
  const moves = [];
  const evals = [];
  const iw = createInlineWidgets({
    cm, calls, deck: 'a', doc, win: null,
    api: (method, path, body) => {
      if (path === '/api/seqMove') {
        moves.push(body.value);
        core.setSeqHand(body.deck, body.at, body.option, body.value);
        core.feedParamMove(core.seqMove(body));
      } else if (path === '/api/widgets/set') core.setWidgetValue(body.deck, body.at, body.value, body.lit);
      return Promise.resolve({});
    },
    evaluate: () => { evals.push(cm.text); run(); },
  });
  let sig = null;
  const run = () => {
    const snap = iw.beforeEval(cm.text);
    core.beginWidgets('a');
    const out = core.injectLocations(cm.text, 0);
    const names = Object.keys(core);
    sig = new Function(...names, `return ${out}`)(...names.map((n) => core[n]));
    iw.afterEval(snap, core.takeWidgets());
  };
  const c = calls.findWidgetCalls(code).find((x) => x.kind === 'seq');
  const span = calls.foldRange('seq', c, calls.callArgs(code, c.open));
  const fold = iw.makeFold('seq');
  fold.attach(cm.markText(cm.posFromIndex(span.from), cm.posFromIndex(span.to)));
  run();
  fold.render();
  const head = fold.el.children[0];
  const sliders = head.children.filter((n) => n.classList.contains('iw-acid-box'));
  const keyHead = fold.el.children[1];
  const keySliders = keyHead.children.filter((n) => n.classList.contains('iw-acid-box'));
  const slider = { pulses: sliders[0], rotate: sliders[1], root: keySliders[0], span: keySliders[1] };
  const notesRow = fold.el.all().find((n) => n.className === 'iw-acid-notes');
  return {
    cm, doc, fold, moves, evals, slider,
    sig: () => sig,
    // The steps drawn as hits, by index.
    drawn: () => notesRow.children.map((c, i) => (c.classList.contains('on') ? i : null)).filter((i) => i !== null),
    // A drag of a head slider through `values`, its box 100px wide over [min, max]: `each(v)` is
    // called with the widget redrawn after each move, the hand still down.
    drag(box, values, { min = 0, max, before = () => {} }, each) {
      const xOf = (v) => ((v - min) / (max - min)) * 100;
      box.fire('pointerdown', { clientX: xOf(values[0]) + 10 });
      for (const v of values) {
        before(v);
        fold.dirty = false;
        doc.fire('pointermove', { clientX: xOf(v) });
        assert.ok(fold.dirty, `a move to ${v} asks for a redraw`);
        fold.render();
        each(v);
      }
      doc.fire('pointerup', {});
    },
  };
}

const ROW = '. . . . . . . .';
// The steps that sound in cycle `c`, by where they begin on the grid of the row's eight.
const onsets = (sig, c = 0) => sig.stepsForCycle(c).filter((s) => s.value != null && !s.cont).map((s) => Math.round(s.start * 8));

test('dragging pulses draws and plays each value it passes through, and the let-go writes the last', () => {
  const e = editorWith(`seq("${ROW}", { mono: false })`);
  assert.deepEqual(e.drawn(), []);
  e.drag(e.slider.pulses, [1, 2, 3, 4, 5], { max: 8 }, (p) => {
    assert.equal(e.drawn().length, p, `pulses ${p} is drawn while the hand is down`);
    assert.deepEqual(onsets(e.sig()), e.drawn(), `pulses ${p} plays what is drawn, before any evaluation`);
    assert.equal(e.cm.text, `seq("${ROW}", { mono: false })`, 'the code waits for the let-go');
  });
  assert.deepEqual(e.moves, [1, 2, 3, 4, 5], 'every value reached the host');
  assert.equal(e.cm.text, `seq("${ROW}", { mono: false, pulses: 5 })`);
  assert.equal(e.evals.length, 1, 'evaluated once, at the let-go');
  assert.equal(onsets(e.sig()).length, 5);
  e.fold.render();
  assert.equal(e.drawn().length, 5);
});

test('dragging rotate turns what is drawn and what plays at each step of the drag', () => {
  const e = editorWith(`seq("${ROW}", { pulses: 3, mono: false })`);
  const base = e.drawn();
  assert.deepEqual(base, [0, 3, 6]);
  e.drag(e.slider.rotate, [1, 2, 3], { max: 7 }, (r) => {
    const want = base.map((s) => (s + r) % 8).sort((x, y) => x - y);
    assert.deepEqual(e.drawn(), want, `rotate ${r} is drawn`);
    assert.deepEqual(onsets(e.sig()), want, `rotate ${r} plays`);
  });
  assert.equal(e.cm.text, `seq("${ROW}", { pulses: 3, mono: false, rotate: 3 })`);
});

test('dragging root plays each note it passes through', () => {
  const e = editorWith(`seq("${ROW}", { pulses: 2, mono: false })`);
  const max = 127;
  e.drag(e.slider.root, [48, 50, 53], { max }, (root) => {
    const notes = e.sig().stepsForCycle(0).filter((s) => s.value != null).map((s) => s.value);
    assert.ok(notes.length === 2 && notes.every((n) => n === core.seqReach('c minor', { root }).root), `root ${root} plays`);
  });
});

test('a recorded pulses drag holds every value in between, not only the last', () => {
  let sec = 0;
  core.clearCaptureHistory();
  core.setMotionClock({ now: () => sec, cycleAt: (deck, s) => (deck === 'a' ? s / 2 : null) });
  try {
    const e = editorWith(`seq("${ROW}", { mono: false })`);
    const dragged = [2, 3, 4, 5, 6, 7, 8];
    let i = 0;
    const heard = [];
    const before = () => { sec = 10 + 2 * i++; }; // a cycle each
    e.drag(e.slider.pulses, dragged, { max: 8, before }, () => heard.push(onsets(e.sig(), sec / 2).length));
    assert.deepEqual(heard, dragged, 'heard as it went');
    sec = 40;
    const takes = core.captureMotion();
    const t = takes.find((x) => x.seq?.option === 'pulses');
    assert.ok(t, 'the drag was captured');
    const levels = [...new Set(t.shapes[0].split(' ').map((p) => Math.round(Number(p.split(',')[1]) * t.max)))].sort((a, b) => a - b);
    assert.deepEqual(levels, [2, 3, 4, 5, 6, 7, 8], 'the take holds every value in between, not only the last');
  } finally {
    core.setMotionClock(null);
    core.clearCaptureHistory();
  }
});

// The loop ruler's playhead of an acid() row - kit()'s is the same loopRuler (see its play): while the track's own
// reading of the row is not there yet (no grid from the host), the steps are counted from the clock.
for (const [kind, code] of [['acid', 'acid("0 . 0 .")']]) {
  test(`${kind}(): the ruler playhead counts steps from the clock while the grid has no reading, and follows it when it has`, () => {
    const cm = fakeCm(code);
    let spans = null;
    const iw = createInlineWidgets({
      cm, calls, deck: 'a', doc: fakeDoc(), win: null,
      api: () => Promise.resolve({}),
      evaluate: () => {},
      probedSpans: () => spans,
    });
    const snap = iw.beforeEval(cm.text);
    core.beginWidgets('a');
    const names = Object.keys(core);
    new Function(...names, `return ${core.injectLocations(cm.text, 0)}`)(...names.map((n) => core[n]));
    iw.afterEval(snap, core.takeWidgets());
    const c = calls.findWidgetCalls(code).find((x) => x.kind === kind);
    const span = calls.foldRange(kind, c, calls.callArgs(code, c.open));
    const fold = iw.makeFold(kind);
    fold.attach(cm.markText(cm.posFromIndex(span.from), cm.posFromIndex(span.to)));
    fold.render();
    const heads = () => fold.el.all().filter((n) => n.classList.contains('iw-acid-playhead'));
    assert.doesNotThrow(() => fold.tick(0.3, true), 'a tick with no reading counts from the clock');
    assert.doesNotThrow(() => fold.tick(0.3, false));
    assert.ok(heads().every((h) => h.hidden), 'nothing plays: no playhead');
    spans = [];
    assert.doesNotThrow(() => fold.tick(0.3, true), 'a reading of no cell at all hides the playhead');
  });
}
