// A playable keyboard on a grid controller's pads (see src/grid-focus.mjs's keysPads): the layout, the
// track list, a press playing a key on the focused track alone, the lights, and the pads not reaching
// a midikeys() while poptart drives the controller.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  keysPads, keysScaleOf, KEYS_ROW_STEP, KEYS_ROOT_OCTAVE, KEYS_OCTAVE_RANGE, setKeysTrack, keysTrackFor, focusTracks,
  setFocus, setFocusTracks, focusNow, focusKeysOctave, shiftKeysOctave, keysTable, padKeysFor, createWidgetLights,
  feedMidiNote, feedMidiCC, onWidgetMidi, desiredLights, profileOf, hexToRgb127, dim, ON_COLOR, PLAYHEAD_COLOR,
  setGlobalScale, setTrackColors, midikeys, Scheduler,
} = core;

const PRO = 'Launchpad Pro MK3 LPProMK3 MIDI';
const GRID = profileOf(PRO).grid;
const BUTTONS = profileOf(PRO).buttons;
const pad = (row, col) => GRID.note(row, col);
const BOTTOM = GRID.rows - 1;

function reset() {
  setFocus(null);
  setFocusTracks('a', []);
  setFocusTracks('b', []);
  setKeysTrack('a', 'pad', null);
  setKeysTrack('a', 'drone', null);
  setKeysTrack('a', 'other', null);
  setKeysTrack('b', 'low', null);
  setGlobalScale(null);
  feedMidiCC(PRO, 1, BUTTONS.back, 1); // track list: first page
  shiftKeysOctave(-99);
  shiftKeysOctave(0);
}

// The cells of the layout by [row from the bottom][col] -> note.
function notesOf(layout) {
  const rows = [];
  for (const c of layout.cells) (rows[GRID.rows - 1 - c.padRow] ??= [])[c.col] = c.note;
  return rows;
}

const C_MINOR = 'c minor';
const [C, D, EB, F, G, AB, BB] = [48, 50, 51, 53, 55, 56, 58];

// ------------------------------------------------------------------------------------- layout

test('keys: the bottom-left pad is the root, the notes climb the scale to the right, nothing out of key', () => {
  const rows = notesOf(keysPads(GRID, C_MINOR));
  assert.deepEqual(rows[0], [C, D, EB, F, G, AB, BB, C + 12]);
  const inKey = new Set([0, 2, 3, 5, 7, 8, 10]);
  for (const row of rows) for (const n of row) assert.ok(inKey.has(n % 12), `${n} is in C minor`);
  assert.equal(keysPads(GRID, C_MINOR).cells.length, 64, 'every pad is a key');
});

test('keys: each row starts three scale steps above the row below it (Aria\'s C minor)', () => {
  assert.equal(KEYS_ROW_STEP, 3);
  const rows = notesOf(keysPads(GRID, C_MINOR));
  assert.deepEqual(rows[1], [F, G, AB, BB, C + 12, D + 12, EB + 12, F + 12]); // F G Ab Bb C D Eb F
  assert.deepEqual(rows[2], [BB, C + 12, D + 12, EB + 12, F + 12, G + 12, AB + 12, BB + 12]); // Bb C D Eb F G Ab Bb
  // a row's first five pads repeat the last five of the row below it
  assert.deepEqual(rows[1].slice(0, 5), rows[0].slice(3));
  assert.deepEqual(rows[2].slice(0, 5), rows[1].slice(3));
  // the bottom row is the bottom of the grid
  const bottomLeft = keysPads(GRID, C_MINOR).cells.find((c) => c.degree === 0);
  assert.deepEqual([bottomLeft.padRow, bottomLeft.col], [BOTTOM, 0]);
  assert.equal(GRID.note(bottomLeft.padRow, bottomLeft.col), 11);
});

test('keys: the row step is one named constant', () => {
  const rows = notesOf(keysPads(GRID, C_MINOR, { rowStep: 5 }));
  assert.deepEqual(rows[1], [AB, BB, C + 12, D + 12, EB + 12, F + 12, G + 12, AB + 12]);
});

test('keys: root pads are the scale\'s root, in every scale size', () => {
  const roots = (scale) => keysPads(GRID, scale).cells.filter((c) => c.root).map((c) => c.note % 12);
  assert.ok(roots(C_MINOR).length > 0 && roots(C_MINOR).every((pc) => pc === 0));
  assert.ok(roots('d dorian').every((pc) => pc === 2));
  assert.ok(roots('f minor').every((pc) => pc === 5));
});

test('keys: a pentatonic scale fills the pads with its five notes, a chromatic one with all twelve', () => {
  const pent = notesOf(keysPads(GRID, 'c minor pentatonic'));
  assert.deepEqual(pent[0], [48, 51, 53, 55, 58, 60, 63, 65]);
  assert.deepEqual(pent[1].slice(0, 4), [55, 58, 60, 63]); // three steps up: degree 3 is G
  assert.ok(keysPads(GRID, 'c minor pentatonic').cells.every((c) => [0, 3, 5, 7, 10].includes(c.note % 12)));
  const chrom = keysPads(GRID, 'c chromatic');
  const rows = notesOf(chrom);
  assert.deepEqual(rows[0], [48, 49, 50, 51, 52, 53, 54, 55]);
  assert.deepEqual(rows[1], [51, 52, 53, 54, 55, 56, 57, 58]);
  assert.deepEqual(chrom.cells.filter((c) => c.root).map((c) => c.degree % 12), Array(chrom.cells.filter((c) => c.root).length).fill(0));
});

test('keys: the octave shifts the whole layout by twelve, and pads past the keyboard are left out', () => {
  assert.equal(KEYS_ROOT_OCTAVE, 2);
  const base = notesOf(keysPads(GRID, C_MINOR, { octave: 0 }));
  const up = notesOf(keysPads(GRID, C_MINOR, { octave: 1 }));
  const down = notesOf(keysPads(GRID, C_MINOR, { octave: -1 }));
  assert.equal(up[0][0], 60);
  assert.equal(down[0][0], 36);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 8; c++) {
    assert.equal(up[r][c], base[r][c] + 12);
    assert.equal(down[r][c], base[r][c] - 12);
  }
  const high = keysPads(GRID, C_MINOR, { octave: KEYS_OCTAVE_RANGE.max });
  assert.ok(high.cells.length < 64 && high.cells.every((c) => c.note <= 127));
  const low = keysPads(GRID, C_MINOR, { octave: KEYS_OCTAVE_RANGE.min });
  assert.ok(low.cells.every((c) => c.note >= 0));
});

test('keys: a scale that names its octave keeps it; a bad name falls back to C major', () => {
  assert.equal(notesOf(keysPads(GRID, 'f3 minor'))[0][0], 65);
  assert.equal(notesOf(keysPads(GRID, 'f minor'))[0][0], 53);
  assert.deepEqual(notesOf(keysPads(GRID, 'no such scale'))[0], [48, 50, 52, 53, 55, 57, 59, 60]);
});

test('keys: the scale is the track\'s own, else the song\'s, else C major', () => {
  assert.equal(keysScaleOf({ scale: 'f minor' }, 'g major'), 'f minor');
  assert.equal(keysScaleOf({ scale: null }, 'g major'), 'g major');
  assert.equal(keysScaleOf({ scale: null }, null), 'c major');
});

// ------------------------------------------------------------------------------- the track list

test('the controller\'s track list has the midikeys tracks of that controller, and only those', () => {
  reset();
  setFocusTracks('a', [{ label: 'steps1', color: '#00ff00', at: 5, kind: 'steps' }]);
  setKeysTrack('a', 'pad', { device: 'Launchpad Pro MK3 LPProMK3 MIDI', scale: null });
  setKeysTrack('a', 'drone', { device: 'Launchpad Pro MK3 LPProMK3 MIDI', scale: null });
  setKeysTrack('a', 'other', { device: 'KeyStep', scale: null });
  setKeysTrack('b', 'low', { device: 'LPProMK3', scale: null });
  const names = (list) => list.map((t) => `${t.deck}:${t.label}:${t.kind}`);
  assert.deepEqual(names(focusTracks(PRO)), ['a:steps1:steps', 'a:pad:keys', 'a:drone:keys', 'b:low:keys']);
  assert.deepEqual(names(focusTracks('LPMiniMK3 MIDI')), ['a:steps1:steps'], 'another controller has none of them');
  assert.deepEqual(names(focusTracks('KeyStep 32')), ['a:steps1:steps'], 'a controller with no focus profile has none');
  assert.deepEqual(names(focusTracks()), ['a:steps1:steps']);
  reset();
});

test('a track button picks a keys track: the pads become its keyboard, and the editors are told', () => {
  reset();
  setKeysTrack('a', 'pad', { device: PRO, scale: 'c minor', trackId: 't-pad' });
  setTrackColors('a', { pad: '#ff8800' });
  const heard = [];
  const off = onWidgetMidi((m) => heard.push(m));
  feedMidiCC(PRO, 1, BUTTONS.tracks[0], 1);
  off();
  assert.deepEqual({ ...focusNow() }, { deck: 'a', at: -1, kind: 'keys', color: '#ff8800', label: 'pad' });
  assert.ok(heard.some((m) => m.type === 'focused' && m.deck === 'a'));
  reset();
});

// ------------------------------------------------------------------------------------ pressing

function keysRig({ scale = 'c minor' } = {}) {
  reset();
  setKeysTrack('a', 'pad', { device: PRO, scale, trackId: 't-pad' });
  setKeysTrack('a', 'drone', { device: PRO, scale, trackId: 't-drone' });
  setFocus({ deck: 'a', at: -1, kind: 'keys', color: '#ff8800', label: 'pad' });
  const pressed = [];
  const off = onWidgetMidi((m) => { if (m.type === 'focusPress' || m.type === 'seqEdit' || m.type === 'acidEdit') pressed.push(m); });
  return { pressed, off };
}

test('what the engine is told: the focused keys track and the note each pad number plays, velocity left to the pad', () => {
  const { pressed, off } = keysRig();
  const st = padKeysFor(profileOf(PRO));
  assert.equal(st.track, 't-pad');
  assert.equal(st.table.length, 128);
  assert.equal(st.table[pad(BOTTOM, 0)], C);
  assert.equal(st.table[pad(BOTTOM, 7)], C + 12);
  assert.equal(st.table[pad(BOTTOM - 1, 2)], AB);
  assert.equal(st.table[pad(BOTTOM - 2, 0)], BB);
  assert.equal(st.table[0], -1, 'a number no pad has plays nothing');
  assert.equal(st.table.filter((n) => n >= 0).length, 64);
  // a press is the engine's: nothing in poptart plays it or edits a widget
  feedMidiNote(PRO, 1, pad(BOTTOM, 0), 100 / 127);
  feedMidiNote(PRO, 1, pad(BOTTOM, 0), 0);
  assert.deepEqual(pressed, []);
  off();
  reset();
});

test('the table follows the track, the octave, the song scale and what is in focus', () => {
  const { off } = keysRig({ scale: null });
  setGlobalScale('f minor');
  setKeysTrack('a', 'pad', { device: PRO, scale: 'f minor', trackId: 't-pad' }); // as its scheduler captures the song's
  assert.equal(padKeysFor(profileOf(PRO)).table[pad(BOTTOM, 0)], 53);
  feedMidiCC(PRO, 1, BUTTONS.up, 1); // an octave up
  assert.equal(focusKeysOctave(), 1);
  assert.equal(padKeysFor(profileOf(PRO)).table[pad(BOTTOM, 0)], 65);
  feedMidiCC(PRO, 1, BUTTONS.down, 1);
  feedMidiCC(PRO, 1, BUTTONS.down, 1);
  assert.equal(padKeysFor(profileOf(PRO)).table[pad(BOTTOM, 0)], 41);
  setFocus({ deck: 'a', at: 4, kind: 'steps', color: null, label: 'x' });
  const none = padKeysFor(profileOf(PRO));
  assert.deepEqual([none.track, none.table.every((n) => n === -1)], ['', true], 'a widget in focus: the pads reach no midikeys()');
  off();
  reset();
});

test('the up and down arrows stop at the ends of the keyboard', () => {
  const { off } = keysRig();
  for (let i = 0; i < 20; i++) feedMidiCC(PRO, 1, BUTTONS.up, 1);
  assert.equal(focusKeysOctave(), KEYS_OCTAVE_RANGE.max);
  for (let i = 0; i < 20; i++) feedMidiCC(PRO, 1, BUTTONS.down, 1);
  assert.equal(focusKeysOctave(), KEYS_OCTAVE_RANGE.min);
  off();
  reset();
});

test('the lights tell the host\'s engine once per change, and hand a controller back when it is no longer driven', () => {
  const { off } = keysRig();
  let driven = [PRO];
  const told = [];
  const lights = createWidgetLights(() => {}, { sendSysex: () => {}, focusDevices: () => driven, setTimer: null, padKeys: (d, st) => told.push([d, st]) });
  lights.tick();
  lights.tick();
  assert.equal(told.length, 1);
  assert.equal(told[0][0], PRO);
  assert.equal(told[0][1].track, 't-pad');
  feedMidiCC(PRO, 1, BUTTONS.up, 1);
  lights.tick();
  assert.equal(told.length, 2);
  assert.equal(told[1][1].table[pad(BOTTOM, 0)], 60);
  driven = [];
  lights.tick();
  assert.deepEqual(told[2], [PRO, null]);
  lights.tick();
  assert.equal(told.length, 3);
  lights.stop();
  off();
  reset();
});

// -------------------------------------------------------------------------------------- lights

test('lights: root pads in the track\'s color, the rest of the scale dim, a held pad white', () => {
  const { off } = keysRig();
  const own = hexToRgb127('#ff8800');
  let want = desiredLights({ focusDevices: [PRO] });
  const at = (r, c) => want.get(`${PRO}|1|${pad(r, c)}`);
  assert.deepEqual(at(BOTTOM, 0), { vel: ON_COLOR, rgb: own }, 'the root');
  assert.deepEqual(at(BOTTOM, 1), { vel: 0, rgb: dim(own, 0.25) }, 'another note of the scale');
  assert.deepEqual(at(BOTTOM, 7), { vel: ON_COLOR, rgb: own }, 'the root again, an octave up');
  assert.deepEqual(at(BOTTOM - 1, 0), { vel: 0, rgb: dim(own, 0.25) }, 'F, the next row\'s first');
  assert.equal([...want.keys()].filter((k) => k.startsWith(`${PRO}|1|`) && Number(k.split('|')[2]) % 10 >= 1 && Number(k.split('|')[2]) % 10 <= 8 && Number(k.split('|')[2]) < 90).length, 64, 'all 64 pads are lit');
  feedMidiNote(PRO, 1, pad(BOTTOM, 1), 0.5);
  want = desiredLights({ focusDevices: [PRO] });
  assert.equal(at(BOTTOM, 1).vel, PLAYHEAD_COLOR);
  assert.deepEqual(at(BOTTOM, 1).rgb, [127, 127, 127]);
  feedMidiNote(PRO, 1, pad(BOTTOM, 1), 0);
  want = desiredLights({ focusDevices: [PRO] });
  assert.equal(at(BOTTOM, 1).vel, 0);
  off();
  reset();
});

test('lights: the side track list stays lit, the picked keys track on', () => {
  const { off } = keysRig();
  const want = desiredLights({ focusDevices: [PRO] });
  const btn = (i) => want.get(`${PRO}|1|${BUTTONS.tracks[i]}`);
  const own = hexToRgb127('#ff8800');
  assert.equal(btn(0).vel, ON_COLOR, 'pad is the picked one');
  assert.deepEqual(btn(0).rgb, dim(own, 0.5), 'half: performance mode is off');
  assert.equal(btn(1).vel, 0, 'drone is listed, dim');
  assert.ok(btn(1).rgb.some(Boolean));
  assert.deepEqual(btn(2), { vel: 0, rgb: [0, 0, 0] }, 'no third track');
  off();
  reset();
});

test('lights: the octave arrows light while there is more keyboard that way', () => {
  const { off } = keysRig();
  const arrows = () => {
    const w = desiredLights({ focusDevices: [PRO] });
    return [w.get(`${PRO}|1|${BUTTONS.up}`).vel, w.get(`${PRO}|1|${BUTTONS.down}`).vel];
  };
  assert.deepEqual(arrows(), [2, 2]);
  shiftKeysOctave(99);
  assert.deepEqual(arrows(), [0, 2]);
  off();
  reset();
});

// ------------------------------------------------------------------------------------- routing

function mockEngine() {
  const calls = [];
  const engine = new Proxy({ getTime: () => 0 }, { get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }) });
  return { engine, calls: (m) => calls.filter((c) => c.method === m) };
}

test('a midikeys() track is listed with the engine\'s id for it, and its route is the ordinary one', () => {
  reset();
  const { engine, calls } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'engine-7', label: 'pad', cps: 1 });
  sch.setPattern(midikeys(PRO)().synth('Drone').add(12));
  assert.equal(calls('setMidiNotes').length, 1);
  assert.equal(calls('setMidiNotes')[0].args[4], 12, 'the route carries its transpose: a pad is a key of it');
  assert.equal(calls('clearMidiNotes').length, 0, 'the route is never taken down for the pads');
  assert.deepEqual({ ...keysTrackFor('a', 'pad') }, { deck: 'a', label: 'pad', device: PRO, scale: null, trackId: 'engine-7' });
  sch.stop();
  assert.equal(keysTrackFor('a', 'pad'), null);
  reset();
});

test('dropping the midikeys() from a track unlists it and tears its route down', () => {
  reset();
  const { engine, calls } = mockEngine();
  const sch = new Scheduler(engine, { trackId: 'engine-7', label: 'pad', cps: 1 });
  sch.setPattern(midikeys(PRO)().synth('Drone').scale('f minor'));
  assert.equal(keysTrackFor('a', 'pad').scale, 'f minor', 'the track\'s own scale');
  sch.setPattern(core.note('c4').synth('Drone'));
  assert.equal(keysTrackFor('a', 'pad'), null);
  assert.equal(calls('clearMidiNotes').length, 1);
  sch.stop();
  reset();
});

test('two midikeys tracks on one controller: each is picked in turn, and the engine is told that one\'s id and its own layout', () => {
  reset();
  const { engine } = mockEngine();
  const padSch = new Scheduler(engine, { trackId: 'tid-pad', label: 'pad', cps: 1 });
  const drone = new Scheduler(engine, { trackId: 'tid-drone', label: 'drone', cps: 1 });
  padSch.setPattern(midikeys(PRO)().synth('Drone'));
  drone.setPattern(midikeys(PRO)().synth('Drone').scale('f minor'));
  assert.deepEqual(focusTracks(PRO).map((t) => t.label), ['pad', 'drone']);
  const picked = (label) => {
    setFocus({ deck: 'a', at: -1, kind: 'keys', label });
    return padKeysFor(profileOf(PRO));
  };
  const first = picked('pad');
  const second = picked('drone');
  const again = picked('pad');
  assert.deepEqual([first.track, second.track, again.track], ['tid-pad', 'tid-drone', 'tid-pad']);
  assert.equal(first.table[pad(BOTTOM, 0)], 48, 'pad: the song\'s C major');
  assert.equal(second.table[pad(BOTTOM, 0)], 53, 'drone: its own F minor');
  assert.deepEqual(again.table, first.table, 'back on the first, exactly as it was');
  padSch.stop();
  drone.stop();
  reset();
});
