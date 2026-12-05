// The FM synth: eight operators and a modulation matrix.
//
// No fixed algorithms. Every operator can modulate every operator, itself included, by an
// amount in the matrix, and every operator has a level of its own to the output - so the classic
// algorithms are settings of the matrix rather than a list to pick from, and anything in
// between them is a setting too. Phase modulation throughout, which is what every FM synth
// since the first has actually done: the modulator is added to the carrier's phase, so the
// pitch stays put and the sidebands stay harmonic at any depth.
//
// Each operator is a ratio of the note (or a fixed frequency), a wave, a level and its own
// envelope. The matrix is a figure on the panel - sixty-four cells is a picture, not a rack of
// knobs - and its cells are ordinary parameters underneath, so `.param("Mod 2 to 1", …)` and an
// `env()` on it work like any other control.
//
// CHARACTER (dsp/character.mjs) treats each of the eight operators as an oscillator of its own:
// each wanders and sits off tune on its own, and each operator's envelope has its own tolerance
// on its stage times. An operator on the note takes the keyboard's tracking error; a fixed one
// does not follow the keyboard, so it takes the wander and the tolerance and no tracking. With it
// on the operators run free from 150 Hz up, and below that a note starts every operator at the
// beginning of its cycle, so a bass note hits the same way every time. There is no filter.

import { defineDevice } from '../descriptor.mjs';
import { Adsr } from '../dsp/adsr.mjs';
import { midiToHz } from '../dsp/voice.mjs';
import { Character, CharacterVoice, characterTrackCents } from '../dsp/character.mjs';
import { LivePitch, sweepFactor, sweepNext } from '../dsp/livepitch.mjs';

export const OPS = 8;
/** How far the Voices knob reaches, which is no most (see the Wavetable's VOICES_KNOB). It stopped at 12 before. */
export const FM_VOICES_KNOB = 128;

const WAVES = Object.freeze(['sine', 'triangle', 'saw', 'square']);
const FM_TWO_PI = Math.PI * 2;
/** How long a slide glides with Glide at zero, as the glide's time constant: most of the way in 66 ms, as the Acid synth's Slide. */
export const FM_SLIDE_SEC = 0.022;

const opSeconds = (id, name, def, group, max = 10) => ({
  id, name, min: 0, max, default: def, unit: 's', curve: 'pow', curveExp: 3, group,
});

function opParams(n) {
  const p = `op${n}`;
  const group = `Op ${n}`;
  return [
    { id: `${p}.level`, name: `Op ${n} Level`, min: 0, max: 1, default: n === 1 ? 0.8 : 0, group,
      description: 'How much of this operator reaches the output. An operator that only modulates others sits at zero.' },
    { id: `${p}.ratio`, name: `Op ${n} Ratio`, min: 0.25, max: 32, default: 1, unit: 'x', curve: 'exp', decimals: 2, group,
      description: 'The operator\'s frequency as a multiple of the note. Whole numbers are harmonic.' },
    { id: `${p}.detune`, name: `Op ${n} Detune`, min: -100, max: 100, default: 0, step: 1, unit: 'ct', ui: 'number', group },
    { id: `${p}.fixed`, name: `Op ${n} Fixed`, min: 0, max: 1, default: 0, ui: 'toggle', rate: 'k', group,
      description: 'Ignore the note: the ratio times a hundred Hertz, whatever is played.' },
    { id: `${p}.wave`, name: `Op ${n} Wave`, default: 0, options: [...WAVES], rate: 'k', group },
    opSeconds(`${p}.attack`, `Op ${n} Attack`, 0.005, group),
    opSeconds(`${p}.decay`, `Op ${n} Decay`, 0.3, group),
    { id: `${p}.sustain`, name: `Op ${n} Sustain`, min: 0, max: 1, default: 0.7, group },
    opSeconds(`${p}.release`, `Op ${n} Release`, 0.3, group),
    { id: `${p}.velocity`, name: `Op ${n} Vel > Level`, min: 0, max: 1, default: 0.5, group,
      description: 'How much velocity sets this operator\'s level. Zero plays it at full level on every note; one follows velocity all the way.' },
  ];
}

function matrixParams() {
  const out = [];
  for (let from = 1; from <= OPS; from++) {
    for (let to = 1; to <= OPS; to++) {
      out.push({
        id: `mod.${from}.${to}`, name: `Mod ${from} to ${to}`, min: 0, max: 1, default: 0, group: 'Matrix',
        description: from === to
          ? `Operator ${from}'s feedback: how much it modulates its own phase, which is how a sine turns into a saw.`
          : `How much operator ${from} modulates operator ${to}'s phase.`,
      });
    }
  }
  return out;
}

const matrixRoles = {};
for (let from = 1; from <= OPS; from++) {
  for (let to = 1; to <= OPS; to++) matrixRoles[`m${from}.${to}`] = `mod.${from}.${to}`;
}
for (let n = 1; n <= OPS; n++) matrixRoles[`level${n}`] = `op${n}.level`;

const opFigures = [];
for (let n = 1; n <= OPS; n++) {
  opFigures.push({
    id: `op${n}.env`,
    kind: 'adsr',
    group: `Op ${n}`,
    title: 'envelope',
    description: `Operator ${n}'s envelope. Drag a point for its stage, the plateau for the sustain. Shift-drag the decay point to move it along one axis.`,
    params: { attack: `op${n}.attack`, decay: `op${n}.decay`, sustain: `op${n}.sustain`, release: `op${n}.release` },
    subsumes: ['attack', 'decay', 'sustain', 'release'],
  });
}

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const FMSYNTH_PRESETS = Object.freeze({
  epiano: { 'op1.decay': 2.5, 'op1.sustain': 0.15, 'op1.release': 0.5, 'op2.decay': 1.2, 'op2.sustain': 0.1, 'mod.2.1': 0.12, 'op3.level': 0.25, 'op3.decay': 0.8, 'op3.sustain': 0, 'op4.ratio': 14, 'op4.decay': 0.12, 'op4.sustain': 0, 'mod.4.3': 0.15, 'op1.velocity': 0.7, 'op2.velocity': 0.9 },
  bell: { 'op1.decay': 4, 'op1.sustain': 0, 'op1.release': 2, 'op2.ratio': 3.5, 'op2.decay': 3, 'op2.sustain': 0, 'op2.release': 2, 'mod.2.1': 0.3, 'op3.level': 0.3, 'op3.ratio': 2, 'op3.decay': 2.5, 'op3.sustain': 0, 'op3.release': 1.5, 'op4.ratio': 5.19, 'op4.decay': 1.5, 'op4.sustain': 0, 'mod.4.3': 0.25 },
  bass: { 'op1.sustain': 1, 'op1.release': 0.08, 'op1.velocity': 0.2, 'op2.decay': 0.25, 'op2.sustain': 0.3, 'op2.release': 0.08, 'mod.2.1': 0.3, 'mod.2.2': 0.06 },
  brass: { 'op1.attack': 0.03, 'op1.sustain': 0.9, 'op1.release': 0.15, 'op2.attack': 0.09, 'op2.decay': 0.4, 'op2.release': 0.15, 'mod.2.1': 0.4, 'mod.2.2': 0.05 },
  pluck: { 'op1.decay': 0.6, 'op1.sustain': 0, 'op2.ratio': 3, 'op2.decay': 0.15, 'op2.sustain': 0, 'mod.2.1': 0.5, 'mod.2.2': 0.05 },
  metal: { 'op1.decay': 0.9, 'op1.sustain': 0, 'op1.release': 0.6, 'op2.ratio': 1.41, 'op2.decay': 0.6, 'op2.sustain': 0, 'op2.release': 0.4, 'mod.2.1': 0.55, 'op3.ratio': 2.73, 'op3.decay': 0.4, 'op3.sustain': 0, 'mod.3.2': 0.5 },
  organ: { 'op1.level': 0.45, 'op1.sustain': 1, 'op1.release': 0.06, 'op1.velocity': 0, 'op2.level': 0.35, 'op2.ratio': 2, 'op2.sustain': 1, 'op2.release': 0.06, 'op2.velocity': 0, 'op3.level': 0.25, 'op3.ratio': 3, 'op3.sustain': 1, 'op3.release': 0.06, 'op3.velocity': 0, 'op4.level': 0.3, 'op4.ratio': 0.5, 'op4.sustain': 1, 'op4.release': 0.06, 'op4.velocity': 0, 'op5.level': 0.2, 'op5.ratio': 4, 'op5.decay': 0.15, 'op5.sustain': 0, 'op5.velocity': 0 },
  mallet: { 'op1.decay': 0.45, 'op1.sustain': 0, 'op2.ratio': 4, 'op2.decay': 0.03, 'op2.sustain': 0, 'mod.2.1': 0.12, 'op3.level': 0.35, 'op3.ratio': 4, 'op3.decay': 0.12, 'op3.sustain': 0, 'op3.release': 0.1 },
});

export const FMSYNTH = defineDevice({
  id: 'FM',
  kind: 'synth',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-fm',
  description: 'Eight operators and a modulation matrix: every operator can modulate every other and itself, each with its own ratio, wave and envelope, so an algorithm is a setting rather than a choice.',
  channels: { in: 0, out: 2 },
  params: [
    ...opParams(1), ...opParams(2), ...opParams(3), ...opParams(4),
    ...opParams(5), ...opParams(6), ...opParams(7), ...opParams(8),
    ...matrixParams(),
    { id: 'depth', name: 'Depth', min: 0, max: 1, default: 0.5, group: 'Voice',
      description: 'Scales the whole matrix at once: how hard everything modulates.' },
    { id: 'sweep', name: 'Sweep', min: -48, max: 48, default: 0, unit: 'st', group: 'Voice',
      description: 'How far from its pitch each note starts, in semitones: above it, or below it under zero. It glides there over Sweep time. A fixed operator holds its frequency.' },
    { id: 'sweeptime', name: 'Sweep time', min: 0.001, max: 2, default: 0.05, unit: 's', curve: 'pow', curveExp: 3, group: 'Voice',
      description: 'How long a note takes to sweep onto its pitch.' },
    { id: 'glide', name: 'Glide', min: 0, max: 5, default: 0, unit: 's', curve: 'pow', curveExp: 3, group: 'Voice' },
    { id: 'level', name: 'Level', min: 0, max: 1, default: 0.6, group: 'Voice' },
    { id: 'voices', name: 'Voices', min: 1, open: true, uiMax: FM_VOICES_KNOB, legacyMax: 12, default: 8, step: 1, rate: 'k', ui: 'number', group: 'Voice' },
  ],
  figures: [
    ...opFigures,
    {
      id: 'matrix',
      kind: 'matrix',
      ops: OPS,
      group: 'Matrix',
      // No title: it sits under the Matrix heading, which has named it already.
      title: '',
      description: 'Rows modulate columns: the cell in row 2, column 1 is how much operator 2 bends operator 1. The last column is each operator\'s level to the output. Drag a cell up and down.',
      params: matrixRoles,
      subsumes: Object.keys(matrixRoles).filter((r) => r.startsWith('m')),
    },
  ],
  // THE MATRIX FIRST. It is what the synth IS - the operators are eight copies of the same few
  // controls, and which of them is modulating which is the thing somebody needs to see before any
  // of those controls mean anything. Underneath it, the operators in two rows of four.
  panel: { width: 980, rows: [['Matrix', 'Voice'], ['Op 1', 'Op 2', 'Op 3', 'Op 4'], ['Op 5', 'Op 6', 'Op 7', 'Op 8']] },
  presets: FMSYNTH_PRESETS,
});

/** A wave at a phase in cycles, in -1..1, cheap enough for eight of them per sample per voice. */
function wave(shape, phase) {
  const p = phase - Math.floor(phase);
  switch (shape) {
    case 1: return p < 0.5 ? p * 4 - 1 : 3 - p * 4;
    case 2: return p * 2 - 1;
    case 3: return p < 0.5 ? 1 : -1;
    default: return Math.sin(FM_TWO_PI * p);
  }
}

/**
 * A ratio as written, to six significant figures. A ratio reaches the synth as a position on its
 * knob's curve, and a position is a 32-bit float on both engines - so "2x" or a preset's 3.5 comes
 * back a few parts in ten million off, and an operator meant to be harmonic beats slowly against
 * the note. Rounded here, at the end of each block the ramp aims at (never per sample, so a swept
 * ratio is not stepped), it lands on the number written. A millionth is far below hearing, and
 * the arithmetic is fm.cc's exactly, so the two engines land on the same bits.
 */
export function exactRatio(v) {
  const s = v < 1 ? 1e6 : v < 10 ? 1e5 : 1e4;
  return Math.floor(v * s + 0.5) / s;
}

/**
 * Values that reach their new setting ACROSS a block rather than at its edge.
 *
 * A matrix cell, an operator's level and ratio, and the depth are all read on every sample of
 * every voice, and all of them arrive once a block. Taking the new number at the block boundary
 * steps the value a hundred and fifty times a second, and a stepped modulation index is not a quiet
 * imperfection: it puts sidebands either side of everything sounding, at the block rate and its
 * multiples, which is a buzz riding the note for as long as the control is moving. It is at its
 * worst exactly when somebody is dragging a cell to find a sound.
 *
 * So each entry keeps where the block STARTS, where it should end, and the increment between -
 * and `moving` lists the few entries that are actually going anywhere, so a still matrix costs
 * one comparison per entry per block and nothing at all per sample.
 */
class Ramped {
  constructor(n, fill = 0) {
    this.value = new Float64Array(n).fill(fill);
    this.target = new Float64Array(n).fill(fill);
    this.step = new Float64Array(n);
    this.moving = [];
  }

  /** Where entry `i` should be by the end of the block. */
  aim(i, target) {
    if (Number.isFinite(target)) this.target[i] = target;
  }

  /** Works out this block's per-sample increments, and which entries have one. */
  begin(samples) {
    this.moving.length = 0;
    for (let i = 0; i < this.value.length; i++) {
      const d = this.target[i] - this.value[i];
      if (d === 0) { this.step[i] = 0; continue; }
      this.step[i] = samples > 0 ? d / samples : 0;
      this.moving.push(i);
    }
  }

  /** After the block, every entry is exactly where it was aimed - no drift over a long sweep. */
  commit() {
    for (let r = 0; r < this.moving.length; r++) this.value[this.moving[r]] = this.target[this.moving[r]];
    this.moving.length = 0;
  }

  /** Entry `i` at sample `t` of the block. */
  at(i, t) {
    return this.value[i] + this.step[i] * t;
  }
}

/** The per-block snapshot of every control, unpacked into arrays the voices index by operator. */
class FmParams {
  constructor() {
    this.detune = new Float64Array(OPS);
    this.fixed = new Uint8Array(OPS);
    this.wave = new Uint8Array(OPS);
    this.attack = new Float64Array(OPS).fill(0.005);
    this.decay = new Float64Array(OPS).fill(0.3);
    this.sustain = new Float64Array(OPS).fill(0.7);
    this.release = new Float64Array(OPS).fill(0.3);
    this.velocity = new Float64Array(OPS).fill(0.5);
    // The four that are read per sample, and so are ramped across the block. A ratio stepped at
    // the block edge is a pitch stepped at the block rate: a zipper on every sweep of it.
    this.matrix = new Ramped(OPS * OPS);
    this.level = new Ramped(OPS);
    this.ratio = new Ramped(OPS, 1);
    // Until the first block, a ratio, a level, a matrix cell and the depth are not yet anywhere to ramp from:
    // they start where they are set, or a fresh device's first note would sweep up from 1x - a
    // chirp - and fade in from silence.
    this.started = false;
    this.depth = new Ramped(1, 0.5);
    this.glide = 0;
    this.sweep = 0;       // Sweep (see dsp/livepitch.mjs)
    this.sweepTime = 0.05;
    this.out = 0.6;
    this.outA = null;
    // The track's bend in semitones, and while it moves, the frequency ratio it makes per sample
    // - worked out once a block for every voice (see FmSynth#setBend). Null while it is still.
    this.bend = 0;
    this.bendRatio = new Float32Array(128);
    this.bendRatioA = null;
  }

  /** Called once per block, with the whole block's length, before any voice renders. */
  beginBlock(samples) {
    if (!this.started) {
      this.ratio.value.set(this.ratio.target);
      this.level.value.set(this.level.target);
      this.matrix.value.set(this.matrix.target);
      this.depth.value.set(this.depth.target);
      this.started = true;
    }
    this.matrix.begin(samples);
    this.level.begin(samples);
    this.ratio.begin(samples);
    this.depth.begin(samples);
  }

  /** And once after, so the next block starts where this one finished. */
  commitBlock() {
    this.matrix.commit();
    this.level.commit();
    this.ratio.commit();
    this.depth.commit();
  }
}

class FmVoice {
  constructor(sampleRate, character, slot) {
    this.sampleRate = sampleRate;
    this.character = character;
    this.cv = new CharacterVoice(character, slot, OPS);
    this.phase = new Float64Array(OPS);
    this.last = new Float64Array(OPS);
    // Scratch for the controls that are being moved: a voice follows the ramp into its own copy
    // rather than advancing the shared one, which the next voice of the block would then read
    // already spent.
    this.mtx = new Float64Array(OPS * OPS);
    this.lvl = new Float64Array(OPS);
    this.inc = new Float64Array(OPS);    // each operator's phase step this block
    this.incBase = new Float64Array(OPS); // and what it is made of, for a ratio that moves:
    this.incTune = new Float64Array(OPS); // the base frequency and the tuning it is multiplied by
    this.envs = Array.from({ length: OPS }, () => new Adsr(sampleRate));
    this.live = new LivePitch(sampleRate);
    this.id = 0; // the id the note came with (see dsp/livepitch.mjs), or 0
    this.note = -1;
    this.velocity = 1;
    this.age = 0;
    this.releasing = false;
    this.targetHz = 440;
    this.currentHz = 440;
    this.sweep = 0;      // how far from the note the voice still is, in semitones (Sweep)
    this.sweepK = 1;
  }

  get active() { return this.envs.some((e) => e.active); }

  noteOn(note, velocity, p, glideFrom, id = 0) {
    this.note = note;
    this.id = id;
    this.live.reset();
    this.velocity = velocity;
    this.releasing = false;
    this.targetHz = midiToHz(note);
    this.sliding = false;
    this.currentHz = glideFrom != null && p.glide > 0 ? glideFrom : this.targetHz;
    this.sweep = Number.isFinite(p.sweep) ? p.sweep : 0;
    this.sweepK = sweepFactor(p.sweepTime, this.sampleRate);
    this.phase.fill(0);
    this.last.fill(0);
    if (this.character.on) {
      // Every note restarts the operators, so every note is a fresh start for character too.
      this.cv.noteOn(note);
      const hz = this.targetHz;
      for (let o = 0; o < OPS; o++) this.phase[o] = this.cv.phase(o, hz, 0);
    }
    for (const e of this.envs) e.gateOn(true);
  }

  /** A slide into `note`: the pitch glides there over Glide, the envelopes carry on (see Sig#slide). */
  slideTo(note, id = 0) {
    this.note = note;
    this.id = id;
    this.live.reset();
    this.targetHz = midiToHz(note);
    this.sliding = true; // with Glide at zero it still glides, over FM_SLIDE_SEC
    if (this.releasing) {
      this.releasing = false;
      for (const e of this.envs) e.resume();
    }
  }

  noteOff() {
    this.releasing = true;
    for (const e of this.envs) e.gateOff();
  }

  process(outL, outR, count, offset, p) {
    if (!this.active) return;
    const glide = p.glide > 0 ? p.glide : this.sliding ? FM_SLIDE_SEC : 0;
    if (glide > 0 && this.currentHz !== this.targetHz) {
      const k = 1 - Math.exp(-(count / this.sampleRate) / Math.max(1e-4, glide));
      this.currentHz += (this.targetHz - this.currentHz) * k;
      if (Math.abs(this.currentHz - this.targetHz) < 0.01) this.currentHz = this.targetHz;
    } else {
      this.currentHz = this.targetHz;
    }
    // A held note's moved pitch (dsp/livepitch.mjs), read once a call as the glide is.
    const live = this.live.value;
    this.live.skip(count);
    const hz = live !== 0 ? this.currentHz * Math.pow(2, live / 12) : this.currentHz;
    const inc = this.inc;
    // Character: each operator's offset for this call, and its envelope's tolerance. A fixed
    // operator does not follow the keyboard, so the tracking share comes back off it.
    const on = this.character.on;
    const cv = this.cv;
    let track = 0;
    if (on) {
      const playing = 69 + 12 * Math.log2(this.currentHz / 440) + live + this.sweep + p.bend;
      cv.skip(count, playing);
      const amount = this.character.tracking;
      track = amount > 0 ? amount * characterTrackCents(playing) : 0;
    }
    for (let o = 0; o < OPS; o++) {
      // A fixed operator holds its frequency; the rest follow the note, bent - by the block's
      // bend while it is still, per sample below while it moves.
      const base = p.fixed[o] ? 100 : hz * (p.bendRatioA === null && p.bend ? Math.pow(2, p.bend / 12) : 1);
      // Off, the arithmetic is written exactly as it was without character (see fm.cc, where the
      // compiler would otherwise be free to arrange it differently).
      if (on) {
        const oc = p.fixed[o] ? cv.cents[o] - track : cv.cents[o];
        const tune = Math.pow(2, (p.detune[o] + oc) / 1200);
        inc[o] = (base * p.ratio.value[o] * tune) / this.sampleRate;
        this.incBase[o] = base; this.incTune[o] = tune;
        const es = cv.envScale[o];
        this.envs[o].setStages(p.attack[o] * es, p.decay[o] * es, p.sustain[o], p.release[o] * es, -4, -4, -4);
      } else {
        const tune = Math.pow(2, p.detune[o] / 1200);
        inc[o] = (base * p.ratio.value[o] * tune) / this.sampleRate;
        this.incBase[o] = base; this.incTune[o] = tune;
        this.envs[o].setStages(p.attack[o], p.decay[o], p.sustain[o], p.release[o], -4, -4, -4);
      }
    }
    const vel = this.velocity;
    const bendRatioA = p.bendRatioA;

    // A still control is read straight out of the block's values; one that is moving is followed
    // per sample. `moving` is almost always empty - nothing is being dragged, nothing is being
    // modulated - so the arrays below are the parameters themselves and this costs nothing.
    const mMoving = p.matrix.moving;
    const lMoving = p.level.moving;
    const rMoving = p.ratio.moving;
    const incBase = this.incBase;
    const incTune = this.incTune;
    const dMoving = p.depth.moving.length > 0;
    const matrix = mMoving.length ? this.mtx : p.matrix.value;
    const level = lMoving.length ? this.lvl : p.level.value;
    if (mMoving.length) matrix.set(p.matrix.value);
    if (lMoving.length) level.set(p.level.value);

    for (let i = 0; i < count; i++) {
      // Where this sample sits in the WHOLE block, not in this piece of it: the block is cut at
      // every note edge, and a ramp that restarted at each cut would step at the cuts instead.
      const t = offset + i;
      for (let r = 0; r < mMoving.length; r++) matrix[mMoving[r]] = p.matrix.at(mMoving[r], t);
      for (let r = 0; r < lMoving.length; r++) level[lMoving[r]] = p.level.at(lMoving[r], t);
      // A moving ratio moves the phase step, so the phase itself stays continuous.
      for (let r = 0; r < rMoving.length; r++) {
        const o = rMoving[r];
        inc[o] = (incBase[o] * p.ratio.at(o, t) * incTune[o]) / this.sampleRate;
      }
      const depth = (dMoving ? p.depth.at(0, t) : p.depth.value[0]) * 4;
      let bent = bendRatioA === null ? 1 : bendRatioA[t];
      // A sweep under way, per sample, on the operators that follow the note.
      if (this.sweep !== 0) {
        bent *= Math.pow(2, this.sweep / 12);
        this.sweep = sweepNext(this.sweep, this.sweepK);
      }

      let sum = 0;
      for (let o = 0; o < OPS; o++) {
        const env = this.envs[o].next() * (1 - p.velocity[o] + p.velocity[o] * vel);
        // The phase this operator reads: its own, plus everything modulating it from the last
        // sample - itself included, which is the matrix's diagonal: an operator's feedback.
        let mod = 0;
        const row = o;
        for (let from = 0; from < OPS; from++) {
          const amount = matrix[from * OPS + row];
          if (amount > 0) mod += amount * depth * this.last[from];
        }
        const v = wave(p.wave[o], this.phase[o] + mod) * env;
        this.last[o] = v;
        this.phase[o] += p.fixed[o] ? inc[o] : inc[o] * bent;
        if (this.phase[o] >= 1) this.phase[o] -= 1;
        sum += v * level[o];
      }
      const g = (p.outA ? p.outA[offset + i] : p.out) * 0.5;
      outL[i] += sum * g;
      outR[i] += sum * g;
    }
  }
}

export class FmSynth {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.params = new FmParams();
    this.character = new Character(sampleRate);
    this.voices = Array.from({ length: 12 }, (_, i) => new FmVoice(sampleRate, this.character, i)); // as the Wavetable's
    this.voiceCount = 8;
    this.clock = 0;
    this.events = [];
  }

  /** Fills the struct from a `{ id: value }` map in real units; arrays are read at their head. */
  setParams(values) {
    const p = this.params;
    const num = (v) => (typeof v === 'number' ? v : v?.length ? v[0] : undefined);
    // The END of a block of values, for a control that is ramped to where it has got to rather
    // than jumped to where it started.
    const last = (v) => (typeof v === 'number' ? v : v?.length ? v[v.length - 1] : undefined);
    for (let o = 0; o < OPS; o++) {
      const id = `op${o + 1}`;
      const read = (key, into) => { const v = num(values[`${id}.${key}`]); if (Number.isFinite(v)) into[o] = v; };
      read('detune', p.detune);
      read('attack', p.attack); read('decay', p.decay);
      read('sustain', p.sustain); read('release', p.release); read('velocity', p.velocity);
      // The ramped ones are AIMED rather than set, at where the block ends: a signal driving one
      // arrives as a whole block of values, and the last of them is where it has got to.
      p.level.aim(o, last(values[`${id}.level`]));
      p.ratio.aim(o, exactRatio(last(values[`${id}.ratio`])));
      const fixed = num(values[`${id}.fixed`]); if (Number.isFinite(fixed)) p.fixed[o] = fixed >= 0.5 ? 1 : 0;
      const w = num(values[`${id}.wave`]); if (Number.isFinite(w)) p.wave[o] = Math.round(w);
      for (let t = 0; t < OPS; t++) p.matrix.aim(o * OPS + t, last(values[`mod.${o + 1}.${t + 1}`]));
    }
    p.depth.aim(0, last(values.depth));
    const glide = num(values.glide); if (Number.isFinite(glide)) p.glide = glide;
    const sweep = num(values.sweep); if (Number.isFinite(sweep)) p.sweep = sweep;
    const sweepTime = num(values.sweeptime); if (Number.isFinite(sweepTime)) p.sweepTime = sweepTime;
    const level = values.level;
    if (typeof level === 'number') { p.out = level; p.outA = null; } else if (level?.length > 1) { p.out = level[0]; p.outA = level; } else if (level?.length === 1) { p.out = level[0]; p.outA = null; }
    const voices = num(values.voices);
    if (Number.isFinite(voices)) this.voiceCount = Math.max(1, Math.round(voices));
    // The voices are made as the count asks for them - there is no most - so a count past what is made
    // grows the list, once, at the new high mark.
    while (this.voices.length < this.voiceCount) this.voices.push(new FmVoice(this.sampleRate, this.character, this.voices.length));
  }

  /** character()'s voice half: the engine's seed for this device, and the three amounts. */
  setCharacter(seed, drift, spread, tracking) { this.character.set(seed, drift, spread, tracking); }

  /** A note edge `offset` samples into the next block. `id` (not 0) is a note that may be moved while held. */
  queueNoteOn(note, velocity, offset = 0, slide = false, id = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 1, note, velocity, slide, id }); }
  queueNoteOff(note, offset = 0, id = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 0, note, velocity: 0, slide: false, id }); }
  /** The held note `id` moves to `pitch` (see dsp/livepitch.mjs). */
  queueNotePitch(id, pitch, offset = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 2, note: pitch, velocity: 0, slide: false, id }); }

  /** Moves the held note `id` to `pitch`, from wherever its voice has got to. */
  movePitch(id, pitch) {
    for (const v of this.voices) if (v.active && v.id === id) v.live.aim(pitch - v.note);
  }

  /**
   * The track's .bend(), in semitones: a number while it is still, a block of values while
   * something moves it (see bendOf in worklets/shared.mjs).
   */
  setBend(bend) {
    const p = this.params;
    if (typeof bend === 'number') {
      p.bend = Number.isFinite(bend) ? bend : 0;
      p.bendRatioA = null;
      return;
    }
    if (p.bendRatio.length < bend.length) p.bendRatio = new Float32Array(bend.length);
    for (let i = 0; i < bend.length; i++) p.bendRatio[i] = Math.pow(2, bend[i] / 12);
    p.bend = bend[0];
    p.bendRatioA = p.bendRatio;
  }

  allNotesOff() {
    this.events.length = 0;
    for (const v of this.voices) if (v.active) v.noteOff();
  }

  get activeVoices() { return this.voices.filter((v) => v.active).length; }

  /** The voice already on this note, a free one, the oldest releasing one, or the oldest. A note with an id never shares. */
  allocate(note, id = 0) {
    let free = null; let oldestReleasing = null; let oldest = null;
    for (let i = 0; i < this.voiceCount; i++) {
      const v = this.voices[i];
      if (id === 0 && v.active && v.note === note && v.id === 0 && !v.releasing) return v;
      if (!v.active) { if (!free) free = v; continue; }
      if (v.releasing && (!oldestReleasing || v.age < oldestReleasing.age)) oldestReleasing = v;
      if (!oldest || v.age < oldest.age) oldest = v;
    }
    return free ?? oldestReleasing ?? oldest ?? this.voices[0];
  }

  /** The voice a slide carries on: the one that started last, while it is still sounding. */
  _slideVoice() {
    let last = null;
    for (let i = 0; i < this.voiceCount; i++) {
      const v = this.voices[i];
      if (v.active && (!last || v.age > last.age)) last = v;
    }
    return last;
  }

  startNote(note, velocity, slide = false, id = 0) {
    const carried = slide ? this._slideVoice() : null;
    if (carried) {
      carried.slideTo(note, id);
      carried.holds = 1;
      carried.age = this.clock++;
      return;
    }
    const voice = this.allocate(note, id);
    const from = voice.active && voice.note >= 0 ? midiToHz(voice.note) : null;
    voice.age = this.clock++;
    voice.noteOn(note, velocity, this.params, from, id);
  }

  /** Ends `note`, or with an id the voice that note took and no other. */
  stopNote(note, id = 0) {
    for (const v of this.voices) if (v.active && !v.releasing && (id !== 0 ? v.id === id : v.note === note && v.id === 0)) v.noteOff();
  }

  process(outL, outR, count) {
    // The ramps are worked out for the WHOLE block and committed after it, so the cuts this loop
    // makes at note edges do not become steps of their own.
    this.params.beginBlock(count);
    const events = this.events;
    if (events.length > 1) events.sort((a, b) => a.at - b.at);
    let at = 0;
    let next = 0;
    while (at < count) {
      while (next < events.length && events[next].at <= at) {
        const e = events[next++];
        if (e.kind === 1) this.startNote(e.note, e.velocity, e.slide, e.id);
        else if (e.kind === 2) this.movePitch(e.id, e.note);
        else this.stopNote(e.note, e.id);
      }
      const until = next < events.length ? Math.min(count, events[next].at) : count;
      const n = until - at;
      if (n > 0) {
        const l = at === 0 && n === outL.length ? outL : outL.subarray(at, at + n);
        const r = at === 0 && n === outR.length ? outR : outR.subarray(at, at + n);
        for (const v of this.voices) if (v.active) v.process(l, r, n, at, this.params);
      }
      at = until;
    }
    if (next >= events.length) events.length = 0;
    else this.events = events.slice(next).map((e) => ({ ...e, at: Math.max(0, e.at - count) }));
    this.params.commitBlock();
  }
}
