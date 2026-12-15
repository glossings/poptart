// A MIDI controller moving the controls drawn in the code (see src/widget-hardware.mjs and
// src/widget-midi.mjs): what a call's { cc } / { note } says, which messages the host forwards, how
// the editor's hand is driven, and how learn picks the control.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import {
  hardwareBinding, hardwareMatches, driveHardware, learnHardware, withBinding, midiObjectText,
  MIDI_LEARN_SETTLE_MS, MIDI_LEARN_FIRST_MS, HARDWARE_RELEASE_MS,
} from './src/widget-hardware.mjs';

const {
  injectLocations, beginWidgets, takeWidgets, setPatternWarn, feedMidiCC, feedMidiNote,
  onWidgetMidi, setWidgetLearn, bindWidget, midiInUse, setWidgetValue,
} = core;

function evalLines(code, deck = 'a') {
  const out = injectLocations(code, 0);
  const names = Object.keys(core);
  const values = names.map((n) => core[n]);
  beginWidgets(deck);
  const lines = out.split('\n').filter((l) => l.trim());
  const sigs = lines.map((l) => new Function(...names, `return ${l.replace(/^\s*[\w$]+:\s*/, '')}`)(...values));
  return { sigs, widgets: takeWidgets() };
}

const cc = (num, value, channel = 1) => ({ type: 'cc', device: 'Box', channel, num, value });
const noteMsg = (num, value, channel = 1) => ({ type: 'note', device: 'Box', channel, num, value });

test('a binding is read from the options and checked', () => {
  const warned = [];
  const warn = (t) => warned.push(t);
  assert.deepEqual(hardwareBinding('knob', { cc: 74 }), { cc: [74], note: null, channel: null, pickup: false, kind: 'knob' });
  assert.deepEqual(hardwareBinding('xy', { cc: [12, 13], channel: 2, pickup: true }), { cc: [12, 13], note: null, channel: 2, pickup: true, kind: 'xy' });
  assert.deepEqual(hardwareBinding('button', { note: 36 }), { cc: null, note: 36, channel: null, pickup: false, kind: 'button' });
  assert.equal(hardwareBinding('knob', {}), null, 'no hardware named');
  assert.equal(hardwareBinding('knob', { cc: 200 }, { warn }), null);
  assert.equal(hardwareBinding('xy', { cc: 12 }, { warn }), null);
  assert.equal(hardwareBinding('knob', { note: 36 }, { warn }), null);
  assert.deepEqual(hardwareBinding('toggle', { note: 36, channel: 17 }, { warn }), { cc: null, note: 36, channel: null, pickup: false, kind: 'toggle' });
  assert.equal(warned.length, 5, 'a knob given a note: not one of its keys, and not for a knob');
  assert.match(warned[1], /xy\(\{ midi: \{ cc \} \}\) is two numbers/);
});

test('a message moves a binding on its number, and on its channel when it names one', () => {
  const b = hardwareBinding('knob', { cc: 74, channel: 2 });
  assert.ok(hardwareMatches(b, cc(74, 0.5, 2)));
  assert.ok(!hardwareMatches(b, cc(74, 0.5, 1)));
  assert.ok(!hardwareMatches(b, noteMsg(74, 1, 2)), 'a note is not a cc');
  const any = hardwareBinding('button', { note: 36 });
  assert.ok(hardwareMatches(any, noteMsg(36, 0.8, 9)));
});

test('the options reach the editor, and a wrong one is said and left out', () => {
  const warned = [];
  setPatternWarn((t) => warned.push(t));
  try {
    const { widgets } = evalLines('knob(0.5, 0, 1, { midi: { cc: 74 }, size: 40 })\nbutton({ midi: { note: 36 } })\nslider(0.5, { midi: { cc: 300 } })\nknob(0.5, { cc: 12 })');
    assert.deepEqual(widgets.inputs[0].opts, { size: 40, hardware: { cc: [74], note: null, channel: null, pickup: false, kind: 'knob' } });
    assert.equal(widgets.inputs[1].opts.hardware.note, 36);
    assert.equal(widgets.inputs[2].opts.hardware, undefined);
    assert.equal(warned.length, 2);
    assert.match(warned[0], /slider\(\{ midi: \{ cc \} \}\)/);
    assert.match(warned[1], /knob\(\{ cc \}\) is written under midi now: \{ midi: \{ cc: 12 \} \}/, 'the old form, pointed at { midi }');
    assert.ok(midiInUse(), 'a bound control asks for MIDI input');
  } finally {
    setPatternWarn(null);
    evalLines('');
  }
});

test('the host forwards only what a control is bound to, or everything while learning', () => {
  const got = [];
  const stop = onWidgetMidi((m) => got.push(m));
  try {
    evalLines('knob(0.5, { midi: { cc: 74 } })\nbutton({ midi: { note: 36, channel: 10 } })');
    feedMidiCC('Box', 1, 74, 0.25);
    feedMidiCC('Box', 1, 75, 0.25);
    feedMidiNote('Box', 10, 36, 0.9);
    feedMidiNote('Box', 1, 36, 0.9);
    feedMidiNote('Box', 10, 36, 0);
    assert.deepEqual(got.map((m) => [m.type, m.num, m.channel, m.value]), [['cc', 74, 1, 0.25], ['note', 36, 10, 0.9], ['note', 36, 10, 0]]);
    got.length = 0;
    setWidgetLearn(true);
    feedMidiCC('Box', 3, 5, 1);
    setWidgetLearn(false);
    feedMidiCC('Box', 3, 5, 1);
    assert.equal(got.length, 1);
    got.length = 0;
    // learned: live before the next evaluation
    bindWidget('b', 99, { cc: [5], note: null, channel: null, pickup: false });
    feedMidiCC('Box', 3, 5, 0.5);
    assert.equal(got.length, 1);
    // ...and gone with the evaluation that no longer has it
    evalLines('', 'b');
    evalLines('');
    feedMidiCC('Box', 1, 74, 0.25);
    feedMidiCC('Box', 3, 5, 0.5);
    assert.equal(got.length, 1);
  } finally {
    stop();
  }
});

// The editor's hand, as a record of what was done to each control.
function fakeHand(controls) {
  const log = [];
  const pos = new Map(controls.map((c) => [c.key, [0.5, 0.5]]));
  return {
    log,
    pos,
    controls: () => controls,
    position: (key, axis) => pos.get(key)[axis],
    move: (key, axis, p) => {
      pos.get(key)[axis] = Math.round(p * 10) / 10; // a control with steps of a tenth
      log.push(['move', key, axis, p]);
    },
    flip: (key) => log.push(['flip', key]),
    press: (key) => log.push(['press', key]),
    release: (key) => log.push(['release', key]),
  };
}

test('a knob moves its control, held while it turns and let go once it is quiet', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hand = fakeHand([{ key: 'k', kind: 'knob', bind: hardwareBinding('knob', { cc: 74 }) }]);
  const d = driveHardware(hand);
  d.midi(cc(74, 0.2));
  d.midi(cc(74, 0.3));
  d.midi(cc(75, 0.9));
  assert.deepEqual(hand.log, [['press', 'k'], ['move', 'k', 0, 0.2], ['move', 'k', 0, 0.3]]);
  t.mock.timers.tick(HARDWARE_RELEASE_MS - 1);
  assert.equal(hand.log.length, 3);
  t.mock.timers.tick(2);
  assert.deepEqual(hand.log.at(-1), ['release', 'k']);
});

test('xy takes each cc as its own axis', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hand = fakeHand([{ key: 'p', kind: 'xy', bind: hardwareBinding('xy', { cc: [12, 13] }) }]);
  const d = driveHardware(hand);
  d.midi(cc(13, 1));
  d.midi(cc(12, 0));
  assert.deepEqual(hand.log.filter((x) => x[0] === 'move'), [['move', 'p', 1, 1], ['move', 'p', 0, 0]]);
  d.destroy();
  assert.deepEqual(hand.log.at(-1), ['release', 'p']);
});

test('a pickup knob does nothing until it reaches the control, or crosses it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hand = fakeHand([{ key: 'k', kind: 'slider', bind: hardwareBinding('slider', { cc: 1, pickup: true }) }]);
  const d = driveHardware(hand);
  d.midi(cc(1, 0.1));
  d.midi(cc(1, 0.2));
  assert.equal(hand.log.length, 0, 'still far below 0.5');
  d.midi(cc(1, 0.7)); // jumped past it: caught
  assert.deepEqual(hand.log.at(-1), ['move', 'k', 0, 0.7]);
  d.midi(cc(1, 0.8));
  assert.deepEqual(hand.log.at(-1), ['move', 'k', 0, 0.8]);
  // moved some other way since: has to be caught again
  hand.pos.get('k')[0] = 0.2;
  const before = hand.log.length;
  d.midi(cc(1, 0.85));
  assert.equal(hand.log.length, before);
  d.midi(cc(1, 0.21));
  assert.deepEqual(hand.log.at(-1), ['move', 'k', 0, 0.21]);
});

test('a key holds a button down while held, and flips a toggle on each press', () => {
  const hand = fakeHand([
    { key: 'b', kind: 'button', bind: hardwareBinding('button', { note: 36 }) },
    { key: 't', kind: 'toggle', bind: hardwareBinding('toggle', { cc: 20 }) },
  ]);
  const d = driveHardware(hand);
  d.midi(noteMsg(36, 0.8));
  d.midi(noteMsg(36, 0.8)); // no release in between: still the one press
  d.midi(noteMsg(36, 0));
  d.midi(cc(20, 1));
  d.midi(cc(20, 0));
  d.midi(cc(20, 1));
  assert.deepEqual(hand.log, [['press', 'b'], ['release', 'b'], ['flip', 't'], ['flip', 't']]);
});

test('a button bound to a note steps .advance() on each hit, as a click does', () => {
  let now = 0;
  core.setMotionClock({ now: () => now, cycleAt: (_deck, sec) => sec });
  const { sigs, widgets } = evalLines('n("0 4 7").advance(button({ midi: { note: 36 } }))');
  const at = widgets.inputs[0].at;
  const hand = fakeHand([{ key: at, kind: 'button', bind: widgets.inputs[0].opts.hardware }]);
  // The editor's press and release are the drag's: the value set on the host.
  hand.press = (key) => setWidgetValue('a', key, 1);
  hand.release = (key) => setWidgetValue('a', key, 0);
  const d = driveHardware(hand);
  const hit = (on, off) => {
    now = on;
    d.midi(noteMsg(36, 1));
    now = off;
    d.midi(noteMsg(36, 0));
  };
  const steps = (cycle) => (sigs[0].stepsForCycle(cycle) ?? []).map((s) => [s.start, s.value]);
  const window = (from, to, fn) => core.withPressWindow({ deck: 'a', from, to, posAt: (c) => c }, fn);
  hit(20.1, 20.11);
  window(20.0, 20.05, () => steps(20));
  hit(20.6, 20.61);
  window(20.5, 20.55, () => steps(20));
  assert.deepEqual(steps(20), [[0.125, 0], [0.625, 4]]);
});

function learning(kind) {
  const said = [];
  let got = null;
  const l = learnHardware(kind, { step: (s) => said.push(s), done: (opts, label) => { got = { opts, label }; } });
  return { l, said, got: () => got };
}

test('learn takes the last control moved a moment after the first, while the hand still turns', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { l, got } = learning('knob');
  l.midi(cc(64, 1)); // a modifier on the way
  l.midi(cc(12, 0.4));
  // still turning: every message comes before the last one settled
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30);
    l.midi(cc(12, 0.5 + i / 100));
  }
  t.mock.timers.tick(MIDI_LEARN_FIRST_MS - 4 * 30 - 1);
  assert.equal(got(), null);
  t.mock.timers.tick(2);
  assert.deepEqual(got(), { opts: { cc: 12 }, label: 'cc 12' });
});

test('learn passes over the fine half of a high-resolution pair, and writes a channel other than 1', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { l, got } = learning('slider');
  l.midi(cc(7, 0.5, 3));
  l.midi(cc(39, 0.2, 3)); // 7 + 32, just behind it
  t.mock.timers.tick(MIDI_LEARN_SETTLE_MS + 1);
  assert.deepEqual(got(), { opts: { cc: 7, channel: 3 }, label: 'cc 7' });
});

test('learn binds a key or pad to a button, and ignores knobs for it only as CC buttons', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { l, got } = learning('button');
  l.midi(noteMsg(36, 0.9));
  l.midi(noteMsg(36, 0));
  t.mock.timers.tick(MIDI_LEARN_SETTLE_MS + 1);
  assert.deepEqual(got(), { opts: { note: 36 }, label: 'note 36' });
});

test('an xy pad learns both axes from one gesture, lower number x; two knobs one after the other', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pad = learning('xy');
  pad.l.midi(cc(17, 0.5));
  t.mock.timers.tick(5);
  pad.l.midi(cc(16, 0.5));
  pad.l.midi(cc(17, 0.6));
  t.mock.timers.tick(MIDI_LEARN_SETTLE_MS + 1);
  assert.deepEqual(pad.got(), { opts: { cc: [16, 17] }, label: 'cc 16 and 17' });

  const knobs = learning('xy');
  knobs.l.midi(cc(21, 0.5));
  t.mock.timers.tick(MIDI_LEARN_SETTLE_MS + 1);
  assert.deepEqual(knobs.said, ['xy: x is cc 21 - now move the control for y']);
  knobs.l.midi(cc(21, 0.6)); // the same knob again is not y
  knobs.l.midi(cc(20, 0.5));
  t.mock.timers.tick(MIDI_LEARN_SETTLE_MS + 1);
  assert.deepEqual(knobs.got(), { opts: { cc: [21, 20] }, label: 'cc 21 and 20' });
});

test('a learned binding replaces the call\'s { midi } object, the rest of its options as written', () => {
  const midi = (o) => ({ midi: midiObjectText(o) });
  assert.equal(withBinding('{}', midi({ cc: 12 })), '{ midi: { cc: 12 } }');
  assert.equal(withBinding('{ size: 40 }', midi({ cc: 12 })), '{ size: 40, midi: { cc: 12 } }');
  assert.equal(withBinding('{ midi: { cc: 3, channel: 2 }, size: 40 }', midi({ cc: [12, 13], channel: 4 })), '{ size: 40, midi: { cc: [12, 13], channel: 4 } }');
  assert.equal(withBinding('{ width: 22, midi: { note: 36, width: 4 } }', midi({ note: 81, width: 8, row: -10 })), '{ width: 22, midi: { note: 81, width: 8, row: -10 } }');
});
