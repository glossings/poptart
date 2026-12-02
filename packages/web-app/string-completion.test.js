'use strict';

// Completion inside a string opens on the opening quote: the editor auto-closes the quote, so the
// caret sits between `""` with nothing typed, and every string that completes lists everything it
// takes from there. The editor's real hint source (poptartHint and the lists it routes to) runs
// against a stand-in editor, and so does the cursorActivity trigger attachEditorWiring adds.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { OPTION_DOCS, optionContext, lookupDoc, lookupOptionDoc, METHODS, BUILDERS } = require('./public/api-docs.js');

const CLIENT = fs.readFileSync(path.join(__dirname, 'public', 'client.js'), 'utf8');

// A top-level function's source: from its declaration to the first closing brace at column 0
// (brace counting would trip over the braces in its regexes and comments).
function grab(src, name) {
  const at = src.search(new RegExp(`(?:^|\\n)(?:async )?function ${name}\\(`));
  assert.ok(at >= 0, `${name} not found - this test needs updating`);
  const end = src.indexOf('\n}\n', at + 1);
  assert.ok(end > at, `could not find the end of ${name}`);
  return src.slice(at, end + 2);
}

const Pos = (line, ch) => ({ line, ch });
const CodeMirror = { Pos };

// Built-in devices (isInstrument from their catalog kind) and scanned plugins side by side.
const PLUGINS = [
  { name: 'Drone', format: 'built in', isInstrument: true },
  { name: 'EQ', format: 'built in', isInstrument: false },
  { name: 'Reverb', format: 'built in', isInstrument: false },
  { name: 'Lead VST', format: 'VST3', isInstrument: true },
  { name: 'Verb VST', format: 'VST3', isInstrument: false },
];
const PARAMS = [{ name: 'Cutoff', index: 0 }, { name: 'Resonance', index: 1 }];
const PRESETS = [
  { id: 'growl', scope: 'Drone', note: '', own: true },
  { id: 'init', scope: 'Drone', note: 'prebake', own: false },
  { id: 'hall', scope: 'Reverb', note: 'prebake', own: false },
];
const PACKS = [{ name: 'bd', files: ['a.wav', 'b.wav'] }, { name: 'hh', files: ['c.wav'] }];

const hints = new Function(
  'CodeMirror', 'knownPlugins', 'chainSlots', 'notesMod', 'characterMod', 'presetDefs', 'packDefs',
  'OPTION_DOCS', 'optionContext', 'lookupDoc', 'lookupOptionDoc', 'METHODS', 'BUILDERS', 'midiDevices',
  'audioInputs', 'recordingList', 'samplePacks',
  `
  const blockAtCursor = () => null;
  const slotsIn = () => 0;
  const paramSlotAt = () => 0;
  const chainBefore = () => [{ slot: 0, plugin: 'Drone', name: null }];
  const presetTargetAt = (code, idx) => chainBefore(code, idx).at(-1) ?? null;
  const chainParamsBefore = () => ({ params: [], plugin: null });
  const fetchMidiDevices = async () => midiDevices;
  const fetchAudioInputs = async () => audioInputs;
  const fetchRecordings = async () => recordingList;
  const fetchSampleDir = async () => ({ dirs: ['kicks'], files: ['one.wav'] });
  const fetchSamplePacks = async () => samplePacks;
  const loadSamples = async () => {};
  const packEntriesOf = () => [];
  const prPrebakePacks = [];
  const showPoptartHint = () => {};
  ${['rankedMatches', 'hintResult', 'withParamAddrs', 'paramHints', 'pluginHints', 'midiDeviceHints',
    'audioInputHints', 'sampleFileHints', 'samplePackHints', 'packNameHints', 'recordingHints',
    'scaleNameHints', 'scaleKeysHints', 'optionHints', 'nameMatchTier', 'renderHintRow', 'wordHints',
    'dotHints', 'bareWordHints', 'presetNameHints', 'poptartHint'].map((n) => grab(CLIENT, n)).join('\n')}
  const SCALE_ROOTS = ['c', 'd'];
  const SCALE_EDOS = [12, 19];
  const SCALE_ROOT_RE = /^[a-gA-G][#sSbf]*-?\\d*$/;
  const SCALE_EDO_RE = /^\\d+-?(?:edo|tet|et)$/i;
  return poptartHint;
  `,
)(
  CodeMirror, PLUGINS, [{ track: null, slot: 0, plugin: 'Drone', params: PARAMS }],
  { modeNames: () => [{ name: 'minor', size: 7 }, { name: 'dorian', size: 7 }], tuningNames: () => [] },
  { CHARACTER_PRESET_NAMES: ['warm', 'bright'] },
  { allIds: (sc) => (sc == null ? PRESETS : PRESETS.filter((r) => r.scope === sc)) },
  { allIds: () => [{ id: 'kit', own: false }] },
  OPTION_DOCS, optionContext, lookupDoc, lookupOptionDoc, METHODS, BUILDERS,
  ['Keys', 'Pads'], [{ name: 'Mic', inChannels: 1 }], [{ name: 'take1', month: '2026-11' }], PACKS,
);

/** A stand-in editor over `text` with the caret at `|`. */
function fakeEditor(text) {
  const at = text.indexOf('|');
  const code = text.slice(0, at) + text.slice(at + 1);
  const lines = code.split('\n');
  const before = code.slice(0, at).split('\n');
  const cur = Pos(before.length - 1, before[before.length - 1].length);
  const index = (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.ch;
  return {
    code,
    cur,
    getCursor: () => cur,
    getValue: () => code,
    getLine: (n) => lines[n],
    getRange: (a, b) => code.slice(index(a), index(b)),
    indexFromPos: index,
  };
}

/** What picking `completion` leaves in the buffer, as show-hint applies it. */
function pick(ed, result, completion) {
  const text = typeof completion === 'string' ? completion : completion.text;
  const lineStart = ed.code.split('\n').slice(0, result.from.line).reduce((n, l) => n + l.length + 1, 0);
  return ed.code.slice(0, lineStart + result.from.ch) + text + ed.code.slice(lineStart + result.to.ch);
}

async function complete(text) {
  const ed = fakeEditor(text);
  const result = await poptartHintOf(ed);
  return { ed, result, texts: result.list.map((c) => (typeof c === 'string' ? c : c.text)) };
}

const poptartHintOf = (ed) => Promise.resolve(hints(ed));

test('every string that completes lists all its options right after the opening quote', async () => {
  const cases = [
    ['x: note("c3").synth("|")', ['Drone', 'Lead VST']],
    ['x: synth("|")', ['Drone', 'Lead VST']],
    ['x: s("bd").fx("|")', ['EQ', 'Reverb', 'Verb VST']],
    ["x: s('bd').fx('|')", ['EQ', 'Reverb', 'Verb VST']],
    ['x: synth("Drone").preset("|")', ['growl', 'init']],
    ['x: synth("Drone").param("|")', ['Drone', 'Cutoff', 'Resonance']],
    ['x: synth("Drone").param("Drone", "|")', ['Cutoff', 'Resonance']],
    ['setscale("|")', ['c ', 'd ', 'minor', 'dorian', '12edo', '19edo']],
    ['x: n("0").scale("|")', ['c ', 'd ', 'minor', 'dorian', '12edo', '19edo']],
    ['x: n("0").scale("c minor", "|")', ['steps', 'nearest']],
    ['x: n("0").sc("|")', ['steps', 'nearest']],
    ['x: character("|")', ['warm', 'bright']],
    ['x: midikeys("|")', ['Keys', 'Pads']],
    ['x: n(midicc("|", 1))', ['Keys', 'Pads']],
    ['x: input("|")', ['Mic']],
    ['x: se("|")', ["'kicks/", "'one.wav'"]],
    ['x: sr("|")', ['take1']],
    ['x: sp("|")', ['kit']],
    ['x: s("|")', ['bd', 'hh']],
    ['x: n("0").s("|")', ['bd', 'hh']],
  ];
  for (const [text, want] of cases) {
    const { result, texts, ed } = await complete(text);
    assert.deepEqual(texts, want, text);
    assert.deepEqual(result.from, ed.cur, `${text}: nothing typed, nothing replaced`);
    assert.deepEqual(result.to, ed.cur, text);
  }
});

test('picking from the empty string fills it between the auto-closed quotes, no quote doubled', async () => {
  for (const [text, want] of [
    ['x: note("c3").synth("|")', 'x: note("c3").synth("Drone")'],
    ["x: s('bd').fx('|')", "x: s('bd').fx('EQ')"],
    ['x: synth("Drone").preset("|")', 'x: synth("Drone").preset("growl")'],
    ['x: synth("Drone").param("|", 0.5)', 'x: synth("Drone").param("Drone", 0.5)'],
    ['x: s("|")', 'x: s("bd")'],
  ]) {
    const { ed, result } = await complete(text);
    assert.equal(pick(ed, result, result.list[0]), want);
  }
});

test('synth(" lists instruments only and fx(" effects only, as they are typed too', async () => {
  assert.deepEqual((await complete('x: synth("|")')).texts, ['Drone', 'Lead VST']);
  assert.deepEqual((await complete('x: s("bd").fx("|")')).texts, ['EQ', 'Reverb', 'Verb VST']);
  assert.deepEqual((await complete('x: synth("e|")')).texts, ['Drone', 'Lead VST'], 'no effect named by the letters');
  assert.deepEqual((await complete('x: s("bd").fx("r|")')).texts, ['Reverb', 'Verb VST'], 'no instrument named by the letters');
  assert.deepEqual((await complete('x: s("bd").fx("dro|")')).texts, [], 'an instrument is never offered as an effect');
});

test('inside mini notation only the word at the caret is replaced', async () => {
  const { ed, result, texts } = await complete('x: s("bd |")');
  assert.deepEqual(texts, ['bd', 'hh']);
  assert.equal(pick(ed, result, result.list[1]), 'x: s("bd hh")');
  const presets = await complete('x: synth("Drone").preset("<growl |>")');
  assert.deepEqual(presets.texts, ['growl', 'init']);
  assert.equal(pick(presets.ed, presets.result, presets.result.list[1]), 'x: synth("Drone").preset("<growl init>")');
  const typed = await complete('x: synth("Drone").preset("<growl gr|>")');
  assert.deepEqual(typed.texts, ['growl']);
  assert.equal(pick(typed.ed, typed.result, typed.result.list[0]), 'x: synth("Drone").preset("<growl growl>")');
});

test('a plain string offers nothing, so no popup opens there', async () => {
  for (const text of ['x: note("|")', 'x: n("0").label("|")', 'x: s("bd").fx("EQ")|', 'log("|")']) {
    const { texts } = await complete(text);
    assert.deepEqual(texts, [], text);
  }
});

// --- the trigger ---

function wiring() {
  const handlers = {};
  let shown = 0;
  const attach = new Function(
    'showPoptartHint', 'hideHintDoc', 'hideHoverDoc', 'clearHandleMark', 'updateHoverDoc', 'updateHandleMark',
    `let lastFocusedCM = null; ${grab(CLIENT, 'attachEditorWiring')} return attachEditorWiring;`,
  )(() => { shown++; }, () => {}, () => {}, () => {}, () => {}, () => {});
  let line = '';
  let cur = Pos(0, 0);
  const ed = {
    state: { completionActive: null },
    focused: true,
    selected: false,
    on: (type, fn) => { handlers[type] = fn; },
    hasFocus: () => ed.focused,
    somethingSelected: () => ed.selected,
    listSelections: () => [{ anchor: cur, head: cur }],
    getCursor: () => cur,
    getLine: () => line,
    getWrapperElement: () => ({ addEventListener: () => {} }),
  };
  attach(ed);
  return {
    ed,
    /** Puts the caret at `|` in a one-line buffer, fires cursorActivity, and says whether the list was asked for. */
    caret(text) {
      const at = text.indexOf('|');
      line = text.slice(0, at) + text.slice(at + 1);
      cur = Pos(0, at);
      const before = shown;
      handlers.cursorActivity(ed);
      return shown > before;
    },
  };
}

test('the caret just inside an empty string asks for the list - typed, moved there, or backspaced to', () => {
  const w = wiring();
  assert.equal(w.caret('x: note("c3").synth("|")'), true, 'the auto-closed quote pair');
  assert.equal(w.caret("x: s('bd').fx('|')"), true, 'single quotes');
  assert.equal(w.caret('x: note("c3").synth("Dr|")'), false, 'something typed: the session already open goes on');
  assert.equal(w.caret('x: note("c3").synth("|Drone")'), false, 'not an empty string');
  assert.equal(w.caret('x: note("c3").synth("Drone")|'), false);
  assert.equal(w.caret('x: note("c3").synth(|)'), false);
});

test('a session already listing for that spot is left to run; any other is replaced', () => {
  const w = wiring();
  w.ed.state.completionActive = { widget: {}, data: { from: Pos(0, 21) } };
  assert.equal(w.caret('x: note("c3").synth("|")'), false, 'backspaced to empty: show-hint refreshes its own list');
  w.ed.state.completionActive = { widget: {}, data: { from: Pos(0, 14) } };
  assert.equal(w.caret('x: note("c3").synth("|")'), true, 'a list from elsewhere on the line');
  w.ed.state.completionActive = { widget: null, data: { from: Pos(0, 21) } };
  assert.equal(w.caret('x: note("c3").synth("|")'), true, 'a session with nothing on screen');
});

test('no popup for an unfocused editor or a selection', () => {
  const w = wiring();
  w.ed.focused = false;
  assert.equal(w.caret('x: synth("|")'), false);
  w.ed.focused = true;
  w.ed.selected = true;
  assert.equal(w.caret('x: synth("|")'), false);
});
