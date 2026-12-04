// The Kit: eight of the Drum's sounds on one track, the note picking the sound.
//
// What has to hold: the sounds sit an octave apart from 36, each owning the notes six below its
// home to five above, the ends clamped, and a note off home transposes the whole sound; a Sounds
// list is read value by value in KIT_FIELDS's order, a short one leaving the sounds it does not
// reach as they were and a value out of range held at the Drum's end; with Spread and Drift at
// zero a hit is the Drum struck with its sound, to the bit; Spread moves every hit within its
// reach and Drift wanders smoothly within its own; and the same hits come out the same every run.

import test from 'node:test';
import assert from 'node:assert/strict';

import { DRUM, DrumSynth } from './src/devices/drum.mjs';
import {
  KIT, KIT_DRIFT, KIT_FIELDS, KIT_RANGES, KIT_SOUNDS, KIT_SPREAD, KitSynth, kitDrift, kitLine, kitOffset, kitSound, kitValue,
} from './src/devices/kit.mjs';

const SR = 48000;
const BLOCK = 128;

const KIT_DEFAULTS = Object.fromEntries(KIT.params.map((p) => [p.id, p.default]));
const STILL = { spread: 0, drift: 0 };

/** A Sounds list as the engine hands one over: [start, end, value] triples, as floats. */
function list(values) {
  const out = [];
  values.forEach((v, i) => out.push(i / values.length, (i + 1) / values.length, v));
  return Float32Array.from(out);
}

/**
 * Renders a Kit. `hits` is a list of { at (frames), note, velocity }; `table` a Sounds list put in
 * slot 1 and pointed at; `startFrames` where the device starts in samples played.
 */
function renderKit(params, { hits = [{ at: 0, note: 36, velocity: 1 }], frames = SR / 4, table = null, startFrames = 0 } = {}) {
  const synth = new KitSynth(SR);
  synth.frames = startFrames;
  const values = { ...KIT_DEFAULTS, ...params };
  if (table) {
    synth.loadShape('sounds', 1, table);
    values.sounds = 1;
  }
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  for (let at = 0; at < frames; at += BLOCK) {
    synth.setParams(values);
    synth.setBend(0);
    for (const h of hits) if (h.at >= at && h.at < at + BLOCK) synth.queueNoteOn(h.note, h.velocity, h.at - at);
    synth.process(L.subarray(at, at + BLOCK), R.subarray(at, at + BLOCK), BLOCK);
  }
  return { L, R, synth };
}

/** The Drum struck at middle C with `sound` (KIT_FIELDS numbers) and Level `level`. */
function renderDrum(sound, level, { hits = [{ at: 0, note: 60, velocity: 1 }], frames = SR / 4, clickpitch = 0 } = {}) {
  const synth = new DrumSynth(SR);
  const values = Object.fromEntries(DRUM.params.map((p) => [p.id, p.default]));
  KIT_FIELDS.forEach((id, f) => { if (id !== 'level') values[id] = sound[f]; });
  values.level = level;
  values.clickpitch = clickpitch;
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  for (let at = 0; at < frames; at += BLOCK) {
    synth.setParams(values);
    synth.setBend(0);
    for (const h of hits) if (h.at >= at && h.at < at + BLOCK) synth.queueNoteOn(h.note, h.velocity, h.at - at);
    synth.process(L.subarray(at, at + BLOCK), R.subarray(at, at + BLOCK), BLOCK);
  }
  return { L, R };
}

const same = (a, b) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
const peak = (x) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const maxDiff = (a, b) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);

test('the fields are the Drum\'s sound controls and a level, in the agreed order, each in the Drum\'s range', () => {
  assert.deepEqual([...KIT_FIELDS], [
    'pitch', 'material', 'edge', 'decay', 'ring', 'drop', 'click', 'noise', 'noisetone', 'noiselength',
    'noisetail', 'stutter', 'fm', 'fmratio', 'cutoff', 'resonance', 'filtersweep', 'filterdecay', 'drive',
    'droptime', 'fmdecay', 'fmsnap', 'fmfeedback', 'fmnoise', 'fm2', 'fm2ratio', 'algorithm', 'level',
  ]);
  KIT_FIELDS.forEach((id, f) => {
    const p = DRUM.params.find((one) => one.id === id);
    assert.deepEqual([...KIT_RANGES[f]], [p.min, p.max], id);
  });
  assert.equal(KIT_SOUNDS.length, 8);
  for (const s of KIT_SOUNDS) {
    assert.equal(s.length, KIT_FIELDS.length);
    s.forEach((v, f) => assert.ok(v >= KIT_RANGES[f][0] && v <= KIT_RANGES[f][1], `${KIT_FIELDS[f]} ${v} out of range`));
  }
  assert.equal(new Set(KIT_SOUNDS.map((s) => s.join())).size, 8, 'eight different sounds');
});

test('the controls are Sounds, Spread, Drift, Level and Voices', () => {
  assert.deepEqual(KIT.params.map((p) => [p.id, p.name]), [['sounds', 'Sounds'], ['spread', 'Spread'], ['drift', 'Drift'], ['level', 'Level'], ['voices', 'Voices']]);
  const sounds = KIT.params[0];
  assert.equal(sounds.takes, 'list');
  assert.equal(sounds.saved, false);
  assert.equal(sounds.rate, 'k');
  assert.equal(KIT.params[1].default, 0.2);
  assert.equal(KIT.params[2].default, 0.2);
  assert.equal(KIT.kind, 'synth');
});

test('the sounds sit an octave apart from 36, each owning six notes below its home to five above, the ends clamped', () => {
  for (let n = 0; n < 8; n++) {
    assert.equal(kitSound(36 + 12 * n), n);
    assert.equal(kitSound(36 + 12 * n - 6), n, 'six below home');
    assert.equal(kitSound(36 + 12 * n + 5), n, 'five above home');
    assert.equal(kitSound(36 + 12 * n + 5.99), n, 'a fractional note just under the next sound');
    assert.equal(kitOffset(36 + 12 * n, n), 0);
  }
  assert.equal(kitSound(41.5), 0);
  assert.equal(kitSound(42), 1);
  assert.equal(kitOffset(41.5, 0), 5.5);
  assert.equal(kitSound(29.99), 0, 'below 30 is the first sound');
  assert.equal(kitSound(0), 0);
  assert.equal(kitSound(-40), 0);
  assert.equal(kitOffset(24, kitSound(24)), -12, 'offsets go past six at the ends');
  assert.equal(kitSound(125.99), 7);
  assert.equal(kitSound(126), 7, 'at or above 126 is the last sound');
  assert.equal(kitSound(127), 7);
  assert.equal(kitOffset(132, kitSound(132)), 12);
  // And the synth plays it: a note off home is the same sound moved, not another sound.
  const home = renderKit(STILL, { hits: [{ at: 0, note: 60, velocity: 1 }] }).L;
  const up = renderKit(STILL, { hits: [{ at: 0, note: 62, velocity: 1 }] }).L;
  const next = renderKit(STILL, { hits: [{ at: 0, note: 72, velocity: 1 }] }).L;
  assert.ok(!same(home, up) && !same(home, next) && !same(up, next));
});

test('a note off home transposes the whole sound: the body, Noise Tone and Click Pitch move, Cutoff does not', () => {
  const struck = (note) => {
    const synth = new KitSynth(SR);
    synth.setParams({ ...KIT_DEFAULTS, ...STILL, voices: 1 });
    synth.setBend(0);
    synth.queueNoteOn(note, 1, 0);
    synth.process(new Float32Array(BLOCK), new Float32Array(BLOCK), BLOCK);
    return { voice: synth.voices[0], hit: { ...synth.hit } };
  };
  const s = 0;
  const base = struck(36);
  for (const offset of [3, -5, 2.5, -12]) {
    const moved = struck(36 + offset);
    assert.equal(moved.voice.pitch, KIT_SOUNDS[s][0] + offset, `body at ${offset}`);
    assert.equal(moved.hit.noisetone, KIT_SOUNDS[s][KIT_FIELDS.indexOf('noisetone')] * Math.pow(2, offset / 12), `noise tone at ${offset}`);
    assert.equal(moved.hit.clickpitch, offset, `click pitch at ${offset}`);
    assert.equal(moved.hit.cutoff, base.hit.cutoff, 'Cutoff stays');
    assert.equal(moved.voice.cutoff, base.voice.cutoff);
  }
  assert.equal(base.hit.clickpitch, 0);
  // The ranges still hold: far off home the body and the click are held at the Drum's ends.
  const far = struck(-200);
  assert.equal(far.voice.pitch, -48);
  assert.equal(far.hit.clickpitch, -24);
  // A transposed hit is the Drum struck with the sound moved, to the bit.
  const sound = [...KIT_SOUNDS[2]];
  sound[0] += 3;
  sound[KIT_FIELDS.indexOf('noisetone')] *= Math.pow(2, 3 / 12);
  const kit = renderKit({ ...STILL, level: 1 }, { hits: [{ at: 0, note: 63, velocity: 1 }] }).L;
  const drumSynth = renderDrum(sound, KIT_SOUNDS[2][KIT_FIELDS.indexOf('level')], { hits: [{ at: 0, note: 60, velocity: 1 }], clickpitch: 3 }).L;
  assert.ok(same(kit, drumSynth), `a transposed hit differs from the Drum by ${maxDiff(kit, drumSynth)}`);
});

test('with Spread and Drift at zero, every sound is the Drum struck with it, to the bit', () => {
  for (let s = 0; s < 8; s++) {
    const kit = renderKit({ ...STILL, level: 1 }, { hits: [{ at: 37, note: 36 + 12 * s, velocity: 0.8 }] }).L;
    const drum = renderDrum(KIT_SOUNDS[s], KIT_SOUNDS[s][KIT_FIELDS.indexOf('level')], { hits: [{ at: 37, note: 60, velocity: 0.8 }] }).L;
    assert.ok(peak(kit) > 1e-3, `sound ${s + 1} is silent`);
    assert.ok(same(kit, drum), `sound ${s + 1} differs from the Drum by ${maxDiff(kit, drum)}`);
  }
});

test('a Sounds list sets each sound value by value, in the agreed order', () => {
  // Every sound set, sound 3 to something of its own.
  const values = KIT_SOUNDS.flatMap((s) => [...s]);
  const mine = [12, 0.3, 0.6, 0.5, 0.4, 3, 0.7, 0.4, 2000, 0.1, 0.2, 0.3, 0.2, 2.3, 3000, 0.4, 12, 0.05, 0.3,
    0.02, 0.15, 0, 0.3, 0.4, 0.5, 3.5, 2, 1];
  const n = KIT_FIELDS.length;
  assert.equal(mine.length, n);
  values.splice(2 * n, n, ...mine);
  const table = list(values);
  for (let f = 0; f < n; f++) assert.equal(kitValue(table, 2, f), Math.fround(mine[f]), KIT_FIELDS[f]);
  const kit = renderKit({ ...STILL, level: 0.5 }, { table, hits: [{ at: 0, note: 60, velocity: 1 }] }).L;
  const drum = renderDrum(mine.map(Math.fround), 0.5).L;
  assert.ok(same(kit, drum), `the listed sound differs from the Drum by ${maxDiff(kit, drum)}`);
});

test('a short list sets what it reaches and leaves the rest of the kit as it was', () => {
  // Sound 1 whole, and the first four fields of sound 2.
  const values = [5, 0.9, 0.1, 0.3, 0.2, 1, 0.5, 0.2, 4000, 0.05, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.036, 0.2, 1, 0, 0, 0, 1, 0, 1, 7, 0.4, 0.5, 0.2];
  assert.equal(values.length, KIT_FIELDS.length + 4);
  const table = list(values);
  assert.equal(kitValue(table, 0, 0), 5);
  assert.equal(kitValue(table, 1, 3), Math.fround(0.2));
  assert.equal(kitValue(table, 1, 4), KIT_SOUNDS[1][4], 'past the end of the list: the sound as it was');
  assert.equal(kitValue(table, 5, 0), KIT_SOUNDS[5][0]);
  assert.equal(kitValue(null, 3, 8), KIT_SOUNDS[3][8], 'no list: the kit as it ships');
  for (const note of [84, 96, 120]) {
    const listed = renderKit(STILL, { table, hits: [{ at: 0, note, velocity: 1 }] }).L;
    const plain = renderKit(STILL, { hits: [{ at: 0, note, velocity: 1 }] }).L;
    assert.ok(same(listed, plain), `note ${note}: a short list moved a sound it does not reach`);
  }
  const first = renderKit(STILL, { table, hits: [{ at: 0, note: 36, velocity: 1 }] }).L;
  const plainFirst = renderKit(STILL, { hits: [{ at: 0, note: 36, velocity: 1 }] }).L;
  assert.ok(!same(first, plainFirst), 'the list set the first sound');
  const second = renderKit(STILL, { table, hits: [{ at: 0, note: 48, velocity: 1 }] }).L;
  const plainSecond = renderKit(STILL, { hits: [{ at: 0, note: 48, velocity: 1 }] }).L;
  assert.ok(!same(second, plainSecond), 'the list set part of the second sound');
});

test('a value out of range is held at the Drum\'s end of it', () => {
  const table = list([100, -3, 2, 99, 0, -10, 5, 0.5, 1e6, 0.0001]);
  assert.equal(kitValue(table, 0, 0), 48);
  assert.equal(kitValue(table, 0, 1), 0);
  assert.equal(kitValue(table, 0, 2), 1);
  assert.equal(kitValue(table, 0, 3), 4);
  assert.equal(kitValue(table, 0, 5), 0);
  assert.equal(kitValue(table, 0, 6), 1);
  assert.equal(kitValue(table, 0, 8), 16000);
  assert.equal(kitValue(table, 0, 9), 0.01);
  const held = renderKit(STILL, { table, hits: [{ at: 0, note: 36, velocity: 1 }] }).L;
  const atEnds = renderKit(STILL, { table: list([48, 0, 1, 4, 0, 0, 1, 0.5, 16000, 0.01]), hits: [{ at: 0, note: 36, velocity: 1 }] }).L;
  assert.ok(same(held, atEnds));
});

test('Spread moves every hit within its reach, and the same hits come out the same every run', () => {
  const hits = Array.from({ length: 12 }, (_, i) => ({ at: i * 1000, note: 60, velocity: 1 }));
  const a = renderKit({ spread: 0.7, drift: 0.5 }, { hits, frames: SR / 2 }).L;
  const b = renderKit({ spread: 0.7, drift: 0.5 }, { hits, frames: SR / 2 }).L;
  assert.ok(same(a, b), 'two runs differ');
  const still = renderKit(STILL, { hits, frames: SR / 2 }).L;
  assert.ok(!same(a, still), 'Spread changed nothing');

  // Each hit's settings, read off the voice it was struck on, stay within Spread's reach.
  const synth = new KitSynth(SR);
  synth.setParams({ ...KIT_DEFAULTS, spread: 1, drift: 0, voices: 1 });
  synth.setBend(0);
  const s = 2;
  const stored = KIT_SOUNDS[s];
  const pitches = new Set();
  const L = new Float32Array(BLOCK);
  const R = new Float32Array(BLOCK);
  for (let i = 0; i < 200; i++) {
    synth.queueNoteOn(36 + 12 * s, 1, 0);
    synth.process(L, R, BLOCK);
    const v = synth.voices[0];
    const dp = v.pitch - stored[KIT_FIELDS.indexOf('pitch')];
    assert.ok(Math.abs(dp) <= KIT_SPREAD.pitch + 1e-9, `pitch moved ${dp}`);
    const db = 20 * Math.log10(v.gain / stored[KIT_FIELDS.indexOf('level')]);
    assert.ok(Math.abs(db) <= KIT_SPREAD.level + 1e-9, `level moved ${db} dB`);
    pitches.add(v.pitch.toFixed(4));
  }
  assert.ok(pitches.size > 150, 'every hit its own pitch');
});

test('Drift wanders each sound smoothly over tens of seconds, within its reach, and not at all at zero', () => {
  // A line is smooth, within -1..1, and moves over half a minute.
  for (let s = 0; s < 8; s++) {
    for (let k = 0; k < 5; k++) {
      const line = kitLine(s, k);
      assert.ok(line.spacing >= 4 && line.spacing <= 14);
      let lo = 1;
      let hi = -1;
      let last = kitDrift(line, 0);
      for (let t = 0.01; t < 60; t += 0.01) {
        const y = kitDrift(line, t);
        assert.ok(y >= -1 && y <= 1);
        assert.ok(Math.abs(y - last) < 0.01, `line ${s}.${k} jumps at ${t}s`);
        lo = Math.min(lo, y);
        hi = Math.max(hi, y);
        last = y;
      }
      assert.ok(hi - lo > 0.1, `line ${s}.${k} hardly moves`);
    }
  }
  // The lines are each their own.
  assert.notEqual(kitDrift(kitLine(0, 0), 10), kitDrift(kitLine(1, 0), 10));

  // At zero, a hit twenty seconds in is the hit at the start; with Drift up it is not, and its
  // pitch is within Drift's reach.
  const hit = [{ at: 0, note: 36, velocity: 1 }];
  const early = renderKit(STILL, { hits: hit }).L;
  const late = renderKit(STILL, { hits: hit, startFrames: SR * 20 }).L;
  assert.ok(same(early, late), 'the sound moved with Drift at zero');
  const driftEarly = renderKit({ spread: 0, drift: 1 }, { hits: hit }).L;
  const driftLate = renderKit({ spread: 0, drift: 1 }, { hits: hit, startFrames: SR * 20 });
  assert.ok(!same(driftEarly, driftLate.L), 'Drift changed nothing over twenty seconds');
  const dp = driftLate.synth.voices.find((v) => v.age === 0).pitch - KIT_SOUNDS[0][0];
  assert.ok(Math.abs(dp) <= KIT_DRIFT.pitch + 1e-9);
});

test('velocity scales a hit, and a note off stops nothing', () => {
  const loud = renderKit(STILL, { hits: [{ at: 0, note: 120, velocity: 1 }] }).L;
  const soft = renderKit(STILL, { hits: [{ at: 0, note: 120, velocity: 0.25 }] }).L;
  assert.ok(peak(soft) < peak(loud) * 0.5);
  const synth = new KitSynth(SR);
  synth.setParams({ ...KIT_DEFAULTS, ...STILL });
  synth.setBend(0);
  synth.queueNoteOn(120, 1, 0);
  synth.queueNoteOff(120, 10);
  const L = new Float32Array(BLOCK);
  const R = new Float32Array(BLOCK);
  synth.process(L, R, BLOCK);
  assert.equal(synth.activeVoices, 1);
});

test('two hits on the same sample can be two different sounds', () => {
  const both = renderKit(STILL, { hits: [{ at: 0, note: 36, velocity: 1 }, { at: 0, note: 108, velocity: 1 }] }).L;
  const one = renderKit(STILL, { hits: [{ at: 0, note: 36, velocity: 1 }] }).L;
  const other = renderKit(STILL, { hits: [{ at: 0, note: 108, velocity: 1 }] }).L;
  // The two voices' noise streams are seeded in turn, so the sum is the second render's voice
  // seeded one step on; compare levels, not samples.
  assert.ok(peak(both) > Math.max(peak(one), peak(other)) * 0.9);
  assert.ok(!same(both, one) && !same(both, other));
});

test('Spread and Drift stretch Drop Time as far as they stretch Decay', () => {
  // Struck with what the hit carried: the ratio of Drop Time to Decay is the sound's own.
  const kit = new KitSynth(SR);
  kit.setParams({ ...KIT_DEFAULTS, spread: 1, drift: 1 });
  const seen = [];
  const noteOn = kit.voices[0].constructor.prototype.noteOn;
  for (const v of kit.voices) v.noteOn = function (note, velocity, seed, h, sample, gain) { seen.push({ ...h }); return noteOn.call(this, note, velocity, seed, h, sample, gain); };
  for (let s = 0; s < 8; s++) kit.queueNoteOn(36 + 12 * s, 1, s * 3);
  kit.process(new Float32Array(BLOCK), new Float32Array(BLOCK), BLOCK);
  assert.equal(seen.length, 8);
  seen.forEach((h, s) => {
    const stored = KIT_SOUNDS[s];
    const want = stored[KIT_FIELDS.indexOf('droptime')] / stored[KIT_FIELDS.indexOf('decay')];
    assert.ok(Math.abs(h.droptime / h.decay - want) < 1e-9, `sound ${s + 1}: Drop Time moved with Decay`);
    assert.notEqual(h.decay, stored[KIT_FIELDS.indexOf('decay')], `sound ${s + 1}: Spread moved Decay`);
  });
});
