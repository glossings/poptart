// The Drone synth: a stack of free-running oscillators on every note, tuned into a chord and
// modulating each other, all of it run through a worn delay and a diffuse wash whose output comes
// back round as frequency modulation into every oscillator.
//
// THE OSCILLATORS. Each note is one voice of up to five oscillators (Stack), tuned above the note
// by Chord and spread by Detune, each wandering on its own (Drift) and never restarted, so the
// stack beats against itself. Shape runs continuously through sine, triangle, saw and square.
// Each shape is a closed-form sum of its harmonic series with every harmonic n scaled by k^n:
//
//   triangle  asin(k sin t) / asin(k)
//   saw       atan(k sin t / (1 - k cos t)) / asin(k)
//   square    atan(2k sin t / (1 - k^2)) / (2 atan(k))
//
// so a shape is band-limited by choosing k: harmonics fall to 1% (on top of their own slope) at
// half the sample rate, for the oscillator's own pitch. The fundamental of all four lines up, so
// a blend between two adds rather than cancels. Being a function of the phase alone, the shape
// takes phase modulation as a sine does. Sub is a sine an octave under the note.
//
// CHARACTER (dsp/character.mjs) adds to that, on top of the Drift knob: every oscillator's own
// wander, tolerance and tracking, the sub's too (six in all), the filter's cutoff tolerance and
// the swell's, which scales Attack and Release together. Free-running phase is not applied: these
// oscillators never restart, so there is no start phase for it to draw.
//
// THE MODULATION. Cross is phase modulation between the oscillators: in pairs (1 and 2, 3 and 4;
// a fifth on its own modulates itself) or, with Ring, each by the next one round, the last by the
// first. Each reads what the other put out a sample ago. Its depth grows toward low notes (the
// square root of 220 Hz over the note, held between a half and two and a half), so the same
// Cross that colors a high note runs a low one into beating and noise. Feedback is the device's
// own output, after the delay and the wash, fed back as phase modulation into every oscillator of
// every voice: the voices hear each other through it.
//
// THE ENVELOPE. A voice swells in over Attack and away over Release, as a smoothstep of a linear
// ramp; a note played again on a voice that is still sounding carries on from where its level is.
// Env > FM ties Cross and the filter to the swell: at one a voice's Cross is zero and its filter
// four octaves lower when the envelope is closed, rising to the knobs' settings at the top.
//
// MOTION. Every voice carries four slow modulators of its own - for its pitch, its Cross, its
// cutoff and its place in the stereo field - each a looping rise and fall with its own skew
// blended with a smoothly interpolated random line, at Motion Rate times a ratio of its own
// (seeded per note between 0.6 and 1.6). Motion is how far they move things: thirty cents of
// pitch, half again of Cross and two octaves of cutoff at one.
//
// NOISE. Around each oscillator a pitched band: the oscillator's sine multiplied by a random line
// interpolated through its points (four-point Hermite), new points arriving at the band's width
// in Hz (Noise Width: 3 Hz to 3 kHz). Narrow, the sine flutters; wide, it is air at that pitch.
//
// THE LOOP. The voices' sum goes into a stereo delay built on the shared clocked line
// (dsp/clockeddelay.mjs): `clean`; `bbd`, a bucket-brigade line whose clock, filters, compander and
// hiss follow the time; or `lofi`, an eight-bit delay chip clocked below its rating. Around it the
// feedback path: Delay Tone's lowpass, a highpass and a soft clip, and the line itself again on
// every repeat, so each repeat is darker, noisier and more worn than the last. The two clocked
// modes also wobble the time slowly, as a tape or a cheap clock does. Delay Mod moves the time at
// audio rate by the voices' subs, which smears each repeat. Then the wash: four delay lines
// through a Hadamard matrix, diffused on the way in, damped inside, with Shimmer feeding an
// octave-up copy of the tail back into it. The output of all that is what Feedback reads.
//
// KEEPING THE LOOP STABLE. Phase modulation cannot add level, so the global loop cannot grow the
// voices. The two loops that can - the delay's and the wash's - write through a soft clip that
// cannot exceed one, hold their feedback under one, and are AC-coupled; the return Feedback reads
// is soft-clipped, AC-coupled and limited back to one; a voice or a loop that goes non-finite is
// cleared. After the last voice ends the delay and the wash ring on until the output has been
// under -120 dB for two seconds, and then the synth sleeps until the next note.
//
// Translated line for line into native/devices/own/drone.cc for the desktop, and held to it by
// native-device-parity.test.mjs. Everything is computed in double, in the same order.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';
import { DcBlocker, DRIVEN_MODES, FILTER_MODES, MORPHING_MODES, MultiFilter, OPENING_MODES } from '../dsp/filters.mjs';
import { DelayLine } from '../dsp/reverb.mjs';
import { CLOCKED_MODES, ClockedLine } from '../dsp/clockeddelay.mjs';
import { midiToHz } from '../dsp/voice.mjs';
import { Character, CharacterVoice } from '../dsp/character.mjs';

/** The chords a stack is tuned into, in semitones above the note, oscillator by oscillator. */
export const DRONE_CHORDS = Object.freeze(['unison', 'octaves', 'fifths', 'fourths', 'major', 'minor', 'sus', 'cluster']);
const DRONE_INTERVALS = Object.freeze([
  [0, 0, 0, 0, 0],
  [0, 12, 24, 0, 12],
  [0, 7, 12, 19, 24],
  [0, 5, 10, 15, 20],
  [0, 7, 16, 23, 26],
  [0, 7, 15, 22, 26],
  [0, 7, 14, 17, 24],
  [0, 2, 3, 5, 7],
]);
/** The delay's modes, in the order the control lists them. */
export const DRONE_DELAY_MODES = CLOCKED_MODES;
const DRONE_BBD = 1;

/** The most oscillators a voice stacks. */
export const DRONE_STACK = 5;
/** How far the Voices knob reaches, which is no most (see the Wavetable's VOICES_KNOB). */
export const DRONE_VOICES_KNOB = 128;
/** Each oscillator's share of Detune, in order: the first stays on the note. */
const DRONE_SPREAD = Object.freeze([0, 0.5, -0.5, 0.25, -0.25]);
/** Drift at one, in semitones either way, and how often and how slowly the wander moves. */
const DRONE_DRIFT_SEMIS = 0.25;
const DRONE_DRIFT_STEP_SEC = 1.3;
const DRONE_DRIFT_SMOOTH_SEC = 0.6;
/** How quickly a stack follows a change of Chord, and an oscillator Stack adds or takes away. */
const DRONE_CHORD_GLIDE_SEC = 0.06;
const DRONE_STACK_FADE_SEC = 0.03;
/** Every harmonic is at this share of its own slope's level at half the sample rate. */
const DRONE_ROLLOFF = Math.log(0.01);
const DRONE_K_MAX = 0.998;
/** The highest an oscillator plays, as a share of the sample rate: past it, it is held there. */
const DRONE_TOP = 0.45;
/** Cross and Feedback at one, in cycles of phase, at the reference pitch. */
const DRONE_CROSS_INDEX = 1;
const DRONE_FEEDBACK_INDEX = 0.6;
/** The pitch the low-note scaling is one at, and how far it reaches either way. */
const DRONE_LOW_HZ = 220;
const DRONE_LOW_MIN = 0.5;
const DRONE_LOW_MAX = 2.5;
/** How far Env > FM closes the filter when the envelope is shut, in octaves. */
const DRONE_ENV_OCTAVES = 4;
/** Motion at one: semitones of pitch, the share of Cross, octaves of cutoff, and the pan. */
const DRONE_MOTION_SEMIS = 0.3;
const DRONE_MOTION_CROSS = 0.5;
const DRONE_MOTION_OCTAVES = 2;
const DRONE_MOTION_PAN = 0.5;
/** The four modulators each voice carries: pitch, Cross, cutoff, pan. */
const DRONE_MODULATORS = 4;
/** Noise Width's ends, as 3 Hz times two to the power of ten times the knob. */
const DRONE_NOISE_HZ = 3;
const DRONE_NOISE_OCTAVES = 10;
const DRONE_NOISE_GAIN = 1.5;
const DRONE_SUB_GAIN = 0.8;
/**
 * Each shape's level against a sine's: a triangle and a saw are 1.8 dB quieter for the same peak,
 * a square 3 dB louder, so each is scaled to a sine's RMS and Shape moves the tone, not the level.
 */
const DRONE_SHAPE_GAIN = Object.freeze([1, Math.sqrt(1.5), Math.sqrt(1.5), Math.SQRT1_2]);
/** A voice's level against the controls. */
const DRONE_VOICE_GAIN = 0.33;

// The delay.
const DRONE_DELAY_MAX_SEC = 2;
/** The most of each repeat that goes round again, at the top of Delay Feedback. */
const DRONE_DELAY_FB_MAX = 0.96;
/** Delay Tone's lowpass, from its bottom to its top, in Hz. */
const DRONE_TONE_LOW = 300;
const DRONE_TONE_HIGH = 16000;
/** The highpass in the delay's feedback, in Hz. */
const DRONE_DELAY_HP = 40;
/** How long a change of Delay Time or Width takes to glide most of the way, in seconds. */
const DRONE_DELAY_GLIDE_SEC = 0.08;
/** Delay Mod at one, in seconds either way. */
const DRONE_DELAY_MOD_SEC = 0.0015;
/** Width at one: the right line this much longer than the left, and the left this much shorter. */
const DRONE_DELAY_SPREAD = 0.03;
/** Each mode's wow, as a share of the time, and its rate. */
const DRONE_WOW = Object.freeze([0, 0.001, 0.003]);
const DRONE_WOW_HZ = Object.freeze([0.5, 0.43, 0.61]);
const DRONE_FLUTTER_HZ = 6.3;

// The wash.
const DRONE_WASH_LINES = Object.freeze([1693, 2083, 2617, 3191]);
const DRONE_WASH_DIFFUSE = Object.freeze([142, 107, 379, 277]);
const DRONE_WASH_RATE = 48000;
const DRONE_WASH_MAX_SCALE = 1.5;
/** Size: the lines from 0.6 to 1.5 times their length, the tail from 1.5 s to 60 s. */
const DRONE_WASH_DECAY_LOW = 1.5;
const DRONE_WASH_DECAY_RATIO = 40;
const DRONE_WASH_DAMP = 0.4;
const DRONE_WASH_IN = 0.5;
const DRONE_WASH_OUT = 0.6;
const DRONE_WASH_WOBBLE = 0.002;
const DRONE_WASH_WOBBLE_HZ = Object.freeze([0.13, 0.17, 0.23, 0.29]);
const DRONE_DIFFUSE_GAIN = 0.6;
/** The shimmer's grain, in seconds, and how much of it goes back in at the top of Shimmer. */
const DRONE_SHIFT_SEC = 0.06;
const DRONE_SHIMMER_GAIN = 0.6;

// The loop's return.
const DRONE_RETURN_GAIN = 1.5;
const DRONE_RETURN_DC_HZ = 10;
const DRONE_RETURN_RELEASE_SEC = 0.2;
/** The output's level under which the tail counts as gone, and for how long before it sleeps. */
const DRONE_QUIET = 1e-6;
const DRONE_QUIET_SEC = 2;
const DRONE_FLUSH = 1e-20;
const DRONE_TWO_PI = 2 * Math.PI;
const DRONE_HALF_PI = 0.5 * Math.PI;

/** A filter type's index by name, for the presets. */
const DRONE_TYPE = Object.freeze(Object.fromEntries(FILTER_MODES.map((name, i) => [name, i])));

/**
 * The soft clip every loop writes through: unity slope at zero, flat at one from 1.5 on, so the
 * curve meets its clamp without a kink.
 */
function droneClip(x) {
  return x >= 1.5 ? 1 : (x <= -1.5 ? -1 : x - (4 * x * x * x) / 27);
}

// --- the descriptor ---------------------------------------------------------------------------

const DRONE_OSC = 'Oscillators';
const DRONE_FM = 'FM';
const DRONE_ENV = 'Envelope';
const DRONE_TONE = 'Tone';
const DRONE_NOISE = 'Noise';
const DRONE_MOTION = 'Motion';
const DRONE_DELAY = 'Delay';
const DRONE_WASH = 'Wash';
const DRONE_OUT = 'Out';

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const DRONE_PRESETS = Object.freeze({
  // Organ chords: steady, near-sine stacks with little modulation.
  organ: { shape: 0.5, stack: 5, chord: 1, detune: 2, drift: 0.1, cross: 0.05, feedback: 0.05, envfm: 0.2, attack: 1.5, release: 3,
    'filter.type': DRONE_TYPE.lowpass, cutoff: 5000, noise: 0, motion: 0.15, 'delay.mix': 0.15, wash: 0.35 },
  reed: { shape: 2.6, stack: 3, chord: 2, detune: 4, cross: 0.08, feedback: 0.1, envfm: 0.3, attack: 2, release: 4,
    'filter.type': DRONE_TYPE['lowpass 24'], cutoff: 1200, resonance: 0.25, noise: 0.05, 'delay.mix': 0.2, wash: 0.4 },
  cathedral: { shape: 1, stack: 5, chord: 4, detune: 5, cross: 0.1, feedback: 0.15, attack: 6, release: 15, cutoff: 3000,
    'delay.mode': 0, 'delay.time': 0.9, 'delay.feedback': 0.6, 'delay.mix': 0.25, wash: 0.75, size: 0.9, shimmer: 0.35 },
  // Beating: close or detuned stacks that pulse against themselves.
  beating: { shape: 0.3, stack: 5, chord: 0, detune: 25, drift: 0.5, cross: 0.25, feedback: 0.2, cutoff: 2500, motion: 0.3 },
  swarm: { shape: 1.6, stack: 5, chord: 7, detune: 45, drift: 1, cross: 0.4, feedback: 0.3, motion: 0.8, 'motion.rate': 0.15,
    cutoff: 1800, resonance: 0.3, wash: 0.55 },
  dusk: { shape: 1.8, stack: 4, chord: 5, detune: 8, cross: 0.2, cutoff: 1200, resonance: 0.35, attack: 5, release: 10, wash: 0.6, size: 0.75 },
  // Storms: deep Cross, the ring, and the loop fed back hard.
  storm: { shape: 2, stack: 5, chord: 3, cross: 0.85, ring: 1, feedback: 0.7, envfm: 0.6, attack: 2, resonance: 0.5, cutoff: 2600,
    'delay.mode': 2, 'delay.time': 0.45, 'delay.feedback': 0.75, 'delay.mix': 0.4, wash: 0.5 },
  static: { shape: 0.8, stack: 3, chord: 0, cross: 1, ring: 1, feedback: 1, envfm: 0.2, noise: 0.4, 'noise.width': 0.8,
    'filter.type': DRONE_TYPE.diode, cutoff: 3000, resonance: 0.4, drive: 3, attack: 1, 'delay.mix': 0.3, wash: 0.35 },
  engine: { shape: 2.4, stack: 4, chord: 1, cross: 0.55, ring: 1, feedback: 0.35, 'filter.type': DRONE_TYPE.diode, cutoff: 900,
    resonance: 0.55, drive: 4, motion: 0.5, 'motion.rate': 0.3, 'delay.time': 0.18, 'delay.feedback': 0.6, 'delay.mix': 0.3, wash: 0.3 },
  // Worn tape and chips: long, degrading repeats.
  ruin: { shape: 1.2, cross: 0.2, feedback: 0.4, 'delay.mode': 2, 'delay.time': 1.6, 'delay.feedback': 0.85, 'delay.tone': 0.3,
    'delay.mod': 0.5, 'delay.mix': 0.55, wash: 0.3, cutoff: 1600 },
  worn: { shape: 1.5, stack: 4, chord: 6, cross: 0.15, 'delay.mode': 1, 'delay.time': 1.2, 'delay.feedback': 0.8, 'delay.tone': 0.35,
    'delay.mod': 0.35, 'delay.mix': 0.5, wash: 0.4 },
  // Shimmer: the wash fed an octave up.
  shimmer: { shape: 0.8, stack: 4, chord: 6, cross: 0.1, cutoff: 4000, attack: 5, release: 12, 'delay.mode': 0, 'delay.mix': 0.2,
    wash: 0.8, size: 0.85, shimmer: 0.8 },
  halo: { shape: 0.6, stack: 3, chord: 1, detune: 14, cross: 0.06, feedback: 0.1, attack: 8, release: 20, cutoff: 6000,
    'delay.mode': 0, 'delay.time': 1.1, 'delay.mix': 0.3, wash: 0.65, size: 1, shimmer: 0.6 },
  glass: { shape: 0, stack: 5, chord: 4, detune: 3, cross: 0.12, feedback: 0.1, 'filter.type': DRONE_TYPE.peak, cutoff: 7000,
    resonance: 0.4, noise: 0, wash: 0.6, shimmer: 0.5, size: 0.7 },
  // Breath and air: the noise band around each oscillator.
  breath: { shape: 0, stack: 3, chord: 2, sub: 0, cross: 0, feedback: 0.05, noise: 0.7, 'noise.width': 0.6, cutoff: 6000,
    'filter.type': DRONE_TYPE.lowpass, wash: 0.55 },
  air: { shape: 0, stack: 5, chord: 6, sub: 0, cross: 0, feedback: 0, noise: 1, 'noise.width': 0.85, 'filter.type': DRONE_TYPE.highpass,
    cutoff: 300, wash: 0.7, size: 0.8, shimmer: 0.2 },
  flutter: { shape: 0.4, stack: 2, chord: 2, noise: 0.7, 'noise.width': 0.05, cross: 0.08, cutoff: 3500, motion: 0.5 },
  // Sub drones.
  sub: { shape: 0.2, stack: 1, chord: 0, sub: 1, cross: 0.1, feedback: 0.1, cutoff: 400, resonance: 0.1, noise: 0.05,
    'delay.mix': 0.1, wash: 0.2 },
  abyss: { shape: 1.2, stack: 2, chord: 1, sub: 0.9, cross: 0.3, feedback: 0.3, cutoff: 600, resonance: 0.4, drive: 3,
    attack: 6, release: 14, wash: 0.5, size: 1 },
  // Slowly mutating.
  mutate: { shape: 1.6, stack: 4, chord: 3, drift: 0.7, cross: 0.35, envfm: 0.8, motion: 1, 'motion.rate': 0.02, cutoff: 1800,
    resonance: 0.35, wash: 0.5 },
  tide: { shape: 1.1, stack: 3, chord: 5, cross: 0.25, feedback: 0.4, motion: 0.8, 'motion.rate': 0.2, 'delay.mod': 0.4, wash: 0.5 },
});

export const DRONE = defineDevice({
  id: 'Drone',
  kind: 'synth',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-drone',
  description: 'Stacks of free-running oscillators tuned into chords and modulating each other, swelling in and out, through a worn delay and a diffuse wash whose output comes back as frequency modulation into every voice.',
  channels: { in: 0, out: 2 },
  params: [
    { id: 'shape', name: 'Shape', min: 0, max: 3, default: 1.4, group: DRONE_OSC,
      description: 'Sine at 0, triangle at 1, saw at 2, square at 3, and a blend between.' },
    { id: 'stack', name: 'Stack', min: 1, max: DRONE_STACK, default: 3, step: 1, rate: 'k', ui: 'number', group: DRONE_OSC,
      description: 'How many oscillators each note plays.' },
    { id: 'chord', name: 'Chord', default: DRONE_CHORDS.indexOf('fifths'), options: [...DRONE_CHORDS], rate: 'k', group: DRONE_OSC,
      description: 'How the stack is tuned above the note. Stack takes the first of its notes.' },
    { id: 'detune', name: 'Detune', min: 0, max: 50, default: 6, unit: 'ct', group: DRONE_OSC,
      description: 'How far the stack is spread out of tune, in cents, so its notes beat against each other.' },
    { id: 'drift', name: 'Drift', min: 0, max: 1, default: 0.3, group: DRONE_OSC,
      description: 'How far each oscillator wanders out of tune on its own, slowly. At one, a quarter of a semitone either way.' },
    { id: 'sub', name: 'Sub', min: 0, max: 1, default: 0.35, group: DRONE_OSC,
      description: 'A sine an octave below the note.' },

    { id: 'cross', name: 'Cross', min: 0, max: 1, default: 0.18, group: DRONE_FM,
      description: 'How hard the oscillators modulate each other. Deeper on low notes: from a plain chord through beating to noise.' },
    { id: 'ring', name: 'Ring', min: 0, max: 1, default: 0, ui: 'toggle', rate: 'k', group: DRONE_FM,
      description: 'Each oscillator modulated by the next one round, rather than in pairs.' },
    { id: 'feedback', name: 'Feedback', min: 0, max: 1, default: 0.25, group: DRONE_FM,
      description: 'How hard the output, after the delay and the wash, modulates every oscillator.' },
    { id: 'envfm', name: 'Env > FM', min: 0, max: 1, default: 0.5, group: DRONE_FM,
      description: 'How much each voice\'s envelope also opens its Cross and its filter. At one both are shut while the envelope is.' },

    { id: 'attack', name: 'Attack', min: 0.005, max: 60, default: 3, unit: 's', curve: 'pow', curveExp: 3, group: DRONE_ENV, amp: 'attack',
      description: 'How long a note takes to swell in.' },
    { id: 'release', name: 'Release', min: 0.01, max: 60, default: 7, unit: 's', curve: 'pow', curveExp: 3, group: DRONE_ENV, amp: 'release',
      description: 'How long a note takes to fade once it ends.' },

    { id: 'filter.type', name: 'Filter Type', default: FILTER_MODES.indexOf('ladder'), options: [...FILTER_MODES], rate: 'k', group: DRONE_TONE,
      description: 'The filter each voice plays through: any of the Filter device\'s modes.' },
    { id: 'cutoff', name: 'Cutoff', min: 20, max: 20000, default: 2200, unit: 'Hz', curve: 'exp', group: DRONE_TONE,
      description: 'Where the filter sits with the envelope open.' },
    { id: 'resonance', name: 'Resonance', min: 0, max: 1, default: 0.2, group: DRONE_TONE },
    { id: 'drive', name: 'Drive', min: 1, max: 8, default: 1.5, unit: 'x', group: DRONE_TONE,
      active: { param: 'filter.type', is: [...DRIVEN_MODES] },
      description: 'Level into the circuit. Higher saturates its stages. On notches a loud notch tightens and saturates.' },
    { id: 'morph', name: 'Morph', min: 0, max: 1, default: 0, group: DRONE_TONE,
      active: { param: 'filter.type', is: [...MORPHING_MODES] },
      description: 'The response of the two-pole circuits: lowpass, bandpass, highpass from left to right. On statevar the middle is a notch. On formant, the vowel from back (oo, oh) to front (ee, eh). On notches, the ratio between neighboring notches: 1.2 at zero, 1.61 in the middle, an octave at one.' },
    { id: 'open', name: 'Open', min: 0, max: 1, default: 0.5, group: DRONE_TONE,
      active: { param: 'filter.type', is: [...OPENING_MODES] },
      description: 'On formant, the vowel from closed (oo, ee) to open (ah, ae).' },

    { id: 'noise', name: 'Noise', min: 0, max: 1, default: 0.12, group: DRONE_NOISE,
      description: 'A band of noise around each oscillator\'s pitch.' },
    { id: 'noise.width', name: 'Noise Width', min: 0, max: 1, default: 0.25, group: DRONE_NOISE,
      description: 'How wide the band is: a fluttering sine at zero, air at one (3 Hz to 3 kHz).' },

    { id: 'motion', name: 'Motion', min: 0, max: 1, default: 0.4, group: DRONE_MOTION,
      description: 'How far each voice\'s own slow modulators move its pitch, Cross, cutoff and place in the stereo field.' },
    { id: 'motion.rate', name: 'Motion Rate', min: 0.005, max: 2, default: 0.04, unit: 'Hz', curve: 'exp', group: DRONE_MOTION,
      description: 'How fast they move. Each runs at its own multiple of this.' },

    { id: 'delay.mode', name: 'Delay Mode', default: DRONE_BBD, options: [...DRONE_DELAY_MODES], rate: 'k', group: DRONE_DELAY,
      description: 'How each repeat wears: clean, a bucket-brigade line that darkens and hisses as its time gets longer, or an eight-bit delay chip clocked below its rating.' },
    { id: 'delay.time', name: 'Delay Time', min: 0.01, max: DRONE_DELAY_MAX_SEC, default: 0.62, unit: 's', curve: 'exp', group: DRONE_DELAY },
    { id: 'delay.feedback', name: 'Delay Feedback', min: 0, max: 1, default: 0.5, group: DRONE_DELAY,
      description: 'How much of each repeat goes round again.' },
    { id: 'delay.tone', name: 'Delay Tone', min: 0, max: 1, default: 0.45, group: DRONE_DELAY,
      description: 'A lowpass inside the delay\'s feedback, so each repeat is darker than the last.' },
    { id: 'delay.mod', name: 'Delay Mod', min: 0, max: 1, default: 0.15, group: DRONE_DELAY,
      description: 'How far the voices\' subs move the delay time, at their own pitch, which smears each repeat.' },
    { id: 'delay.mix', name: 'Delay Mix', min: 0, max: 1, default: 0.3, group: DRONE_DELAY,
      description: 'The voices against the delay, at equal power: all voices at zero, all delay at one.' },

    { id: 'wash', name: 'Wash', min: 0, max: 1, default: 0.45, group: DRONE_WASH,
      description: 'A diffuse reverb after the delay, at equal power against what goes in: none at zero, all wash at one.' },
    { id: 'shimmer', name: 'Shimmer', min: 0, max: 1, default: 0.1, group: DRONE_WASH,
      description: 'An octave-up copy of the wash fed back into it.' },
    { id: 'size', name: 'Size', min: 0, max: 1, default: 0.6, group: DRONE_WASH,
      description: 'How large the wash is and how long it rings: 1.5 s at zero, a minute at one.' },

    { id: 'width', name: 'Width', min: 0, max: 1, default: 0.7, group: DRONE_OUT,
      description: 'How far the voices spread across the stereo field, and how far the delay and the wash spread their two sides.' },
    { id: 'level', name: 'Level', min: 0, max: 1, default: 0.7, group: DRONE_OUT },
    { id: 'voices', name: 'Voices', min: 1, open: true, uiMax: DRONE_VOICES_KNOB, default: 8, step: 1, rate: 'k', ui: 'number', group: DRONE_OUT,
      description: 'How many notes sound at once.' },
  ],
  figures: [
    {
      id: 'response',
      kind: 'response',
      group: DRONE_TONE,
      title: 'response',
      description: 'The filter at Cutoff and Resonance, before the envelope and Motion move it. Drag across for the cutoff, up for the resonance.',
      params: { mode: 'filter.type', cutoff: 'cutoff', resonance: 'resonance', drive: 'drive', morph: 'morph', open: 'open' },
      drag: { x: 'cutoff', y: 'resonance' },
    },
  ],
  panel: { rows: [[DRONE_OSC, DRONE_FM], [DRONE_ENV, DRONE_TONE, DRONE_NOISE], [DRONE_MOTION, DRONE_DELAY], [DRONE_WASH, DRONE_OUT]] },
  presets: DRONE_PRESETS,
});

/** The controls read per sample, ramped across the block from where the last one ended. */
const DRONE_RAMPED = Object.freeze([
  'shape', 'sub', 'cross', 'feedback', 'envfm', 'cutoff', 'resonance', 'drive', 'noise', 'motion',
  'delay.time', 'delay.feedback', 'delay.mod', 'delay.mix', 'wash', 'shimmer', 'width', 'level',
  'morph', 'open',
]);
const R_SHAPE = 0;
const R_SUB = 1;
const R_CROSS = 2;
const R_FEEDBACK = 3;
const R_ENVFM = 4;
const R_CUTOFF = 5;
const R_RESONANCE = 6;
const R_DRIVE = 7;
const R_NOISE = 8;
const R_MOTION = 9;
const R_DTIME = 10;
const R_DFEEDBACK = 11;
const R_DMOD = 12;
const R_DMIX = 13;
const R_WASH = 14;
const R_SHIMMER = 15;
const R_WIDTH = 16;
const R_LEVEL = 17;
const R_MORPH = 18;
const R_OPEN = 19;
const DRONE_RAMP_COUNT = 20;

// --- small parts ------------------------------------------------------------------------------

/**
 * One stream of xorshift32 with unsigned shifts throughout, the same sequence here and in C++
 * (on an unsigned int).
 */
class DroneRandom {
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

/** Four-point Hermite between b and c, at `t` in 0..1. */
function droneHermite(a, b, c, d, t) {
  const c1 = 0.5 * (c - a);
  const c2 = a - 2.5 * b + 2 * c - 0.5 * d;
  const c3 = 0.5 * (d - a) + 1.5 * (b - c);
  return ((c3 * t + c2) * t + c1) * t + b;
}

/** A looping rise and fall, rising for `skew` of the cycle, eased at both ends: -1..1. */
function droneSkewed(p, skew) {
  const u = p < skew ? p / skew : (1 - p) / (1 - skew);
  return u * u * (3 - 2 * u) * 2 - 1;
}

/** A one-pole lowpass whose coefficient is set directly. */
class DroneLowpass {
  constructor() { this.z = 0; }
  reset() { this.z = 0; }
  next(x, a) {
    this.z += a * (x - this.z);
    if (this.z > -DRONE_FLUSH && this.z < DRONE_FLUSH) this.z = 0;
    return this.z;
  }
}

/** A one-pole lowpass's coefficient for a corner in Hz. */
const droneCoefficient = (hz, sampleRate) => 1 - Math.exp((-DRONE_TWO_PI * hz) / sampleRate);

/** A Schroeder allpass on a line of its own. */
class DroneAllpass {
  constructor(length) {
    this.line = new DelayLine(length + 4);
    this.length = length;
  }
  reset() { this.line.reset(); }
  next(x) {
    const delayed = this.line.read(this.length);
    const v = x - delayed * DRONE_DIFFUSE_GAIN;
    this.line.write(v);
    return delayed + v * DRONE_DIFFUSE_GAIN;
  }
}

// --- the delay --------------------------------------------------------------------------------

/**
 * One side of the delay: the shared clocked line (dsp/clockeddelay.mjs) - clean, a bucket-brigade
 * line or a delay chip clocked below its rating, each following the clock its length needs - and
 * around it the feedback path: Delay Tone's lowpass, a highpass, and the soft clip it writes
 * through. The line is passed through again on every repeat, so each is more worn than the last.
 */
class DroneDelaySide {
  constructor(sampleRate, seed) {
    this.line = new ClockedLine(sampleRate, Math.ceil(DRONE_DELAY_MAX_SEC * 1.1 * sampleRate) + 8, seed);
    this.tone = new DroneLowpass();
    this.hp = new DroneLowpass();
  }

  reset() {
    this.line.reset();
    this.tone.reset();
    this.hp.reset();
  }

  /** One sample: reads the line `delay` samples back, writes the input and the toned feedback, returns what is heard. */
  next(x, delay, gain, mode, k) {
    const line = this.line;
    line.setMode(mode);
    line.clock(delay);
    const r = line.read(delay);
    const toned = this.tone.next(r, k.toneA);
    const fb = toned - this.hp.next(toned, k.hpA);
    const w = droneClip(x + gain * fb);
    line.write(Number.isFinite(w) ? w : 0);
    // What is played is what the line sounds like (a lofi line's lost charge is heard and not fed
    // back) and the clock's leak, which is never fed back either.
    return line.main.heard + line.whine();
  }
}

// --- the wash ---------------------------------------------------------------------------------

/** An octave up, by two grains reading a line twice as fast as it is written, crossfaded. */
class DroneShift {
  constructor(sampleRate) {
    this.window = Math.max(16, Math.round(DRONE_SHIFT_SEC * sampleRate));
    this.line = new DelayLine(this.window + 8);
    this.phase = 0;
    this.step = 1 / this.window;
  }
  reset() { this.line.reset(); this.phase = 0; }
  next(x) {
    this.line.write(x);
    this.phase += this.step;
    if (this.phase >= 1) this.phase -= 1;
    const p2 = this.phase < 0.5 ? this.phase + 0.5 : this.phase - 0.5;
    const a = this.line.readLinear(1 + this.window * (1 - this.phase));
    const b = this.line.readLinear(1 + this.window * (1 - p2));
    const wa = 1 - Math.abs(2 * this.phase - 1);
    return a * wa + b * (1 - wa);
  }
}

class DroneWash {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    const scale = sampleRate / DRONE_WASH_RATE;
    this.base = DRONE_WASH_LINES.map((n) => n * scale);
    this.lines = this.base.map((n) => new DelayLine(Math.ceil(n * DRONE_WASH_MAX_SCALE) + 8));
    this.diffuseL = DRONE_WASH_DIFFUSE.map((n) => new DroneAllpass(Math.max(4, Math.round(n * scale))));
    this.diffuseR = DRONE_WASH_DIFFUSE.map((n) => new DroneAllpass(Math.max(4, Math.round(n * 1.13 * scale))));
    this.damp = DRONE_WASH_LINES.map(() => new DroneLowpass());
    this.shift = new DroneShift(sampleRate);
    this.shiftDc = new DcBlocker(sampleRate, 30);
    this.wobble = new Float64Array(4);
    this.wobbleStep = Float64Array.from(DRONE_WASH_WOBBLE_HZ, (hz) => hz / sampleRate);
    this.length = new Float64Array(4);   // each line's length this block, in samples
    this.gain = new Float64Array(4);     // and its feedback gain
    this.d = new Float64Array(4);
    this.out = new Float64Array(2);
  }

  reset() {
    for (const l of this.lines) l.reset();
    for (const a of this.diffuseL) a.reset();
    for (const a of this.diffuseR) a.reset();
    for (const d of this.damp) d.reset();
    this.shift.reset();
    this.shiftDc.reset();
  }

  /** The lines' lengths and gains for a Size, once a block. */
  setSize(size) {
    const s = Math.min(1, Math.max(0, size));
    const scale = 0.6 + 0.9 * s;
    const decay = DRONE_WASH_DECAY_LOW * Math.pow(DRONE_WASH_DECAY_RATIO, s);
    for (let i = 0; i < 4; i++) {
      this.length[i] = this.base[i] * scale;
      this.gain[i] = Math.pow(10, (-3 * this.length[i]) / (decay * this.sampleRate));
    }
  }

  /** One sample of both sides; the two outputs land in `this.out`. */
  next(inL, inR, shimmer, width) {
    let l = inL * DRONE_WASH_IN;
    let r = inR * DRONE_WASH_IN;
    for (let i = 0; i < 4; i++) {
      l = this.diffuseL[i].next(l);
      r = this.diffuseR[i].next(r);
    }
    const d = this.d;
    for (let i = 0; i < 4; i++) {
      this.wobble[i] += this.wobbleStep[i];
      if (this.wobble[i] >= 1) this.wobble[i] -= 1;
      const len = this.length[i] * (1 + DRONE_WASH_WOBBLE * Math.sin(DRONE_TWO_PI * this.wobble[i]));
      d[i] = this.damp[i].next(this.lines[i].readLinear(len), DRONE_WASH_DAMP);
    }
    const sum = 0.5 * (d[0] + d[1] + d[2] + d[3]);
    const shifted = this.shiftDc.next(this.shift.next(sum * 0.5));
    const keep = 1 - 0.5 * shimmer;
    const add = shimmer * DRONE_SHIMMER_GAIN * shifted;
    const h0 = sum;
    const h1 = 0.5 * (d[0] - d[1] + d[2] - d[3]);
    const h2 = 0.5 * (d[0] + d[1] - d[2] - d[3]);
    const h3 = 0.5 * (d[0] - d[1] - d[2] + d[3]);
    const w0 = droneClip(this.gain[0] * (keep * h0 + add) + l);
    const w1 = droneClip(this.gain[1] * (keep * h1 - add) + r);
    const w2 = droneClip(this.gain[2] * (keep * h2 + add) + l);
    const w3 = droneClip(this.gain[3] * (keep * h3 - add) + r);
    this.lines[0].write(Number.isFinite(w0) ? w0 : 0);
    this.lines[1].write(Number.isFinite(w1) ? w1 : 0);
    this.lines[2].write(Number.isFinite(w2) ? w2 : 0);
    this.lines[3].write(Number.isFinite(w3) ? w3 : 0);
    const oL = DRONE_WASH_OUT * (d[0] + d[2]);
    const oR = DRONE_WASH_OUT * (d[1] + d[3]);
    const mid = 0.5 * (oL + oR);
    const side = 0.5 * (oL - oR) * width;
    this.out[0] = mid + side;
    this.out[1] = mid - side;
  }
}

// --- the voice --------------------------------------------------------------------------------

class DroneVoice {
  constructor(sampleRate, character, slot) {
    this.sampleRate = sampleRate;
    this.character = character;
    // Six oscillators' worth of character: the five of the stack, then the sub.
    this.cv = new CharacterVoice(character, slot, DRONE_STACK + 1);
    this.filter = new MultiFilter(sampleRate);
    this.random = new DroneRandom();
    this.noiseRandom = new DroneRandom();
    this.note = -1;
    this.velocity = 1;
    this.age = 0;
    this.holds = 0;
    this.gate = false;
    this.active = false;
    this.level = 0;          // the envelope's linear ramp, 0..1
    this.env = 0;            // and the swell it is shaped into
    this.pan = 0;            // where the voice sits, from its seed
    // Per oscillator.
    this.phase = new Float64Array(DRONE_STACK);
    this.last = new Float64Array(DRONE_STACK);
    this.gain = new Float64Array(DRONE_STACK);
    this.interval = new Float64Array(DRONE_STACK);
    this.drift = new Float64Array(DRONE_STACK);
    this.driftMid = new Float64Array(DRONE_STACK);
    this.driftTo = new Float64Array(DRONE_STACK);
    this.ratio = new Float64Array(DRONE_STACK);
    this.k = new Float64Array(DRONE_STACK);
    this.asinNorm = new Float64Array(DRONE_STACK);
    this.squareK = new Float64Array(DRONE_STACK);
    this.squareNorm = new Float64Array(DRONE_STACK);
    this.noiseAt = new Float64Array(DRONE_STACK);
    this.noisePoints = new Float64Array(DRONE_STACK * 4);
    this.driftLeft = 0;
    this.subPhase = 0;
    this.subOut = 0;
    // The modulators: where each is in its loop and its random line, its rate and its skew, and
    // the value each block ramps from and to.
    this.modPhase = new Float64Array(DRONE_MODULATORS);
    this.modAt = new Float64Array(DRONE_MODULATORS);
    this.modPoints = new Float64Array(DRONE_MODULATORS * 4);
    this.modRatio = new Float64Array(DRONE_MODULATORS);
    this.modSkew = new Float64Array(DRONE_MODULATORS);
    this.modFrom = new Float64Array(DRONE_MODULATORS);
    this.modStep = new Float64Array(DRONE_MODULATORS);
    this.panL = 0;
    this.panR = 0;
    this.panLStep = 0;
    this.panRStep = 0;
    this.from = 0;           // the sample the block's ramps started on
    this.fresh = false;      // just started: the pan starts where it is going
  }

  /** Starts a note on a voice that was silent: everything from the seed. */
  start(note, velocity, seed) {
    const rnd = this.random;
    rnd.seed(seed);
    this.noiseRandom.seed(seed ^ 0x9e3779b9);
    this.filter.reset();
    this.level = 0;
    this.env = 0;
    this.pan = rnd.white();
    for (let i = 0; i < DRONE_STACK; i++) {
      this.phase[i] = (rnd.white() + 1) * 0.5;
      this.last[i] = 0;
      this.gain[i] = 0;
      this.interval[i] = -1;   // set from the chord on the first block
      this.drift[i] = rnd.white();
      this.driftMid[i] = this.drift[i];
      this.driftTo[i] = this.drift[i];
      this.noiseAt[i] = 0;
      for (let q = 0; q < 4; q++) this.noisePoints[i * 4 + q] = this.noiseRandom.white();
    }
    this.driftLeft = 0;
    this.subPhase = 0;
    this.subOut = 0;
    for (let m = 0; m < DRONE_MODULATORS; m++) {
      this.modPhase[m] = (rnd.white() + 1) * 0.5;
      this.modAt[m] = 0;
      for (let q = 0; q < 4; q++) this.modPoints[m * 4 + q] = rnd.white();
      this.modRatio[m] = 1.1 + 0.5 * rnd.white();
      this.modSkew[m] = 0.5 + 0.35 * rnd.white();
      this.modFrom[m] = 0;
      this.modStep[m] = 0;
    }
    this.note = note;
    this.velocity = velocity;
    this.gate = true;
    this.active = true;
    this.fresh = true;
    if (this.character.on) this.cv.noteOn(note);
  }

  /** The note played again, or a steal: the level carries on from where it is. */
  retake(note, velocity) {
    this.note = note;
    this.velocity = velocity;
    this.gate = true;
    if (this.character.on) this.cv.noteOn(note);
  }

  noteOff() { this.gate = false; }

  /** A modulator's value where it is now: its loop and its random line. */
  _modulator(m) {
    const q = m * 4;
    const pts = this.modPoints;
    return 0.6 * droneSkewed(this.modPhase[m], this.modSkew[m])
      + 0.4 * droneHermite(pts[q], pts[q + 1], pts[q + 2], pts[q + 3], this.modAt[m]);
  }

  /**
   * What the voice works out once a block (or from the sample it starts on, `from`, to the end of
   * the block, `count` samples on): the drift, the chord's glide, each oscillator's ratio and band
   * limit, and the ramps of the modulators and the pan to where the block ends.
   */
  prepare(from, count, s) {
    const sr = this.sampleRate;
    const n = count - from;
    this.from = from;
    // The wander, a block at a time: somewhere new every so often, reached through two lags.
    this.driftLeft -= n;
    if (this.driftLeft <= 0) {
      this.driftLeft = s.driftStep;
      for (let i = 0; i < DRONE_STACK; i++) this.driftTo[i] = this.random.white();
    }
    const dk = 1 - Math.exp(-n / (DRONE_DRIFT_SMOOTH_SEC * sr));
    const ck = 1 - Math.exp(-n / (DRONE_CHORD_GLIDE_SEC * sr));
    const hz = midiToHz(this.note);
    for (let i = 0; i < DRONE_STACK; i++) {
      this.driftMid[i] += (this.driftTo[i] - this.driftMid[i]) * dk;
      this.drift[i] += (this.driftMid[i] - this.drift[i]) * dk;
      const want = s.intervals[i];
      if (this.interval[i] < 0) this.interval[i] = want;
      else this.interval[i] += (want - this.interval[i]) * ck;
      const semis = this.interval[i] + (s.detune * DRONE_SPREAD[i]) / 100 + s.drift * DRONE_DRIFT_SEMIS * this.drift[i];
      this.ratio[i] = Math.pow(2, semis / 12);
      const k = Math.min(DRONE_K_MAX, Math.exp((DRONE_ROLLOFF * hz * this.ratio[i]) / (0.5 * sr)));
      this.k[i] = k;
      this.asinNorm[i] = 1 / Math.asin(k);
      this.squareK[i] = (2 * k) / (1 - k * k);
      this.squareNorm[i] = 1 / (2 * Math.atan(k));
    }
    // The modulators, at where this block ends; each sample ramps to them.
    const step = (s.motionRate * n) / sr;
    for (let m = 0; m < DRONE_MODULATORS; m++) {
      const before = this._modulator(m);
      const adv = step * this.modRatio[m];
      this.modPhase[m] += adv;
      this.modPhase[m] -= Math.floor(this.modPhase[m]);
      this.modAt[m] += adv * 0.7;
      while (this.modAt[m] >= 1) {
        this.modAt[m] -= 1;
        const q = m * 4;
        const pts = this.modPoints;
        pts[q] = pts[q + 1]; pts[q + 1] = pts[q + 2]; pts[q + 2] = pts[q + 3];
        pts[q + 3] = this.random.white();
      }
      const after = this._modulator(m);
      this.modFrom[m] = before;
      this.modStep[m] = n > 0 ? (after - before) / n : 0;
    }
    // The pan, equal power, ramped to where the block ends.
    const pan = Math.min(1, Math.max(-1, s.widthEnd * (0.6 * this.pan + DRONE_MOTION_PAN * s.motionEnd * (this.modFrom[3] + this.modStep[3] * n))));
    const angle = (pan + 1) * 0.25 * Math.PI;
    const l = Math.cos(angle);
    const r = Math.sin(angle);
    if (this.fresh) {
      this.panL = l;
      this.panR = r;
      this.fresh = false;
    }
    this.panLStep = n > 0 ? (l - this.panL) / n : 0;
    this.panRStep = n > 0 ? (r - this.panR) / n : 0;
  }

  /** After the block: the pan where its ramp ended. */
  finish(count) {
    const n = count - this.from;
    this.panL += this.panLStep * n;
    this.panR += this.panRStep * n;
  }

  /**
   * One sample of this voice at sample `j` of the block, with the controls `c` and the loop's
   * return `ret`. Adds into `s.outL`/`s.outR`.
   */
  tick(j, c, ret, s) {
    const sr = this.sampleRate;
    // Character: this slot's tolerance on the swell's times (a longer time is a smaller step).
    const on = this.character.on;
    const cv = this.cv;
    const es = on ? cv.envScale[0] : 1;
    // The swell.
    if (this.gate) {
      this.level += on ? s.attackStep / es : s.attackStep;
      if (this.level > 1) this.level = 1;
    } else {
      this.level -= on ? s.releaseStep / es : s.releaseStep;
      if (this.level <= 0) {
        this.level = 0;
        this.active = false;
        this.env = 0;
        this.subOut = 0;
        return;
      }
    }
    const a = this.level;
    const e = a * a * (3 - 2 * a);
    this.env = e;
    // Character: each oscillator's wander, tolerance and tracking, in cents, on top of Drift.
    if (on) cv.tick(this.note);

    const t = j - this.from;
    const motion = c[R_MOTION];
    const mPitch = this.modFrom[0] + this.modStep[0] * t;
    const mCross = this.modFrom[1] + this.modStep[1] * t;
    const mCut = this.modFrom[2] + this.modStep[2] * t;
    const envfm = c[R_ENVFM];
    const open = 1 - envfm + envfm * e;

    const hz = midiToHz(this.note + s.bend + motion * DRONE_MOTION_SEMIS * mPitch);
    const low = Math.min(DRONE_LOW_MAX, Math.max(DRONE_LOW_MIN, Math.sqrt(DRONE_LOW_HZ / hz)));
    const cross = c[R_CROSS];
    const crossIndex = Math.max(0, DRONE_CROSS_INDEX * cross * Math.sqrt(cross) * low * open * (1 + motion * DRONE_MOTION_CROSS * mCross));
    const fbAmt = c[R_FEEDBACK];
    const fbPhase = DRONE_FEEDBACK_INDEX * fbAmt * Math.sqrt(fbAmt) * low * ret;
    const shape = Math.min(3, Math.max(0, c[R_SHAPE]));
    const seg = shape >= 2 ? 2 : (shape >= 1 ? 1 : 0);
    const blend = shape - seg;
    const noise = c[R_NOISE] * DRONE_NOISE_GAIN;
    const stack = s.stack;
    const ring = s.ring;
    const fade = s.fadeK;
    const inc = hz / sr;

    let sum = 0;
    let gains = 0;
    for (let i = 0; i < DRONE_STACK; i++) {
      const want = i < stack ? 1 : 0;
      let g = this.gain[i];
      if (g !== want) {
        g += (want - g) * fade;
        if (Math.abs(want - g) < 1e-6) g = want;
        this.gain[i] = g;
      }
      if (g === 0) { this.last[i] = 0; continue; }
      gains += g;
      // Who modulates this one: its pair (or itself, on its own), or the next one round.
      const partner = (i ^ 1) < stack ? (i ^ 1) : i;
      const next = i + 1 < stack ? i + 1 : 0;
      const src = this.last[partner] + (this.last[next] - this.last[partner]) * ring;
      let dt = inc * this.ratio[i];
      if (on) dt *= Math.pow(2, cv.cents[i] / 1200);
      if (dt > DRONE_TOP) dt = DRONE_TOP;
      let ph = this.phase[i] + dt;
      if (ph >= 1) ph -= 1;
      this.phase[i] = ph;
      const theta = DRONE_TWO_PI * (ph + crossIndex * src + fbPhase);
      const sn = Math.sin(theta);
      // The shape on either side of Shape, and the blend between (only one, on a shape).
      const k = this.k[i];
      let w0;
      if (seg === 0) w0 = sn;
      else if (seg === 1) w0 = Math.asin(k * sn) * this.asinNorm[i];
      else w0 = Math.atan2(k * sn, 1 - k * Math.cos(theta)) * this.asinNorm[i];
      w0 *= DRONE_SHAPE_GAIN[seg];
      let wave = w0;
      if (blend > 0) {
        let w1;
        if (seg === 0) w1 = Math.asin(k * sn) * this.asinNorm[i];
        else if (seg === 1) w1 = Math.atan2(k * sn, 1 - k * Math.cos(theta)) * this.asinNorm[i];
        else w1 = Math.atan(this.squareK[i] * sn) * this.squareNorm[i];
        wave = w0 + (w1 * DRONE_SHAPE_GAIN[seg + 1] - w0) * blend;
      }
      this.last[i] = wave;
      // The band around it: its sine, through a random line.
      let band = 0;
      if (noise > 0) {
        let at0 = this.noiseAt[i] + s.noiseStep;
        const q = i * 4;
        const pts = this.noisePoints;
        while (at0 >= 1) {
          at0 -= 1;
          pts[q] = pts[q + 1]; pts[q + 1] = pts[q + 2]; pts[q + 2] = pts[q + 3];
          pts[q + 3] = this.noiseRandom.white();
        }
        this.noiseAt[i] = at0;
        band = sn * droneHermite(pts[q], pts[q + 1], pts[q + 2], pts[q + 3], at0);
      }
      sum += g * (wave + noise * band);
    }
    let subInc = inc;
    if (on) subInc *= Math.pow(2, cv.cents[DRONE_STACK] / 1200);
    this.subPhase += subInc * 0.5;
    if (this.subPhase >= 1) this.subPhase -= 1;
    const sub = Math.sin(DRONE_TWO_PI * this.subPhase);
    this.subOut = sub * e;
    const x = (gains > 0 ? sum / Math.sqrt(gains) : 0) + c[R_SUB] * DRONE_SUB_GAIN * sub;

    // The filter: the knob, closed by the envelope and moved by Motion.
    const octaves = motion * DRONE_MOTION_OCTAVES * mCut - envfm * (1 - e) * DRONE_ENV_OCTAVES;
    const filter = this.filter;
    filter.drive = c[R_DRIVE];
    filter.morph = c[R_MORPH];
    filter.open = c[R_OPEN];
    const cut = on ? cv.cutoffRatio[0] : 1;
    filter.setCutoff(c[R_CUTOFF] * cut * Math.pow(2, octaves), c[R_RESONANCE], s.type);
    let y = filter.next(x, s.type);
    if (!Number.isFinite(y)) {
      // A voice that went wrong starts clean.
      filter.reset();
      this.last.fill(0);
      y = 0;
    }

    const out = y * e * this.velocity * DRONE_VOICE_GAIN;
    s.outL += out * (this.panL + this.panLStep * t);
    s.outR += out * (this.panR + this.panRStep * t);
  }
}

// --- the synth --------------------------------------------------------------------------------

/** A control's value at the end of the block: a number, or the last of a block of values. */
const droneEndOf = (v) => (typeof v === 'number' ? v : v[v.length - 1]);

export class DroneSynth {
  constructor(sampleRate) {
    const sr = sampleRate;
    this.sampleRate = sr;
    this.values = Object.fromEntries(DRONE.params.map((p) => [p.id, p.default]));
    this.character = new Character(sr);
    this.voices = Array.from({ length: 16 }, (_, i) => new DroneVoice(sr, this.character, i)); // as the Analog's
    this.voiceCount = 8;
    this.clock = 0;
    this.seed = 1;
    this.events = [];
    this.bend = 0;
    this.bendArray = null;
    // The ramped controls: where each block starts, its step, and the block's values when moving.
    this.rampFrom = new Float64Array(DRONE_RAMP_COUNT);
    this.rampStep = new Float64Array(DRONE_RAMP_COUNT);
    this.rampMoving = new Array(DRONE_RAMP_COUNT).fill(null);
    this.primed = false;
    this.c = new Float64Array(DRONE_RAMP_COUNT);
    // The loop.
    this.delayL = new DroneDelaySide(sr, 0x6d2b79f5);
    this.delayR = new DroneDelaySide(sr, 0x1b873593);
    this.wash = new DroneWash(sr);
    this.wowPhase = 0;
    this.flutterPhase = 0;
    this.lengthL = -1;   // where each line's length is, in samples, gliding; below zero, not yet set
    this.lengthR = -1;
    this.lengthK = 1 - Math.exp(-1 / (DRONE_DELAY_GLIDE_SEC * sr));
    this.returnDc = new DcBlocker(sr, DRONE_RETURN_DC_HZ);
    this.returnEnv = 0;
    this.returnRelease = Math.exp(-1 / (DRONE_RETURN_RELEASE_SEC * sr));
    this.ret = 0;
    this.awake = false;
    this.quiet = 0;
    this.quietFor = Math.round(DRONE_QUIET_SEC * sr);
    // What the delay's feedback path reads once a block.
    this.wearK = { toneA: 1, hpA: droneCoefficient(DRONE_DELAY_HP, sr) };
    // What every voice reads.
    this.state = {
      intervals: new Float64Array(DRONE_STACK),
      stack: 3, ring: 0, type: 0, mode: DRONE_BBD,
      detune: 0, drift: 0, motionRate: 0.04, motionEnd: 0, widthEnd: 0,
      driftStep: Math.round(DRONE_DRIFT_STEP_SEC * sr),
      attackStep: 1, releaseStep: 1,
      fadeK: 1 - Math.exp(-1 / (DRONE_STACK_FADE_SEC * sr)),
      noiseStep: 0,
      bend: 0,
      outL: 0, outR: 0,
    };
  }

  /** The controls in real units: a number, or a block of values for one a signal is moving. */
  setParams(values) {
    const s = this.values;
    for (const p of DRONE.params) {
      const v = values[p.id];
      if (v === undefined) continue;
      if (typeof v === 'number' ? Number.isFinite(v) : v.length > 0) s[p.id] = v;
    }
    const count = droneEndOf(s.voices);
    if (Number.isFinite(count)) this.voiceCount = Math.max(1, Math.round(count));
    while (this.voices.length < this.voiceCount) this.voices.push(new DroneVoice(this.sampleRate, this.character, this.voices.length));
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

  queueNoteOn(note, velocity, offset = 0, slide = false) { this.events.push({ at: Math.max(0, offset | 0), kind: 1, note, velocity, slide }); }
  queueNoteOff(note, offset = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 0, note, velocity: 0, slide: false }); }

  allNotesOff() {
    this.events.length = 0;
    for (const v of this.voices) {
      v.holds = 0;
      if (v.active) v.noteOff();
    }
  }

  /** The voices sounding. The delay and the wash may ring on after the last (see `ringing`). */
  get activeVoices() {
    let n = 0;
    for (const v of this.voices) if (v.active) n++;
    return n;
  }

  /** Whether anything is still coming out: a voice, or the tail of the loop. */
  get ringing() { return this.awake; }

  /** The voice already on this note, a free one, the oldest letting go, or the oldest. */
  allocate(note) {
    let free = null;
    let oldestReleasing = null;
    let oldest = null;
    for (let i = 0; i < this.voiceCount; i++) {
      const v = this.voices[i];
      if (v.active && v.note === note) return v;
      if (!v.active) { if (!free) free = v; continue; }
      if (!v.gate && (!oldestReleasing || v.age < oldestReleasing.age)) oldestReleasing = v;
      if (!oldest || v.age < oldest.age) oldest = v;
    }
    return free ?? oldestReleasing ?? oldest ?? this.voices[0];
  }

  startNote(note, velocity, j, count) {
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    const voice = this.allocate(note);
    const holds = voice.active && voice.note === note && voice.gate ? voice.holds + 1 : 1;
    voice.age = this.clock++;
    if (voice.active) {
      voice.retake(note, velocity);
    } else {
      voice.start(note, velocity, this.seed);
      voice.prepare(j, count, this.state);
    }
    voice.holds = holds;
    this.awake = true;
    this.quiet = 0;
  }

  /** Lets go of every voice on `note`, but for a pitch held twice, whose last off ends it. */
  stopNote(note) {
    for (const v of this.voices) {
      if (!(v.active && v.note === note && v.gate)) continue;
      if (--v.holds > 0) continue;
      v.holds = 0;
      v.noteOff();
    }
  }

  /** What the block reads where it ends, and the ramps toward it. */
  _prepare(count) {
    const v = this.values;
    const sr = this.sampleRate;
    const s = this.state;
    for (let r = 0; r < DRONE_RAMP_COUNT; r++) {
      const value = v[DRONE_RAMPED[r]];
      const moving = typeof value !== 'number' && value.length > 1;
      const end = droneEndOf(value);
      this.rampMoving[r] = moving ? value : null;
      if (!this.primed) this.rampFrom[r] = end;
      this.rampStep[r] = count > 0 ? (end - this.rampFrom[r]) / count : 0;
    }
    this.primed = true;
    s.stack = Math.min(DRONE_STACK, Math.max(1, Math.round(droneEndOf(v.stack))));
    const chord = Math.min(DRONE_CHORDS.length - 1, Math.max(0, Math.round(droneEndOf(v.chord))));
    for (let i = 0; i < DRONE_STACK; i++) s.intervals[i] = DRONE_INTERVALS[chord][i];
    s.ring = droneEndOf(v.ring) >= 0.5 ? 1 : 0;
    s.type = Math.min(FILTER_MODES.length - 1, Math.max(0, Math.round(droneEndOf(v['filter.type']))));
    s.mode = Math.min(DRONE_DELAY_MODES.length - 1, Math.max(0, Math.round(droneEndOf(v['delay.mode']))));
    s.detune = droneEndOf(v.detune);
    s.drift = droneEndOf(v.drift);
    s.motionRate = droneEndOf(v['motion.rate']);
    s.motionEnd = droneEndOf(v.motion);
    s.widthEnd = droneEndOf(v.width);
    s.attackStep = 1 / (Math.max(0.001, droneEndOf(v.attack)) * sr);
    s.releaseStep = 1 / (Math.max(0.001, droneEndOf(v.release)) * sr);
    s.noiseStep = Math.min(1, (DRONE_NOISE_HZ * Math.pow(2, DRONE_NOISE_OCTAVES * Math.min(1, Math.max(0, droneEndOf(v['noise.width']))))) / sr);
    s.bend = this.bend;
    // The delay's tone and the wash's size, once a block.
    const k = this.wearK;
    const tone = Math.min(1, Math.max(0, droneEndOf(v['delay.tone'])));
    k.toneA = droneCoefficient(DRONE_TONE_LOW * Math.pow(DRONE_TONE_HIGH / DRONE_TONE_LOW, tone), sr);
    this.wash.setSize(droneEndOf(v.size));
  }

  /** One sample of the loop: the delay, the wash, the output and what comes back round. */
  _loop(dryL, dryR, subMod, c, outL, outR, i) {
    const sr = this.sampleRate;
    const mode = this.state.mode;
    const k = this.wearK;
    // The delay's time: the knob, a little apart on each side, wobbled by its mode and smeared
    // by the subs.
    this.wowPhase += DRONE_WOW_HZ[mode] / sr;
    if (this.wowPhase >= 1) this.wowPhase -= 1;
    this.flutterPhase += DRONE_FLUTTER_HZ / sr;
    if (this.flutterPhase >= 1) this.flutterPhase -= 1;
    const time = Math.min(DRONE_DELAY_MAX_SEC, Math.max(0.001, c[R_DTIME]));
    const wobble = DRONE_WOW[mode] * time * (Math.sin(DRONE_TWO_PI * this.wowPhase) + 0.25 * Math.sin(DRONE_TWO_PI * this.flutterPhase));
    const dmod = c[R_DMOD];
    const smear = dmod * dmod * DRONE_DELAY_MOD_SEC * subMod;
    const spread = DRONE_DELAY_SPREAD * c[R_WIDTH];
    const cap = this.delayL.line.line.mask - 4;
    // The lengths glide to where Delay Time and Width put them, as a tape's would, so a change
    // bends the repeats rather than jumping them; the smear rides on top, at audio rate.
    const wantL = time * (1 - spread) * sr;
    const wantR = time * (1 + spread) * sr;
    if (this.lengthL < 0) { this.lengthL = wantL; this.lengthR = wantR; }
    this.lengthL += (wantL - this.lengthL) * this.lengthK;
    this.lengthR += (wantR - this.lengthR) * this.lengthK;
    const dl = Math.min(cap, Math.max(2, this.lengthL + (wobble + smear) * sr));
    const dr = Math.min(cap, Math.max(2, this.lengthR + (wobble - smear) * sr));
    const gain = DRONE_DELAY_FB_MAX * Math.min(1, Math.max(0, c[R_DFEEDBACK]));
    const wetL = this.delayL.next(dryL, dl, gain, mode, k);
    const wetR = this.delayR.next(dryR, dr, gain, mode, k);
    const mix = Math.min(1, Math.max(0, c[R_DMIX]));
    // Equal power across the mix, so its middle is not a dip.
    const dryG = Math.cos(mix * DRONE_HALF_PI);
    const wetG = Math.sin(mix * DRONE_HALF_PI);
    const aL = dryL * dryG + wetL * wetG;
    const aR = dryR * dryG + wetR * wetG;
    // The wash.
    const wash = this.wash;
    wash.next(aL, aR, Math.min(1, Math.max(0, c[R_SHIMMER])), c[R_WIDTH]);
    const amount = Math.min(1, Math.max(0, c[R_WASH]));
    const keepG = Math.cos(amount * DRONE_HALF_PI);
    const washG = Math.sin(amount * DRONE_HALF_PI);
    let bL = aL * keepG + wash.out[0] * washG;
    let bR = aR * keepG + wash.out[1] * washG;
    if (!Number.isFinite(bL) || !Number.isFinite(bR)) {
      this._clearLoop();
      bL = 0;
      bR = 0;
    }
    const level = c[R_LEVEL];
    outL[i] += bL * level;
    outR[i] += bR * level;
    // What comes back round: soft-clipped, AC-coupled, limited to one.
    const x = this.returnDc.next(droneClip(0.5 * (bL + bR) * DRONE_RETURN_GAIN));
    const ax = x < 0 ? -x : x;
    this.returnEnv = ax > this.returnEnv ? ax : this.returnEnv * this.returnRelease;
    this.ret = this.returnEnv > 1 ? x / this.returnEnv : x;
    // The tail: gone once it has stayed under the floor for long enough.
    const loud = (bL < 0 ? -bL : bL) + (bR < 0 ? -bR : bR);
    if (loud < DRONE_QUIET) this.quiet++;
    else this.quiet = 0;
  }

  _clearLoop() {
    this.delayL.reset();
    this.delayR.reset();
    this.wash.reset();
    this.returnDc.reset();
    this.returnEnv = 0;
    this.ret = 0;
  }

  /** Renders one block, every note landing on its own sample. */
  process(outL, outR, count) {
    this._prepare(count);
    const events = this.events;
    if (events.length > 1) events.sort((a, b) => a.at - b.at);
    const s = this.state;
    const c = this.c;
    for (const v of this.voices) if (v.active) v.prepare(0, count, s);
    let next = 0;
    for (let i = 0; i < count; i++) {
      while (next < events.length && events[next].at <= i) {
        const e = events[next++];
        if (e.kind === 1) this.startNote(e.note, e.velocity, i, count); else this.stopNote(e.note);
      }
      if (!this.awake) continue;
      for (let r = 0; r < DRONE_RAMP_COUNT; r++) {
        const m = this.rampMoving[r];
        c[r] = m !== null ? m[i] : this.rampFrom[r] + this.rampStep[r] * i;
      }
      s.bend = this.bendArray ? this.bendArray[i] : this.bend;
      s.outL = 0;
      s.outR = 0;
      let subSum = 0;
      let envSum = 0;
      const ret = this.ret;
      for (let n = 0; n < this.voices.length; n++) {
        const v = this.voices[n];
        if (!v.active) continue;
        v.tick(i, c, ret, s);
        subSum += v.subOut;
        envSum += v.env;
      }
      const subMod = subSum / (envSum > 1 ? envSum : 1);
      this._loop(s.outL, s.outR, subMod, c, outL, outR, i);
      if (this.quiet >= this.quietFor && this.activeVoices === 0) this.awake = false;
    }
    for (const v of this.voices) if (v.active) v.finish(count);
    for (let r = 0; r < DRONE_RAMP_COUNT; r++) this.rampFrom[r] += this.rampStep[r] * count;
    for (let r = 0; r < DRONE_RAMP_COUNT; r++) {
      if (this.rampMoving[r] !== null) this.rampFrom[r] = this.rampMoving[r][count - 1];
    }
    if (next >= events.length) events.length = 0;
    else this.events = events.slice(next).map((e) => ({ ...e, at: Math.max(0, e.at - count) }));
  }
}
