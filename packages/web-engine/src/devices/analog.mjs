// The Analog synth: two oscillators, a sub and noise into an analog filter circuit with its own
// envelope, on every voice.
//
// THE OSCILLATORS are a saw, a square with a width, a triangle or a sine each, drawn
// band-limited: every jump in a saw or a square and every corner of a triangle is placed at its
// exact fraction of a sample and corrected with a windowed sinc (dsp/blep.mjs), so a high note
// does not fold back. Osc 2 sits Semi and Detune away from osc 1, and Sync restarts it at every
// cycle of osc 1 - each restart a jump of its own, drawn the same way. Mix crossfades the two.
// The sub is a square an octave below osc 1, flipped at osc 1's own cycle, and noise is white.
// Everything is summed into one line and comes out BLEP_HALF samples late.
//
// FM is linear and not through-zero: osc 2's wave, as it was the sample before, scales osc 1's
// frequency by 1 + FM x osc 2, so at one osc 1 swings between standing still and twice its pitch
// and settles back on its note on average. A frequency never goes below zero - the phase only
// ever runs forward, which is what keeps every jump drawn band-limited - so past that point osc 1
// stalls rather than turning round. At zero nothing is computed and nothing changes.
//
// SWEEP starts each note Sweep semitones off its pitch and glides it there over Sweep time, a
// voice at a time (see dsp/livepitch.mjs). A note that slides or plays legato does not sweep.
//
// A HELD VOICE'S PITCH can be moved by the scheduler while it sounds (see dsp/livepitch.mjs): a
// note that came with an id takes a voice of its own whatever its pitch, ends on its own off, and
// glides to whatever pitch it is sent next.
//
// DRIFT. Each oscillator wanders a few cents on its own, as a pair of analog oscillators never
// quite agree: a smoothed random walk a voice keeps from note to note, seeded, so a render plays
// the same twice and on both engines.
//
// CHARACTER (dsp/character.mjs) adds to that, on top of the Drift knob: both oscillators' own
// wander, tolerance and tracking, the filter's cutoff tolerance, and both envelopes' (amp, then
// filter). With it on the oscillators run free from 150 Hz up, and below that a note starts both
// at the beginning of their cycle, so a bass note hits the same way every time.
//
// ONE FILTER PER VOICE, which is the exception to the synths being filterless (see
// dsp/voice.mjs): a chain filter is shared by every voice and follows one envelope, and an
// envelope per note is the sound of this instrument. Cutoff moves with the note (Key Track, from
// middle C) and with the filter envelope (Env Amount, in semitones, either way); Velocity sets how
// much a note's velocity scales that envelope, so a harder note opens it further.
//
// THE FILTER is the Filter device's own (dsp/filters.mjs's MultiFilter): Filter Type is any of its
// modes, in its order - the classical shapes, the comb, allpass, formant and notches, and the analog circuit
// models - Drive is the level into a circuit or the vowel, Morph the response of the multimode ones
// or the vowel's back to front, Open the vowel's closed to open. A circuit
// has its own saturation and its own oversampling.
//
// MONO. With Voices at one the synth is a monosynth: a note played while another is held slides
// to it over Glide without starting either envelope again, and letting go of it slides back to the
// note still held. A note on its own starts both envelopes. With more voices each note takes a
// voice, and Glide slides a voice from whatever it was last playing.
//
// Translated line for line into native/devices/own/analog.cc for the desktop, and held to it by
// native-device-parity.test.mjs. Everything is computed in double and written to the output once
// per voice per sample, as the C++ does.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';
import { Adsr } from '../dsp/adsr.mjs';
import { BlepLine } from '../dsp/blep.mjs';
import { DRIVEN_MODES, FILTER_MODES, MORPHING_MODES, MultiFilter, OPENING_MODES } from '../dsp/filters.mjs';
import { midiToHz } from '../dsp/voice.mjs';
import { Character, CharacterVoice } from '../dsp/character.mjs';
import { LivePitch, sweepFactor, sweepNext } from '../dsp/livepitch.mjs';

/** The oscillator shapes, in the order the controls list them. */
export const ANALOG_SHAPES = Object.freeze(['saw', 'square', 'triangle', 'sine']);
const ANALOG_SAW = 0;
const ANALOG_SQUARE = 1;
const ANALOG_TRIANGLE = 2;

/** How far the Voices knob reaches, which is no most (see the Wavetable's VOICES_KNOB). */
export const ANALOG_VOICES_KNOB = 128;
/** The note Key Track turns on: at middle C the cutoff is the knob's. */
export const ANALOG_TRACK_NOTE = 60;
/** Drift at one: how far, in cents, an oscillator wanders either way. */
export const ANALOG_DRIFT_CENTS = 12;
/** How often the wander picks somewhere new to go, and how slowly it gets there. */
const ANALOG_DRIFT_STEP_SEC = 0.4;
const ANALOG_DRIFT_SMOOTH_SEC = 0.2;
/** The narrowest a pulse gets, as a share of the cycle, at either end of Width. */
const ANALOG_MIN_WIDTH = 0.02;
/** The highest an oscillator plays, as a share of the sample rate: past it, it is held there. */
const ANALOG_TOP = 0.45;
/** A voice's level against the controls, as the other synths'. */
const ANALOG_VOICE_GAIN = 0.5;
/** How close a glide gets, in semitones, before it lands. */
const ANALOG_GLIDE_LAND = 1e-6;
/** How long a slide glides with Glide at zero, as the glide's time constant: most of the way in 66 ms, as the Acid synth's Slide. */
export const ANALOG_SLIDE_SEC = 0.022;
/** The most notes a monosynth remembers being held. */
const ANALOG_HELD = 64;
const ANALOG_TWO_PI = 2 * Math.PI;

const analogClamp01 = (x) => Math.min(1, Math.max(0, x));

/** The Filter Type options: every mode the Filter device has, in its order. */
export const ANALOG_FILTER_TYPES = FILTER_MODES;

/** A filter type as the Filter device's mode, for the panel's picture: the same one. */
export function analogResponse(type) {
  return Math.min(FILTER_MODES.length - 1, Math.max(0, Math.round(type)));
}

/** A filter type's index by name, for the presets. */
const ANALOG_TYPE = Object.freeze(Object.fromEntries(FILTER_MODES.map((name, i) => [name, i])));

// --- the descriptor ---------------------------------------------------------------------------

const ANALOG_OSC = 'Oscillators';
const ANALOG_MIXER = 'Mixer';
const ANALOG_FILTER_GROUP = 'Filter';
const ANALOG_FILTER_ENV = 'Filter Env';
const ANALOG_AMP_ENV = 'Amp Env';
const ANALOG_VOICE = 'Voice';

const analogSeconds = (id, name, def, group) => ({
  id, name, min: 0, max: 10, default: def, unit: 's', curve: 'pow', curveExp: 3, group,
});
const analogCurve = (id, name, group, description) => ({
  id, name, min: -8, max: 8, default: -4, step: 0.5, rate: 'k', ui: 'number', group, description,
});

const analogOscParams = (n) => [
  { id: `osc${n}.shape`, name: `Osc ${n} Shape`, default: 0, options: [...ANALOG_SHAPES], rate: 'k', group: ANALOG_OSC },
  { id: `osc${n}.width`, name: `Osc ${n} Width`, min: 0, max: 1, default: 0.5, group: ANALOG_OSC,
    active: { param: `osc${n}.shape`, is: 'square' },
    description: 'How much of each cycle the square is high: a half is square, toward either end a thinner pulse.' },
];

export const ANALOG = defineDevice({
  id: 'Analog',
  kind: 'synth',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-analog',
  description: 'Two drifting analog-style oscillators, a sub and noise into an analog filter circuit with its own envelope on every voice. One voice and a glide is an acid bass; more are pads, brass and strings.',
  channels: { in: 0, out: 2 },
  params: [
    ...analogOscParams(1),
    ...analogOscParams(2),
    { id: 'osc2.semi', name: 'Osc 2 Semi', min: -24, max: 24, default: 0, step: 1, unit: 'st', ui: 'number', group: ANALOG_OSC,
      description: 'Osc 2 against osc 1, in semitones.' },
    { id: 'osc2.detune', name: 'Osc 2 Detune', min: -100, max: 100, default: 7, unit: 'ct', group: ANALOG_OSC,
      description: 'Osc 2 against osc 1, in cents. A few is the beating of two oscillators side by side.' },
    { id: 'sync', name: 'Sync', min: 0, max: 1, default: 0, ui: 'toggle', rate: 'k', group: ANALOG_OSC,
      description: 'Restarts osc 2 at every cycle of osc 1, so its Semi moves the tone rather than the pitch.' },
    { id: 'fm', name: 'FM', min: 0, max: 1, default: 0, group: ANALOG_OSC,
      description: 'How hard osc 2 modulates the frequency of osc 1, at audio rate. At one osc 1 swings from still to twice its pitch.' },
    { id: 'drift', name: 'Drift', min: 0, max: 1, default: 0.2, group: ANALOG_OSC,
      description: 'How far each oscillator wanders out of tune on its own, slowly. At one, twelve cents either way.' },

    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 0.5, group: ANALOG_MIXER,
      description: 'Osc 1 against osc 2: all osc 1 at zero, all osc 2 at one.' },
    { id: 'sub', name: 'Sub', min: 0, max: 1, default: 0, group: ANALOG_MIXER,
      description: 'A square an octave below osc 1.' },
    { id: 'noise', name: 'Noise', min: 0, max: 1, default: 0, group: ANALOG_MIXER },

    { id: 'filter.type', name: 'Filter Type', default: FILTER_MODES.indexOf('ladder'), options: [...ANALOG_FILTER_TYPES], rate: 'k', group: ANALOG_FILTER_GROUP,
      description: 'The filter each voice plays through: any of the Filter device\'s modes.' },
    { id: 'cutoff', name: 'Cutoff', min: 20, max: 20000, default: 1500, unit: 'Hz', curve: 'exp', group: ANALOG_FILTER_GROUP,
      description: 'Where the filter sits for middle C with the envelope closed.' },
    { id: 'resonance', name: 'Resonance', min: 0, max: 1, default: 0.2, group: ANALOG_FILTER_GROUP },
    { id: 'drive', name: 'Drive', min: 1, max: 8, default: 1, unit: 'x', group: ANALOG_FILTER_GROUP,
      active: { param: 'filter.type', is: [...DRIVEN_MODES] },
      description: 'Level into the circuit. Higher saturates its stages, and the resonance with them. On notches a loud notch tightens and saturates.' },
    { id: 'morph', name: 'Morph', min: 0, max: 1, default: 0, group: ANALOG_FILTER_GROUP,
      active: { param: 'filter.type', is: [...MORPHING_MODES] },
      description: 'The response of the two-pole circuits: lowpass, bandpass, highpass from left to right. On statevar the middle is a notch. On formant, the vowel from back (oo, oh) to front (ee, eh). On notches, the ratio between neighboring notches: 1.2 at zero, 1.61 in the middle, an octave at one.' },
    { id: 'open', name: 'Open', min: 0, max: 1, default: 0.5, group: ANALOG_FILTER_GROUP,
      active: { param: 'filter.type', is: [...OPENING_MODES] },
      description: 'On formant, the vowel from closed (oo, ee) to open (ah, ae).' },
    { id: 'keytrack', name: 'Key Track', min: 0, max: 1, default: 0.5, group: ANALOG_FILTER_GROUP,
      description: 'How far the cutoff follows the note: at one it moves as far as the note does, from middle C.' },
    { id: 'envamount', name: 'Env Amount', min: -96, max: 96, default: 24, unit: 'st', group: ANALOG_FILTER_GROUP,
      description: 'How far the filter envelope moves the cutoff at its peak, up or down.' },
    { id: 'velocity', name: 'Velocity', min: 0, max: 1, default: 0.5, group: ANALOG_FILTER_GROUP,
      description: 'How much a note\'s velocity scales the filter envelope: at one a soft note barely opens it and a hard one opens it all the way.' },

    analogSeconds('fenv.attack', 'Filter Attack', 0.002, ANALOG_FILTER_ENV),
    analogSeconds('fenv.decay', 'Filter Decay', 0.3, ANALOG_FILTER_ENV),
    { id: 'fenv.sustain', name: 'Filter Sustain', min: 0, max: 1, default: 0.3, group: ANALOG_FILTER_ENV },
    analogSeconds('fenv.release', 'Filter Release', 0.2, ANALOG_FILTER_ENV),
    analogCurve('fenv.acurve', 'Filter Attack Curve', ANALOG_FILTER_ENV, 'Zero is a straight line; negative rises fast and levels off, positive holds back and then rushes.'),
    analogCurve('fenv.dcurve', 'Filter Decay Curve', ANALOG_FILTER_ENV, 'Zero is a straight line; negative falls fast and trails off.'),
    analogCurve('fenv.rcurve', 'Filter Release Curve', ANALOG_FILTER_ENV, 'Zero is a straight line; negative drops away quickly and then hangs.'),

    { ...analogSeconds('ampenv.attack', 'Amp Attack', 0.005, ANALOG_AMP_ENV), amp: 'attack' },
    { ...analogSeconds('ampenv.decay', 'Amp Decay', 0.1, ANALOG_AMP_ENV), amp: 'decay' },
    { id: 'ampenv.sustain', name: 'Amp Sustain', min: 0, max: 1, default: 0.8, group: ANALOG_AMP_ENV, amp: 'sustain' },
    { ...analogSeconds('ampenv.release', 'Amp Release', 0.15, ANALOG_AMP_ENV), amp: 'release' },
    analogCurve('env.acurve', 'Attack Curve', ANALOG_AMP_ENV, 'Zero is a straight line; negative rises fast and levels off, positive holds back and then rushes.'),
    analogCurve('env.dcurve', 'Decay Curve', ANALOG_AMP_ENV, 'Zero is a straight line; negative falls fast and trails off.'),
    analogCurve('env.rcurve', 'Release Curve', ANALOG_AMP_ENV, 'Zero is a straight line; negative drops away quickly and then hangs, positive holds the level and then cuts.'),

    { id: 'sweep', name: 'Sweep', min: -48, max: 48, default: 0, unit: 'st', group: ANALOG_VOICE,
      description: 'How far from its pitch each note starts, in semitones: above it, or below it under zero. It glides there over Sweep time.' },
    { id: 'sweeptime', name: 'Sweep time', min: 0.001, max: 2, default: 0.05, unit: 's', curve: 'pow', curveExp: 3, group: ANALOG_VOICE,
      description: 'How long a note takes to sweep onto its pitch.' },
    { id: 'glide', name: 'Glide', min: 0, max: 5, default: 0, unit: 's', curve: 'pow', curveExp: 3, group: ANALOG_VOICE,
      description: 'How long a slide between notes takes. With one voice it slides between notes played over each other; with more, each voice slides from what it last played.' },
    { id: 'level', name: 'Level', min: 0, max: 1, default: 0.7, group: ANALOG_VOICE },
    { id: 'voices', name: 'Voices', min: 1, open: true, uiMax: ANALOG_VOICES_KNOB, default: 8, step: 1, rate: 'k', ui: 'number', group: ANALOG_VOICE,
      description: 'How many notes sound at once. At one it is a monosynth.' },
  ],
  figures: [
    {
      id: 'response',
      kind: 'response',
      group: ANALOG_FILTER_GROUP,
      title: 'response',
      description: 'The filter at Cutoff, Resonance and Morph, before the note and the envelope move it. Drag across for the cutoff, up for the resonance.',
      params: { mode: 'filter.type', cutoff: 'cutoff', resonance: 'resonance', drive: 'drive', morph: 'morph', open: 'open' },
      drag: { x: 'cutoff', y: 'resonance' },
    },
    {
      id: 'filterenv',
      kind: 'adsr',
      group: ANALOG_FILTER_ENV,
      title: 'envelope',
      description: 'The filter envelope, which Env Amount scales. Drag a point for its stage, the plateau for the sustain level.',
      params: {
        attack: 'fenv.attack', decay: 'fenv.decay', sustain: 'fenv.sustain', release: 'fenv.release',
        acurve: 'fenv.acurve', dcurve: 'fenv.dcurve', rcurve: 'fenv.rcurve',
      },
      subsumes: ['acurve', 'dcurve', 'rcurve'],
    },
    {
      id: 'ampenv',
      kind: 'adsr',
      group: ANALOG_AMP_ENV,
      title: 'envelope',
      description: 'The amplitude envelope. Drag a point for its stage, the plateau for the sustain level.',
      params: {
        attack: 'ampenv.attack', decay: 'ampenv.decay', sustain: 'ampenv.sustain', release: 'ampenv.release',
        acurve: 'env.acurve', dcurve: 'env.dcurve', rcurve: 'env.rcurve',
      },
      subsumes: ['acurve', 'dcurve', 'rcurve'],
    },
  ],
  panel: { rows: [[ANALOG_OSC, ANALOG_MIXER], [ANALOG_FILTER_GROUP], [ANALOG_FILTER_ENV, ANALOG_AMP_ENV], [ANALOG_VOICE]] },
  // Every one names Voices: a mono patch is one voice, and the next preset puts the voices back.
  presets: {
    acid: {
      'osc1.shape': 0, mix: 0, drift: 0.05, 'filter.type': ANALOG_TYPE.diode, cutoff: 220, resonance: 0.88, drive: 3.45,
      keytrack: 0.3, envamount: 52, velocity: 0.8,
      'fenv.attack': 0.001, 'fenv.decay': 0.16, 'fenv.sustain': 0, 'fenv.release': 0.08,
      'ampenv.attack': 0.002, 'ampenv.decay': 0.4, 'ampenv.sustain': 0.6, 'ampenv.release': 0.03,
      glide: 0.05, voices: 1,
    },
    bass: {
      'osc1.shape': 0, 'osc2.shape': 1, 'osc2.semi': -12, 'osc2.detune': 4, mix: 0.4, sub: 0.6, drift: 0.1,
      cutoff: 320, resonance: 0.3, drive: 3.8, keytrack: 0.4, envamount: 30, velocity: 0.4,
      'fenv.attack': 0.001, 'fenv.decay': 0.25, 'fenv.sustain': 0.15, 'fenv.release': 0.1,
      'ampenv.attack': 0.002, 'ampenv.decay': 0.3, 'ampenv.sustain': 0.85, 'ampenv.release': 0.06,
      voices: 1,
    },
    lead: {
      'osc1.shape': 0, 'osc2.shape': 1, 'osc2.width': 0.3, 'osc2.detune': 9, mix: 0.5, drift: 0.25,
      cutoff: 1800, resonance: 0.35, drive: 2.75, keytrack: 0.8, envamount: 18, velocity: 0.5,
      'fenv.attack': 0.01, 'fenv.decay': 0.5, 'fenv.sustain': 0.4, 'fenv.release': 0.3,
      'ampenv.attack': 0.005, 'ampenv.decay': 0.2, 'ampenv.sustain': 0.9, 'ampenv.release': 0.2,
      glide: 0.04, voices: 1,
    },
    pad: {
      'osc1.shape': 0, 'osc2.shape': 0, 'osc2.detune': 14, mix: 0.5, noise: 0.03, drift: 0.4, 'filter.type': ANALOG_TYPE.statevar,
      cutoff: 900, resonance: 0.15, keytrack: 0.5, envamount: 14, velocity: 0.2,
      'fenv.attack': 1.2, 'fenv.decay': 2, 'fenv.sustain': 0.5, 'fenv.release': 2,
      'ampenv.attack': 0.8, 'ampenv.decay': 1, 'ampenv.sustain': 0.9, 'ampenv.release': 2.5,
      voices: 8,
    },
    brass: {
      'osc1.shape': 0, 'osc2.shape': 0, 'osc2.detune': 6, mix: 0.5, drift: 0.2, 'filter.type': ANALOG_TYPE.ota,
      cutoff: 600, resonance: 0.1, drive: 1.6, keytrack: 0.7, envamount: 36, velocity: 0.6,
      'fenv.attack': 0.06, 'fenv.decay': 0.4, 'fenv.sustain': 0.45, 'fenv.release': 0.2,
      'ampenv.attack': 0.03, 'ampenv.decay': 0.2, 'ampenv.sustain': 0.85, 'ampenv.release': 0.2,
      voices: 8,
    },
    pluck: {
      'osc1.shape': 1, 'osc1.width': 0.35, 'osc2.shape': 0, 'osc2.semi': 12, 'osc2.detune': 3, mix: 0.3, drift: 0.1,
      cutoff: 400, resonance: 0.4, keytrack: 0.6, envamount: 40, velocity: 0.7,
      'fenv.attack': 0.001, 'fenv.decay': 0.18, 'fenv.sustain': 0, 'fenv.release': 0.18,
      'ampenv.attack': 0.001, 'ampenv.decay': 0.5, 'ampenv.sustain': 0, 'ampenv.release': 0.3,
      voices: 8,
    },
    sync: {
      'osc1.shape': 0, 'osc2.shape': 0, 'osc2.semi': 9, 'osc2.detune': 0, sync: 1, mix: 0.8, drift: 0.15,
      cutoff: 3000, resonance: 0.2, drive: 3.1, keytrack: 0.8, envamount: 12, velocity: 0.4,
      'fenv.attack': 0.005, 'fenv.decay': 0.6, 'fenv.sustain': 0.5, 'fenv.release': 0.3,
      'ampenv.attack': 0.003, 'ampenv.decay': 0.3, 'ampenv.sustain': 0.85, 'ampenv.release': 0.2,
      glide: 0.03, voices: 1,
    },
    strings: {
      'osc1.shape': 0, 'osc2.shape': 0, 'osc2.detune': 18, mix: 0.5, drift: 0.5, 'filter.type': ANALOG_TYPE.sallen,
      cutoff: 2400, resonance: 0.05, keytrack: 0.6, envamount: 6, velocity: 0.3,
      'fenv.attack': 0.4, 'fenv.decay': 1, 'fenv.sustain': 0.7, 'fenv.release': 1,
      'ampenv.attack': 0.35, 'ampenv.decay': 0.5, 'ampenv.sustain': 0.9, 'ampenv.release': 1.2,
      voices: 8,
    },
    keys: {
      'osc1.shape': 1, 'osc1.width': 0.5, 'osc2.shape': 2, 'osc2.semi': 12, mix: 0.35, drift: 0.15, 'filter.type': ANALOG_TYPE.statevar,
      cutoff: 1200, resonance: 0.1, keytrack: 0.8, envamount: 20, velocity: 0.6,
      'fenv.attack': 0.001, 'fenv.decay': 0.7, 'fenv.sustain': 0.2, 'fenv.release': 0.4,
      'ampenv.attack': 0.002, 'ampenv.decay': 1.2, 'ampenv.sustain': 0.4, 'ampenv.release': 0.4,
      voices: 8,
    },
    sub: {
      'osc1.shape': 2, 'osc2.shape': 3, 'osc2.semi': -12, 'osc2.detune': 0, mix: 0.5, sub: 0.3, drift: 0.05, 'filter.type': ANALOG_TYPE.statevar,
      cutoff: 400, resonance: 0, keytrack: 1, envamount: 6, velocity: 0.2,
      'fenv.attack': 0.001, 'fenv.decay': 0.2, 'fenv.sustain': 0.5, 'fenv.release': 0.1,
      'ampenv.attack': 0.004, 'ampenv.decay': 0.2, 'ampenv.sustain': 1, 'ampenv.release': 0.08,
      glide: 0.02, voices: 1,
    },
  },
});

// --- the voice --------------------------------------------------------------------------------

/**
 * One stream of xorshift32 with unsigned shifts throughout, the same sequence here and in C++
 * (on an unsigned int).
 */
class AnalogRandom {
  constructor() { this.state = 1; }
  seed(s) { this.state = (s >>> 0) || 1; }
  white() {
    let x = this.state;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17; x >>>= 0;
    x ^= x << 5; x >>>= 0;
    this.state = x;
    return x / 2147483648 - 1;
  }
}

/** A shape's value at a phase, 0..1, centered on zero. */
function analogWave(shape, p, w) {
  switch (shape) {
    case ANALOG_SAW: return 2 * p - 1;
    case ANALOG_SQUARE: return p < w ? 2 - 2 * w : -2 * w;
    case ANALOG_TRIANGLE: return p < 0.5 ? 4 * p - 1 : 3 - 4 * p;
    default: return Math.sin(ANALOG_TWO_PI * p);
  }
}

/** A shape's analogSlope at a phase, per cycle. */
function analogSlope(shape, p) {
  switch (shape) {
    case ANALOG_SAW: return 2;
    case ANALOG_SQUARE: return 0;
    case ANALOG_TRIANGLE: return p < 0.5 ? 4 : -4;
    default: return ANALOG_TWO_PI * Math.cos(ANALOG_TWO_PI * p);
  }
}

/**
 * Moves an oscillator's phase from `from` to `to` (less than a cycle on), drawing every jump and
 * corner it passes into the line at `gain`, and returns where it ends, within the cycle. `agoEnd`
 * is how long before the coming sample the move ends; `dt` is the phase step a sample.
 */
function analogTravel(line, shape, w, gain, from, to, dt, agoEnd) {
  switch (shape) {
    case ANALOG_SAW:
      if (to >= 1) {
        to -= 1;
        line.jump(agoEnd + to / dt, -2 * gain);
      }
      return to;
    case ANALOG_SQUARE:
      if (from < w && to >= w) line.jump(agoEnd + (to - w) / dt, -2 * gain);
      if (to >= 1) {
        to -= 1;
        line.jump(agoEnd + to / dt, 2 * gain);
        if (to >= w) line.jump(agoEnd + (to - w) / dt, -2 * gain);
      }
      return to;
    case ANALOG_TRIANGLE:
      if (from < 0.5 && to >= 0.5) line.kink(agoEnd + (to - 0.5) / dt, -8 * dt * gain);
      if (to >= 1) {
        to -= 1;
        line.kink(agoEnd + to / dt, 8 * dt * gain);
        if (to >= 0.5) line.kink(agoEnd + (to - 0.5) / dt, -8 * dt * gain);
      }
      return to;
    default:
      return to >= 1 ? to - 1 : to;
  }
}

class AnalogVoice {
  constructor(sampleRate, character, slot) {
    this.sampleRate = sampleRate;
    this.character = character;
    this.cv = new CharacterVoice(character, slot, 2);
    this.line = new BlepLine();
    this.filter = new MultiFilter(sampleRate);
    this.ampEnv = new Adsr(sampleRate);
    this.filterEnv = new Adsr(sampleRate);
    this.random = new AnalogRandom();
    this.noise = new AnalogRandom();
    this.live = new LivePitch(sampleRate);
    this.note = -1;
    this.id = 0;         // the id the note came with (see dsp/livepitch.mjs), or 0
    this.velocity = 1;
    this.age = 0;
    this.releasing = false;
    this.holds = 0;
    this.fmIn = 0;       // osc 2's wave the sample before, which FM reads
    this.sweep = 0;      // how far from the note the voice still is, in semitones (Sweep)
    this.sweepK = 1;
    this.target = 60;    // the note the pitch is going to, and where it is (both in semitones)
    this.pitch = 60;
    this.phase1 = 0;
    this.phase2 = 0;
    this.sub = 1;
    this.drift1 = 0;
    this.drift2 = 0;
    this.drift1To = 0;
    this.drift2To = 0;
    this.driftLeft = 0;
  }

  get active() { return this.ampEnv.active; }

  /**
   * Starts a note, sliding from `glideFrom` (a note) when there is one. A voice that had finished
   * starts clean - its oscillators at phases the seed picks - and one still sounding carries on
   * from where it is, so a steal does not click.
   */
  noteOn(note, velocity, seed, glideFrom, id = 0) {
    const wasIdle = !this.ampEnv.active;
    if (wasIdle) {
      this.line.reset();
      this.filter.reset();
      this.fmIn = 0;
      this.random.seed(seed);
      this.noise.seed(seed ^ 0x9e3779b9);
      this.phase1 = (this.random.white() + 1) * 0.5;
      this.phase2 = (this.random.white() + 1) * 0.5;
      this.sub = 1;
      this.drift1 = this.random.white();
      this.drift2 = this.random.white();
      this.drift1To = this.drift1;
      this.drift2To = this.drift2;
      this.driftLeft = 0;
    }
    if (this.character.on) {
      this.cv.noteOn(note);
      if (wasIdle) {
        const hz = midiToHz(note);
        this.phase1 = this.cv.phase(0, hz, 0);
        this.phase2 = this.cv.phase(1, hz, 0);
      }
    }
    this.note = note;
    this.id = id;
    this.live.reset();
    this.velocity = velocity;
    this.releasing = false;
    this.target = note;
    this.sliding = false;
    this.pitch = glideFrom !== null ? glideFrom : note;
    this.ampEnv.gateOn(true);
    this.filterEnv.gateOn(true);
  }

  /** Starts the note `sweep` semitones off, gliding onto it over `seconds` (Sweep, Sweep time). */
  startSweep(sweep, seconds) {
    this.sweep = Number.isFinite(sweep) ? sweep : 0;
    this.sweepK = sweepFactor(seconds, this.sampleRate);
  }

  /** A monosynth's legato: the pitch goes to `note` and the envelopes carry on. */
  slide(note, id = 0) {
    this.note = note;
    this.id = id;
    this.live.reset();
    this.target = note;
    this.sliding = false;
  }

  /** A slide into `note` (see Sig#slide): as legato, and a voice letting go is taken back up. */
  slideTo(note, id = 0) {
    this.slide(note, id);
    this.sliding = true; // with Glide at zero it still glides, over ANALOG_SLIDE_SEC
    if (this.releasing) {
      this.releasing = false;
      this.ampEnv.resume();
      this.filterEnv.resume();
    }
  }

  noteOff() {
    this.releasing = true;
    this.ampEnv.gateOff();
    this.filterEnv.gateOff();
  }

  /** Renders `count` samples of this voice, `offset` into the block, adding into the output. */
  process(outL, outR, count, offset, s) {
    const p = s.values;
    const sr = this.sampleRate;
    const filter = this.filter;
    const mode = s.type;
    const line = this.line;
    const shape1 = s.shape1;
    const shape2 = s.shape2;
    const sync = s.sync;
    const glideK = this.sliding && s.glideK >= 1 ? s.slideK : s.glideK;
    const driftK = s.driftK;
    const velocity = this.velocity;
    // Character: the slot's tolerances, all ones while it is off.
    const on = this.character.on;
    const cv = this.cv;
    const ae = on ? cv.envScale[0] : 1;
    const fe = on ? cv.envScale[1] : 1;
    const cut = on ? cv.cutoffRatio[0] : 1;
    this.ampEnv.setStages(s.attack * ae, s.decay * ae, s.sustain, s.release * ae, s.acurve, s.dcurve, s.rcurve);
    this.filterEnv.setStages(s.fattack * fe, s.fdecay * fe, s.fsustain, s.frelease * fe, s.facurve, s.fdcurve, s.frcurve);
    let y = 0;

    for (let i = 0; i < count; i++) {
      const j = offset + i;
      if (this.pitch !== this.target) {
        this.pitch += (this.target - this.pitch) * glideK;
        if (Math.abs(this.target - this.pitch) < ANALOG_GLIDE_LAND) this.pitch = this.target;
      }
      const note = this.pitch + this.live.next() + this.sweep + s.bendAt(j);
      if (this.sweep !== 0) this.sweep = sweepNext(this.sweep, this.sweepK);

      // The wander: somewhere new every so often, reached slowly.
      if (--this.driftLeft <= 0) {
        this.driftLeft = s.driftStep;
        this.drift1To = this.random.white();
        this.drift2To = this.random.white();
      }
      this.drift1 += (this.drift1To - this.drift1) * driftK;
      this.drift2 += (this.drift2To - this.drift2) * driftK;
      const wander = (at(p.drift, j) * ANALOG_DRIFT_CENTS) / 100;
      let c1 = 0;
      let c2 = 0;
      if (on) {
        cv.tick(note);
        c1 = cv.cents[0] / 100;
        c2 = cv.cents[1] / 100;
      }
      // FM: osc 2 as it was the sample before scales osc 1's frequency, never below zero.
      const fm = at(p.fm, j);
      const hz1 = midiToHz(note + wander * this.drift1 + c1) / sr;
      const dt1 = Math.min(ANALOG_TOP, fm !== 0 ? Math.max(0, hz1 * (1 + fm * this.fmIn)) : hz1);
      const tune2 = at(p['osc2.semi'], j) + at(p['osc2.detune'], j) / 100;
      const dt2 = Math.min(ANALOG_TOP, midiToHz(note + tune2 + wander * this.drift2 + c2) / sr);
      const w1 = Math.min(1 - ANALOG_MIN_WIDTH, Math.max(ANALOG_MIN_WIDTH, at(p['osc1.width'], j)));
      const w2 = Math.min(1 - ANALOG_MIN_WIDTH, Math.max(ANALOG_MIN_WIDTH, at(p['osc2.width'], j)));
      const mix = analogClamp01(at(p.mix, j));
      const g1 = 1 - mix;
      const g2 = mix;
      const gs = at(p.sub, j);

      // Osc 1, then the sub it flips, then osc 2 - restarted where osc 1 came round, if synced.
      const to1 = this.phase1 + dt1;
      const wrapped = to1 >= 1;
      const ago1 = wrapped ? (to1 - 1) / dt1 : 0;
      this.phase1 = analogTravel(line, shape1, w1, g1, this.phase1, to1, dt1, 0);
      if (wrapped) {
        line.jump(ago1, -2 * this.sub * gs);
        this.sub = -this.sub;
      }
      if (sync && wrapped) {
        const end = analogTravel(line, shape2, w2, g2, this.phase2, this.phase2 + dt2 * (1 - ago1), dt2, ago1);
        line.jump(ago1, g2 * (analogWave(shape2, 0, w2) - analogWave(shape2, end, w2)));
        const bend = analogSlope(shape2, 0) - analogSlope(shape2, end);
        if (bend !== 0) line.kink(ago1, g2 * bend * dt2);
        this.phase2 = analogTravel(line, shape2, w2, g2, 0, dt2 * ago1, dt2, 0);
      } else {
        this.phase2 = analogTravel(line, shape2, w2, g2, this.phase2, this.phase2 + dt2, dt2, 0);
      }
      const wave2 = analogWave(shape2, this.phase2, w2);
      this.fmIn = wave2;
      const plain = g1 * analogWave(shape1, this.phase1, w1) + g2 * wave2
        + gs * this.sub + at(p.noise, j) * this.noise.white();
      const x = line.push(plain);

      // The filter: the knob, moved by the note and by the envelope as hard as the note was played.
      const fenv = this.filterEnv.next();
      const v = at(p.velocity, j);
      const amount = at(p.envamount, j) * (1 - v + v * velocity);
      const semis = at(p.keytrack, j) * (note - ANALOG_TRACK_NOTE) + amount * fenv;
      filter.drive = at(p.drive, j);
      filter.morph = at(p.morph, j);
      filter.open = at(p.open, j);
      filter.setCutoff(at(p.cutoff, j) * cut * Math.pow(2, semis / 12), at(p.resonance, j), mode);
      y = filter.next(x, mode);

      const out = y * this.ampEnv.next() * velocity * at(p.level, j) * ANALOG_VOICE_GAIN;
      outL[i] += out;
      outR[i] += out;
    }

    if (!Number.isFinite(y)) {
      this.line.reset();
      filter.reset();
    }
  }
}

// --- the synth --------------------------------------------------------------------------------

/** A control's value at the end of the block: a number, or the last of a block of values. */
const analogEndOf = (v) => (typeof v === 'number' ? v : v[v.length - 1]);

export class AnalogSynth {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.character = new Character(sampleRate);
    this.voices = Array.from({ length: 16 }, (_, i) => new AnalogVoice(sampleRate, this.character, i)); // as the Wavetable's
    this.voiceCount = 8;
    this.clock = 0;
    this.seed = 1;
    this.events = [];
    this.held = [];   // a monosynth's held notes, oldest first
    this.bend = 0;
    this.bendArray = null;
    this.state = {
      values: Object.fromEntries(ANALOG.params.map((p) => [p.id, p.default])),
      bendAt: (i) => (this.bendArray ? this.bendArray[i] : this.bend),
      shape1: 0, shape2: 0, sync: false, type: 0, sweep: 0, sweepTime: 0.05,
      glideK: 1,
      slideK: 1 - Math.exp(-1 / (ANALOG_SLIDE_SEC * sampleRate)),
      driftK: 1 - Math.exp(-1 / (ANALOG_DRIFT_SMOOTH_SEC * sampleRate)),
      driftStep: Math.round(ANALOG_DRIFT_STEP_SEC * sampleRate),
      attack: 0.005, decay: 0.1, sustain: 0.8, release: 0.15, acurve: -4, dcurve: -4, rcurve: -4,
      fattack: 0.002, fdecay: 0.3, fsustain: 0.3, frelease: 0.2, facurve: -4, fdcurve: -4, frcurve: -4,
    };
  }

  /** The controls in real units: a number, or a block of values for one a signal is moving. */
  setParams(values) {
    const s = this.state.values;
    for (const p of ANALOG.params) {
      const v = values[p.id];
      if (v === undefined) continue;
      if (typeof v === 'number' ? Number.isFinite(v) : v.length > 0) s[p.id] = v;
    }
    const count = analogEndOf(s.voices);
    if (Number.isFinite(count)) {
      const next = Math.max(1, Math.round(count));
      // Into or out of mono: what a monosynth remembers being held is its own.
      if ((next === 1) !== (this.voiceCount === 1)) this.held.length = 0;
      this.voiceCount = next;
    }
    while (this.voices.length < this.voiceCount) this.voices.push(new AnalogVoice(this.sampleRate, this.character, this.voices.length));
  }

  /** character()'s voice half: the engine's seed for this device, and the three amounts. */
  setCharacter(seed, drift, spread, tracking) { this.character.set(seed, drift, spread, tracking); }

  /** The track's bend in semitones: a number while it is still, a block of values while it moves. */
  setBend(bend) {
    if (typeof bend === 'number') {
      this.bend = Number.isFinite(bend) ? bend : 0;
      this.bendArray = null;
    } else {
      this.bend = bend[0];
      this.bendArray = bend;
    }
  }

  /** A note edge `offset` samples into the next block. `id` (not 0) is a note that may be moved while held. */
  queueNoteOn(note, velocity, offset = 0, slide = false, id = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 1, note, velocity, slide, id }); }
  queueNoteOff(note, offset = 0, id = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 0, note, velocity: 0, slide: false, id }); }
  /** The held note `id` moves to `pitch` (see dsp/livepitch.mjs). */
  queueNotePitch(id, pitch, offset = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 2, note: pitch, velocity: 0, slide: false, id }); }

  allNotesOff() {
    this.events.length = 0;
    this.held.length = 0;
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

  /**
   * The voice already on this note, a free one, the oldest releasing one, or the oldest. A note
   * with an id never shares: it takes a voice of its own.
   */
  allocate(note, id = 0) {
    let free = null;
    let oldestReleasing = null;
    let oldest = null;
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
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    const carried = slide ? this._slideVoice() : null;
    if (carried) {
      if (this.voiceCount === 1) {
        if (this.held.length >= ANALOG_HELD) this.held.shift();
        this.held.push(note);
      }
      carried.slideTo(note, id);
      carried.holds = 1;
      carried.age = this.clock++;
      return;
    }
    if (this.voiceCount === 1) {
      const voice = this.voices[0];
      const legato = this.held.length > 0 && voice.active && !voice.releasing;
      if (this.held.length >= ANALOG_HELD) this.held.shift();
      this.held.push(note);
      // One hold on the voice, so the note's off still ends it if Voices goes up before it comes.
      voice.holds = 1;
      if (legato) {
        voice.slide(note, id);
        return;
      }
      voice.age = this.clock++;
      voice.noteOn(note, velocity, this.seed, null, id);
      voice.startSweep(this.state.sweep, this.state.sweepTime);
      return;
    }
    const voice = this.allocate(note, id);
    // Glide slides from whatever this voice was last playing.
    const from = this.state.glideK < 1 && voice.active ? voice.pitch : null;
    const holds = id === 0 && voice.active && voice.note === note && voice.id === 0 && !voice.releasing ? voice.holds + 1 : 1;
    voice.age = this.clock++;
    voice.noteOn(note, velocity, this.seed, from, id);
    voice.startSweep(this.state.sweep, this.state.sweepTime);
    voice.holds = holds;
  }

  stopNote(note, id = 0) {
    if (this.voiceCount === 1) {
      const held = this.held;
      const k = held.lastIndexOf(note);
      // Not one the monosynth took: a note started while there were more voices, still sounding
      // on one of them. It ends the way it would have.
      if (k < 0) { this._release(note, id); return; }
      held.splice(k, 1);
      const voice = this.voices[0];
      if (!voice.active || voice.releasing) return;
      if (held.length === 0) { voice.noteOff(); return; }
      // Back to the note still held, as a monosynth does.
      const top = held[held.length - 1];
      if (top !== voice.note) voice.slide(top);
      return;
    }
    this._release(note, id);
  }

  /**
   * Releases every voice sounding `note`, but for a pitch held twice, whose last off ends it. A
   * note with an id ends the voice it took, and only that one.
   */
  _release(note, id = 0) {
    for (const v of this.voices) {
      if (!(v.active && !v.releasing && (id !== 0 ? v.id === id : v.note === note && v.id === 0))) continue;
      if (--v.holds > 0) continue; // an earlier note on this pitch ending: a later one still holds it
      v.holds = 0;
      v.noteOff();
    }
  }

  /** Moves the held note `id` to `pitch`, from wherever its voice has got to. */
  movePitch(id, pitch) {
    for (const v of this.voices) if (v.active && v.id === id) v.live.aim(pitch - v.note);
  }

  /** What every voice reads once a block: the switches and the envelopes, where the block ends. */
  _prepare() {
    const s = this.state;
    const v = s.values;
    const last = ANALOG_SHAPES.length - 1;
    s.shape1 = Math.min(last, Math.max(0, Math.round(analogEndOf(v['osc1.shape']))));
    s.shape2 = Math.min(last, Math.max(0, Math.round(analogEndOf(v['osc2.shape']))));
    s.sync = analogEndOf(v.sync) >= 0.5;
    s.type = Math.min(FILTER_MODES.length - 1, Math.max(0, Math.round(analogEndOf(v['filter.type']))));
    const glide = analogEndOf(v.glide);
    s.glideK = glide > 0 ? 1 - Math.exp(-1 / (glide * this.sampleRate)) : 1;
    s.sweep = analogEndOf(v.sweep);
    s.sweepTime = analogEndOf(v.sweeptime);
    s.attack = analogEndOf(v['ampenv.attack']);
    s.decay = analogEndOf(v['ampenv.decay']);
    s.sustain = analogEndOf(v['ampenv.sustain']);
    s.release = analogEndOf(v['ampenv.release']);
    s.acurve = analogEndOf(v['env.acurve']);
    s.dcurve = analogEndOf(v['env.dcurve']);
    s.rcurve = analogEndOf(v['env.rcurve']);
    s.fattack = analogEndOf(v['fenv.attack']);
    s.fdecay = analogEndOf(v['fenv.decay']);
    s.fsustain = analogEndOf(v['fenv.sustain']);
    s.frelease = analogEndOf(v['fenv.release']);
    s.facurve = analogEndOf(v['fenv.acurve']);
    s.fdcurve = analogEndOf(v['fenv.dcurve']);
    s.frcurve = analogEndOf(v['fenv.rcurve']);
  }

  /** Renders one block, split wherever a queued note edge falls. */
  process(outL, outR, count) {
    this._prepare();
    const events = this.events;
    if (events.length > 1) events.sort((a, b) => a.at - b.at);
    let at0 = 0;
    let next = 0;
    while (at0 < count) {
      while (next < events.length && events[next].at <= at0) {
        const e = events[next++];
        if (e.kind === 1) this.startNote(e.note, e.velocity, e.slide, e.id);
        else if (e.kind === 2) this.movePitch(e.id, e.note);
        else this.stopNote(e.note, e.id);
      }
      const until = next < events.length ? Math.min(count, events[next].at) : count;
      const n = until - at0;
      if (n > 0) {
        const l = at0 === 0 && n === outL.length ? outL : outL.subarray(at0, at0 + n);
        const r = at0 === 0 && n === outR.length ? outR : outR.subarray(at0, at0 + n);
        for (const v of this.voices) if (v.active) v.process(l, r, n, at0, this.state);
      }
      at0 = until;
    }
    if (next >= events.length) events.length = 0;
    else this.events = events.slice(next).map((e) => ({ ...e, at: Math.max(0, e.at - count) }));
  }
}
