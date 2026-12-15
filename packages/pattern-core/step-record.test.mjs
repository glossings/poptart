// Step record on a midikeys() track: the Pro's Record turns it on, the keys held together are one
// step, rest and tie are steps of their own, and each is written into the track's step string.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from './src/index.mjs';
import * as kc from './src/keys-capture.mjs';

const PRO = 'Launchpad Pro MK3 LPProMK3 MIDI';
const press = (cc) => { core.feedMidiCC(PRO, 1, cc, 127); core.feedMidiCC(PRO, 1, cc, 0); };

function listen() {
  const said = [];
  const off = core.onWidgetMidi((m) => { if (m.type === 'stepRecord') said.push(m); });
  return { said, off };
}

function focusKeys(label = 'arp') {
  core.setKeysTrack('a', label, { device: PRO, scale: null, trackId: 't1' });
  core.setFocus({ deck: 'a', at: -1, kind: 'keys', color: null, label });
}

function done(label = 'arp') {
  core.setStepRecord(null);
  core.setFocus(null);
  core.setKeysTrack('a', label, null);
}

test('Record turns step record on and off for the midikeys() track in focus', () => {
  focusKeys();
  const { said, off } = listen();
  core.controllerMap([PRO]); // the lights draw the buttons
  press(10);
  assert.deepEqual(core.stepRecordTarget(), { deck: 'a', label: 'arp' });
  press(10);
  assert.equal(core.stepRecordTarget(), null);
  assert.deepEqual(said.map((m) => m.on), [true, false]);
  off();
  done();
});

test('keys held together are one step, given when the last is let go; rest and tie are steps too', () => {
  focusKeys();
  const { said, off } = listen();
  press(10);
  core.stepRecordNote('arp', 60, true);
  core.stepRecordNote('arp', 60, false);
  core.stepRecordNote('arp', 67, true);
  core.stepRecordNote('arp', 64, true);
  core.stepRecordNote('arp', 67, false);
  assert.equal(said.filter((m) => m.step).length, 1, 'a chord is not done while a key of it is down');
  core.stepRecordNote('arp', 64, false);
  core.stepRecordNote('other', 72, true); // another track's keys write nothing
  core.stepRecordNote('other', 72, false);
  press(30);
  press(20);
  assert.deepEqual(said.filter((m) => m.step).map((m) => m.step), [{ notes: [60] }, { notes: [64, 67] }, { rest: true }, { tie: true }]);
  const map = core.controllerMap([PRO]).find((d) => d.device === PRO);
  const at = (cc) => map.cells.find((c) => c.x === core.profileOf(PRO).frame.button(cc)[0] && c.y === core.profileOf(PRO).frame.button(cc)[1]);
  assert.deepEqual([at(10).label, at(30).label, at(20).label], ['step record on', 'rest', 'tie']);
  off();
  done();
});

test('a take is written into the track seq() as its loop: made beside the keys, then in place of the loop it had', () => {
  let code = 'arp: midikeys("Launchpad Pro MK3 LPProMK3 MIDI")().add(12).synth("Wavetable")';
  const take = (...steps) => { code = kc.stepRecordTake(code, 'arp', steps, 'c major'); };
  const row = () => kc.stepSeqOf(code, 'arp').text;
  take({ tie: true }, { notes: [60] }); // a tie with nothing to hold is dropped
  assert.equal(code, 'arp: midikeys("Launchpad Pro MK3 LPProMK3 MIDI")().add(12)\n  .seq("| 0 | . . . . . . . . . . . . . . .", { mono: false })\n  .synth("Wavetable")', 'on its own line, after the pitch ops');
  assert.equal(
    kc.stepRecordTake('x: midikeys("P")()\n    .synth("W")\n    .fx("Delay")', 'x', [{ notes: [60] }]),
    'x: midikeys("P")()\n    .seq("| 0 | . . . . . . . . . . . . . . .", { mono: false })\n    .synth("W")\n    .fx("Delay")',
    'a chain already on lines of its own keeps its indent',
  );
  assert.equal(kc.stepRecordTake('x: midikeys("P")()', 'x', [{ notes: [60] }]), 'x: midikeys("P")()\n  .seq("| 0 | . . . . . . . . . . . . . . .", { mono: false })');
  take({ notes: [60] }, { notes: [64, 67] }, { notes: [72] }, { tie: true }, { rest: true }, { tie: true });
  assert.equal(row(), '| 0 0.14,0.29 0.5:2 . . | . . . . . . . . . . .', 'a chord a stack, a tie after a step off holding nothing');
  take({ notes: [62] }, { notes: [65] });
  assert.equal(row(), '| 0.07 0.21 | . . . . . . . . . . . . . .', 'the new take in place of the old');
  assert.equal(kc.stepWord({ notes: [64, 67] }), 'e3+g3');
  // A take longer than the row grows it by pages.
  take(...Array.from({ length: 17 }, () => ({ notes: [60] })));
  assert.match(code, /\{ mono: false, pages: 2 \}/);
  assert.equal(core.parseSeqRow(row()).length, 32);
  assert.deepEqual(core.acidLoop(row()), { from: 0, to: 17 });
  take({ notes: [60] });
  assert.doesNotMatch(code, /pages/, 'a short take after it is one page again');
});

test('a new seq() starts low enough for the first notes, in the track scale', () => {
  const code = kc.stepRecordTake('b: midikeys("Pro")().scale("d major").synth("W")', 'b', [{ notes: [38, 45] }], 'd major');
  assert.equal(code, 'b: midikeys("Pro")().scale("d major")\n  .seq("| 0.07,0.36 | . . . . . . . . . . . . . . .", { root: 36, mono: false })\n  .synth("W")');
});
