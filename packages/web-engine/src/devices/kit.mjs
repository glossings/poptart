// The Kit: eight struck sounds on one track, each the Drum's body and noise, every hit a little
// different and every sound slowly wandering.
//
// THE SOUNDS live inside the device, eight of them, each the Drum's sound controls (KIT_FIELDS)
// and a level of its own. The sounds sit an octave apart: sound i is at home on note 36 + 12i (36,
// 48, 60 ... 120), and owns the notes from six below its home to five above it, a fractional note
// as well; the notes below the first sound's are its own, and so are the notes above the last's.
// At its home note a sound is struck as it is stored: the body at middle C plus its Pitch. A note
// off home moves the whole sound by as many semitones - the body's pitch, Noise Tone and Click
// Pitch together, Cutoff left where it is - so transposing a pattern on a Kit moves its pitch
// rather than swapping its sounds. Two hits on the same sample can be two different sounds, which
// one Drum with its controls moved per note could not be.
//
// Sounds is a list: one cycle of a pattern, read value by value, eight sounds of KIT_FIELDS.length
// numbers each in KIT_FIELDS's order, in the Drum's own units (Algorithm by its option's index,
// FM Snap 0 or 1). A value past the end of the list leaves that field of that sound where
// KIT_SOUNDS has it, so a short list sets the first sounds and leaves the rest alone; a value
// outside the Drum's range is held at its end. The fields the Drum's version 2 added (Drop Time
// and the FM group's) sit after the first nineteen and before the level. The list is not kept in
// a song: kit() (pattern-core's kit.mjs) makes it afresh from the sounds' names and settings at
// every evaluation, with these fields in it.
//
// SPREAD gives every hit small random offsets of its own on top of its sound: Pitch, Decay,
// Click, Noise Tone and the sound's level, as far as KIT_SPREAD says at the top. Drop Time is
// stretched as far as Decay is, Spread and Drift both, as the Drop fell with Decay before it had a
// time of its own. The offsets come
// from one xorshift32 stream (the Drum's noise generator) that every hit draws five numbers from,
// so the same hits come out the same on every run and on both engines. At zero every hit is its
// sound exactly.
//
// DRIFT moves each sound's Pitch, Decay, Click, Noise Tone and Material on slow random lines of
// their own, one per sound and field, each taking a new point every 4 to 14 seconds (the line's
// own hash says which) and drawn through them with the filter bank's four-point Hermite, so they
// wander smoothly over tens of seconds, as far as KIT_DRIFT says at the top. The lines are read
// at the strike, where the device is in samples played, as the Resonator's drift lines are, so
// both engines agree. At zero there is no drift.
//
// Spread and Drift are read at the strike, as every sound control of the Drum is. Level and the
// track's bend follow as the hit plays. Velocity, the voices, note offs and character() are the
// Drum's: this is the Drum's synth with the sound picked by the note rather than by its controls.
//
// Translated line for line into native/devices/own/kit.cc for the desktop, and held to it by
// native-device-parity.test.mjs.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';
import { bankHermite, linePoint } from '../dsp/filterbank.mjs';
import { hash32 } from '../dsp/prng.mjs';
import { DRUM, DRUM_HIT_FIELDS, DRUM_VOICES_KNOB, DrumNoise, DrumSynth } from './drum.mjs';

/** What each sound is: the Drum's sound controls by id, and the sound's own level, in this order. */
export const KIT_FIELDS = Object.freeze([
  'pitch', 'material', 'edge', 'decay', 'ring', 'drop', 'click', 'noise', 'noisetone', 'noiselength',
  'noisetail', 'stutter', 'fm', 'fmratio', 'cutoff', 'resonance', 'filtersweep', 'filterdecay', 'drive',
  'droptime', 'fmdecay', 'fmsnap', 'fmfeedback', 'fmnoise', 'fm2', 'fm2ratio', 'algorithm', 'level',
]);
/** How many sounds a Kit holds. */
export const KIT_SOUNDS_COUNT = 8;
/** The first sound's home note; each next sound's is KIT_SOUND_SPACING above it. */
export const KIT_FIRST_NOTE = 36;
export const KIT_SOUND_SPACING = 12;
/** The note every body is struck at, before the sound's Pitch. */
export const KIT_BODY_NOTE = 60;

/** Each field's range: the Drum control's of the same id. */
export const KIT_RANGES = Object.freeze(KIT_FIELDS.map((id) => {
  const p = DRUM.params.find((one) => one.id === id);
  return Object.freeze([p.min, p.max]);
}));

const kitDrumDefault = (id) => DRUM.params.find((p) => p.id === id).default;

/** A sound as KIT_FIELDS numbers: the Drum's defaults with these changed. */
const kitSoundOf = (changes) => Object.freeze(KIT_FIELDS.map((id) => (id in changes ? changes[id] : kitDrumDefault(id))));

/**
 * The sounds a Kit plays until a list says otherwise, by note from 36: a low boom, a rim, a
 * snare, a clap, a clave, a tom, a wood block and a conga - the Drum's presets of those names,
 * each at a level of its own.
 */
export const KIT_SOUNDS = Object.freeze([
  kitSoundOf({ ...DRUM.presets.boom, level: 0.9 }),
  kitSoundOf({ ...DRUM.presets.rim, level: 0.6 }),
  kitSoundOf({ ...DRUM.presets.snare, level: 0.7 }),
  kitSoundOf({ ...DRUM.presets.clap, level: 0.7 }),
  kitSoundOf({ ...DRUM.presets.clave, level: 0.5 }),
  kitSoundOf({ ...DRUM.presets.midtom, level: 0.8 }),
  kitSoundOf({ ...DRUM.presets.woodblock, level: 0.5 }),
  kitSoundOf({ ...DRUM.presets.conga, level: 0.8 }),
]);

/**
 * Spread at one: how far each hit is moved, either way at most. Pitch in semitones, Decay and
 * Noise Tone in octaves, Click in its own units, the level in decibels.
 */
export const KIT_SPREAD = Object.freeze({ pitch: 1.5, decay: 0.4, click: 0.2, noisetone: 0.5, level: 3 });
/** Drift at one: how far each sound wanders, either way at most, in the same units (Material in its own). */
export const KIT_DRIFT = Object.freeze({ pitch: 2, decay: 0.5, click: 0.25, noisetone: 0.75, material: 0.2 });
/** The fields Drift moves, in the order their lines are numbered. */
const KIT_DRIFTED = ['pitch', 'decay', 'click', 'noisetone', 'material'];
/** A drift line takes a new point every this many seconds, plus up to KIT_DRIFT_SPAN_SEC more. */
export const KIT_DRIFT_MIN_SEC = 4;
export const KIT_DRIFT_SPAN_SEC = 10;
/** Where Spread's stream starts. */
const KIT_SPREAD_SEED = 0x2f6b1d93;

// Each field's place in KIT_FIELDS.
const KIT_F = Object.fromEntries(KIT_FIELDS.map((id, i) => [id, i]));
const KIT_F_LEVEL = KIT_F.level;

/** The sound a note plays, 0..7: the one whose home it is nearest, six below to five above. */
export function kitSound(note) {
  const x = note - (KIT_FIRST_NOTE - KIT_SOUND_SPACING / 2);
  let s = Math.floor(x / KIT_SOUND_SPACING);
  // Checked by multiplying back, which is exact: the desktop's build may divide by multiplying by
  // the reciprocal, which can put a note on a home a hair below it and in the sound before.
  if (x - KIT_SOUND_SPACING * s >= KIT_SOUND_SPACING) s += 1;
  else if (x - KIT_SOUND_SPACING * s < 0) s -= 1;
  return s < 0 ? 0 : (s > KIT_SOUNDS_COUNT - 1 ? KIT_SOUNDS_COUNT - 1 : s);
}

/** How far a note is from sound `s`'s home, in semitones. */
export function kitOffset(note, s) {
  return note - (KIT_FIRST_NOTE + KIT_SOUND_SPACING * s);
}

/**
 * Field `f` of sound `s` from a Sounds list (`table`, its [start, end, value] triples, or null):
 * the list's value where it reaches that far and is a number, held to the field's range, and
 * KIT_SOUNDS's otherwise.
 */
export function kitValue(table, s, f) {
  const t = 3 * (s * KIT_FIELDS.length + f) + 2;
  const v = table !== null && t < table.length ? table[t] : NaN;
  if (!Number.isFinite(v)) return KIT_SOUNDS[s][f];
  const r = KIT_RANGES[f];
  return v < r[0] ? r[0] : (v > r[1] ? r[1] : v);
}

/** Drift line `k` of sound `s`: its seed, how many seconds between its points, and where it starts. */
export function kitLine(s, k) {
  const seed = hash32((0x6b1d5e37 + Math.imul(s * KIT_DRIFTED.length + k, 0x85ebca6b)) >>> 0);
  const spacing = KIT_DRIFT_MIN_SEC + KIT_DRIFT_SPAN_SEC * (hash32((seed ^ 0x2545f491) >>> 0) / 4294967296);
  const offset = hash32((seed ^ 0x68e31da4) >>> 0) / 4294967296;
  return { seed, spacing, offset };
}

/** Where a drift line is at `sec` seconds, -1..1. */
export function kitDrift(line, sec) {
  const pos = sec / line.spacing + line.offset;
  const j = Math.floor(pos);
  const y = 2 * bankHermite(linePoint(line.seed, j - 1), linePoint(line.seed, j), linePoint(line.seed, j + 1), linePoint(line.seed, j + 2), pos - j) - 1;
  return y < -1 ? -1 : (y > 1 ? 1 : y);
}

/** Click Pitch's range: a sound does not store it (it is 0, the Drum's default), but a note off home moves it. */
const KIT_CLICK_PITCH_RANGE = (() => {
  const p = DRUM.params.find((one) => one.id === 'clickpitch');
  return Object.freeze([p.min, p.max]);
})();

const kitClamp = (x, r) => (x < r[0] ? r[0] : (x > r[1] ? r[1] : x));

const KIT_GROUP_SOUNDS = 'Sounds';
const KIT_GROUP_VOICE = 'Voice';

export const KIT = defineDevice({
  id: 'Kit',
  kind: 'synth',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-kit',
  description: 'Eight struck sounds on one track, each the Drum\'s body and noise: one sound an octave from 36 up, the note off its home transposing it, every hit a little different and every sound slowly wandering.',
  channels: { in: 0, out: 2 },
  params: [
    { id: 'sounds', name: 'Sounds', default: 0, options: ['default'], takes: 'list', saved: false, rate: 'k', group: KIT_GROUP_SOUNDS,
      description: 'The eight sounds: one cycle of a pattern read value by value, twenty-eight a sound: twenty-seven of the Drum\'s settings and a level. A short list leaves the sounds it does not reach as they are.' },
    { id: 'spread', latch: true, name: 'Spread', min: 0, max: 1, default: 0.2, group: KIT_GROUP_SOUNDS,
      description: 'How different each hit is from the last: its pitch, decay, click, noise tone and level moved a little at random.' },
    { id: 'drift', latch: true, name: 'Drift', min: 0, max: 1, default: 0.2, group: KIT_GROUP_SOUNDS,
      description: 'How far each sound wanders over the bars: its pitch, decay, click, noise tone and material on slow lines of their own.' },
    { id: 'level', name: 'Level', min: 0, max: 1, default: 0.7, group: KIT_GROUP_VOICE },
    { id: 'voices', name: 'Voices', min: 1, open: true, uiMax: DRUM_VOICES_KNOB, default: 8, step: 1, rate: 'k', ui: 'number', group: KIT_GROUP_VOICE,
      description: 'How many hits ring at once. A hit past that takes the oldest one\'s place.' },
  ],
  panel: { rows: [[KIT_GROUP_SOUNDS], [KIT_GROUP_VOICE]] },
});

export class KitSynth extends DrumSynth {
  constructor(sampleRate) {
    super(sampleRate, KIT);
    // The Sounds lists, by option slot (see the engines' list path).
    this.tables = [];
    // Samples played before this block: where the drift lines are read.
    this.frames = 0;
    this.spreadRng = new DrumNoise();
    this.spreadRng.seed(KIT_SPREAD_SEED);
    this.lines = Array.from({ length: KIT_SOUNDS_COUNT }, (_, s) => KIT_DRIFTED.map((_, k) => kitLine(s, k)));
    // Every Drum control a hit is struck with that a sound does not set: the Drum's default.
    for (const id of DRUM_HIT_FIELDS) this.hit[id] = kitDrumDefault(id);
  }

  /** A Sounds list, already in its option slot. */
  loadShape(paramId, index, table) {
    if (paramId === 'sounds') this.tables[index] = table;
  }

  /** Starts a hit of the sound the note picks, struck with Spread and Drift at sample `j`. */
  startNote(note, velocity, j) {
    const voice = this.allocate();
    voice.age = this.clock++;
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    const p = this.state.values;
    const slot = Math.round(at(p.sounds, j));
    const table = slot >= 1 ? (this.tables[slot] ?? null) : null;
    const s = kitSound(note);
    const hit = this.hit;
    for (let f = 0; f < KIT_F_LEVEL; f++) hit[KIT_FIELDS[f]] = kitValue(table, s, f);
    let level = kitValue(table, s, KIT_F_LEVEL);
    // The note off the sound's home moves the whole sound: the body, the noise and the click.
    const offset = kitOffset(note, s);
    hit.pitch += offset;
    hit.noisetone *= Math.pow(2, offset / 12);
    hit.clickpitch = kitClamp(offset, KIT_CLICK_PITCH_RANGE);
    // Spread: five draws a hit, whatever it is set to, so the stream does not move with it.
    const spread = Math.min(1, Math.max(0, at(p.spread, j)));
    const rng = this.spreadRng;
    const r0 = rng.white();
    const r1 = rng.white();
    const r2 = rng.white();
    const r3 = rng.white();
    const r4 = rng.white();
    let pitch = hit.pitch + spread * KIT_SPREAD.pitch * r0;
    let decay = hit.decay * Math.pow(2, spread * KIT_SPREAD.decay * r1);
    let click = hit.click + spread * KIT_SPREAD.click * r2;
    let tone = hit.noisetone * Math.pow(2, spread * KIT_SPREAD.noisetone * r3);
    level *= Math.pow(10, (spread * KIT_SPREAD.level * r4) / 20);
    let material = hit.material;
    // Drift: where this sound's lines are at the strike.
    const drift = Math.min(1, Math.max(0, at(p.drift, j)));
    if (drift > 0) {
      const sec = (this.frames + j) / this.sampleRate;
      const lines = this.lines[s];
      pitch += drift * KIT_DRIFT.pitch * kitDrift(lines[0], sec);
      decay *= Math.pow(2, drift * KIT_DRIFT.decay * kitDrift(lines[1], sec));
      click += drift * KIT_DRIFT.click * kitDrift(lines[2], sec);
      tone *= Math.pow(2, drift * KIT_DRIFT.noisetone * kitDrift(lines[3], sec));
      material += drift * KIT_DRIFT.material * kitDrift(lines[4], sec);
    }
    hit.pitch = kitClamp(pitch, KIT_RANGES[KIT_F.pitch]);
    // Drop Time stretched as far as Decay was.
    const stored = hit.decay;
    hit.decay = kitClamp(decay, KIT_RANGES[KIT_F.decay]);
    hit.droptime = kitClamp(hit.droptime * (hit.decay / stored), KIT_RANGES[KIT_F.droptime]);
    hit.click = kitClamp(click, KIT_RANGES[KIT_F.click]);
    hit.noisetone = kitClamp(tone, KIT_RANGES[KIT_F.noisetone]);
    hit.material = kitClamp(material, KIT_RANGES[KIT_F.material]);
    voice.noteOn(KIT_BODY_NOTE, velocity, this.seed, hit, null, level);
  }

  /** Renders one block (DrumSynth's), then counts it. */
  process(outL, outR, count) {
    super.process(outL, outR, count);
    this.frames += count;
  }
}
