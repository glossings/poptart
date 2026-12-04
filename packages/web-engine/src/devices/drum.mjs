// The Drum: a struck body and a burst of noise, one hit per note.
//
// THE BODY is a bank of decaying sines - the modes of whatever was struck - started together at
// zero phase, which is what an impulse into a set of resonances gives. Material moves the modes'
// frequencies and levels continuously along one line: a single resonance at the bottom (a
// clave), the free bar's modes in the middle (1, 2.76, 5.40, 8.93 - a wood block), and a
// circular membrane's at the top (1, 1.59, 2.14, 2.30, 2.65, 2.92 - a tom, a conga). How many
// modes are heard follows: below the middle the bar's upper modes fade in, above it the
// membrane's last two do. On the way from bar to membrane the second mode passes through twice
// the first, which is where two lower tones - a snare's shell - sit. The lowest mode is the note.
//
// Edge is where the body is struck: at zero the modes start at their own levels, and turned up
// each is raised by its ratio to the fourth power times Edge, so the upper modes come forward -
// at the top an upper mode is louder than the lowest, as a bongo slapped near its rim is. The
// loudness is held as it moves.
//
// Every mode rings for Decay divided by its ratio to the lowest, so the upper modes die first,
// as they do in wood and skin alike, and what is left of a long hit is its lowest tone. Ring
// takes that away: at one every mode rings as long as the lowest, which is a metal shell. Drop is
// how far the whole body starts above its pitch, falling back with Drop Time as its time constant
// (the time to come about two thirds of the way down).
// Click is a short burst of differentiated noise on the strike: the stick, not the drum. A Click
// Sample replaces it: the file plays from its start, transposed by Click Pitch, with its lows cut
// at least at the body's starting pitch so they cannot fight it. Either goes through Click HP and
// Click LP, which are not there at all at the ends of their ranges.
//
// THE NOISE is white noise through a bandpass at Noise Tone, lasting Noise Length. Noise
// crossfades the body against it, from none to all-noise. Stutter splits the start of the noise
// into three short bursts and a tail, the way a clap is several hands a few milliseconds apart:
// at zero they all land together and are one hit; turned up, they spread to 15 ms apart. Noise
// Tail adds a second, quieter stage under the noise that lasts eight times as long - the room a clap
// leaves, the wires still buzzing after a snare's crack.
//
// COLOR is the hit's brightness over time. Cutoff is a resonant four-pole lowpass over the whole
// hit, each hit its own, swept from Filter Sweep semitones away (up or down) back to Cutoff over
// Filter Decay: the snap and the knock of a filtered drum. At the top of Resonance it rings at the
// cutoff for seconds. With Cutoff at the top and Filter Sweep at or above zero there is no filter
// at all.
//
// FM bends the body's phase with two more sines, operator 1 at FM Ratio times the note and
// operator 2 at FM 2 Ratio times it, both following the Drop and the bend as the body does. They
// share one envelope of their own, falling 60 dB over FM Decay, so FM and FM 2 are deepest at the
// strike and fade - clang and zap at the start, the body after. FM Snap holds both ratios to the
// nearest of a quarter, a half and the whole numbers one to eight (nearest on the knob's
// exponential scale, so each boundary sits at the geometric mean of its two neighbors), which
// keeps the sidebands on the note's harmonics; off, every ratio between is there, and the hit is
// metal. FM Feedback bends operator 1 with its own last two samples, averaged, which turns its
// sine toward a saw and then toward noise without running away. FM Noise crossfades operator 1
// from its sine to noise through a bandpass tuned to the sine's frequency, so the noise still
// follows FM Ratio, the note and the Drop: the hiss inside an FM snare or hat. Algorithm is how
// the two are wired: in series operator 2 bends operator 1, which bends the body; in parallel
// both bend the body; in pair operator 1 bends the body and operator 2 is heard as a tone of its
// own at FM 2 Ratio times the note, bent by operator 1 too and as loud as FM 2 says - two tones
// at once, for blips. Every link fades as its sidebands near the top of the band (Carson's rule:
// the index plus one times the modulator's frequency, past the carrier's), so a high note does
// not fold them back down, and the pair's tone fades out near the top as a mode does.
//
// The synths are otherwise filterless, a filter belonging on the chain after them. This one is
// the exception: a chain filter is shared by every hit still ringing and can follow one sweep,
// and a sweep per hit is the sound.
//
// Drive pushes the whole hit into a soft saturator: denser, louder in its quiet parts, with
// harmonics the modes do not have. At zero it is not there at all.
//
// Velocity scales the level, and the click a second time - a hard hit is brighter as well as
// louder. Note offs are ignored: a hit plays out, and hits ring into one another on voices of
// their own.
//
// EVERY SOUND CONTROL IS READ ONCE, WHEN THE HIT STARTS - everything but Level and Voices - and
// the hit keeps them while it rings, as a struck drum keeps
// what it was made of. So one track plays a whole kit: a preset or a control changed per note
// strikes the next hit with it and leaves the ones still ringing alone, and a signal on a control
// is sampled at each strike. They are read a sample into the hit, because a change timed with the
// note can land a sample after the note does when both are rounded to the sample grid. Level and
// the track's bend follow as the hit plays.
//
// CHARACTER (dsp/character.mjs) reaches the Drum as each voice's tolerances, spread alone, since
// its hits ring on voices of their own as a set of drum circuits would: the body's modes sit a few
// cents off together, and Decay and Drop Time run a little long or short together. The noise, the
// click, the filter and the FM are left as they are. No drift, no tracking, and the modes start at
// zero phase as they always do.
//
// VERSION 2 gave the Drop and the FM times of their own: before it the Drop fell back over
// DROP_SHARE of Decay and the FM faded over Filter Decay, and FM Ratio was never held. A state
// saved at version 1 is read with Drop Time at that share of its Decay, FM Decay at its Filter
// Decay and FM Snap off where its ratio is not one FM Snap would land on, so it sounds as it did.
//
// THE VOICE IS SHARED with the Kit (kit.mjs), which strikes it with the sound a note picks rather
// than with these controls: DrumVoice takes what a hit is struck with as plain numbers
// (DRUM_HIT_FIELDS), and DrumSynth reads them from its controls at the strike.
//
// Translated line for line into native/devices/own/drum.cc and own/dsp/drum.h (the voice) for the
// desktop, and held to it by native-device-parity.test.mjs. Everything is computed in double and
// written to the output once per sample, as the C++ does.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';
import { Ladder, Svf } from '../dsp/filters.mjs';
import { midiToHz } from '../dsp/voice.mjs';
import { Character, CharacterVoice } from '../dsp/character.mjs';

/** How many modes the body has. */
export const DRUM_MODES = 6;
/** The free bar's mode ratios, then two slots parked on the membrane's, silent here. */
export const BAR_RATIOS = Object.freeze([1, 2.76, 5.40, 8.93, 2.65, 2.92]);
export const BAR_LEVELS = Object.freeze([1, 0.45, 0.25, 0.15, 0, 0]);
/** The circular membrane's first six mode ratios. */
export const MEMBRANE_RATIOS = Object.freeze([1, 1.59, 2.14, 2.30, 2.65, 2.92]);
export const MEMBRANE_LEVELS = Object.freeze([1, 0.25, 0.18, 0.14, 0.1, 0.08]);
/** Stutter at its top: the gap between the noise's bursts. */
export const DRUM_GAP_SEC = 0.015;
/** The bursts before the tail. */
export const DRUM_BURSTS = 3;
/** How long each burst takes to fall 60 dB (or Noise Length, if that is shorter). */
const BURST_SEC = 0.02;
/**
 * Before version 2 the Drop fell back over this share of Decay (its time constant): what a state
 * saved then, and every sound made before Drop Time, gets as its Drop Time.
 */
export const DROP_SHARE = 0.12;
/** Edge at its top raises each mode by its ratio to this power. */
export const EDGE_POWER = 4;
/** Noise Tail's second stage: as loud as this times Noise Tail squared, lasting this many times Noise Length. */
const TAIL_LEVEL = 0.3;
export const TAIL_LENGTH = 8;
/** Drive's gain at its top, and how soon the shaped sound has taken over from the dry one. */
const DRIVE_GAIN = 12;
const DRIVE_BLEND = 4;
/** FM and FM 2 at their tops: how far, in radians, an operator bends what it modulates. */
export const DRUM_FM_DEPTH = 6;
/** FM Snap's ratios: a quarter, a half and the whole numbers one to eight. */
export const DRUM_FM_SNAPS = Object.freeze([0.25, 0.5, 1, 2, 3, 4, 5, 6, 7, 8]);
/**
 * FM Feedback at its top: how far, in radians, operator 1's last two samples, averaged, bend its
 * own phase. Past about 1.5 the saw it has become starts to break up, and by here it is noise.
 */
export const DRUM_FB_DEPTH = 4.5;
/** FM Noise's noise as loud as the sine it replaces: the bandpassed noise at white's power, times this. */
const FM_NOISE_GAIN = Math.sqrt(1.5);
/** Algorithm's options, in their order. */
export const DRUM_ALGORITHMS = Object.freeze(['series', 'parallel', 'pair']);
const ALG_SERIES = 0;
const ALG_PARALLEL = 1;
const ALG_PAIR = 2;
/** Where FM Noise's stream starts, apart from the noise's and the click's. */
const FM_NOISE_SEED = 0x5bd1e995;
/**
 * The lowpass loses its low end as Resonance rises (a ladder's feedback takes it): this much of
 * the feedback is given back as gain, so a resonant hit is not a quiet one.
 */
export const DRUM_RES_MAKEUP = 0.5;
/**
 * The ladder's feedback at the top of Resonance: just short of the four where it would
 * oscillate for ever, so a hit rings at its cutoff for seconds and still ends.
 */
export const DRUM_LADDER_K = 3.99;
/** FM is full while its widest sideband is under the first share of the rate, and gone by the second. */
const DRUM_FM_FULL = 0.35;
const DRUM_FM_NONE = 0.5;
/** Cutoff at or above this, with no downward sweep, is no filter. */
export const DRUM_CUTOFF_TOP = 20000;
/** The click's 60 dB fall. */
const CLICK_SEC = 0.003;
const CLICK_GAIN = 1.5;
/** Click HP at its bottom and Click LP at its top: no filter. */
export const DRUM_CLICK_HP_MIN = 20;
export const DRUM_CLICK_LP_MAX = 20000;
/** How far Click Pitch transposes a click sample, either way. */
export const DRUM_CLICK_PITCH_ST = 24;
/** The noise bandpass's resonance (the filter's 0..1). */
const NOISE_RES = 0.3;
/** A mode is full up to this share of the sample rate and gone by the next: nothing folds back. */
const BL_FULL = 0.4;
const BL_NONE = 0.45;
/** Below this the hit has finished. */
const SILENT = 1e-5;
/** ln(1000): a 60 dB fall. */
const LN1000 = 6.907755278982137;
const DRUM_TWO_PI = 2 * Math.PI;
/** The shortest Decay and Noise Length the arithmetic is given. */
const MIN_SEC = 0.001;

/** How far the Voices knob reaches, which is no most (see the Wavetable's VOICES_KNOB). */
export const DRUM_VOICES_KNOB = 128;

/**
 * The body's modes at a Material and an Edge: each ratio to the lowest and each level, written
 * into `ratios` and `levels`. Returns the gain that keeps the body's loudness level as the count
 * and the balance change.
 */
export function drumModes(material, edge, ratios, levels) {
  const m = Math.min(1, Math.max(0, material));
  const e = EDGE_POWER * Math.min(1, Math.max(0, edge));
  let sum = 0;
  if (m <= 0.5) {
    const u = m * 2;
    for (let k = 0; k < DRUM_MODES; k++) {
      ratios[k] = BAR_RATIOS[k];
      levels[k] = (k === 0 ? 1 : u * BAR_LEVELS[k]) * Math.pow(ratios[k], e);
      sum += levels[k] * levels[k];
    }
  } else {
    const u = (m - 0.5) * 2;
    for (let k = 0; k < DRUM_MODES; k++) {
      ratios[k] = BAR_RATIOS[k] * Math.pow(MEMBRANE_RATIOS[k] / BAR_RATIOS[k], u);
      levels[k] = (BAR_LEVELS[k] + u * (MEMBRANE_LEVELS[k] - BAR_LEVELS[k])) * Math.pow(ratios[k], e);
      sum += levels[k] * levels[k];
    }
  }
  return 1 / Math.sqrt(sum);
}

/**
 * The gain that puts the bandpassed noise at white noise's loudness, for a center in Hz: the
 * filter passes sin(2 pi f / rate) / 2k of white noise's power, its analog bandwidth carried
 * through the bilinear map. Held at a quarter of the rate, past which the band is squeezed against
 * the top and the formula would only chase it.
 */
export function noiseGain(tone, sampleRate) {
  const k = 2 - 1.98 * NOISE_RES;
  const f = Math.min(sampleRate * 0.25, Math.max(20, tone));
  return Math.sqrt((2 * k) / Math.sin((DRUM_TWO_PI * f) / sampleRate));
}

/** A soft saturator: odd, smooth, flat at plus and minus one from three on. */
function driveShape(x) {
  if (x < -3) return -1;
  if (x > 3) return 1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

/**
 * One sample through Drive: the dry sound blended into the saturated one over the first quarter
 * of the range, so zero is the sound untouched and nothing jumps as it turns.
 */
export function drive(x, amount) {
  if (!(amount > 0)) return x;
  const g = 1 + (DRIVE_GAIN - 1) * amount;
  const w = Math.min(1, DRIVE_BLEND * amount);
  return (1 - w) * x + (w * driveShape(g * x)) / driveShape(g);
}

/**
 * A ratio held by FM Snap: the nearest of DRUM_FM_SNAPS on an exponential scale. Each boundary is
 * the geometric mean of its two neighbors, found by squaring rather than by a logarithm, so the
 * same ratio lands on the same side on both engines.
 */
export function drumSnap(ratio) {
  const r2 = ratio * ratio;
  let i = 0;
  while (i < DRUM_FM_SNAPS.length - 1 && r2 >= DRUM_FM_SNAPS[i] * DRUM_FM_SNAPS[i + 1]) i++;
  return DRUM_FM_SNAPS[i];
}

/** How much of a link's FM is left when its sidebands reach `reach` of the rate (Carson's rule). */
function fmFade(reach) {
  return reach <= DRUM_FM_FULL ? 1 : (reach >= DRUM_FM_NONE ? 0 : (DRUM_FM_NONE - reach) / (DRUM_FM_NONE - DRUM_FM_FULL));
}

/** How much of a sine at `inc` cycles a sample is left: full to BL_FULL, gone by BL_NONE. */
function blFade(inc) {
  return inc < BL_FULL ? 1 : (inc >= BL_NONE ? 0 : (BL_NONE - inc) / (BL_NONE - BL_FULL));
}

/** A version 1 state as version 2 reads it (see the header's VERSION 2). */
function migrateDrum(params, from) {
  if (from < 2) {
    // A state names a control by its id or by its name.
    const NAMES = { decay: 'Decay', filterdecay: 'Filter Decay', fmratio: 'FM Ratio', droptime: 'Drop Time', fmdecay: 'FM Decay', fmsnap: 'FM Snap' };
    const num = (k, d) => {
      const v = Number(params[k] ?? params[NAMES[k]]);
      return Number.isFinite(v) ? v : d;
    };
    const missing = (k) => params[k] === undefined && params[NAMES[k]] === undefined;
    if (missing('droptime')) params.droptime = Math.min(2, Math.max(0.001, DROP_SHARE * num('decay', 0.4)));
    if (missing('fmdecay')) params.fmdecay = num('filterdecay', 0.2);
    if (missing('fmsnap')) {
      const ratio = num('fmratio', 1);
      params.fmsnap = drumSnap(ratio) === ratio ? 1 : 0;
    }
  }
  return params;
}

const BODY = 'Body';
const CLICK = 'Click';
const NOISE_GROUP = 'Noise';
const COLOR = 'Color';
const FM_GROUP = 'FM';
const VOICE = 'Voice';

export const DRUM = defineDevice({
  id: 'Drum',
  kind: 'synth',
  version: 2,
  migrate: migrateDrum,
  license: 'AGPL-3.0-only',
  processor: 'poptart-drum',
  description: 'A struck body and a burst of noise: claves, wood blocks, rims, toms, congas, snares and claps, and everything between them, and two FM operators for blips, zaps, bells and metal. The note is the pitch of the lowest mode.',
  channels: { in: 0, out: 2 },
  params: [
    { id: 'pitch', latch: true, name: 'Pitch', min: -48, max: 48, default: 0, unit: 'st', group: BODY,
      description: 'Moves the body from the note, in semitones.' },
    { id: 'material', latch: true, name: 'Material', min: 0, max: 1, default: 1, group: BODY,
      description: 'What is struck: one resonance at the bottom, a wooden bar in the middle, a drum skin at the top, and every blend between.' },
    { id: 'edge', latch: true, name: 'Edge', min: 0, max: 1, default: 0, group: BODY,
      description: 'Where it is struck: at zero the lowest mode leads, turned up the upper modes come forward, past the lowest at the top.' },
    { id: 'decay', latch: true, name: 'Decay', min: 0.01, max: 4, default: 0.4, unit: 's', curve: 'exp', group: BODY, amp: 'decay',
      description: 'How long the body rings: the time its lowest mode takes to fall 60 dB. Higher modes die sooner.' },
    { id: 'ring', latch: true, name: 'Ring', min: 0, max: 1, default: 0, group: BODY,
      description: 'How long the upper modes ring: at zero they die sooner the higher they are, at one they last as long as the lowest, like a metal shell.' },
    { id: 'drop', latch: true, name: 'Drop', min: 0, max: 48, default: 2, unit: 'st', group: BODY,
      description: 'How far above its pitch the body starts, falling back over Drop Time.' },
    { id: 'droptime', latch: true, name: 'Drop Time', min: 0.001, max: 2, default: 0.05, unit: 's', curve: 'exp', group: BODY,
      description: 'How quickly the body falls back from Drop to its pitch: the time it takes to come two thirds of the way down.' },
    { id: 'click', latch: true, name: 'Click', min: 0, max: 1, default: 0.2, group: CLICK,
      description: 'The stick: a short bright burst on the strike, or the click sample\'s level.' },
    { id: 'clickpitch', latch: true, name: 'Click Pitch', min: -DRUM_CLICK_PITCH_ST, max: DRUM_CLICK_PITCH_ST, default: 0, unit: 'st', group: CLICK,
      active: { param: 'clicksample', not: 'none' },
      description: 'How far the click sample is transposed, in semitones.' },
    { id: 'clickhp', latch: true, name: 'Click HP', min: DRUM_CLICK_HP_MIN, max: 8000, default: DRUM_CLICK_HP_MIN, unit: 'Hz', curve: 'exp', group: CLICK,
      description: 'A highpass on the click. A sample is always cut at least at the body\'s starting pitch.' },
    { id: 'clicklp', latch: true, name: 'Click LP', min: 300, max: DRUM_CLICK_LP_MAX, default: DRUM_CLICK_LP_MAX, unit: 'Hz', curve: 'exp', group: CLICK,
      description: 'A lowpass on the click.' },
    { id: 'clicksample', latch: true, name: 'Click Sample', default: 0, options: ['none'], takes: 'sample', rate: 'k', group: CLICK,
      description: 'A file to play as the click instead of the stick, with its lows cut at the body\'s starting pitch so it sits on the body.' },
    { id: 'noise', latch: true, name: 'Noise', min: 0, max: 1, default: 0.1, group: NOISE_GROUP,
      description: 'The mix of noise against the body, from none to all noise.' },
    { id: 'noisetone', latch: true, name: 'Noise Tone', min: 100, max: 16000, default: 3000, unit: 'Hz', curve: 'exp', group: NOISE_GROUP,
      description: 'Where the noise sits: the center of its bandpass.' },
    { id: 'noiselength', latch: true, name: 'Noise Length', min: 0.01, max: 2, default: 0.15, unit: 's', curve: 'exp', group: NOISE_GROUP,
      description: 'How long the noise lasts: the time it takes to fall 60 dB.' },
    { id: 'noisetail', latch: true, name: 'Noise Tail', min: 0, max: 1, default: 0, group: NOISE_GROUP,
      description: 'A quieter second stage under the noise, lasting eight times as long as Noise Length: the room after a clap, the wires after a snare.' },
    { id: 'stutter', latch: true, name: 'Stutter', min: 0, max: 1, default: 0, group: NOISE_GROUP,
      description: 'Splits the start of the noise into three quick bursts before its tail, as a clap does. Zero is one hit; up spreads them to 15 ms apart.' },
    { id: 'cutoff', latch: true, name: 'Cutoff', min: 40, max: DRUM_CUTOFF_TOP, default: DRUM_CUTOFF_TOP, unit: 'Hz', curve: 'exp', group: COLOR,
      description: 'A resonant four-pole lowpass over each hit, where it settles. At the top with no downward sweep there is no filter.' },
    { id: 'resonance', latch: true, name: 'Resonance', min: 0, max: 1, default: 0, group: COLOR,
      description: 'How much the lowpass rings at its cutoff as it sweeps.' },
    { id: 'filtersweep', latch: true, name: 'Filter Sweep', min: -96, max: 96, default: 0, unit: 'st', group: COLOR,
      description: 'How far from Cutoff the lowpass starts, up or down, falling back to it over Filter Decay.' },
    { id: 'filterdecay', latch: true, name: 'Filter Decay', min: 0.005, max: 4, default: 0.2, unit: 's', curve: 'exp', group: COLOR,
      description: 'How long the filter sweep takes to come back to Cutoff: the time to fall 60 dB.' },
    { id: 'fm', latch: true, name: 'FM', min: 0, max: 1, default: 0, group: FM_GROUP,
      description: 'Bends the body with a sine at FM Ratio times the note, deepest at the strike and fading over FM Decay: clang, bell, zap.' },
    { id: 'fmratio', latch: true, name: 'FM Ratio', min: 0.25, max: 8, default: 1, unit: 'x', curve: 'exp', group: FM_GROUP,
      description: 'The sine\'s frequency against the note. With FM Snap on it is held to a quarter, a half or a whole number and the hit stays tuned; off, the ratios between are metal.' },
    { id: 'fmdecay', latch: true, name: 'FM Decay', min: 0.005, max: 4, default: 0.2, unit: 's', curve: 'exp', group: FM_GROUP,
      description: 'How long FM and FM 2 take to fade: the time to fall 60 dB.' },
    { id: 'fmsnap', latch: true, name: 'FM Snap', min: 0, max: 1, default: 1, ui: 'toggle', rate: 'k', group: FM_GROUP,
      description: 'Holds FM Ratio and FM 2 Ratio to the nearest of a quarter, a half and the whole numbers one to eight, so the hit stays in tune. Off, every ratio between is there: bells, metal.' },
    { id: 'fmfeedback', latch: true, name: 'FM Feedback', min: 0, max: 1, default: 0, group: FM_GROUP,
      description: 'The FM sine bending its own phase: brighter as it rises, toward a saw, then toward noise.' },
    { id: 'fmnoise', latch: true, name: 'FM Noise', min: 0, max: 1, default: 0, group: FM_GROUP,
      description: 'Turns the FM sine into noise around the same frequency, still following FM Ratio and the note: the hiss inside a snare or a hat.' },
    { id: 'fm2', latch: true, name: 'FM 2', min: 0, max: 1, default: 0, group: FM_GROUP,
      description: 'A second sine, fading over FM Decay with the first. What it does is the Algorithm\'s.' },
    { id: 'fm2ratio', latch: true, name: 'FM 2 Ratio', min: 0.25, max: 8, default: 1, unit: 'x', curve: 'exp', group: FM_GROUP,
      description: 'The second sine\'s frequency against the note, held by FM Snap as FM Ratio is.' },
    { id: 'algorithm', latch: true, name: 'Algorithm', default: 0, options: [...DRUM_ALGORITHMS], rate: 'k', group: FM_GROUP,
      description: 'How the two sines are wired. Series: the second bends the first, which bends the body. Parallel: both bend the body. Pair: the first bends the body, and the second is heard as a tone of its own, bent by the first as well, for two-tone blips.' },
    { id: 'drive', latch: true, name: 'Drive', min: 0, max: 1, default: 0, group: VOICE,
      description: 'Pushes the whole hit into a soft saturator: denser and grittier, with harmonics the body does not have.' },
    { id: 'level', name: 'Level', min: 0, max: 1, default: 0.7, group: VOICE },
    { id: 'voices', name: 'Voices', min: 1, open: true, uiMax: DRUM_VOICES_KNOB, default: 8, step: 1, rate: 'k', ui: 'number', group: VOICE,
      description: 'How many hits ring at once. A hit past that takes the oldest one\'s place.' },
  ],
  panel: { rows: [[BODY], [CLICK], [COLOR], [FM_GROUP], [NOISE_GROUP], [VOICE]] },
  figures: [
    {
      id: 'body',
      kind: 'modes',
      group: BODY,
      description: 'The body\'s modes at middle C, as loud as they start, and the band the noise sits in.',
      params: { material: 'material', edge: 'edge', pitch: 'pitch', noise: 'noise', tone: 'noisetone' },
    },
  ],
  presets: {
    lowtom: { pitch: -18.66, material: 0.05, decay: 0.6, drop: 4, droptime: 0.072, click: 0.15, noise: 0.02, noisetone: 1500, noiselength: 0.05 },
    midtom: { pitch: -11.46, material: 0.05, decay: 0.4, drop: 1, droptime: 0.048, click: 0.15, noise: 0.02, noisetone: 1500, noiselength: 0.05 },
    hightom: { pitch: -5.81, material: 0.05, decay: 0.3, drop: 1, droptime: 0.036, click: 0.15, noise: 0.02, noisetone: 2000, noiselength: 0.05 },
    sweeplow: { pitch: -14.4, material: 0.85, edge: 0.2, ring: 0.3, decay: 0.6, drop: 4, droptime: 0.072, click: 0.3, noise: 0.1, noisetone: 1000, noiselength: 0.05 },
    sweepmid: { pitch: -10.8, material: 0.85, edge: 0.2, ring: 0.3, decay: 0.45, drop: 6, droptime: 0.054, click: 0.3, noise: 0.1, noisetone: 1200, noiselength: 0.05 },
    sweephigh: { pitch: -7.7, material: 0.85, edge: 0.2, ring: 0.3, decay: 0.4, drop: 7, droptime: 0.048, click: 0.3, noise: 0.1, noisetone: 1500, noiselength: 0.05 },
    ringlow: { pitch: -14.3, material: 0.87, edge: 0.2, ring: 0.7, decay: 1.4, drop: 0.5, droptime: 0.168, click: 0.3, noise: 0.05, noisetone: 1000, noiselength: 0.05 },
    ringmid: { pitch: -11.2, material: 0.87, edge: 0.2, ring: 0.7, decay: 1.2, drop: 0.5, droptime: 0.144, click: 0.3, noise: 0.05, noisetone: 1200, noiselength: 0.05 },
    ringhigh: { pitch: -7.9, material: 0.87, edge: 0.2, ring: 0.7, decay: 1, drop: 0.5, droptime: 0.12, click: 0.3, noise: 0.05, noisetone: 1500, noiselength: 0.05 },
    conga: { pitch: -7.94, material: 1, decay: 0.9, drop: 0.5, droptime: 0.108, click: 0.3, noise: 0.1, noisetone: 800, noiselength: 0.08 },
    bongo: { pitch: 2.73, material: 1, decay: 0.6, drop: 0.5, droptime: 0.072, click: 0.3, noise: 0.15, noisetone: 1000, noiselength: 0.06 },
    slapbongo: { pitch: 5.3, material: 0.78, edge: 0.42, ring: 0.7, decay: 0.15, drop: 0.5, droptime: 0.018, click: 0.3, noise: 0.25, noisetone: 1500, noiselength: 0.04 },
    lowbongo: { pitch: -0.24, material: 0.95, edge: 0.35, ring: 0.4, decay: 0.3, drop: 0.3, droptime: 0.036, click: 0.4, noise: 0.2, noisetone: 1200, noiselength: 0.05 },
    doum: { pitch: -10.34, material: 1, decay: 1.1, drop: 0.5, droptime: 0.132, click: 0.2, noise: 0.03, noisetone: 1000, noiselength: 0.08 },
    tek: { pitch: 10.4, material: 1, decay: 0.3, drop: 0.3, droptime: 0.036, click: 0.6, noise: 0.6, noisetone: 700, noiselength: 0.15 },
    timbale: { pitch: -5.72, material: 0.85, edge: 0.45, ring: 0.8, decay: 1, drop: 0.3, droptime: 0.12, click: 0.6, noise: 0.3, noisetone: 2500, noiselength: 0.15 },
    lowtimbale: { pitch: -9.12, material: 0.85, edge: 0.6, ring: 0.8, decay: 1.3, drop: 0.3, droptime: 0.156, click: 0.6, noise: 0.3, noisetone: 1500, noiselength: 0.15 },
    woodblock: { pitch: 28.31, material: 1, decay: 0.3, drop: 0, droptime: 0.036, click: 0.5, noise: 0.3, noisetone: 3000, noiselength: 0.03 },
    clave: { pitch: 38.53, material: 0, decay: 0.065, drop: 0, droptime: 0.0078, click: 0.1, noise: 0, noisetone: 6000, noiselength: 0.02 },
    rim: { pitch: 10.47, material: 0.75, edge: 0.3, decay: 0.025, drop: 0, droptime: 0.003, click: 1, noise: 0.7, noisetone: 2500, noiselength: 0.015 },
    lowrim: { pitch: -2.75, material: 0.7, edge: 0.45, decay: 0.06, drop: 0, droptime: 0.0072, click: 0.6, noise: 0.25, noisetone: 3000, noiselength: 0.02 },
    woodrim: { pitch: 12.38, material: 0.85, edge: 0.45, ring: 0.5, decay: 0.1, drop: 0, droptime: 0.012, click: 0.7, noise: 0.3, noisetone: 3000, noiselength: 0.02 },
    snare: { pitch: -7.26, material: 0.8, decay: 0.21, drop: 6, droptime: 0.0252, click: 0.3, noise: 0.45, noisetone: 7000, noiselength: 0.19 },
    brightsnare: { pitch: -1.47, material: 0.82, decay: 0.2, drop: 4, droptime: 0.024, click: 0.4, noise: 0.55, noisetone: 6000, noiselength: 0.1, noisetail: 0.8 },
    tightsnare: { pitch: -2.17, material: 0.2, decay: 0.15, drop: 3, droptime: 0.018, click: 0.3, noise: 0.8, noisetone: 3500, noiselength: 0.15 },
    gritsnare: { pitch: -8.4, material: 1, edge: 0.2, ring: 0.3, decay: 0.18, drop: 1, droptime: 0.0216, click: 0.3, noise: 0.4, noisetone: 4000, noiselength: 0.1, noisetail: 0.3, drive: 0.4 },
    hisssnare: { pitch: 3.6, material: 0.5, decay: 0.12, drop: 1, droptime: 0.0144, click: 0.2, noise: 0.9, noisetone: 7000, noiselength: 0.07, noisetail: 0.5 },
    clap: { pitch: 0, material: 0, decay: 0.1, drop: 0, droptime: 0.012, click: 0, noise: 1, noisetone: 1100, noiselength: 0.12, noisetail: 0.5, stutter: 0.77 },
    bigclap: { pitch: 0, material: 0, decay: 0.1, drop: 0, droptime: 0.012, click: 0, noise: 1, noisetone: 1300, noiselength: 0.1, noisetail: 0.45, stutter: 0.7 },
    shortclap: { pitch: 0, material: 0, decay: 0.1, drop: 0, droptime: 0.012, click: 0, noise: 1, noisetone: 1200, noiselength: 0.12, stutter: 0.45, drive: 0.3 },
    zap: { pitch: 12, material: 0, decay: 0.25, drop: 24, droptime: 0.03, click: 0.2, noise: 0, fm: 0.8, fmratio: 1.5, fmdecay: 0.08, fmsnap: 0, cutoff: 300, resonance: 0.8, filtersweep: 60, filterdecay: 0.08 },
    knock: { pitch: 5, material: 0.6, decay: 0.15, drop: 2, droptime: 0.018, click: 0.5, noise: 0.1, noisetone: 2000, noiselength: 0.03, cutoff: 800, resonance: 0.7, filtersweep: 36, filterdecay: 0.02 },
    clang: { pitch: 7, material: 0.5, ring: 0.5, decay: 0.5, drop: 0, droptime: 0.06, click: 0.3, noise: 0, fm: 0.6, fmratio: 2.71, fmdecay: 0.3, fmsnap: 0, filterdecay: 0.3 },
    boom: { pitch: -18, material: 0.2, decay: 1, drop: 6, droptime: 0.12, click: 0.2, noise: 0.05, noisetone: 500, noiselength: 0.05, cutoff: 120, resonance: 0.85, filtersweep: 48, filterdecay: 0.12 },
    buzz: { pitch: -12, material: 0, decay: 0.4, drop: 4, droptime: 0.048, click: 0.3, noise: 0.2, noisetone: 1500, noiselength: 0.1, fm: 0.4, fmratio: 0.5, fmdecay: 0.1, cutoff: 2000, resonance: 0.5, filtersweep: 24, filterdecay: 0.1, drive: 0.8 },
    crunch: { pitch: -5, material: 0.8, decay: 0.15, drop: 3, droptime: 0.018, click: 0.4, noise: 0.8, noisetone: 2500, noiselength: 0.2, cutoff: 3000, resonance: 0.6, filtersweep: 30, filterdecay: 0.05, drive: 0.6 },
    // FM: blips, zaps, bells, metal, and FM's own snare, hats, toms, kick, rim and cowbell.
    blip: { pitch: 24, material: 0, decay: 0.09, drop: 12, droptime: 0.006, click: 0, noise: 0, fm: 0.25, fmratio: 2, fmdecay: 0.04, fm2: 0.35, fm2ratio: 2, algorithm: 2 },
    pew: { pitch: 12, material: 0, decay: 0.3, drop: 36, droptime: 0.06, click: 0, noise: 0, fm: 0.5, fmratio: 1, fmdecay: 0.15, fmfeedback: 0.3 },
    laser: { pitch: 0, material: 0, decay: 0.6, drop: 48, droptime: 0.15, click: 0, noise: 0.3, noisetone: 12000, noiselength: 0.01, fm: 0.4, fmratio: 0.5, fmdecay: 0.5, fmfeedback: 0.4 },
    anvil: { pitch: 7, material: 0.5, decay: 0.7, ring: 0.8, drop: 0, droptime: 0.084, click: 0.15, noise: 0.6, noisetone: 10000, noiselength: 0.01, fm: 0.7, fmratio: 3.73, fmdecay: 0.25, fmsnap: 0, fm2: 0.3, fm2ratio: 1.41, algorithm: 1 },
    bell: { pitch: 24, material: 0, decay: 2, drop: 0, droptime: 0.24, click: 0.05, noise: 0.6, noisetone: 10000, noiselength: 0.01, fm: 0.35, fmratio: 3.5, fmdecay: 1.2, fmsnap: 0 },
    metal: { pitch: 12, material: 0.5, decay: 0.9, ring: 1, drop: 0, droptime: 0.108, click: 0.3, noise: 0.5, noisetone: 7000, noiselength: 0.02, fm: 0.6, fmratio: 1.41, fmdecay: 0.6, fmsnap: 0, fm2: 0.5, fm2ratio: 2.76 },
    fmsnare: { pitch: 5, material: 0.8, decay: 0.15, drop: 7, droptime: 0.015, click: 0.1, noise: 0.55, noisetone: 5500, noiselength: 0.14, fm: 0.6, fmratio: 1, fmdecay: 0.12, fmnoise: 0.7 },
    fmhat: { pitch: 30, material: 0, decay: 0.05, drop: 0, droptime: 0.006, click: 0.2, noise: 0.5, noisetone: 9000, noiselength: 0.04, fm: 0.7, fmratio: 4.7, fmdecay: 0.05, fmsnap: 0, fmfeedback: 0.7, fmnoise: 0.4 },
    fmopenhat: { pitch: 30, material: 0, decay: 0.35, drop: 0, droptime: 0.042, click: 0.2, noise: 0.5, noisetone: 9000, noiselength: 0.3, fm: 0.7, fmratio: 4.7, fmdecay: 0.3, fmsnap: 0, fmfeedback: 0.7, fmnoise: 0.4 },
    fmtom: { pitch: -5, material: 0, decay: 0.45, drop: 12, droptime: 0.04, click: 0.2, noise: 0.03, noisetone: 1500, noiselength: 0.05, fm: 0.25, fmratio: 1, fmdecay: 0.08 },
    thump: { pitch: -19, material: 0, decay: 0.5, drop: 30, droptime: 0.025, click: 0.3, noise: 0.25, noisetone: 2000, noiselength: 0.01, fm: 0.35, fmratio: 1, fmdecay: 0.04, fmfeedback: 0.2 },
    rimshot: { pitch: 15, material: 0.6, edge: 0.4, decay: 0.04, drop: 2, droptime: 0.003, click: 0.35, noise: 0.5, noisetone: 3500, noiselength: 0.02, fm: 0.6, fmratio: 3, fmdecay: 0.02, fmnoise: 0.3 },
    cowbell: { pitch: 24.3, material: 0, decay: 0.25, drop: 0, droptime: 0.03, click: 0.2, noise: 0, cutoff: 2500, resonance: 0.3, fm: 0.15, fmratio: 2, fmdecay: 0.25, fmsnap: 0, fm2: 0.8, fm2ratio: 1.48, algorithm: 2 },
    glitch: { pitch: 12, material: 0, decay: 0.06, drop: 48, droptime: 0.004, click: 0.2, noise: 0.3, noisetone: 8000, noiselength: 0.05, stutter: 1, fm: 1, fmratio: 7, fmdecay: 0.06, fmfeedback: 1, fmnoise: 0.3, fm2: 0.8, fm2ratio: 0.25 },
  },
});

/**
 * One stream of xorshift32 with unsigned shifts throughout, which is the same sequence here (with
 * `>>> 0` after each shift that can carry into the sign) and in C++ (on an unsigned int).
 */
export class DrumNoise {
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

/**
 * What a hit is struck with: every sound control the voice reads at the strike, by its Drum id.
 * The Drum reads them from its controls; the Kit from the sound a note picks.
 */
export const DRUM_HIT_FIELDS = Object.freeze([
  'pitch', 'material', 'edge', 'decay', 'ring', 'drop', 'click', 'clickpitch', 'clickhp', 'clicklp',
  'noise', 'noisetone', 'noiselength', 'noisetail', 'stutter', 'fm', 'fmratio', 'cutoff', 'resonance',
  'filtersweep', 'filterdecay', 'drive', 'droptime', 'fmdecay', 'fmsnap', 'fmfeedback', 'fmnoise', 'fm2',
  'fm2ratio', 'algorithm',
]);

/** One hit ringing: the body, the noise, the click, the filter and the drive. Shared with the Kit. */
export class DrumVoice {
  constructor(sampleRate, character, slot) {
    this.sampleRate = sampleRate;
    this.character = character;
    this.cv = new CharacterVoice(character, slot, 1);
    // Character's tolerance on the body's pitch for this hit, in semitones.
    this.detune = 0;
    this.phase = new Float64Array(DRUM_MODES);
    this.env = new Float64Array(DRUM_MODES);
    this.ratios = new Float64Array(DRUM_MODES);
    this.levels = new Float64Array(DRUM_MODES);
    this.gains = new Float64Array(DRUM_MODES);
    this.burstAt = new Float64Array(DRUM_BURSTS);
    this.rng = new DrumNoise();
    this.filter = new Svf(sampleRate);
    // FM Noise's own stream and bandpass, so the noise and the click are the same with it or without.
    this.fmRng = new DrumNoise();
    this.fmFilter = new Svf(sampleRate);
    this.note = -1;
    this.velocity = 1;
    this.age = 0;
    this.active = false;
    // What the hit was struck with (see noteOn).
    this.norm = 1;
    this.pitch = 0;
    this.drop = 0;
    this.dropG = 0;
    this.clickLevel = 0;
    this.sample = null;
    this.sstep = 1;
    this.hpOn = false;
    this.lpOn = false;
    this.hb0 = 0; this.hb1 = 0; this.hb2 = 0; this.ha1 = 0; this.ha2 = 0;
    this.kLp = 1;
    this.mix = 0;
    this.toneGain = 1;
    this.tailG = 0;
    this.burstG = 0;
    this.slowLevel = 0;
    this.slowG = 0;
    this.drive = 0;
    this.fm = 0;
    this.fmRatio = 1;
    this.fm2 = 0;
    this.fm2Ratio = 1;
    this.feedback = 0;
    this.fmNoise = 0;
    this.algorithm = ALG_SERIES;
    this.fmG = 0;
    this.cutoff = DRUM_CUTOFF_TOP;
    this.resonance = 0;
    this.sweep = 0;
    this.sweepG = 0;
    this.filtered = false;
    this.topRatio = 0;
    this.gain = 1;
    this.ladder = new Ladder(sampleRate);
    this.reset();
  }

  reset() {
    this.phase.fill(0);
    this.env.fill(0);
    this.t = 0;
    this.dropEnv = 0;
    this.burst = 0;
    this.tail = 0;
    this.slow = 0;
    this.nextBurst = DRUM_BURSTS;
    this.tailAt = 0;
    this.tailOn = true;
    this.click = 0;
    this.lastWhite = 0;
    this.spos = 0;
    this.hx1 = 0; this.hx2 = 0; this.hy1 = 0; this.hy2 = 0;
    this.clp = 0;
    this.sweepEnv = 0;
    this.fmPhase = 0;
    this.fmPhase2 = 0;
    this.fmEnv = 0;
    this.fb1 = 0;
    this.fb2 = 0;
    this.noiseInc = -1;
    this.noiseGain = 0;
    this.filter.reset();
    this.fmFilter.reset();
    this.ladder.reset();
  }

  /**
   * Starts a hit struck with `h`, one number for each of DRUM_HIT_FIELDS: the sound controls as
   * they stood at the strike. The hit keeps them for as long as it rings. `gain` scales the
   * whole hit, under Level: the Kit's per-sound level (1 for the Drum).
   */
  noteOn(note, velocity, seed, h, sample, gain = 1) {
    this.gain = gain;
    this.reset();
    this.note = note;
    this.velocity = velocity;
    this.active = true;
    this.env.fill(1);
    this.dropEnv = 1;
    this.click = 1;
    this.rng.seed(seed);
    const sr = this.sampleRate;
    const on = this.character.on;
    if (on) this.cv.noteOn(note);
    this.detune = on ? this.cv.spreadCents[0] / 100 : 0;
    const es = on ? this.cv.envScale[0] : 1;
    this.norm = drumModes(h.material, h.edge, this.ratios, this.levels);
    const decay = Math.max(MIN_SEC, h.decay) * es;
    const d = decay * sr;
    const tilt = 1 - Math.min(1, Math.max(0, h.ring));
    for (let k = 0; k < DRUM_MODES; k++) this.gains[k] = Math.exp((-LN1000 * Math.pow(this.ratios[k], tilt)) / d);
    this.dropG = Math.exp(-1 / (Math.max(MIN_SEC, h.droptime) * es * sr));
    this.pitch = h.pitch;
    this.drop = h.drop;
    this.clickLevel = h.click;
    // The click sample, and the click's filters: a sample's highpass never below the body's start.
    this.sample = sample;
    const st = Math.min(DRUM_CLICK_PITCH_ST, Math.max(-DRUM_CLICK_PITCH_ST, h.clickpitch));
    this.sstep = sample !== null ? (sample.sampleRate / sr) * Math.pow(2, st / 12) : 1;
    const floor = sample !== null ? midiToHz(note + this.pitch + Math.max(0, this.drop)) : 0;
    const hpHz = Math.min(0.45 * sr, Math.max(floor, h.clickhp));
    this.hpOn = hpHz > DRUM_CLICK_HP_MIN;
    if (this.hpOn) {
      // Second-order Butterworth, the cookbook's.
      const w = (DRUM_TWO_PI * hpHz) / sr;
      const cw = Math.cos(w);
      const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
      const a0 = 1 + alpha;
      this.hb0 = (1 + cw) / 2 / a0;
      this.hb1 = -(1 + cw) / a0;
      this.hb2 = this.hb0;
      this.ha1 = (-2 * cw) / a0;
      this.ha2 = (1 - alpha) / a0;
    }
    const lpHz = h.clicklp;
    this.lpOn = lpHz < DRUM_CLICK_LP_MAX;
    this.kLp = 1 - Math.exp((-DRUM_TWO_PI * Math.min(0.49 * sr, Math.max(1, lpHz))) / sr);
    this.mix = Math.min(1, Math.max(0, h.noise));
    const tone = h.noisetone;
    this.filter.setCutoff(tone, NOISE_RES);
    this.toneGain = noiseGain(tone, sr);
    const snap = Math.max(MIN_SEC, h.noiselength);
    this.tailG = Math.exp(-LN1000 / (snap * sr));
    this.burstG = Math.exp(-LN1000 / (Math.min(BURST_SEC, snap) * sr));
    const tail = Math.min(1, Math.max(0, h.noisetail));
    this.slowLevel = TAIL_LEVEL * tail * tail;
    this.slowG = Math.exp(-LN1000 / (TAIL_LENGTH * snap * sr));
    this.drive = Math.min(1, Math.max(0, h.drive));
    this.fm = DRUM_FM_DEPTH * Math.min(1, Math.max(0, h.fm));
    const snapped = h.fmsnap >= 0.5;
    this.fmRatio = snapped ? drumSnap(h.fmratio) : h.fmratio;
    this.fm2 = Math.min(1, Math.max(0, h.fm2));
    this.fm2Ratio = snapped ? drumSnap(h.fm2ratio) : h.fm2ratio;
    this.feedback = DRUM_FB_DEPTH * Math.min(1, Math.max(0, h.fmfeedback));
    this.fmNoise = Math.min(1, Math.max(0, h.fmnoise));
    const alg = Math.round(h.algorithm);
    this.algorithm = alg >= ALG_PAIR ? ALG_PAIR : (alg >= ALG_PARALLEL ? ALG_PARALLEL : ALG_SERIES);
    this.fmG = Math.exp(-LN1000 / (Math.max(MIN_SEC, h.fmdecay) * sr));
    this.fmEnv = 1;
    this.fmRng.seed((seed ^ FM_NOISE_SEED) >>> 0);
    this.cutoff = h.cutoff;
    this.resonance = h.resonance;
    this.sweep = h.filtersweep;
    this.sweepG = Math.exp(-LN1000 / (Math.max(MIN_SEC, h.filterdecay) * sr));
    this.sweepEnv = 1;
    this.filtered = !(this.cutoff >= DRUM_CUTOFF_TOP && this.sweep >= 0);
    if (this.filtered) this.tune(this.cutoff);
    // The highest mode sounding, for how far the FM's sidebands reach.
    this.topRatio = 0;
    for (let k = 0; k < DRUM_MODES; k++) if (this.levels[k] > 0 && this.ratios[k] > this.topRatio) this.topRatio = this.ratios[k];
    const gap = Math.min(1, Math.max(0, h.stutter)) * DRUM_GAP_SEC * sr;
    for (let b = 0; b < DRUM_BURSTS; b++) this.burstAt[b] = Math.round(b * gap);
    this.nextBurst = 0;
    this.tailAt = Math.round(DRUM_BURSTS * gap);
    this.tailOn = false;
  }

  /** Tunes the lowpass, with Resonance reaching nearly to oscillation (DRUM_LADDER_K). */
  tune(hz) {
    this.ladder.setCutoff(hz, 0);
    this.ladder.k = DRUM_LADDER_K * Math.min(1, Math.max(0, this.resonance));
  }

  /** Renders `count` samples of this voice and adds them into the output. */
  process(outL, outR, count, offset, s) {
    const sr = this.sampleRate;
    const p = s.values;
    const phase = this.phase;
    const env = this.env;
    const ratios = this.ratios;
    const levels = this.levels;
    const gains = this.gains;
    const bendMoving = s.bendArray !== null;
    let hz = midiToHz(this.note + this.pitch + s.bendAt(offset) + this.detune);
    const clickG = Math.exp(-LN1000 / (CLICK_SEC * sr));
    const velocity = this.velocity;
    const norm = this.norm;
    const mix = this.mix;
    // A sample is played at its own level; the stick's burst is louder than white noise's.
    const clickGain = (this.sample !== null ? 1 : CLICK_GAIN) * velocity * this.clickLevel;

    for (let i = 0; i < count; i++) {
      const j = offset + i;
      if (bendMoving && i > 0) hz = midiToHz(this.note + this.pitch + s.bendAt(j) + this.detune);

      // The body: every mode at the lowest one's frequency times its ratio, raised by the drop.
      const semis = this.drop * this.dropEnv;
      this.dropEnv *= this.dropG;
      const f = (hz * (semis > 1e-6 ? Math.pow(2, semis / 12) : 1)) / sr;
      // The operators: what bends every mode's phase (`bend`), and the pair's own tone (`pair`).
      let bend = 0;
      let pair = 0;
      if (this.fm > 0 || this.fm2 > 0) {
        const e = this.fmEnv;
        const alg = this.algorithm;
        const r1 = this.fmRatio;
        const r2 = this.fm2Ratio;
        // Operator 2's index, where it bends (series and parallel); in pair it is a tone's level.
        const i2 = DRUM_FM_DEPTH * this.fm2 * e;
        // How far operator 1's own sidebands reach, as a ratio to the note: operator 2's in series.
        const top1 = alg === ALG_SERIES && this.fm2 > 0 ? r1 + (i2 + 1) * r2 : r1;
        // With feedback on, the operators step by increments held to a float (see the loop below).
        const inc1 = this.feedback > 0 ? Math.fround(f * r1) : f * r1;
        const inc2 = this.feedback > 0 ? Math.fround(f * r2) : f * r2;
        let o1 = 0;
        let index = 0;
        if (this.fm > 0) {
          index = this.fm * e;
          let arg = DRUM_TWO_PI * this.fmPhase;
          if (this.feedback > 0) arg += this.feedback * 0.5 * (this.fb1 + this.fb2);
          if (alg === ALG_SERIES && this.fm2 > 0) {
            arg += i2 * fmFade(f * top1) * Math.sin(DRUM_TWO_PI * this.fmPhase2);
          }
          o1 = Math.sin(arg);
          // The loop remembers operator 1 to a float's precision, and the operators step by
          // increments held to a float while it is on. Turned up the loop is chaotic: a last-bit
          // difference (a sine or a power rounded the other way by the desktop's library, the
          // Drop's power above all, which would walk the phase a bit at a time) would grow into
          // another sound within a few hundred samples. Rounded to a float, the two engines'
          // numbers are the same nearly always, and the difference dies here instead of growing.
          this.fb2 = this.fb1;
          this.fb1 = Math.fround(o1);
          if (this.fmNoise > 0) {
            // Noise through a bandpass at operator 1's frequency, retuned when that moves.
            const inc = f * r1;
            if (inc !== this.noiseInc) {
              this.noiseInc = inc;
              this.fmFilter.setCutoff(inc * sr, NOISE_RES);
              this.noiseGain = noiseGain(inc * sr, sr) * FM_NOISE_GAIN;
            }
            const nz = this.fmFilter.next(this.fmRng.white(), 2) * this.noiseGain;
            o1 = (1 - this.fmNoise) * o1 + this.fmNoise * nz;
          }
          // Carson's rule: the sidebands reach the index plus one times the FM's frequency past
          // the highest mode. Faded out as that nears the top of the band.
          bend = index * fmFade(f * (this.topRatio + (index + 1) * top1)) * o1;
          this.fmPhase += inc1;
          if (this.fmPhase >= 1) this.fmPhase -= Math.floor(this.fmPhase);
        }
        if (this.fm2 > 0) {
          if (alg === ALG_PARALLEL) {
            bend += i2 * fmFade(f * (this.topRatio + (i2 + 1) * r2)) * Math.sin(DRUM_TWO_PI * this.fmPhase2);
          } else if (alg === ALG_PAIR) {
            // A tone of its own at FM 2 Ratio times the note, bent by operator 1 as the body is.
            const pm = index > 0 ? index * fmFade(f * (r2 + (index + 1) * top1)) * o1 : 0;
            pair = this.fm2 * e * blFade(f * r2) * Math.sin(DRUM_TWO_PI * this.fmPhase2 + pm);
          }
          this.fmPhase2 += inc2;
          if (this.fmPhase2 >= 1) this.fmPhase2 -= Math.floor(this.fmPhase2);
        }
        this.fmEnv = e * this.fmG;
      }
      let body = 0;
      for (let k = 0; k < DRUM_MODES; k++) {
        if (levels[k] > 0) {
          const inc = f * ratios[k];
          const bl = blFade(inc);
          if (bl > 0) body += levels[k] * env[k] * bl * Math.sin(DRUM_TWO_PI * phase[k] + bend);
          phase[k] += inc;
          if (phase[k] >= 1) phase[k] -= Math.floor(phase[k]);
        }
        env[k] *= gains[k];
      }

      // The noise: bursts as Stutter laid them out, then the tail, whichever is louder.
      const t = this.t;
      while (this.nextBurst < DRUM_BURSTS && t >= this.burstAt[this.nextBurst]) {
        this.burst = 1;
        this.nextBurst++;
      }
      if (!this.tailOn && t >= this.tailAt) {
        this.tail = 1;
        this.slow = 1;
        this.tailOn = true;
      }
      const w = this.rng.white();
      const stages = this.tail + this.slowLevel * this.slow;
      const level = this.burst > stages ? this.burst : stages;
      const noise = this.filter.next(w, 2) * this.toneGain * level;
      this.burst *= this.burstG;
      this.tail *= this.tailG;
      this.slow *= this.slowG;
      // The click: the sample, or the stick's burst; then Click HP and Click LP where they are on.
      let click = 0;
      if (this.sample !== null) {
        const d = this.sample.data;
        if (this.spos < d.length) {
          const k = Math.floor(this.spos);
          const fr = this.spos - k;
          const a = d[k];
          const b = k + 1 < d.length ? d[k + 1] : 0;
          click = a + (b - a) * fr;
          this.spos += this.sstep;
        }
      } else {
        click = (w - this.lastWhite) * this.click;
        this.click *= clickG;
      }
      this.lastWhite = w;
      if (this.hpOn) {
        const y = this.hb0 * click + this.hb1 * this.hx1 + this.hb2 * this.hx2 - this.ha1 * this.hy1 - this.ha2 * this.hy2;
        this.hx2 = this.hx1; this.hx1 = click;
        this.hy2 = this.hy1; this.hy1 = y;
        click = y;
      }
      if (this.lpOn) {
        this.clp += this.kLp * (click - this.clp);
        click = this.clp;
      }
      this.t = t + 1;

      let x = ((1 - mix) * norm * body + (1 - mix) * pair + mix * noise + clickGain * click) * velocity;
      if (this.filtered) {
        if (this.sweep !== 0) this.tune(this.cutoff * Math.pow(2, (this.sweep * this.sweepEnv) / 12));
        x = this.ladder.next(x) * (1 + DRUM_RES_MAKEUP * this.ladder.k);
      }
      this.sweepEnv *= this.sweepG;
      const v = drive(x, this.drive) * at(p.level, j) * this.gain;
      outL[i] += v;
      outR[i] += v;
    }

    if (!Number.isFinite(this.filter.ic1 + this.filter.ic2 + phase[0] + env[0] + this.hy1 + this.clp)) {
      this.reset();
      this.active = false;
      return;
    }
    const ls = this.ladder.s;
    const ringing = this.filtered && Math.abs(ls[0]) + Math.abs(ls[1]) + Math.abs(ls[2]) + Math.abs(ls[3]) >= SILENT;
    const clicking = (this.sample !== null ? this.spos < this.sample.data.length : this.click >= SILENT)
      || Math.abs(this.hy1) + Math.abs(this.clp) >= SILENT;
    const pairing = this.algorithm === ALG_PAIR && this.fm2 * this.fmEnv >= SILENT;
    if (this.tailOn && env[0] < SILENT && !pairing && this.tail < SILENT && this.slowLevel * this.slow < SILENT && this.burst < SILENT && !clicking && !ringing) {
      this.active = false;
    }
  }
}

export class DrumSynth {
  /** `descriptor` is the device whose controls it keeps: the Drum's, or the Kit's (kit.mjs). */
  constructor(sampleRate, descriptor = DRUM) {
    this.sampleRate = sampleRate;
    this.descriptor = descriptor;
    // What the next hit is struck with (see startNote), kept rather than made per hit.
    this.hit = Object.fromEntries(DRUM_HIT_FIELDS.map((id) => [id, 0]));
    this.character = new Character(sampleRate);
    this.voices = Array.from({ length: 16 }, (_, i) => new DrumVoice(sampleRate, this.character, i));
    this.voiceCount = 8;
    this.clock = 0;
    this.seed = 1;
    this.events = [];
    this.bend = 0;
    this.bendArray = null;
    this.samples = [];        // option index -> a loaded click
    this.state = {
      values: Object.fromEntries(descriptor.params.map((p) => [p.id, p.default])),
      bendArray: null,
      bendAt: (i) => (this.bendArray ? this.bendArray[i] : this.bend),
    };
  }

  /** The controls in real units: a number, or a block of values for one a signal is moving. */
  setParams(values) {
    const s = this.state;
    for (const p of this.descriptor.params) {
      const v = values[p.id];
      if (v === undefined) continue;
      if (typeof v === 'number' ? Number.isFinite(v) : v.length > 0) s.values[p.id] = v;
    }
    const count = at(s.values.voices, 0);
    if (Number.isFinite(count)) this.voiceCount = Math.max(1, Math.round(count));
    while (this.voices.length < this.voiceCount) this.voices.push(new DrumVoice(this.sampleRate, this.character, this.voices.length));
  }

  /** character()'s voice half: the engine's seed for this device, and the three amounts. */
  setCharacter(seed, drift, spread, tracking) { this.character.set(seed, drift, spread, tracking); }

  /** The track's bend in semitones, which moves every body. */
  setBend(bend) {
    if (typeof bend === 'number') {
      this.bend = Number.isFinite(bend) ? bend : 0;
      this.bendArray = null;
    } else {
      this.bend = bend[0];
      this.bendArray = bend;
    }
    this.state.bendArray = this.bendArray;
  }

  /** Keeps a loaded click, summed to one channel at its own rate, in a Click Sample slot. */
  loadSample(paramId, index, payload) {
    if (paramId !== 'clicksample' || !payload?.channels?.length) return false;
    const chans = payload.channels;
    let data = chans[0];
    if (chans.length > 1) {
      data = new Float32Array(chans[0].length);
      for (const c of chans) for (let i = 0; i < data.length; i++) data[i] += c[i] / chans.length;
    }
    this.samples[Math.max(0, Math.round(index))] = { data, sampleRate: payload.sampleRate ?? this.sampleRate };
    return true;
  }

  /** The click file Click Sample is on at sample `j`, or null for none. */
  _sample(j) {
    const index = Math.round(at(this.state.values.clicksample, j));
    if (!(index >= 1)) return null;
    const one = this.samples[index];
    return one?.data?.length ? one : null;
  }

  queueNoteOn(note, velocity, offset = 0) {
    this.events.push({ at: Math.max(0, offset | 0), note, velocity });
  }

  /** A hit plays out: there is nothing for a note off to do. */
  queueNoteOff() {}

  /** Stop lets what is ringing ring out; only hits not yet started are dropped. */
  allNotesOff() {
    this.events.length = 0;
  }

  get activeVoices() {
    let n = 0;
    for (const v of this.voices) if (v.active) n++;
    return n;
  }

  /** A free voice, or the oldest. */
  allocate() {
    let oldest = null;
    for (let i = 0; i < this.voiceCount; i++) {
      const v = this.voices[i];
      if (!v.active) return v;
      if (!oldest || v.age < oldest.age) oldest = v;
    }
    return oldest ?? this.voices[0];
  }

  /** Starts a hit, struck with the controls at sample `j` of the block. */
  startNote(note, velocity, j) {
    const voice = this.allocate();
    voice.age = this.clock++;
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    const p = this.state.values;
    const hit = this.hit;
    for (const id of DRUM_HIT_FIELDS) hit[id] = at(p[id], j);
    voice.noteOn(note, velocity, this.seed, hit, this._sample(j));
  }

  /** Renders one block, split wherever a queued hit falls. */
  process(outL, outR, count) {
    const events = this.events;
    if (events.length > 1) events.sort((a, b) => a.at - b.at);
    let at0 = 0;
    let next = 0;
    while (at0 < count) {
      const first = next;
      while (next < events.length && events[next].at <= at0) next++;
      const until = next < events.length ? Math.min(count, events[next].at) : count;
      const n = until - at0;
      // Struck with the controls a sample in, where the piece has one (see the header).
      for (let e = first; e < next; e++) this.startNote(events[e].note, events[e].velocity, n > 1 ? at0 + 1 : at0);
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
