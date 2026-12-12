// The Choir synth: every note a section of singers, each one resynthesized from measurements of a
// real singer.
//
// SINGERS. The tables in choir-data.mjs were measured from VocalSet's held notes (see
// build/choir/measure-singers.mjs): for each of twenty trained singers, the spectral envelope of
// their voice and of their breath for five vowels at a normal and a soft dynamic, and the small
// movements of pitch and level a held note of theirs has. A note picks its section by register -
// bass up to E3, tenor up to C#4, alto up to G#4, soprano above - and that section's first
// Singers singers sing it, each with their own envelope, breath and wobble.
//
// A SINGER is a bank of harmonics of one pitch, each at the level the singer's envelope has at
// its frequency, brought together to one loudness. The pitch is the note moved by the singer's
// own detune, their measured wobble, a vibrato that comes in over the first second, and a small
// scoop up into the note at its start. Every harmonic's phase also drifts at random, further the
// higher the harmonic: a real voice's periods differ a little from one to the next, which leaves
// the low harmonics in step and scatters the high ones, and without it a low voice is a buzz of
// clicks rather than a voice. Each singer comes in a little after the note, by Scatter on
// average.
//
// BREATH is white noise through a bank of half-octave bandpasses, each at the level the singers'
// measured breath has there, brought to the voice's loudness along with the harmonics. At
// Breath 1 it is as loud against the voice as it was in the recordings.
//
// VOWEL AND SOFT blend the envelopes rather than switch them: a new vowel moves from the old one
// over Morph, and Soft goes from the normal recordings at zero to the soft ones at one.
//
// CONTROL RATE. Everything but the oscillators and the breath filters moves every CHOIR_TICK
// samples - the pitch, the harmonics' levels and phases, the breath's band levels - and every one
// of them is ramped across the tick to where it is going, never stepped.
//
// Translated line for line into native/devices/own/choir.cc for the desktop, and held to it by
// native-device-parity.test.mjs.

import { defineDevice } from '../descriptor.mjs';
import { Adsr } from '../dsp/adsr.mjs';
import { Svf } from '../dsp/filters.mjs';
import { midiToHz } from '../dsp/voice.mjs';
import { Character, CharacterVoice } from '../dsp/character.mjs';
import { CHOIR_SINGERS, CHOIR_SECTIONS, CHOIR_BIN_BASE, CHOIR_BINS_PER_OCTAVE, CHOIR_BINS, CHOIR_VOWELS, CHOIR_DYNAMICS, CHOIR_ENV, CHOIR_MOTION_HOP, CHOIR_MOTION_START, CHOIR_MOTION_LENGTH, CHOIR_MOTION_CENTS, CHOIR_MOTION_DB } from './choir-data.mjs';

/** How long a slide glides with Glide at zero, as the glide's time constant, as the Additive's. */
const CHOIR_SLIDE_SEC = 0.022;
/** The most singers a note has. */
export const CHOIR_MAX_SINGERS = 8;
/** How far the Voices knob reaches. Not a most: the count is open, as the Wavetable's is. */
export const CHOIR_VOICES_KNOB = 64;

/** The control rate: everything but the oscillators and the breath moves this often, ramped. */
const CHOIR_TICK = 32;
/** The most harmonics a singer has, and the highest any of them goes. */
const CHOIR_HARMONICS = 80;
const CHOIR_TOP_HZ = 11000;
/** A harmonic fades out over this share of the sample rate below its top, so nothing aliases. */
const CHOIR_TOP_FADE = 0.05;
/** How far a period is from the one before, as a share of it: the harmonics' phase drift. */
const CHOIR_JITTER = 0.004;
/** The scoop up into a note: how far below it starts, and how long it takes to arrive. */
const CHOIR_SCOOP_CENTS = 35;
const CHOIR_SCOOP_SEC = 0.25;
/** How long a singer takes to come in once their moment arrives. */
const CHOIR_ENTRY_SEC = 0.03;
/** Vibrato: the slowest rate, how much faster a singer's can be, and how long it takes to come in. */
const CHOIR_VIBRATO_HZ = 4.8;
const CHOIR_VIBRATO_SPREAD_HZ = 1;
const CHOIR_VIBRATO_FADE_SEC = 1.2;
/** The highest note each section sings, from the bass up; the sopranos take the rest. */
const CHOIR_SECTION_TOP = Object.freeze([52, 61, 68]);
/** Where each section stands, from the bass up, at Width 1, and how far apart its singers are. */
const CHOIR_SECTION_PAN = Object.freeze([0.15, -0.2, 0.35, -0.45]);
const CHOIR_PAN_STEP = 0.28;
/** Lower notes a little quieter, higher a little louder: a gain of 2 every this many semitones. */
const CHOIR_REGISTER_SEMITONES = 48;
const CHOIR_REGISTER_NOTE = 64;
/** The voice's level against the controls, as the Additive's. */
const CHOIR_VOICE_GAIN = 0.32;
/** Below this, the harmonics' summed power is silence and is not brought up to level. */
const CHOIR_SILENT_POWER = 1e-12;

/** The breath's bands: the lowest center, how many, half an octave apart, and their width. */
const CHOIR_BREATH_BASE = 750;
const CHOIR_BREATH_BANDS = 9;
const CHOIR_BREATH_K = 0.35;
/** What makes the bank's summed power flat at one (measured: 1.3288 at CHOIR_BREATH_K). */
const CHOIR_BREATH_NORM = 0.8675;
/**
 * The breath tables are amplitudes read the way a sine's is, over a 4096-point Blackman-Harris
 * window at 44.1 kHz: noise of variance v reads as 8.02 v / 4096 there. This turns one into a
 * noise density, times the square root of the sample rate it plays at.
 */
const CHOIR_BREATH_SCALE = Math.sqrt(4096 / 8.02 / 22050 / 2);

const CHOIR_TWO_PI = 2 * Math.PI;

/** The tables in decibels, once. */
const CHOIR_ENV_DB = Float64Array.from(CHOIR_ENV, (v) => v / 10);
const choirEnvAt = (singer, dynamic, vowel, kind) => ((((singer * CHOIR_DYNAMICS + dynamic) * CHOIR_VOWELS.length + vowel) * 2 + kind) * CHOIR_BINS);

/** Every singer's place in the table, by section. */
const CHOIR_POOLS = CHOIR_SECTIONS.map((name) => CHOIR_SINGERS.map((s, i) => (s.section === name ? i : -1)).filter((i) => i >= 0));

/** A note's section, from the bass (0) up. */
export function choirSection(note) {
  for (let i = 0; i < CHOIR_SECTION_TOP.length; i++) if (note <= CHOIR_SECTION_TOP[i]) return i;
  return CHOIR_SECTION_TOP.length;
}

/** A level in decibels from a blended envelope, read at `hz` between its bins. */
function choirEnvelopeDb(env, offset, hz) {
  const x = CHOIR_BINS_PER_OCTAVE * Math.log2(Math.max(hz, CHOIR_BIN_BASE) / CHOIR_BIN_BASE);
  let i = Math.floor(x);
  if (i > CHOIR_BINS - 2) i = CHOIR_BINS - 2;
  let u = x - i;
  if (u > 1) u = 1;
  return env[offset + i] + (env[offset + i + 1] - env[offset + i]) * u;
}

/** A 32-bit xorshift, as the C++ has it. */
class ChoirRandom {
  constructor(seed) { this.state = (seed >>> 0) || 1; }
  /** 0 up to, not including, 1. */
  next() {
    let s = this.state;
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    this.state = s;
    return s / 4294967296;
  }
  /** A normal draw, mean 0 and spread 1. */
  gauss() {
    const a = this.next();
    const b = this.next();
    return Math.sqrt(-2 * Math.log(a + 1e-12)) * Math.cos(CHOIR_TWO_PI * b);
  }
}

const choirSeconds = (id, name, def) => ({
  id, name, min: 0, max: 10, default: def, unit: 's', curve: 'pow', curveExp: 3, group: 'Amp Env',
});

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const CHOIR_PRESETS = Object.freeze({
  aah: {},
  ooh: { vowel: 4, soft: 1, 'ampenv.attack': 0.9 },
  oh: { vowel: 3, soft: 0.5 },
  hum: { vowel: 4, soft: 1, breath: 0.6, vibrato: 4, 'ampenv.attack': 1.2, 'ampenv.release': 2 },
  chamber: { singers: 2, detune: 4, scatter: 0.02, width: 0.5 },
  cathedral: { singers: 8, detune: 9, scatter: 0.06, 'ampenv.attack': 1.2, 'ampenv.release': 2.5 },
  solo: { singers: 1, vibrato: 22, width: 0, 'ampenv.attack': 0.25, 'ampenv.release': 0.6 },
  breathy: { soft: 1, breath: 2, vibrato: 6 },
  staccato: { scatter: 0.01, 'ampenv.attack': 0.04, 'ampenv.decay': 0.25, 'ampenv.sustain': 0.6, 'ampenv.release': 0.2 },
});

export const CHOIR = defineDevice({
  id: 'Choir',
  kind: 'synth',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-choir',
  description: 'A choir resynthesized from twenty real singers: each note is sung by a section chosen by its register, every singer with their own measured voice, breath and wobble.',
  channels: { in: 0, out: 2 },
  params: [
    { id: 'vowel', name: 'Vowel', default: 0, options: [...CHOIR_VOWELS], rate: 'k', group: 'Choir',
      description: 'The vowel sung: a as in father, e as in bed, i as in see, o as in go, u as in food.' },
    { id: 'morph', name: 'Morph', min: 0, max: 2, default: 0.35, unit: 's', curve: 'pow', curveExp: 2, group: 'Choir',
      description: 'How long a change of vowel takes.' },
    { id: 'soft', name: 'Soft', min: 0, max: 1, default: 0, group: 'Choir',
      description: 'From the singers at a normal dynamic to the singers singing softly, which is darker.' },
    { id: 'singers', name: 'Singers', min: 1, max: CHOIR_MAX_SINGERS, default: 4, step: 1, ui: 'number', rate: 'k', group: 'Choir',
      description: 'How many singers sing each note.' },
    { id: 'breath', name: 'Breath', min: 0, max: 2, default: 1, group: 'Choir',
      description: 'The breath in the voices. At 1 it is as loud as in the recordings.' },
    { id: 'detune', name: 'Detune', min: 0, max: 30, default: 7, unit: 'ct', group: 'Ensemble',
      description: 'How far apart the singers are in pitch.' },
    { id: 'vibrato', name: 'Vibrato', min: 0, max: 50, default: 10, unit: 'ct', group: 'Ensemble',
      description: 'The depth of each singer\'s vibrato. It comes in over the first second of a note.' },
    { id: 'wobble', name: 'Wobble', min: 0, max: 2, default: 1, group: 'Ensemble',
      description: 'The small movements of pitch and level in the singers\' held notes. At 1 they are as recorded.' },
    { id: 'scatter', name: 'Scatter', min: 0, max: 0.2, default: 0.04, unit: 's', curve: 'pow', curveExp: 2, group: 'Ensemble',
      description: 'How late the singers come in after the note, on average.' },
    { id: 'width', name: 'Width', min: 0, max: 1, default: 1, group: 'Ensemble',
      description: 'How far apart the singers stand in the stereo field.' },

    { ...choirSeconds('ampenv.attack', 'Amp Attack', 0.6), amp: 'attack' },
    { ...choirSeconds('ampenv.decay', 'Amp Decay', 0.1), amp: 'decay' },
    { id: 'ampenv.sustain', name: 'Amp Sustain', min: 0, max: 1, default: 1, group: 'Amp Env', amp: 'sustain' },
    { ...choirSeconds('ampenv.release', 'Amp Release', 1.4), amp: 'release' },
    { id: 'env.acurve', name: 'Attack Curve', min: -8, max: 8, default: -4, step: 0.5, rate: 'k', ui: 'number', group: 'Amp Env',
      description: 'Zero is a straight line; negative rises fast and levels off, positive holds back and then rushes.' },
    { id: 'env.dcurve', name: 'Decay Curve', min: -8, max: 8, default: -4, step: 0.5, rate: 'k', ui: 'number', group: 'Amp Env',
      description: 'Zero is a straight line; negative falls fast and trails off.' },
    { id: 'env.rcurve', name: 'Release Curve', min: -8, max: 8, default: -4, step: 0.5, rate: 'k', ui: 'number', group: 'Amp Env',
      description: 'Zero is a straight line; negative drops away quickly and then hangs, positive holds the level and then cuts.' },

    { id: 'glide', name: 'Glide', min: 0, max: 5, default: 0, unit: 's', curve: 'pow', curveExp: 3, group: 'Voice' },
    { id: 'level', name: 'Level', min: 0, max: 1, default: 0.7, group: 'Voice' },
    { id: 'voices', name: 'Voices', min: 1, open: true, uiMax: CHOIR_VOICES_KNOB, default: 8, step: 1, rate: 'k', ui: 'number', group: 'Voice' },
  ],
  figures: [
    {
      id: 'ampenv',
      kind: 'adsr',
      group: 'Amp Env',
      title: 'envelope',
      description: 'The amplitude envelope, drawn through the curve the voice shapes it with. Drag a point for its stage, the plateau for the sustain level. Shift-drag the decay point to move it along one axis.',
      params: {
        attack: 'ampenv.attack', decay: 'ampenv.decay', sustain: 'ampenv.sustain', release: 'ampenv.release',
        acurve: 'env.acurve', dcurve: 'env.dcurve', rcurve: 'env.rcurve',
      },
      subsumes: ['acurve', 'dcurve', 'rcurve'],
    },
  ],
  panel: { rows: [['Choir', 'Ensemble'], ['Amp Env', 'Voice']] },
  presets: CHOIR_PRESETS,
});

/** A control's value at the end of the block: a number, or the last of a block of values. */
const choirEndOf = (v) => (typeof v === 'number' ? v : v[v.length - 1]);

/** What every voice reads, worked out once a block from the controls. */
class ChoirParams {
  constructor() {
    this.values = Object.fromEntries(CHOIR.params.map((p) => [p.id, p.default]));
    // Every singer's envelopes with the vowels and dynamics blended as they stand this block:
    // singer, then harmonics or breath, then bin, in decibels.
    this.env = new Float64Array(CHOIR_SINGERS.length * 2 * CHOIR_BINS);
    // How much of each vowel is sounding.
    this.weights = new Float64Array(CHOIR_VOWELS.length);
    this.weights[0] = 1;
    this.soft = 0;
    this.singers = 4;
    this.breath = 1;
    this.detune = 7;
    this.vibrato = 10;
    this.wobble = 1;
    this.scatter = 0.04;
    this.width = 1;
    this.attack = 0.6; this.decay = 0.1; this.sustain = 1; this.release = 1.4;
    this.acurve = -4; this.dcurve = -4; this.rcurve = -4;
    this.glide = 0;
    this.level = 0.7;
    this.levelA = null;
    this.bend = 0;
    this.bendA = null;
  }
}

/** One singer of a note. */
class ChoirSinger {
  constructor() {
    const n = CHOIR_HARMONICS + 1;
    this.singer = 0;
    this.phase = 0;
    this.drift = new Float64Array(n);  // each harmonic's phase drift
    // Each harmonic as a sine and a cosine part, where its ramp started and how far it moves a sample.
    this.sinFrom = new Float64Array(n);
    this.cosFrom = new Float64Array(n);
    this.sinStep = new Float64Array(n);
    this.cosStep = new Float64Array(n);
    this.sinTo = new Float64Array(n);
    this.cosTo = new Float64Array(n);
    this.top = 0;       // the harmonics sounding
    this.gain = 0;      // the singer's level where its ramp starts, and its step
    this.gainStep = 0;
    this.inc = 0;       // the phase step, in radians a sample
    this.detune = 0;    // draws, scaled by the controls when they are read
    this.vibratoDepth = 1;
    this.vibratoHz = CHOIR_VIBRATO_HZ;
    this.vibratoPhase = 0;
    this.delay = 0;     // seconds after the note it comes in
    this.motion = 0;    // where in its wobble curve it starts
    this.scoops = true; // a fresh note scoops; a slide does not
    this.fresh = true;
    this.panL = 1;      // where the singer stands, as two gains
    this.panR = 1;
  }
}

class ChoirVoice {
  constructor(sampleRate, character, slot) {
    this.sampleRate = sampleRate;
    this.character = character;
    this.cv = new CharacterVoice(character, slot, 1);
    this.env = new Adsr(sampleRate);
    this.singers = Array.from({ length: CHOIR_MAX_SINGERS }, () => new ChoirSinger());
    this.count = 4;
    this.section = 0;
    this.note = -1;
    this.velocity = 1;
    this.age = 0;
    this.releasing = false;
    this.holds = 0;
    this.sliding = false;
    this.targetHz = 440;
    this.currentHz = 440;
    this.time = 0;      // samples since the note started
    this.tickLeft = 0;  // samples to the next control tick
    this.ticked = false; // whether the ramps are running
    this.random = new ChoirRandom(1);
    this.noise = new ChoirRandom(2);
    this.bandL = Array.from({ length: CHOIR_BREATH_BANDS }, () => new Svf(sampleRate));
    this.bandR = Array.from({ length: CHOIR_BREATH_BANDS }, () => new Svf(sampleRate));
    this.breathFromL = new Float64Array(CHOIR_BREATH_BANDS);
    this.breathFromR = new Float64Array(CHOIR_BREATH_BANDS);
    this.breathStepL = new Float64Array(CHOIR_BREATH_BANDS);
    this.breathStepR = new Float64Array(CHOIR_BREATH_BANDS);
    this.powerL = new Float64Array(CHOIR_BREATH_BANDS);
    this.powerR = new Float64Array(CHOIR_BREATH_BANDS);
    const resonance = (2 - CHOIR_BREATH_K) / 1.98;
    for (let k = 0; k < CHOIR_BREATH_BANDS; k++) {
      const hz = CHOIR_BREATH_BASE * Math.pow(2, k / 2);
      this.bandL[k].setCutoff(hz, resonance);
      this.bandR[k].setCutoff(hz, resonance);
    }
  }

  get active() { return this.env.active; }

  noteOn(note, velocity, p, seed, glideFrom) {
    const fresh = !this.env.active;
    this.note = note;
    this.velocity = velocity;
    this.releasing = false;
    this.targetHz = midiToHz(note);
    this.sliding = false;
    this.currentHz = glideFrom >= 0 && p.glide > 0 ? glideFrom : this.targetHz;
    if (this.character.on) this.cv.noteOn(note);
    // A voice taken while it sounds carries on from where its ramps have got to.
    if (!fresh && this.ticked) this._advance(CHOIR_TICK - this.tickLeft);
    const was = fresh ? 0 : this.count;
    this.random = new ChoirRandom(seed);
    this.noise = new ChoirRandom((seed ^ 0x5bd1e995) >>> 0);
    this.section = choirSection(note);
    this.count = Math.min(CHOIR_MAX_SINGERS, Math.max(1, Math.round(p.singers)));
    const pool = CHOIR_POOLS[this.section];
    for (let j = 0; j < this.count; j++) {
      const s = this.singers[j];
      const r = this.random;
      s.singer = pool[j % pool.length];
      s.detune = r.gauss();
      s.vibratoDepth = 0.6 + 0.8 * r.next();
      s.vibratoHz = CHOIR_VIBRATO_HZ + CHOIR_VIBRATO_SPREAD_HZ * r.next();
      s.vibratoPhase = CHOIR_TWO_PI * r.next();
      s.delay = Math.abs(r.gauss()) * p.scatter;
      s.motion = Math.floor(r.next() * CHOIR_MOTION_LENGTH[s.singer]);
      // A singer of a voice taken while it sounds carries on from where it was, phase and all; any
      // other starts silent. The draws are made either way, so what follows them is the same.
      const phase = CHOIR_TWO_PI * r.next();
      if (j >= was) s.phase = phase;
      for (let h = 0; h <= CHOIR_HARMONICS; h++) {
        const drift = (r.next() - 0.5) * 0.2;
        if (j >= was) s.drift[h] = drift;
      }
      s.scoops = true;
      if (j >= was) {
        s.gain = 0;
        s.top = 0;
        s.sinFrom.fill(0);
        s.cosFrom.fill(0);
        s.fresh = true;
      }
      s.gainStep = 0;
    }
    if (fresh) {
      for (let k = 0; k < CHOIR_BREATH_BANDS; k++) {
        this.bandL[k].reset();
        this.bandR[k].reset();
        this.breathFromL[k] = 0;
        this.breathFromR[k] = 0;
      }
    }
    this.time = 0;
    this.tickLeft = 0;
    this.ticked = false;
    this.env.gateOn(true);
  }

  /** A slide into `note`: the pitch glides there over Glide, the singers and envelope carry on. */
  slideTo(note) {
    this.note = note;
    this.targetHz = midiToHz(note);
    this.sliding = true; // with Glide at zero it still glides, over CHOIR_SLIDE_SEC
    if (this.releasing) {
      this.releasing = false;
      this.env.resume();
    }
  }

  noteOff() {
    this.releasing = true;
    this.env.gateOff();
  }

  /** Where every singer and the breath are going by the next tick, from sample `t` of the block. */
  _tick(p, t) {
    const sr = this.sampleRate;
    const glide = p.glide > 0 ? p.glide : this.sliding ? CHOIR_SLIDE_SEC : 0;
    if (glide > 0 && this.currentHz !== this.targetHz) {
      const k = 1 - Math.exp(-(CHOIR_TICK / sr) / Math.max(1e-4, glide));
      this.currentHz += (this.targetHz - this.currentHz) * k;
      if (Math.abs(this.currentHz - this.targetHz) < 0.01) this.currentHz = this.targetHz;
    } else {
      this.currentHz = this.targetHz;
    }
    const bend = p.bendA === null ? p.bend : p.bendA[t];
    let played = this.currentHz * Math.pow(2, bend / 12);
    if (this.character.on) {
      const cv = this.cv;
      cv.skip(CHOIR_TICK, 69 + 12 * Math.log2(played / 440));
      played *= Math.pow(2, cv.cents[0] / 1200);
    }
    const now = this.time / sr;
    const topHz = Math.min(CHOIR_TOP_HZ, 0.5 * sr);
    const fade = CHOIR_TOP_FADE * sr;
    // Each singer at unit power, the section at unit power whatever its size.
    const share = 1 / Math.sqrt(this.count);
    const center = CHOIR_SECTION_PAN[this.section] * p.width;
    const env = p.env;
    // Lower notes a little quieter, higher a little louder, by the pitch as it sounds.
    const register = Math.pow(played / midiToHz(CHOIR_REGISTER_NOTE), 12 / CHOIR_REGISTER_SEMITONES);
    const powerL = this.powerL;
    const powerR = this.powerR;
    for (let k = 0; k < CHOIR_BREATH_BANDS; k++) { powerL[k] = 0; powerR[k] = 0; }
    for (let j = 0; j < this.count; j++) {
      const s = this.singers[j];
      const since = now - s.delay;
      let entry = since <= 0 ? 0 : since / CHOIR_ENTRY_SEC;
      if (entry > 1) entry = 1;
      entry = entry * entry * (3 - 2 * entry);
      if (since >= CHOIR_SCOOP_SEC) s.scoops = false;
      let scoop = 0;
      if (s.scoops) {
        const left = 1 - Math.max(0, since) / CHOIR_SCOOP_SEC;
        scoop = -CHOIR_SCOOP_CENTS * left * left;
      }
      const length = CHOIR_MOTION_LENGTH[s.singer];
      const m = CHOIR_MOTION_START[s.singer] + ((s.motion + Math.floor(now / CHOIR_MOTION_HOP)) % length);
      let vibrato = since <= 0 ? 0 : since / CHOIR_VIBRATO_FADE_SEC;
      if (vibrato > 1) vibrato = 1;
      const cents = s.detune * p.detune + scoop + (CHOIR_MOTION_CENTS[m] / 4) * p.wobble
        + p.vibrato * s.vibratoDepth * vibrato * Math.sin(s.vibratoPhase + CHOIR_TWO_PI * s.vibratoHz * now);
      const hz = played * Math.pow(2, cents / 1200);
      s.inc = (CHOIR_TWO_PI * hz) / sr;

      // The harmonics' levels from the singer's blended envelope, and their drifting phases.
      const at = s.singer * 2 * CHOIR_BINS;
      let top = Math.floor(topHz / hz);
      if (top > CHOIR_HARMONICS) top = CHOIR_HARMONICS;
      const step = CHOIR_TWO_PI * CHOIR_JITTER * Math.sqrt((hz * CHOIR_TICK) / sr);
      let power = 0;
      for (let h = 1; h <= top; h++) {
        const f = h * hz;
        let a = Math.pow(10, choirEnvelopeDb(env, at, f) / 20);
        const edge = (topHz - f) / fade;
        if (edge < 1) a *= edge > 0 ? edge : 0;
        power += a * a;
        s.drift[h] += this.random.gauss() * step * h;
        s.sinTo[h] = a * Math.cos(s.drift[h]);
        s.cosTo[h] = a * Math.sin(s.drift[h]);
      }
      for (let h = top + 1; h <= s.top; h++) { s.sinTo[h] = 0; s.cosTo[h] = 0; }
      const reach = top > s.top ? top : s.top;
      for (let h = 1; h <= reach; h++) {
        if (s.fresh) { s.sinFrom[h] = s.sinTo[h]; s.cosFrom[h] = s.cosTo[h]; }
        s.sinStep[h] = (s.sinTo[h] - s.sinFrom[h]) / CHOIR_TICK;
        s.cosStep[h] = (s.cosTo[h] - s.cosFrom[h]) / CHOIR_TICK;
      }
      s.top = reach;
      const norm = power > CHOIR_SILENT_POWER ? 1 / Math.sqrt(power) : 0;
      const level = norm * Math.pow(10, ((CHOIR_MOTION_DB[m] / 20) * p.wobble) / 20) * entry * share * register;
      if (s.fresh) s.gain = level;
      s.gainStep = (level - s.gain) / CHOIR_TICK;
      s.fresh = false;

      // The singer's breath, into the bands, panned with them.
      let pan = center + (j - (this.count - 1) / 2) * CHOIR_PAN_STEP * p.width;
      if (pan < -1) pan = -1; else if (pan > 1) pan = 1;
      const gl = Math.cos(((pan + 1) * Math.PI) / 4);
      const gr = Math.sin(((pan + 1) * Math.PI) / 4);
      s.panL = gl;
      s.panR = gr;
      for (let k = 0; k < CHOIR_BREATH_BANDS; k++) {
        const fc = CHOIR_BREATH_BASE * Math.pow(2, k / 2);
        const b = Math.pow(10, choirEnvelopeDb(env, at + CHOIR_BINS, fc) / 20) * level;
        powerL[k] += b * b * gl * gl;
        powerR[k] += b * b * gr * gr;
      }
    }
    // The bands at their densities: white noise of unit variance carries a density of 2 / sr.
    const scale = CHOIR_BREATH_SCALE * Math.sqrt(sr) * CHOIR_BREATH_NORM * p.breath;
    const nyquist = 0.45 * sr;
    for (let k = 0; k < CHOIR_BREATH_BANDS; k++) {
      const audible = CHOIR_BREATH_BASE * Math.pow(2, k / 2) < nyquist ? 1 : 0;
      const breathL = Math.sqrt(powerL[k]) * scale * audible;
      const breathR = Math.sqrt(powerR[k]) * scale * audible;
      this.breathStepL[k] = (breathL - this.breathFromL[k]) / CHOIR_TICK;
      this.breathStepR[k] = (breathR - this.breathFromR[k]) / CHOIR_TICK;
    }
  }

  /** Renders a piece of the block, `offset` samples into it, adding into the outputs. */
  process(outL, outR, count, offset, p) {
    if (!this.env.active) return;
    const ae = this.character.on ? this.cv.envScale[0] : 1;
    this.env.setStages(p.attack * ae, p.decay * ae, p.sustain, p.release * ae, p.acurve, p.dcurve, p.rcurve);
    const vel = this.velocity * CHOIR_VOICE_GAIN;
    const levelA = p.levelA;
    const n = this.count;
    const singers = this.singers;
    const unit = Math.sqrt(3); // a uniform draw on -1..1 has a variance of a third
    for (let i = 0; i < count; i++) {
      const t = offset + i;
      if (this.tickLeft === 0) {
        if (this.ticked) this._advance(CHOIR_TICK);
        this._tick(p, t);
        this.tickLeft = CHOIR_TICK;
        this.ticked = true;
      }
      const k = CHOIR_TICK - this.tickLeft;
      let left = 0;
      let right = 0;
      for (let j = 0; j < n; j++) {
        const s = singers[j];
        let ph = s.phase + s.inc;
        if (ph >= CHOIR_TWO_PI) ph -= CHOIR_TWO_PI;
        s.phase = ph;
        // sin(h ph) and cos(h ph) by turning the first harmonic round, harmonic by harmonic.
        const s1 = Math.sin(ph);
        const c1 = Math.cos(ph);
        let sh = s1;
        let ch = c1;
        let sum = 0;
        const top = s.top;
        const sinFrom = s.sinFrom;
        const cosFrom = s.cosFrom;
        const sinStep = s.sinStep;
        const cosStep = s.cosStep;
        for (let h = 1; h <= top; h++) {
          sum += (sinFrom[h] + sinStep[h] * k) * sh + (cosFrom[h] + cosStep[h] * k) * ch;
          const next = sh * c1 + ch * s1;
          ch = ch * c1 - sh * s1;
          sh = next;
        }
        const v = sum * (s.gain + s.gainStep * k);
        left += v * s.panL;
        right += v * s.panR;
      }
      // Breath: two noises, one a side, through the bands.
      const nl = (2 * this.noise.next() - 1) * unit;
      const nr = (2 * this.noise.next() - 1) * unit;
      for (let b = 0; b < CHOIR_BREATH_BANDS; b++) {
        left += CHOIR_BREATH_K * this.bandL[b].next(nl, 2) * (this.breathFromL[b] + this.breathStepL[b] * k);
        right += CHOIR_BREATH_K * this.bandR[b].next(nr, 2) * (this.breathFromR[b] + this.breathStepR[b] * k);
      }
      const g = this.env.next() * vel * (levelA === null ? p.level : levelA[t]);
      outL[i] += left * g;
      outR[i] += right * g;
      this.time++;
      this.tickLeft--;
    }
  }

  /** The ramps `k` samples into a tick: at its end, exactly where they were aimed. */
  _advance(k) {
    const whole = k >= CHOIR_TICK;
    for (let j = 0; j < this.count; j++) {
      const s = this.singers[j];
      for (let h = 1; h <= s.top; h++) {
        s.sinFrom[h] = whole ? s.sinTo[h] : s.sinFrom[h] + s.sinStep[h] * k;
        s.cosFrom[h] = whole ? s.cosTo[h] : s.cosFrom[h] + s.cosStep[h] * k;
      }
      s.gain += s.gainStep * k;
    }
    for (let b = 0; b < CHOIR_BREATH_BANDS; b++) {
      this.breathFromL[b] += this.breathStepL[b] * k;
      this.breathFromR[b] += this.breathStepR[b] * k;
    }
  }
}

export class ChoirSynth {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.params = new ChoirParams();
    this.character = new Character(sampleRate);
    this.voices = Array.from({ length: 8 }, (_, i) => new ChoirVoice(sampleRate, this.character, i));
    this.voiceCount = 8;
    this.clock = 0;
    this.seed = 1;
    this.events = [];
  }

  /** The controls in real units: a number, or a block of values for one a signal is moving. */
  setParams(values) {
    const s = this.params.values;
    for (const p of CHOIR.params) {
      const v = values[p.id];
      if (v === undefined) continue;
      if (typeof v === 'number' ? Number.isFinite(v) : v.length > 0) s[p.id] = v;
    }
    const count = choirEndOf(s.voices);
    if (Number.isFinite(count)) this.voiceCount = Math.max(1, Math.round(count));
    // The voices are made as the count asks for them - there is no most.
    while (this.voices.length < this.voiceCount) this.voices.push(new ChoirVoice(this.sampleRate, this.character, this.voices.length));
  }

  /** character()'s voice half: the engine's seed for this device, and the three amounts. */
  setCharacter(seed, drift, spread, tracking) { this.character.set(seed, drift, spread, tracking); }

  /** The track's .bend(), in semitones: a number while it is still, a block of values while it moves. */
  setBend(bend) {
    const p = this.params;
    if (typeof bend === 'number') {
      p.bend = Number.isFinite(bend) ? bend : 0;
      p.bendA = null;
    } else {
      p.bend = bend[0];
      p.bendA = bend;
    }
  }

  queueNoteOn(note, velocity, offset = 0, slide = false) { this.events.push({ at: Math.max(0, offset | 0), kind: 1, note, velocity, slide }); }
  queueNoteOff(note, offset = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 0, note, velocity: 0 }); }

  allNotesOff() {
    this.events.length = 0;
    for (const v of this.voices) {
      v.holds = 0;
      if (v.active) v.noteOff();
    }
  }

  get activeVoices() {
    let n = 0;
    for (const v of this.voices) if (v.active) n++;
    return n;
  }

  /** The voice already on this note, a free one, the oldest releasing one, or the oldest. */
  allocate(note) {
    let free = null;
    let oldestReleasing = null;
    let oldest = null;
    for (let i = 0; i < this.voiceCount; i++) {
      const v = this.voices[i];
      if (v.active && v.note === note && !v.releasing) return v;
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

  startNote(note, velocity, slide = false) {
    const carried = slide ? this._slideVoice() : null;
    if (carried) {
      carried.slideTo(note);
      carried.holds = 1;
      carried.age = this.clock++;
      return;
    }
    const voice = this.allocate(note);
    // Glide slides from whatever this voice was last playing.
    const from = voice.active && voice.note >= 0 ? midiToHz(voice.note) : -1;
    const holds = voice.active && voice.note === note && !voice.releasing ? voice.holds + 1 : 1;
    voice.age = this.clock++;
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    voice.noteOn(note, velocity, this.params, this.seed, from);
    voice.holds = holds;
  }

  stopNote(note) {
    for (const v of this.voices) {
      if (!(v.active && v.note === note && !v.releasing)) continue;
      if (--v.holds > 0) continue; // an earlier note on this pitch ending: a later one still holds it
      v.holds = 0;
      v.noteOff();
    }
  }

  /** The block's controls, and every singer's envelopes blended to the vowel and dynamic. */
  _prepare(count) {
    const p = this.params;
    const s = p.values;
    const sr = this.sampleRate;
    // The vowel: every weight moves toward its target by the block's share of Morph, and the
    // weights are kept summing to one.
    const vowel = Math.min(CHOIR_VOWELS.length - 1, Math.max(0, Math.round(choirEndOf(s.vowel))));
    const morph = choirEndOf(s.morph);
    const step = morph > 0 ? count / (morph * sr) : 1;
    const w = p.weights;
    let total = 0;
    for (let v = 0; v < CHOIR_VOWELS.length; v++) {
      const target = v === vowel ? 1 : 0;
      const d = target - w[v];
      w[v] += d > step ? step : d < -step ? -step : d;
      total += w[v];
    }
    for (let v = 0; v < CHOIR_VOWELS.length; v++) w[v] /= total;
    let soft = choirEndOf(s.soft);
    soft = soft < 0 ? 0 : soft > 1 ? 1 : soft;
    p.soft = soft;
    const env = p.env;
    for (let singer = 0; singer < CHOIR_SINGERS.length; singer++) {
      for (let kind = 0; kind < 2; kind++) {
        const out = (singer * 2 + kind) * CHOIR_BINS;
        for (let b = 0; b < CHOIR_BINS; b++) env[out + b] = 0;
        for (let v = 0; v < CHOIR_VOWELS.length; v++) {
          if (w[v] === 0) continue;
          const normal = choirEnvAt(singer, 0, v, kind);
          const quiet = choirEnvAt(singer, 1, v, kind);
          for (let b = 0; b < CHOIR_BINS; b++) {
            env[out + b] += w[v] * (CHOIR_ENV_DB[normal + b] * (1 - soft) + CHOIR_ENV_DB[quiet + b] * soft);
          }
        }
      }
    }
    p.singers = choirEndOf(s.singers);
    p.breath = choirEndOf(s.breath);
    p.detune = choirEndOf(s.detune);
    p.vibrato = choirEndOf(s.vibrato);
    p.wobble = choirEndOf(s.wobble);
    p.scatter = choirEndOf(s.scatter);
    p.width = choirEndOf(s.width);
    p.attack = choirEndOf(s['ampenv.attack']);
    p.decay = choirEndOf(s['ampenv.decay']);
    p.sustain = choirEndOf(s['ampenv.sustain']);
    p.release = choirEndOf(s['ampenv.release']);
    p.acurve = choirEndOf(s['env.acurve']);
    p.dcurve = choirEndOf(s['env.dcurve']);
    p.rcurve = choirEndOf(s['env.rcurve']);
    p.glide = choirEndOf(s.glide);
    const level = s.level;
    if (typeof level === 'number') { p.level = level; p.levelA = null; } else { p.level = level[0]; p.levelA = level.length > 1 ? level : null; }
  }

  /** Renders one block, split wherever a queued note edge falls. */
  process(outL, outR, count) {
    this._prepare(count);
    const events = this.events;
    if (events.length > 1) events.sort((a, b) => a.at - b.at);
    let at = 0;
    let next = 0;
    while (at < count) {
      while (next < events.length && events[next].at <= at) {
        const e = events[next++];
        if (e.kind === 1) this.startNote(e.note, e.velocity, e.slide); else this.stopNote(e.note);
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
  }
}
