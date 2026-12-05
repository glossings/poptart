// The header's capture of notes played on midikeys() tracks (src/keys-capture.mjs): which tracks they
// are, where a roll goes beside the live-keys call, which notes are new, what wins when a control moved
// too - and the whole of it from a pad press to the code, through the host's live-note log.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import { createLiveNotes } from '../web-app/public/web/live-notes.mjs';

const {
  midikeysTracks, keysCallSpans, rollCallsIn, insertRollAfter, newNotes, resolveCaptures, captureWindow, recordingToRoll,
  serializePianoRoll, parsePianoRoll, splitLabeledBlocks, setKeysTrack, setFocus, padKeysFor, profileOf,
  rollSlot, pitchShiftAfter, shiftNotes, chainAfter, Scheduler, midikeys: midikeysBuilder,
} = core;

const PRO = 'Launchpad Pro MK3 LPProMK3 MIDI';
const SONG = `setscale("F minor")
kick: s("bd*4")
pad: midikeys("${PRO}")().synth("Drone").co(8).bsend('melodic')
drone: midikeys("${PRO}")()
  .synth("Drone")
  .preset("organ")
  .scale("F minor")
  .co(7)
_old: midikeys("KeyStep")().synth("Drone")
// lead: midikeys("KeyStep")().synth("Drone")
steps1: steps("x . x .")
`;

const labels = (code) => midikeysTracks(code).map((t) => t.label);

// ------------------------------------------------------------------------------- picking tracks

test('the midikeys() tracks are those that play live: not muted, not commented out, not other tracks', () => {
  assert.deepEqual(labels(SONG), ['pad', 'drone']);
  const [pad, drone] = midikeysTracks(SONG);
  assert.equal(SONG.slice(...pad.span), `midikeys("${PRO}")()`);
  assert.equal(SONG.slice(...drone.span), `midikeys("${PRO}")()`);
  assert.ok(drone.span[0] > pad.span[1], 'each its own call');
});

test('a midikeys() that is only defined, or never called, is not a played route', () => {
  assert.deepEqual(labels('a: midikeys("x").synth("Drone")\nb: note("c3")'), []);
});

test('a keyboard bound once and played by name is found by its call', () => {
  const code = 'const kb = midikeys("KeyStep")\nlead: kb(1).synth("Drone")\nbass: kb(2).synth("Wavetable")\n';
  assert.deepEqual(labels(code), ['lead', 'bass']);
  const [lead] = midikeysTracks(code);
  assert.equal(code.slice(...lead.span), 'kb(1)');
});

test('a track in a group is found, and a label written twice is the last one', () => {
  const code = 'band: group({\n  keys: midikeys("x")().synth("Drone")\n})\nkeys: midikeys("y")().synth("Drone")\n';
  const found = midikeysTracks(code);
  assert.deepEqual(found.map((t) => t.label), ['keys']);
  assert.equal(code.slice(...found[0].span), 'midikeys("y")()');
});

test('a second deck\'s code is read the same: its tracks are its own', () => {
  const b = 'bass: midikeys("KeyStep")(2).synth("Wavetable")\n';
  assert.deepEqual(labels(b), ['bass']);
  assert.deepEqual(labels(SONG), ['pad', 'drone'], 'deck A\'s code is not touched by it');
});

test('keysCallSpans reads one block of the buffer', () => {
  const block = splitLabeledBlocks(SONG).find((b) => b.label === 'drone');
  assert.deepEqual(keysCallSpans(SONG, block).map(([a, b]) => SONG.slice(a, b)), [`midikeys("${PRO}")()`]);
});

test('rollCallsIn finds a block\'s rolls, an empty one with its empty text', () => {
  const code = 'lead: midikeys("x")().pianoroll().synth("Drone")\nbass: midikeys("y")().pianoroll("c3", { grid: 4, len: 4 })\n';
  const [lead, bass] = splitLabeledBlocks(code);
  assert.deepEqual(rollCallsIn(code, lead).map((c) => c.inner), ['']);
  assert.equal(rollCallsIn(code, bass)[0].inner, '"c3", { grid: 4, len: 4 }');
});

// ----------------------------------------------------------------------------- the roll's place

const evalTrack = (text) => {
  const names = Object.keys(core);
  return new Function(...names, `return ${text}`)(...names.map((n) => core[n]));
};
const withRoll = (code, label, args = '"60,0,4", { grid: 16, len: 16 }') => {
  const t = midikeysTracks(code).find((x) => x.label === label);
  return insertRollAfter(code, t.span[1], args);
};

test('.pianoroll() goes right after the midikeys call, before the rest of the chain', () => {
  const out = withRoll(SONG, 'pad');
  assert.match(out, /pad: midikeys\("Launchpad Pro MK3 LPProMK3 MIDI"\)\(\)\.pianoroll\("60,0,4", \{ grid: 16, len: 16 \}\)\.synth\("Drone"\)\.co\(8\)/);
  assert.equal(out.replace('.pianoroll("60,0,4", { grid: 16, len: 16 })', ''), SONG, 'nothing else moved');
});

test('a multi-line chain keeps its lines, with its transforms after the roll', () => {
  const out = withRoll(SONG, 'drone');
  assert.match(out, /drone: midikeys\("[^"]+"\)\(\)\.pianoroll\("60,0,4", \{ grid: 16, len: 16 \}\)\n  \.synth\("Drone"\)\n  \.preset\("organ"\)\n  \.scale\("F minor"\)\n  \.co\(7\)/);
  assert.deepEqual(labels(out), ['pad', 'drone'], 'the track is still a midikeys track');
});

test('through a bound keyboard, and on deck B\'s code, the call is the one that plays', () => {
  const code = 'const kb = midikeys("KeyStep")\nlead: kb(1).add(12).synth("Drone")\n';
  assert.equal(withRoll(code, 'lead', '').split('\n')[1], 'lead: kb(1).pianoroll().add(12).synth("Drone")');
});

test('the line with the roll still builds a midikeys route that plays alongside it', () => {
  const sig = evalTrack('midikeys("KeyStep")().pianoroll("60,0,4,0.8", { grid: 16, len: 16 }).synth("Drone").scale("F minor")');
  assert.ok(sig.midiNotes && sig.midiNotes.device === 'KeyStep', 'the live route is kept');
  assert.equal(sig.midiNotes.scale, 'F minor');
  assert.ok(sig.stepsForCycle(0).some((s) => s.cfg?.note != null || s.value != null), 'and the roll plays');
});

// ------------------------------------------------------------------------------ what is new

test('only notes that ended after the last capture are taken, and a restarted clock starts over', () => {
  const ev = (start, end) => ({ note: 60, vel: 1, start, end });
  const all = [ev(8, 8.5), ev(9, 9.5)];
  const first = newNotes(all, undefined);
  assert.equal(first.events.length, 2);
  const again = newNotes(all, 9.5);
  assert.deepEqual(again.events, [], 'a second press writes nothing twice');
  assert.equal(newNotes([...all, ev(10, 10.5)], 9.5).events.length, 1, 'only what came since');
  // stop and play: cycles start over, the old mark would hide everything
  assert.equal(newNotes([ev(0.5, 1)], 9.5).events.length, 1);
});

// ------------------------------------------------------------------------------ what wins

test('in one track the later of a control and its notes wins; across tracks both are written', () => {
  // notes 2 s ago on drone; the control moved 5 s ago, also in drone: the notes are newer
  assert.deepEqual(resolveCaptures({ movedAgo: 5, moved: ['drone'], played: [['drone', 2]] }), { notes: ['drone'], dropTakes: new Set(['drone']) });
  // the control moved after the notes: its take stays, the notes are not written
  assert.deepEqual(resolveCaptures({ movedAgo: 1, moved: ['drone'], played: [['drone', 2]] }), { notes: [], dropTakes: new Set() });
  // the control is in another track: both
  assert.deepEqual(resolveCaptures({ movedAgo: 1, moved: ['pad'], played: [['drone', 30]] }), { notes: ['drone'], dropTakes: new Set() });
  // a take in no track of its own does not stand in the way of any track's notes
  assert.deepEqual(resolveCaptures({ movedAgo: 0, moved: [null], played: [['drone', 3], ['pad', 4]] }), { notes: ['drone', 'pad'], dropTakes: new Set() });
  // nothing moved: every track with notes
  assert.deepEqual(resolveCaptures({ played: [['a', 1], ['b', 2]] }).notes, ['a', 'b']);
  // a track with no notes is not asked
  assert.deepEqual(resolveCaptures({ movedAgo: 1, moved: [], played: [['a', NaN]] }).notes, []);
});

test('a take of one track gives way only to that track\'s newer notes', () => {
  const r = resolveCaptures({ movedAgo: 4, moved: ['pad'], played: [['pad', 6], ['drone', 1]] });
  assert.deepEqual(r.notes, ['drone'], 'pad\'s knob is newer than pad\'s notes');
  assert.equal(r.dropTakes.size, 0, 'so its take is written too');
});

// ------------------------------------------------------------------------- pad press to the code

test('end to end: pad presses, through the live log, become a roll on that track\'s line', () => {
  // The controller's keys layout for the picked track: pad number -> the note the engine plays
  // (what the live log is handed: the mapped pitch, as sounded).
  setKeysTrack('a', 'drone', { device: PRO, scale: 'F minor', trackId: 't-drone' });
  setFocus({ deck: 'a', at: -1, kind: 'keys', label: 'drone' });
  const { table } = padKeysFor(profileOf(PRO));
  const pad = (row, col) => profileOf(PRO).grid.note(row, col);
  const bottom = 7;
  let clock = 8; // cycles
  const log = createLiveNotes({ nowCycle: () => clock, recordStartCycle: () => 0 });
  // F minor from octave 3: root F = 65, then G Ab Bb. Four notes, a quarter of a cycle apart.
  const played = [[bottom, 0], [bottom, 2], [bottom, 3], [bottom, 0]];
  const heard = [];
  for (const [r, c] of played) {
    const note = table[pad(r, c)];
    assert.ok(note >= 0, 'the pad is a key');
    heard.push(note);
    log.edge('drone', note, 0.8, true);
    clock += 0.2;
    log.edge('drone', note, 0, false);
    clock += 0.05;
  }
  assert.deepEqual(heard, [65, 68, 70, 65]);
  const events = log.eventsFor('drone', -Infinity, clock);
  // pad (not played) has nothing
  assert.deepEqual(log.eventsFor('pad', -Infinity, clock), []);

  const fresh = newNotes(events);
  const win = captureWindow(fresh.events, { loopCycles: null });
  assert.ok(win, 'one phrase');
  const roll = { notes: [], grid: 16, len: 16, start: 0 };
  roll.len = Math.max(1, Math.round(win.cycles * roll.grid));
  const inWin = fresh.events.filter((e) => e.start >= win.start && e.start < win.end);
  const out = recordingToRoll(inWin, roll, { window: [win.start, win.end], quantize: 16, countIn: false });
  assert.equal(out.added.length, 4);
  const args = `"${serializePianoRoll(out.notes)}", { grid: ${out.grid}, len: ${out.len} }`;
  const written = withRoll(SONG, 'drone', args);
  assert.match(written, /drone: midikeys\("[^"]+"\)\(\)\.pianoroll\("[^"]+", \{ grid: 16, len: \d+ \}\)\n  \.synth\("Drone"\)/);
  // what the roll holds is the pads' notes, in the order played
  const inner = rollCallsIn(written, splitLabeledBlocks(written).find((b) => b.label === 'drone'))[0].inner;
  const notes = parsePianoRoll(/"([^"]*)"/.exec(inner)[1]).map((n) => n.midi).sort((a, b) => a - b);
  assert.equal(notes.length, 4);
  assert.deepEqual([...new Set(notes)], [65, 68, 70]);
  // and the track still evaluates as a live route with the roll beside it
  const line = written.split('\n').slice(3, 9).join('\n').replace(/^drone:\s*/, '').replace(/\n\s*\.co\(7\)/, '');
  const sig = evalTrack(line);
  assert.ok(sig.midiNotes);
  // a second press has nothing new
  assert.deepEqual(newNotes(events, Math.max(...events.map((e) => e.end))).events, []);
  setFocus(null);
  setKeysTrack('a', 'drone', null);
});

// ---------------------------------------------------- a take replays what was heard, whatever the ops

// What a key struck at `raw` sounds as on the track's route: the transpose, then the scale's nearest note
// (ties down) - the pitch every engine logs for it.
function heard(code, label, raw) {
  const calls = [];
  const engine = new Proxy({ getTime: () => 0 }, { get: (t, p) => (p in t ? t[p] : (...a) => { calls.push([p, ...a]); }) });
  const sch = new Scheduler(engine, { trackId: label, label, cps: 1 });
  const block = splitLabeledBlocks(code).find((b) => b.label === label);
  sch.setPattern(evalTrack(block.code.replace(/^\s*[\w$]+\s*:/, '')));
  const [, , , , pcs, transpose] = calls.find((c) => c[0] === 'setMidiNotes');
  let n = raw + transpose;
  if (pcs?.length) {
    const wrap = (x) => ((x % 12) + 12) % 12;
    for (let d = 0; d < 12; d++) {
      if (pcs.includes(wrap(n - d))) { n -= d; break; }
      if (pcs.includes(wrap(n + d))) { n += d; break; }
    }
  }
  sch.stop();
  return n;
}

// The pitches a track's line plays from its roll, as the chain makes them.
const replay = (code, label) => {
  const block = splitLabeledBlocks(code).find((b) => b.label === label);
  return evalTrack(block.code.replace(/^\s*[\w$]+\s*:/, '')).stepsForCycle(0).map((s) => s.value).sort((a, b) => a - b);
};

// What the header's capture writes for a track that has no roll: the roll after its pitch ops, the notes as heard.
function captureFresh(code, label, rawNotes) {
  const tr = midikeysTracks(code).find((t) => t.label === label);
  const events = rawNotes.map((raw, i) => ({ note: heard(code, label, raw), vel: 0.8, start: 8 + i * 0.25, end: 8.2 + i * 0.25 }));
  const win = captureWindow(events, { loopCycles: null });
  const roll = { notes: [], grid: 16, len: win.cycles * 16, start: 0 };
  const out = recordingToRoll(events, roll, { window: [win.start, win.end], quantize: 16, countIn: false });
  const args = `"${serializePianoRoll(out.notes)}", { grid: ${out.grid}, len: ${out.len} }`;
  const at = rollSlot(code, tr.span[1]);
  return { code: `${code.slice(0, at)}.pianoroll(${args})${code.slice(at)}`, events };
}

// What it writes into a roll the track already has: the notes with the ops after the roll taken back off.
function captureInto(code, label, rawNotes) {
  const events = rawNotes.map((raw, i) => ({ note: heard(code, label, raw), vel: 0.8, start: 8 + i * 0.25, end: 8.2 + i * 0.25 }));
  const block = splitLabeledBlocks(code).find((b) => b.label === label);
  const call = rollCallsIn(code, block)[0];
  const { shift } = pitchShiftAfter(code, call.close + 1);
  const win = captureWindow(events, { loopCycles: 1 });
  const roll = { notes: [], grid: 16, len: 16, start: 0 };
  const out = recordingToRoll(shiftNotes(events, shift), roll, { window: [win.start, win.end], quantize: 16, countIn: false });
  const args = `"${serializePianoRoll(out.notes)}", { grid: ${out.grid}, len: ${out.len} }`;
  return { code: `${code.slice(0, call.open + 1)}${args}${code.slice(call.close)}`, events };
}

test('a roll goes after the pitch ops chained on the keys, or right after the call when there are none', () => {
  const at = (code) => { const t = midikeysTracks(code)[0]; const s = rollSlot(code, t.span[1]); return code.slice(0, s); };
  assert.equal(at('a: midikeys("x")().synth("Drone")'), 'a: midikeys("x")()');
  assert.equal(at('a: midikeys("x")().add(7).synth("Drone")'), 'a: midikeys("x")().add(7)');
  assert.equal(at('a: midikeys("x")().synth("Drone")\n  .scale("F minor")\n  .co(7)'), 'a: midikeys("x")().synth("Drone")\n  .scale("F minor")');
  assert.equal(at('a: midikeys("x")().add(7).synth("Drone").sub(12).fx("Reverb")'), 'a: midikeys("x")().add(7).synth("Drone").sub(12)');
  assert.equal(at('a: midikeys("x")().synth("Drone").gain(0.5)'), 'a: midikeys("x")()', 'a gain is not a pitch op');
});

test('the ops after a roll, as the shift of what it holds', () => {
  const shift = (tail) => pitchShiftAfter(`x: midikeys("k")().pianoroll("60,0,4")${tail}`, `x: midikeys("k")().pianoroll("60,0,4")`.length);
  assert.deepEqual(shift('.synth("Drone")'), { shift: 0, exact: true });
  assert.deepEqual(shift('.add(7).synth("Drone")'), { shift: 7, exact: true });
  assert.deepEqual(shift('.add(note(5)).sub(12)'), { shift: -7, exact: true });
  assert.deepEqual(shift('.add(7).scale("F minor")'), { shift: 7, exact: true }, 'a scale quantizes notes already in it');
  assert.deepEqual(shift('.mul(2)'), { shift: 0, exact: false });
  assert.deepEqual(shift('.add(sine(1))'), { shift: 0, exact: false });
  assert.equal(chainAfter('a.b(1)\n  .c(2) // x\n  .d(3)', 6).map((c) => c.name).join(), 'c,d', 'a chain runs over lines and comments');
});

const sortedNotes = (events) => events.map((e) => e.note).sort((x, y) => x - y);

test('a take on a track with .add(7) replays at the pitch it was heard, whether the roll is new or was there', () => {
  const code = 'lead: midikeys("KeyStep")().add(7).synth("Drone")';
  const fresh = captureFresh(code, 'lead', [60, 64, 67]);
  assert.deepEqual(sortedNotes(fresh.events), [67, 71, 74], 'the log holds the notes as they sounded');
  assert.match(fresh.code, /\.add\(7\)\.pianoroll\(/, 'the roll sits after the op');
  assert.deepEqual(replay(fresh.code, 'lead'), [67, 71, 74]);
  // what the roll would have played right after the call, before the fix: seven up again
  const tr = midikeysTracks(code)[0];
  assert.deepEqual(replay(insertRollAfter(code, tr.span[1], fresh.code.match(/pianoroll\((.*)\)\.synth/)[1]), 'lead'), [74, 78, 81]);
  // a roll that is already before the op: the notes are stored with it taken off
  const there = 'lead: midikeys("KeyStep")().pianoroll("60,0,4", { grid: 16, len: 16 }).add(7).synth("Drone")';
  const into = captureInto(there, 'lead', [60, 64, 67]);
  assert.deepEqual(replay(into.code, 'lead'), sortedNotes(into.events));
});

test('a take on a track with .scale("F minor") replays at the pitch it was heard, a new roll or a roll that was there', () => {
  const code = 'lead: midikeys("KeyStep")().synth("Drone").scale("F minor")';
  const fresh = captureFresh(code, 'lead', [61, 66, 69]);
  assert.deepEqual(sortedNotes(fresh.events), [61, 65, 68], 'the notes the scale left them as');
  assert.match(fresh.code, /\.scale\("F minor"\)\.pianoroll\(/);
  assert.deepEqual(replay(fresh.code, 'lead'), [61, 65, 68]);
  const there = 'lead: midikeys("KeyStep")().pianoroll("60,0,4", { grid: 16, len: 16 }).synth("Drone").scale("F minor")';
  const into = captureInto(there, 'lead', [61, 66, 69]);
  assert.deepEqual(replay(into.code, 'lead'), [61, 65, 68]);
});

test('an .add(7) with a scale, either order, replays as heard from a roll before them both', () => {
  for (const chain of ['.add(7).scale("F minor")', '.scale("F minor").add(7)']) {
    const there = `lead: midikeys("KeyStep")().pianoroll("60,0,4", { grid: 16, len: 16 })${chain}.synth("Drone")`;
    const into = captureInto(there, 'lead', [60, 62, 65]);
    assert.deepEqual(replay(into.code, 'lead'), sortedNotes(into.events), chain);
    const fresh = captureFresh(`lead: midikeys("KeyStep")()${chain}.synth("Drone")`, 'lead', [60, 62, 65]);
    assert.deepEqual(replay(fresh.code, 'lead'), sortedNotes(fresh.events), `${chain}, new roll`);
  }
});
