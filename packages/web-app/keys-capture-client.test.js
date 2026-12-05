'use strict';

// The header's capture of midikeys() notes, as client.js runs it (captureAll and what it calls): the
// functions are lifted out of the shipped client.js and run against a fake editor and the real
// pattern-core modules - both decks, a roll that is there and one that is not, what wins when a control
// moved too, one edit per deck, and a second press writing nothing twice.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'client.js'), 'utf8');
const CORE = path.join(__dirname, '..', 'pattern-core', 'src');

function lift(name) {
  const at = SRC.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
  assert.ok(at >= 0, `${name} is not in client.js - this test needs updating`);
  const end = SRC.indexOf('\n}\n', at);
  return SRC.slice(at, end + 3);
}

const NAMES = ['captureAll', 'takeTrackId', 'gatherKeysCaptures', 'writeKeysNotes', 'parsePianorollCall', 'prCallOpts', 'serializePianorollBody',
  'serializePianorollCall', 'splitFirstArg', 'shiftAfterCall'];

// A CodeMirror's worth of editor: text, index-for-position, replaceRange, operation.
function fakeEditor(text) {
  const ed = {
    text, ops: 0,
    getValue: () => ed.text,
    posFromIndex: (i) => i,
    replaceRange: (t, from, to = from) => { ed.text = ed.text.slice(0, from) + t + ed.text.slice(to); },
    operation: (fn) => { ed.ops++; return fn(); },
  };
  return ed;
}

async function rig({ a, b = '', live = {}, takes = [], marks = true }) {
  const [labels, keysCapture, record, pianoroll] = await Promise.all([
    import(path.join(CORE, 'labels.mjs')), import(path.join(CORE, 'keys-capture.mjs')),
    import(path.join(CORE, 'record.mjs')), import(path.join(CORE, 'pianoroll.mjs')),
  ]);
  const eds = { a: fakeEditor(a), b: b ? fakeEditor(b) : null };
  const log = [];
  const calls = [];
  const evals = [];
  const sandbox = {
    console, Infinity, Math, Number, String, Map, Set, Promise, JSON, Object, Array,
    labelsMod: labels, keysCaptureMod: keysCapture, recordMod: record, pianorollMod: pianoroll,
    groupsMod: null, shapeMod: null,
    rollDefs: { defCall: '_roll' },
    prState: null,
    recQuantize: () => 16,
    logLine: (text, level) => log.push([text, level]),
    api: async (method, url, body) => {
      calls.push(url);
      if (url === '/api/captureMotion') return { takes };
      if (url === '/api/liveNotes') return { events: live[body.trackId] ?? [], now: 20, transport: { cps: 0.5 } };
      return {};
    },
    deckEditor: (deck) => eds[deck] ?? null,
    inlineWidgetsFor: () => ({ controlCallAt: () => null }),
    blockTrackId: (ed, block) => (block?.label == null ? null : ed === eds.b ? `b:${block.label}` : block.label),
    trackKeyAt: () => null,
    // an inline roll in the block is its own target, as rollTargetForTrack finds it
    rollTargetForTrack: (label, ed) => {
      const tr = keysCapture.midikeysTracks(ed.getValue()).find((t) => t.label === label);
      const roll = tr ? keysCapture.rollCallsIn(ed.getValue(), tr.block).find((c) => c.inner.trim()) : null;
      return roll ? { start: roll.start, open: roll.open, close: roll.close, idLiteral: null } : null;
    },
    prLiveNotes: (notes) => notes.filter((nt) => !nt.hidden),
    refoldAll: () => {},
    showWrittenTake: () => {},
    evalEditor: (ed) => evals.push(ed),
    takeAxes: () => [''], freeTakeName: () => 'take', writeTakeShapes: () => {},
    kitTakeTarget: () => false,
    writeParamTake: (ed, t) => { sandbox.wrote.push(t.trackId); return `${t.name}-take`; },
    wrote: [],
    keysCaptureMark: marks ? new Map() : new Map(),
  };
  vm.createContext(sandbox);
  const optsText = SRC.match(/^const prOptsText = [\s\S]*?;\n/m);
  assert.ok(optsText, 'prOptsText is not in client.js - this test needs updating');
  vm.runInContext(`${optsText[0]}\n${NAMES.map(lift).join('\n')}\nthis.captureAll = captureAll;`, sandbox);
  return { sandbox, eds, log, calls, evals, press: () => sandbox.captureAll() };
}

const ev = (note, start, end = start + 0.25, vel = 0.8) => ({ note, vel, start, end });
const phrase = (...notes) => notes.map((n, i) => ev(n, 8 + i * 0.25));

const DECK_A = `pad: midikeys("Launchpad Pro MK3 LPProMK3 MIDI")().synth("Drone").co(8)
drone: midikeys("Launchpad Pro MK3 LPProMK3 MIDI")()
  .synth("Drone")
  .scale("F minor")
steps1: steps("x . x .")
`;
const DECK_B = 'bass: midikeys("KeyStep")(2).synth("Wavetable")\n';

test('with no roll open, notes played on a midikeys track go into a roll written after its call', async () => {
  const r = await rig({ a: DECK_A, live: { drone: phrase(65, 68, 70, 65) } });
  await r.press();
  const code = r.eds.a.text;
  assert.match(code, /^pad: midikeys\("[^"]+"\)\(\)\.synth\("Drone"\)\.co\(8\)$/m, 'a track with no notes is left alone');
  // after the scale: a key is logged as the scale left it, so the scale must not meet the roll's notes again
  assert.match(code, /^drone: midikeys\("[^"]+"\)\(\)\n  \.synth\("Drone"\)\n  \.scale\("F minor"\)\.pianoroll\("[^"]+", \{ grid: 16, len: 16 \}\)\nsteps1:/m, 'the rest of the chain and the other tracks are as they were');
  assert.deepEqual(r.log.filter(([, level]) => level === 'ok').map(([t]) => t), ['captured 4 notes into drone']);
  assert.equal(r.evals.length, 1);
});

test('both decks are captured, each in its own code, one edit each', async () => {
  const r = await rig({ a: DECK_A, b: DECK_B, live: { drone: phrase(65, 68), 'b:bass': phrase(40, 43, 45) } });
  await r.press();
  assert.match(r.eds.a.text, /\.scale\("F minor"\)\.pianoroll\(/);
  assert.match(r.eds.b.text, /^bass: midikeys\("KeyStep"\)\(2\)\.pianoroll\("[^"]+", \{ grid: 16, len: 16 \}\)\.synth\("Wavetable"\)$/m);
  assert.deepEqual([r.eds.a.ops, r.eds.b.ops], [1, 1], 'each deck\'s edits are one operation, so one undo step');
  assert.equal(r.evals.length, 2);
  assert.deepEqual(r.log.filter(([, l]) => l === 'ok').map(([t]) => t), ['captured 2 notes into drone, 3 notes into bass']);
});

test('a track with a roll takes the notes into it, panel open or not; its other options stay', async () => {
  const code = 'lead: midikeys("KeyStep")().pianoroll("60,0,4", { grid: 16, len: 16, swing: 0.1 }).synth("Drone")\n';
  const r = await rig({ a: code, live: { lead: phrase(64, 67) } });
  await r.press();
  const out = r.eds.a.text;
  assert.equal((out.match(/pianoroll\(/g) ?? []).length, 1, 'no second roll');
  const inner = /pianoroll\("([^"]*)", \{([^}]*)\}\)/.exec(out);
  assert.ok(inner, out);
  assert.match(inner[2], /swing: 0\.1/);
  assert.ok(inner[1].includes('64') && inner[1].includes('67') && inner[1].includes('60,0,4'), `the notes joined the roll: ${inner[1]}`);
});

test('an empty .pianoroll() is filled in place', async () => {
  const r = await rig({ a: 'lead: midikeys("KeyStep")().pianoroll().synth("Drone")\n', live: { lead: phrase(64) } });
  await r.press();
  assert.match(r.eds.a.text, /^lead: midikeys\("KeyStep"\)\(\)\.pianoroll\("[^"]+", \{ grid: 16, len: 16 \}\)\.synth\("Drone"\)$/m);
  assert.equal((r.eds.a.text.match(/pianoroll\(/g) ?? []).length, 1);
});

test('a second press writes nothing twice', async () => {
  const r = await rig({ a: DECK_A, live: { drone: phrase(65, 68) } });
  await r.press();
  const once = r.eds.a.text;
  r.log.length = 0;
  await r.press();
  assert.equal(r.eds.a.text, once);
  assert.deepEqual(r.log, [['capture: nothing has moved or been played lately', true]]);
});

test('a control moved in another track is captured too; in the same track the later of the two wins', async () => {
  const knob = (trackId, ago) => ({ deck: 'a', source: 'param', trackId, name: 'Cutoff', cycles: 2, shapes: [''], ago, slot: 0 });
  // a knob in pad, notes in drone: both
  let r = await rig({ a: DECK_A, live: { drone: phrase(65, 68) }, takes: [knob('pad', 100)] });
  await r.press();
  assert.deepEqual(r.sandbox.wrote, ['pad'], 'the knob\'s take was written');
  assert.match(r.eds.a.text, /\.scale\("F minor"\)\.pianoroll\(/, 'and the notes');
  // a knob in drone moved before the notes (the notes played 6 s of cycles ago at cps 0.5: 12 s... newer: ago 2 s)
  r = await rig({ a: DECK_A, live: { drone: [ev(65, 18.5, 19)] }, takes: [knob('drone', 100)] });
  await r.press();
  assert.deepEqual(r.sandbox.wrote, [], 'the older knob in the same track gives way');
  assert.match(r.eds.a.text, /\.scale\("F minor"\)\.pianoroll\(/);
  // a knob in drone moved after the notes: it stays, the notes are not written
  r = await rig({ a: DECK_A, live: { drone: [ev(65, 8, 8.5)] }, takes: [knob('drone', 1)] });
  await r.press();
  assert.deepEqual(r.sandbox.wrote, ['drone']);
  assert.doesNotMatch(r.eds.a.text, /pianoroll/);
});

test('a muted track is not captured, and nothing played anywhere says so', async () => {
  const r = await rig({ a: '_lead: midikeys("KeyStep")().synth("Drone")\n', live: { lead: phrase(64) } });
  await r.press();
  assert.doesNotMatch(r.eds.a.text, /pianoroll/);
  assert.deepEqual(r.log, [['capture: nothing has moved or been played lately', true]]);
});

// What a roll's note string holds, as MIDI numbers.
const rollNotes = (text) => {
  const inner = /pianoroll\("([^"]*)"/.exec(text)[1];
  return inner.split(/\s+/).filter(Boolean).map((n) => Number(n.split(',')[0])).sort((a, b) => a - b);
};

test('a track with .add(7): a new roll is written after the op, holding the notes as heard', async () => {
  const r = await rig({ a: 'lead: midikeys("KeyStep")().add(7).synth("Drone")\n', live: { lead: phrase(67, 71, 74) } });
  await r.press();
  assert.match(r.eds.a.text, /^lead: midikeys\("KeyStep"\)\(\)\.add\(7\)\.pianoroll\("[^"]+", \{ grid: 16, len: 16 \}\)\.synth\("Drone"\)$/m);
  assert.deepEqual(rollNotes(r.eds.a.text), [67, 71, 74]);
});

test('a track whose roll is before an .add(7): the notes are stored with it taken off, so they replay as heard', async () => {
  const code = 'lead: midikeys("KeyStep")().pianoroll("60,0,4", { grid: 16, len: 16 }).add(7).synth("Drone")\n';
  const r = await rig({ a: code, live: { lead: phrase(67, 71, 74) } });
  await r.press();
  assert.deepEqual([...new Set(rollNotes(r.eds.a.text))], [60, 64, 67], 'heard 67, 71, 74 less the 7 it will be given');
});

test('a scale after the roll leaves the notes as heard; an op that cannot be taken back off is said', async () => {
  let r = await rig({ a: 'lead: midikeys("KeyStep")().pianoroll("60,0,4", { grid: 16, len: 16 }).scale("F minor").synth("Drone")\n', live: { lead: phrase(65, 68) } });
  await r.press();
  assert.deepEqual([...new Set(rollNotes(r.eds.a.text))], [60, 65, 68]);
  r = await rig({ a: 'lead: midikeys("KeyStep")().pianoroll("60,0,4", { grid: 16, len: 16 }).mul(2).synth("Drone")\n', live: { lead: phrase(65) } });
  await r.press();
  assert.ok(r.log.some(([t, level]) => /cannot be taken back off/.test(t) && level === true), 'said on the console');
  assert.ok(rollNotes(r.eds.a.text).includes(65), 'and kept as heard');
});
