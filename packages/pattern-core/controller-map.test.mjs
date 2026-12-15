// The controller map (src/controller-map.mjs): what each connected controller's pads, buttons and knobs are
// called, from the same computation as their lights (src/widget-lights.mjs), and the buttons that open it.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, bindWidget, feedMidiNote, feedMidiCC, onWidgetMidi, setFocus, setFocusTracks,
  setFocusSeqSpan, setFocusable, setPerformance, setKeysTrack, setDeviceTrack, setWidgetNames, setWidgetColors, setWidgetLearn,
  controllerMap, profileOf, shiftKeysOctave, midiNoteName, setTrackColors,
} = core;

const PRO = 'Launchpad Pro MK3 LPProMK3 MIDI';
const MINI = 'Launchpad Mini MK3 LPMiniMK3 MIDI';
const TWISTER = 'Midi Fighter Twister';
const GRID = profileOf(PRO).grid;
const RED = '#ff0000';

function evalLines(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  beginWidgets(deck);
  for (const l of out.split('\n').filter((x) => x.trim())) new Function(...names, `return ${l}`)(...names.map((n) => core[n]));
  return takeWidgets();
}

function reset() {
  evalLines('', 'a');
  evalLines('', 'b');
  setWidgetNames('a', {});
  setWidgetNames('b', {});
  setFocus(null);
  setFocusTracks('a', []);
  setFocusTracks('b', []);
  setPerformance(false);
  setDeviceTrack('a', null);
  setWidgetLearn(false);
  setKeysTrack('a', 'pad', null);
  shiftKeysOctave(-99);
  shiftKeysOctave(0);
  feedMidiCC(MINI, 1, 93, 1);
}

// The Pro's map as `at(row, col)` for a pad and `cc(n)` for a button.
function proMap() {
  const m = controllerMap([PRO]).find((d) => d.device === PRO);
  const at = (x, y) => m.cells.find((c) => c.x === x && c.y === y);
  return { m, pad: (row, col) => at(col + 1, row + 1), cc: (n) => at(...profileOf(PRO).frame.button(n)) };
}

const focusOn = (code, kind, extra = {}) => {
  reset();
  const at = evalLines(code).inputs[0].at;
  setFocus({ deck: 'a', at, kind, color: RED, label: 'lead', ...extra });
  setFocusTracks('a', [{ label: 'lead', color: RED, at, kind }, { label: 'bass', color: '#00ff00', at: at + 1, kind: 'steps' }]);
  return at;
};

test('a grid controller is drawn as the hardware is: the Pro its pads inside a frame of buttons, the Mini under its top row', () => {
  reset();
  const pro = controllerMap([PRO])[0];
  assert.deepEqual([pro.kind, pro.cols, pro.rows, pro.cells.length], ['grid', 10, 10, 64 + 33], 'Shift, in the corner, among them');
  const mini = controllerMap([MINI])[0];
  assert.deepEqual([mini.kind, mini.cols, mini.rows, mini.cells.length], ['grid', 9, 9, 64 + 16]);
  const spots = new Set(pro.cells.map((c) => `${c.x},${c.y}`));
  assert.equal(spots.size, pro.cells.length, 'no two on one place');
  assert.equal(new Set(mini.cells.map((c) => `${c.x},${c.y}`)).size, mini.cells.length);
  assert.equal(controllerMap(['IAC Driver Bus 1']).length, 0, 'nothing learned from it: nothing to say');
  reset();
});

test('steps(): a pad is its step, the side buttons the tracks (the focused one lit), the others what they do', () => {
  focusOn('steps("x . x .")', 'steps');
  const { pad, cc } = proMap();
  assert.equal(pad(0, 0).label, 'step 1');
  assert.equal(pad(0, 2).label, 'step 3');
  assert.equal(pad(0, 0).color, RED, 'on: the track\'s color, as the lights send it');
  assert.equal(pad(0, 0).lit, true);
  assert.equal(pad(0, 1).lit, false);
  assert.equal(pad(1, 0).label, '', 'a pad the widget does not reach');
  assert.equal(pad(1, 0).color, null);
  assert.deepEqual([cc(89).label, cc(89).lit, cc(79).label, cc(79).lit, cc(69).label], ['lead', true, 'bass', false, '']);
  assert.deepEqual([cc(98).label, cc(97).label, cc(96).label, cc(95).label], ['capture', 'learn', 'map', 'add page']);
  assert.deepEqual([cc(80).label, cc(70).label, cc(91).label, cc(92).label], ['scroll up', 'scroll down', 'tracks back', 'tracks on']);
  reset();
});

test('kit() and matrix(): a pad is its row\'s name and step', () => {
  focusOn('kit({ kick: "x . . .", snare: ". . x ." })', 'kit');
  const { pad } = proMap();
  assert.equal(pad(0, 1).label, 'kick 2');
  assert.equal(pad(1, 2).label, 'snare 3');
  reset();
});

test('acid(): each pad says its row\'s role', () => {
  focusOn('acid("0.5! . 0.25~ 0 . . . . 0 . . . . . . .")', 'acid');
  const { pad } = proMap();
  const rows = [0, 1, 2, 3, 4, 5, 6, 7].map((r) => pad(r, 0).label);
  assert.deepEqual(rows.slice(0, 2), ['step 1', 'step 9']);
  assert.match(rows[2], /^value /);
  assert.equal(rows[3], 'rest');
  assert.deepEqual(rows.slice(4), ['density', 'density', 'gravity', 'notes']);
  assert.deepEqual([1, 2, 3, 4, 7].map((c) => pad(3, c).label), ['accent', 'long', 'octave down', 'octave up', 'new line']);
  assert.equal(pad(3, 5).label, '', 'no flag there');
  reset();
});

test('seq(): its steps, then a roll row\'s note', () => {
  const at = focusOn('seq("0.5 . 0.5 . . . . . . . . . . . . .")', 'seq');
  setFocusSeqSpan('a', at, 14);
  const { pad } = proMap();
  assert.equal(pad(0, 1).label, 'step 2');
  assert.equal(pad(1, 0).label, 'step 9');
  assert.equal(pad(2, 3).label, 'note 14', 'the top of the roll, the column\'s step under it');
  assert.equal(pad(3, 3).label, 'note 13');
  reset();
});

test('keys: every pad is its note\'s name; the arrows move an octave', () => {
  reset();
  setKeysTrack('a', 'pad', { device: PRO, scale: 'c major', trackId: 't1' });
  setFocus({ deck: 'a', at: -1, kind: 'keys', color: null, label: 'pad' });
  const { pad, cc } = proMap();
  const keys = core.keysPads(GRID, 'c major', { octave: 0 });
  const root = keys.cells.find((c) => c.padRow === 7 && c.col === 0);
  assert.equal(pad(7, 0).label, midiNoteName(root.note));
  assert.match(pad(7, 0).label, /^C/);
  assert.equal(cc(80).label, 'octave up');
  assert.equal(cc(70).label, 'octave down');
  reset();
});

test('performance mode: randomize, re-roll, the quantizations and the taps', () => {
  focusOn('kit({ kick: "x . . .", snare: ". . x ." })', 'kit');
  setPerformance(true);
  const { pad } = proMap();
  assert.deepEqual([0, 1, 4, 5, 6, 7].map((c) => pad(0, c).label), ['randomize', 're-roll', '1/4', '1/8', '1/16', '1/32']);
  assert.deepEqual([pad(1, 0).label, pad(7, 3).label, pad(1, 4).label, pad(7, 7).label], ['kick', 'kick', 'snare', 'snare'], 'a kit\'s drums, in blocks');
  setFocus({ deck: 'a', at: evalLines('steps("x . x .")').inputs[0].at, kind: 'steps', color: RED, label: 'lead' });
  assert.equal(proMap().pad(1, 0).label, 'tap');
  assert.equal(proMap().pad(0, 1).label, '', 're-roll is a kit\'s');
  setPerformance(false);
  reset();
});

test('a pad a learned control uses: that control\'s name', () => {
  reset();
  const at = evalLines('steps("x . x .")').inputs[0].at;
  bindWidget('a', at, { kind: 'button', cc: null, note: 36, channel: null, pickup: false, device: PRO });
  setWidgetNames('a', { [at]: { name: 'hat', track: 'lead' } });
  setFocus({ deck: 'a', at, kind: 'steps', color: RED, label: 'lead' });
  const { m } = proMap();
  const note36 = m.cells.filter((c) => c.label === 'hat');
  assert.equal(note36.length, 1);
  reset();
});

test('the map button: tells the editors, never learned, and does the same with learn on', () => {
  for (const device of [PRO, MINI]) {
    assert.equal(profileOf(device).buttons.map, 96);
    reset();
    const got = [];
    const off = onWidgetMidi((m) => got.push(m));
    feedMidiCC(device, 1, 96, 1);
    feedMidiCC(device, 1, 96, 0);
    assert.deepEqual(got, [{ type: 'map' }], 'a press, not the let-go');
    got.length = 0;
    setWidgetLearn(true);
    feedMidiCC(device, 1, 96, 1);
    assert.deepEqual(got, [{ type: 'map' }], 'with learn on it goes to the learner as the map button, never as a cc');
    setWidgetLearn(false);
    off();
  }
  reset();
});

test('a Twister: its knobs in a 4x4, each the control learned to it; performance ones only in performance mode in their open track', () => {
  reset();
  const at = evalLines('knob(0, 0, 1, 0.5)\nknob(0, 0, 1, 0.5)').inputs.map((w) => w.at);
  bindWidget('a', at[0], { kind: 'knob', cc: [3], note: null, channel: null, pickup: false });
  bindWidget('a', at[1], { kind: 'knob', cc: [5], note: null, channel: null, pickup: false, performance: true });
  setWidgetNames('a', { [at[0]]: { name: 'cutoff', track: 'lead' }, [at[1]]: { name: 'room', track: 'lead' } });
  setWidgetColors('a', { [at[0]]: RED, [at[1]]: RED });
  const knob = (i) => controllerMap([TWISTER])[0].cells[i];
  const m = controllerMap([TWISTER])[0];
  assert.deepEqual([m.kind, m.cols, m.rows, m.cells.length], ['knobs', 4, 4, 16]);
  assert.deepEqual([m.cells[5].x, m.cells[5].y], [1, 1]);
  assert.deepEqual([knob(3).label, knob(3).sub, knob(3).color], ['cutoff', 'lead', RED]);
  assert.equal(knob(4).label, '');
  assert.equal(knob(5).label, '', 'performance off');
  // performance on, but nothing in focus and no device window: no open track
  setPerformance(true);
  assert.equal(knob(5).label, '', 'its track is not open');
  setFocusTracks('a', [{ label: 'lead', color: RED, at: at[0], kind: 'steps' }]);
  setFocus({ deck: 'a', at: at[0], kind: 'steps', color: RED, label: 'lead' });
  assert.equal(knob(5).label, 'room');
  setFocus({ deck: 'a', at: at[0], kind: 'steps', color: RED, label: 'bass' });
  assert.equal(knob(5).label, '', 'another track is open');
  assert.equal(knob(3).label, 'cutoff', 'the ordinary binding is there throughout');
  setPerformance(false);
  reset();
});

test('a controller with no layout is a plain list of what is learned from it', () => {
  reset();
  const at = evalLines('knob(0, 0, 1, 0.5)').inputs[0].at;
  bindWidget('a', at, { kind: 'knob', cc: [21], note: null, channel: 1, pickup: false, device: 'KeyStep 32' });
  setWidgetNames('a', { [at]: { name: 'cutoff', track: 'lead' } });
  const [m] = controllerMap(['KeyStep 32', 'IAC Driver Bus 1']);
  assert.deepEqual([m.device, m.kind, m.items], ['KeyStep 32', 'list', ['CC 21 ch 1 → cutoff (lead)']]);
  assert.equal(controllerMap(['KeyStep 32', 'IAC Driver Bus 1']).length, 1);
  reset();
});

test('describing the lights leaves the lights as they were', () => {
  focusOn('steps("x . x .")', 'steps');
  const before = JSON.stringify([...core.desiredLights({ focusDevices: [PRO] })]);
  controllerMap([PRO, MINI, TWISTER]);
  assert.equal(JSON.stringify([...core.desiredLights({ focusDevices: [PRO] })]), before);
  reset();
});

test('a midikeys() track\'s pad on the track column takes its track\'s color, not the buttons\' gray', () => {
  reset();
  setKeysTrack('a', '$1', { device: PRO, scale: null, trackId: 't1' });
  core.setFocusTrackColors('a', { $1: '#ff8000' });
  const cell = proMap().m.cells.find((c) => c.label === '$1');
  assert.ok(cell, 'the track has a pad');
  assert.notEqual(cell.color, proMap().m.cells.find((c) => c.label === 'map').color);
  core.setFocusTrackColors('a', {});
  setKeysTrack('a', '$1', null);
  reset();
});

test('a midikeys() track on a grid controller takes it over; one on a plain keyboard does not', () => {
  reset();
  assert.equal(core.programmerModeWanted(), false);
  setKeysTrack('a', '$1', { device: 'Some Keyboard', scale: null, trackId: 't1' });
  assert.equal(core.programmerModeWanted(), false);
  setKeysTrack('a', '$1', { device: PRO, scale: null, trackId: 't1' });
  assert.equal(core.programmerModeWanted(), true);
  setKeysTrack('a', '$1', null);
  reset();
});

test('the Pro\'s Quantize button says and lights the capture\'s quantize, and a press goes to the editor', () => {
  reset();
  const said = [];
  const off = onWidgetMidi((m) => { if (m.type === 'quantize') said.push(m); });
  core.setCaptureQuantize(8);
  assert.equal(proMap().cc(40).label, 'quantize 1/8');
  assert.equal(proMap().cc(40).lit, true);
  core.setCaptureQuantize(0);
  assert.equal(proMap().cc(40).label, 'quantize off');
  assert.equal(proMap().cc(40).lit, false);
  feedMidiCC(PRO, 1, 40, 127);
  feedMidiCC(PRO, 1, 40, 0);
  assert.equal(said.length, 1, 'once a press, not once a release');
  off();
  core.setCaptureQuantize(16);
  reset();
});
