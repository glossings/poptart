// The two filters the wavetable synth offers, and the one-pole used as a tone control.
//
// The circuit-modeled modes - the ladder among them - are their own module (analog.mjs); this
// one fronts them through MultiFilter.
//
// A state-variable filter for the clean modes and a four-pole ladder for the drum. Both
// are written per-sample and allocation-free, and both take their cutoff as a frequency in Hz
// so an envelope or an LFO can move it at audio rate without a lookup table in between.
//
// Both are the topology-preserving form rather than the textbook one, and for the same reason:
// the naive forms' cutoff drifts from where it was asked for as it approaches a quarter of the
// sample rate, so a filter envelope sweeping to the top of its range either sounds wrong or
// stops being a filter. The ladder used to be the naive cascade, and above five kilohertz its
// corner sat well above the number on the knob with the slope collapsed under it.

import { ANALOG_MODELS, ANALOG_MORPHING, AnalogFilter } from './analog.mjs';
import { NOTCH_COUNT, NOTCH_DEPTH, NOTCH_TABLE_POINTS, notchDamping, notchMakeupFor, notchRatio } from './notch-shape.mjs';
import { NOTCH_LOSS_TABLE } from './notch-tables.mjs';

/**
 * Every response the filter offers, in panel order.
 *
 * SLOPES ARE SEPARATE ENTRIES rather than a second knob. A slope only means anything on the
 * pass modes - a notch has no slope, a comb has no slope - so a knob for it would be a control
 * that does nothing most of the time, and picking "lowpass 24" says in one gesture what a mode
 * plus a slope says in two. `lowpass`, `highpass` and `bandpass` keep their old names and their
 * old sound, which is twelve decibels an octave; the numbered ones are the other slopes.
 *
 * The three after the ladder are the responses that are not a slope at all. Each is an ordinary
 * textbook structure - a comb is a delay summed with itself, an allpass cascade is what every
 * phaser is built from, a formant bank is five bandpasses at the resonances of a vowel - and
 * they are here because a filter with only the four classical shapes is the one part of this
 * synth with nothing to discover in it.
 *
 * The ladder and everything after the formant bank are circuit models (see analog.mjs): each
 * one a classic analog filter's own equations, with the saturation and the resonance that
 * circuit has. They are listed by their model names, and in the model list's order.
 *
 * A song stores an enum by its LABEL (see valueToArg), so this list can be reordered without
 * changing what anything plays.
 */
export const FILTER_MODES = Object.freeze([
  'lowpass 6', 'lowpass', 'lowpass 24',
  'highpass 6', 'highpass', 'highpass 24',
  'bandpass', 'bandpass 24',
  'notch', 'peak',
  'ladder',
  'comb', 'allpass', 'formant', 'notches',
  ...ANALOG_MODELS.filter((name) => name !== 'ladder'),
]);

/** For each mode, the circuit model it runs, or -1 for the modes that are not one. */
const ANALOG_OF_MODE = Object.freeze(FILTER_MODES.map((name) => ANALOG_MODELS.indexOf(name)));

/**
 * The modes the Drive control reaches: every circuit model, and the formant bank, whose peaks
 * saturate as they ring.
 */
export const DRIVEN_MODES = Object.freeze(FILTER_MODES.filter((name) => ANALOG_MODELS.includes(name) || name === 'formant' || name === 'notches'));

/**
 * The modes the Morph control reaches: the circuit models that are multimodes, the formant bank,
 * where it is the vowel's place from back to front, and the notch bank, where it is the spacing.
 */
export const MORPHING_MODES = Object.freeze([...ANALOG_MORPHING, 'formant', 'notches']);

/** The modes the Open control reaches: the formant bank, where it is closed to open. */
export const OPENING_MODES = Object.freeze(['formant']);

/** What each mode is made of, which is what MultiFilter switches on. */
const MODE = Object.freeze(Object.fromEntries(FILTER_MODES.map((name, i) => [name, i])));

/** The modes built from two state-variable sections in series rather than one. */
const CASCADED = new Set([
  FILTER_MODES.indexOf('lowpass 24'),
  FILTER_MODES.indexOf('highpass 24'),
  FILTER_MODES.indexOf('bandpass 24'),
]);

/**
 * The vowel plane the formant mode moves over: six vowels at the corners and edges of the vowel
 * chart, back to front across (Morph) and closed to open down (Open). Each is five peaks - the
 * resonances of a voice - as frequency, bandwidth and level.
 *
 * Frequencies and bandwidths of the first three are the vowel targets of Klatt, "Software for a
 * cascade/parallel formant synthesizer", JASA 67(3), 1980, Table II (the steady part of each:
 * the target of [iy] and [uw], the onset of [ow] and the rest). The fourth and fifth are the same
 * paper's typical values (Table I: 3300 Hz at 250, 3750 Hz at 200), which barely move from vowel
 * to vowel. The levels are what that paper's cascade branch - the five resonators in series, each
 * unity at DC - gives each peak with those numbers, in decibels against the first: a vocal tract's
 * own balance, so the higher peaks of a back vowel are as faint as a voice makes them and the
 * second peak of `ah`, sitting close to the first, is the loudest.
 */
const FORMANT_VOWELS = Object.freeze({
  oo: { hz: [320, 900, 2200, 3300, 3750], bw: [65, 110, 140, 250, 200], db: [0, -11.1, -29.9, -44.4, -52.0] },
  ee: { hz: [290, 2070, 2960, 3300, 3750], bw: [60, 200, 400, 250, 200], db: [0, -14.6, -15.3, -13.8, -25.6] },
  oh: { hz: [540, 1100, 2300, 3300, 3750], bw: [80, 70, 70, 250, 200], db: [0, -1.9, -15.0, -34.5, -42.4] },
  eh: { hz: [530, 1680, 2500, 3300, 3750], bw: [60, 90, 200, 250, 200], db: [0, -4.6, -14.5, -23.6, -32.5] },
  ah: { hz: [700, 1220, 2600, 3300, 3750], bw: [130, 70, 160, 250, 200], db: [0, 3.5, -14.4, -22.6, -31.6] },
  ae: { hz: [620, 1660, 2430, 3300, 3750], bw: [70, 150, 320, 250, 200], db: [0, -6.6, -16.6, -23.0, -31.6] },
});

/** How many peaks a vowel has. */
const FORMANT_PEAKS = 5;

/**
 * The plane as rows from closed to open, each row back then front, with the levels as gains: a
 * point on it is the bilinear blend of the four vowels round it.
 */
export const VOWEL_GRID = Object.freeze([
  ['oo', 'ee'],
  ['oh', 'eh'],
  ['ah', 'ae'],
].map((row) => row.map((name) => Object.freeze({
  name,
  hz: FORMANT_VOWELS[name].hz,
  bw: FORMANT_VOWELS[name].bw,
  gain: FORMANT_VOWELS[name].db.map((db) => Math.pow(10, db / 20)),
}))));

/**
 * Where Cutoff leaves the peaks where the table puts them, which is an adult voice: the knob's
 * default. Every decade of Cutoff away from it moves every peak a third of a decade, so the
 * knob's 20 Hz to 20 kHz is the voice's peaks from about a fifth of where they are to about twice.
 */
export const FORMANT_NEUTRAL_HZ = 2000;
const FORMANT_TOP_HZ = 20000;

/**
 * The level the bank is trimmed to: what a saw through any vowel comes out at, before Drive.
 * Chosen so the `vowel` preset comes out about as loud as the three-peak bank it replaced.
 */
const FORMANT_LEVEL = 0.11;

/**
 * Where each peak's state saturates, in units of that peak's own level in the trimmed bank: a
 * full-scale sound at Drive one stays well under it (a saw at half scale comes out within about a
 * tenth of the linear bank), and Drive at eight pushes every peak into it, which is the growl
 * and what keeps a driven, ringing vowel bounded.
 */
const FORMANT_HEADROOM = 6;

/** The narrowest a peak gets, as damping (one over its Q): a breath short of ringing forever. */
const FORMANT_MIN_DAMPING = 0.002;

// THE NOTCH BANK's shape - its count, Morph's spacing, Resonance's width and depth, the loudness
// makeup - is in notch-shape.mjs, and its two tables in the generated notch-tables.mjs.

/**
 * Where a notch stops, as a share of the sample rate: above the first number it is faded out, gone
 * by the second, and never tuned past it - so a notch swept to the top leaves rather than folding
 * back down or bunching up against Nyquist.
 */
const NOTCH_FADE_FROM = 0.4;
const NOTCH_TOP = 0.45;

/**
 * Where each notch's band state saturates, as the input level at its frequency that reaches it: a
 * full-scale sound at Drive one is clean, Drive at eight pushes a loud harmonic well into it.
 */
const NOTCH_HEADROOM = 8;

/**
 * RESONANCE GRAB. Each notch narrows as its own band gets loud: with the band's level `e` (as a
 * share of the headroom, so 0..1 by construction) over this threshold, the section's sharpness
 * q = 1 - k/2 rises by G·q(1 - q)·(e - t)/e, where G is how far Drive is past one, over its range.
 * That is k' = k(1 - G·q·(e - t)/e): never below k·k/2, never above k, zero change at Drive one
 * and none on the widest notch (q = 0). A notch that tightens as a harmonic sits in it rings
 * longer and fills its state, which then saturates - the growl, bounded by the saturation.
 */
const NOTCH_GRAB_THRESHOLD = 0.05;
const NOTCH_GRAB_DRIVE_RANGE = 7;

/**
 * The saturation on each notch's band state: exactly linear up to half its limit, then bending
 * smoothly over to the limit. Linear rather than merely close to it below the knee because the
 * state sits in a high-Q loop: a curve as gentle as softClip's, a part in ten thousand at the
 * levels a clean sound reaches, was enough to fill a sixty-decibel notch to thirty.
 */
const NOTCH_KNEE = 0.5;
export function notchSaturate(x) {
  const a = x < 0 ? -x : x;
  if (a <= NOTCH_KNEE) return x;
  const t = (a - NOTCH_KNEE) / (1 - NOTCH_KNEE);
  const y = NOTCH_KNEE + ((1 - NOTCH_KNEE) * t) / (1 + t);
  return x < 0 ? -y : y;
}

/**
 * The power the whole bank takes out of a sound with the same level in every octave, over the
 * logarithm of frequency, read bilinearly from NOTCH_LOSS_TABLE (rows Resonance, columns Morph),
 * which build/notch-tables.mjs works out. Independent of Cutoff: moving the bank in a log shift
 * moves its losses with it.
 */
export function notchLossAt(r, m) {
  const n = NOTCH_TABLE_POINTS;
  const y = Math.min(1, Math.max(0, r)) * (n - 1);
  const x = Math.min(1, Math.max(0, m)) * (n - 1);
  const row = Math.min(n - 2, Math.floor(y));
  const col = Math.min(n - 2, Math.floor(x));
  const fy = y - row;
  const fx = x - col;
  const t = NOTCH_LOSS_TABLE;
  const top = t[row * n + col] + (t[row * n + col + 1] - t[row * n + col]) * fx;
  const bottom = t[(row + 1) * n + col] + (t[(row + 1) * n + col + 1] - t[(row + 1) * n + col]) * fx;
  return top + (bottom - top) * fy;
}


const MIN_CUTOFF_HZ = 20;

/**
 * The four shapes the state-variable core itself offers, which is NOT the device's mode list:
 * `Svf#next` switches on these and MultiFilter maps the device's modes onto them. Two lists
 * because the core has four responses and the device offers fourteen, and conflating them made
 * a reordering of the panel's list silently change which filter ran.
 */
export const SVF_MODES = Object.freeze(['lowpass', 'highpass', 'bandpass', 'notch']);

/**
 * A topology-preserving state-variable filter: lowpass, highpass, bandpass and notch off the
 * same two integrators, so switching mode costs nothing and never re-tunes the filter.
 */
export class Svf {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.ic1 = 0;
    this.ic2 = 0;
    this.g = 0;
    this.k = 2;
    this.a1 = 0;
    this.a2 = 0;
    this.a3 = 0;
    this.setCutoff(1000, 0);
  }

  reset() {
    this.ic1 = 0;
    this.ic2 = 0;
  }

  /**
   * `resonance` is 0..1, mapped so that 1 is just short of self-oscillation. The cutoff is
   * clamped below Nyquist because the prewarp's tangent goes to infinity there, and a filter
   * asked for an impossible cutoff should sit at the top of its range rather than produce NaN.
   */
  setCutoff(hz, resonance) {
    this.setDamping(hz, 2 - 1.98 * Math.min(1, Math.max(0, resonance)));
  }

  /**
   * Tunes to a frequency and a damping `k` (one over the Q) directly, for a caller that knows the
   * bandwidth it wants rather than a place on the resonance knob. The same clamp as setCutoff.
   */
  setDamping(hz, k) {
    const nyquist = this.sampleRate * 0.5;
    const f = Math.min(nyquist * 0.99, Math.max(MIN_CUTOFF_HZ, hz));
    const g = Math.tan((Math.PI * f) / this.sampleRate);
    this.g = g;
    this.k = k;
    this.a1 = 1 / (1 + g * (g + k));
    this.a2 = g * this.a1;
    this.a3 = g * this.a2;
  }

  /**
   * Takes another filter's tuning. A stereo voice retunes its left filter per sample and has the
   * right one follow, so the pair costs one tangent per sample rather than two.
   */
  follow(other) {
    this.g = other.g;
    this.k = other.k;
    this.a1 = other.a1;
    this.a2 = other.a2;
    this.a3 = other.a3;
  }

  /** One sample, in the given mode (an index into FILTER_MODES). */
  next(input, mode) {
    const v3 = input - this.ic2;
    const v1 = this.a1 * this.ic1 + this.a2 * v3;
    const v2 = this.ic2 + this.a2 * this.ic1 + this.a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    switch (mode) {
      case 1: return input - this.k * v1 - v2;          // highpass
      case 2: return v1;                                 // bandpass
      case 3: return input - this.k * v1;                // notch
      default: return v2;                                // lowpass
    }
  }
}

/** A cheap, well-behaved saturator for the ladder's feedback path. */
export const softClip = (x) => {
  if (x < -3) return -1;
  if (x > 3) return 1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
};

/**
 * A four-pole ladder lowpass with a saturated feedback path, one saturator for the whole loop.
 * The Drum's filter; the Filter device's `ladder` mode is the circuit model in analog.mjs, which
 * saturates every stage and sings at the top of its resonance.
 *
 * Four one-pole stages in the topology-preserving form, with the feedback solved at the loop's
 * input rather than taken one sample late: what the stages would put out with no new input is
 * known from their states, so the input the loop actually sees is found in closed form and the
 * saturation is applied to that. The result is a ladder whose resonance peak lands on the
 * number the cutoff says, at any cutoff the synth can ask for.
 *
 * It is a ladder, so at the corner it sits twelve decibels down where the clean lowpass sits
 * six: four poles at one frequency, as the circuit has. That is not a calibration error and the
 * descriptor says so.
 */
export class Ladder {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.s = new Float64Array(4);
    this.G = 0;
    this.G4 = 0;
    this.k = 0;
    this.drive = 1;
    this.setCutoff(1000, 0);
  }

  reset() {
    this.s.fill(0);
  }

  setCutoff(hz, resonance) {
    const nyquist = this.sampleRate * 0.5;
    const f = Math.min(nyquist * 0.49, Math.max(MIN_CUTOFF_HZ, hz));
    const g = Math.tan((Math.PI * f) / this.sampleRate);
    const G = g / (1 + g);
    this.G = G;
    this.G4 = G * G * G * G;
    // Four is where the linear loop self-oscillates; the top of the knob stops just short of it,
    // and the saturation keeps what happens near there bounded.
    this.k = 4 * Math.min(1, Math.max(0, resonance)) * 0.98;
  }

  /** Takes another ladder's tuning and drive, for the same reason Svf#follow exists. */
  follow(other) {
    this.G = other.G;
    this.G4 = other.G4;
    this.k = other.k;
    this.drive = other.drive;
  }

  next(input) {
    const G = this.G;
    const s = this.s;
    // What the four stages would output right now with nothing new at the input.
    const settled = (1 - G) * (G * G * G * s[0] + G * G * s[1] + G * s[2] + s[3]);
    const u = softClip((input * this.drive - this.k * settled) / (1 + this.k * this.G4));
    let x = u;
    for (let i = 0; i < 4; i++) {
      const v = (x - s[i]) * G;
      const y = v + s[i];
      s[i] = y + v;
      x = y;
    }
    return x;
  }
}

/**
 * A one-pole lowpass, used where a filter is a tone control rather than an instrument: the
 * distortion unit's tone knob, the smoothing on a control that would otherwise step.
 */
export class OnePole {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.a = 1;
    this.target = 1;
    this.steps = 0;
    this.z = 0;
    this.setCutoff(20000);
  }

  reset() {
    this.z = 0;
  }

  /** The coefficient for a corner, without touching the filter. */
  _coefficient(hz) {
    const nyquist = this.sampleRate * 0.5;
    const f = Math.min(nyquist * 0.99, Math.max(1, hz));
    return 1 - Math.exp((-2 * Math.PI * f) / this.sampleRate);
  }

  /** Jumps to a corner. For a filter being built, or one whose corner never moves. */
  setCutoff(hz) {
    this.a = this._coefficient(hz);
    this.target = this.a;
    this.steps = 0;
  }

  /**
   * Aims at a corner, reached over `steps` samples. A tone control is usually set and left, but
   * a tone control INSIDE A FEEDBACK PATH - a delay's, a distortion's - is heard on every
   * repeat, and a corner that jumps once a block is a buzz riding the sweep.
   */
  glideTo(hz, steps) {
    this.target = this._coefficient(hz);
    this.steps = Math.max(0, steps | 0);
    if (this.steps === 0) this.a = this.target;
  }

  next(input) {
    if (this.steps > 0) {
      this.a += (this.target - this.a) / this.steps;
      this.steps -= 1;
    }
    this.z += this.a * (input - this.z);
    return this.z;
  }
}

/**
 * A DC blocker. A waveshaper fed an asymmetric drive puts an offset on its output, and an
 * offset costs headroom on every later stage without being audible itself - so distortion modes
 * that bias the signal on purpose run their output through one of these.
 */
export class DcBlocker {
  constructor(sampleRate, cutoffHz = 20) {
    // The pole has to be placed in radians per sample, not cycles: leaving out the 2*pi puts
    // the corner at about 3 Hz instead of 20, and an offset then takes a quarter of a second to
    // settle rather than a few milliseconds.
    this.r = Math.max(0, 1 - (2 * Math.PI * cutoffHz) / sampleRate);
    this.x1 = 0;
    this.y1 = 0;
  }

  reset() {
    this.x1 = 0;
    this.y1 = 0;
  }

  next(input) {
    const y = input - this.x1 + this.r * this.y1;
    this.x1 = input;
    this.y1 = y;
    return y;
  }
}

/** One first-order allpass: unity gain, a phase turn that sweeps with the coefficient. */
class Allpass1 {
  constructor() { this.a = 0; this.x1 = 0; this.y1 = 0; }
  reset() { this.x1 = 0; this.y1 = 0; }
  next(x) {
    const y = this.a * (x + this.y1) - this.x1;
    this.x1 = x;
    this.y1 = y;
    return y;
  }
}

/** How long the comb mode's delay line is, in seconds: the lowest note it can be tuned to. */
const COMB_MAX_SEC = 0.05;

/** How many allpass sections the allpass mode runs. Four is two notches, which is the sound. */
const ALLPASS_STAGES = 4;

/**
 * Below zero the resonance is ANTI-resonance: the response at the cutoff dips into a notch,
 * deeper toward -1. On the classical shapes, the peak and the circuit models the filter runs as
 * it does at zero and a notch at the cutoff follows it - a bandpass taken back out of the signal,
 * by as much as the resonance is below zero, of this width (on the core's resonance scale: a Q of
 * about one). On the comb and the allpass, the copy they sum with the signal turns over instead,
 * so the cutoff (and each of the comb's teeth) goes from a peak through flat to a notch. The notch
 * and the formant bank have no anti-resonance: below zero they are as they are at zero.
 */
const DIP_RESONANCE = 0.5;

/**
 * Every filter response behind one interface, so a device switching mode does not switch code.
 *
 * The four classical shapes and their slopes come off a state-variable core; the circuit models
 * share one AnalogFilter, which switches circuit with the mode; the rest are each a small
 * structure of their own, held here and idle until the
 * mode picks them. That is the tradeoff this class makes deliberately: a few hundred bytes of
 * state per channel that is mostly asleep, against one filter that can be any of these without
 * the device knowing which. Everything is tuned per sample, exactly as the core is, so a
 * swept cutoff on the comb or the formant bank is as smooth as a swept lowpass.
 */
export class MultiFilter {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    // Two state-variable sections: the first is 12 dB, the pair in series is 24.
    this.svf = [new Svf(sampleRate), new Svf(sampleRate)];
    this.analog = new AnalogFilter(sampleRate);
    this.one = 0;                       // the one-pole's state, for the 6 dB slopes
    this.oneA = 0;
    this.apFb = 0;                      // what the allpass chain last put out, for its feedback
    this.comb = new Float32Array(Math.ceil(COMB_MAX_SEC * sampleRate) + 4);
    this.combAt = 0;
    this.combLen = 100;
    this.combFb = 0;
    this.allpass = Array.from({ length: ALLPASS_STAGES }, () => new Allpass1());
    this.apGain = 0;
    // Five bandpasses for the formant mode: what each is mixed in at (sign, level and trim), how
    // far its state can swing before it saturates, the level into them, and where on the vowel
    // plane they are.
    this.formant = Array.from({ length: FORMANT_PEAKS }, () => new Svf(sampleRate));
    this.formantGain = new Float64Array(FORMANT_PEAKS);
    this.formantLimit = new Float64Array(FORMANT_PEAKS).fill(1);
    this.formantDrive = 1;
    this.front = 0;
    this.openness = 0.5;
    // The notch bank: six notch sections, each one's depth (0..1, a full notch at one, faded at
    // the top), the saturation limit of its band state, the makeup gain, the drive into them and
    // how hard they grab.
    this.notches = Array.from({ length: NOTCH_COUNT }, () => new Svf(sampleRate));
    this.notchDepth = new Float64Array(NOTCH_COUNT);
    this.notchLimit = 1;
    this.notchMakeup = 1;
    this.notchGain = 1;
    this.notchGrab = 0;
    // Anti-resonance (see DIP_RESONANCE): the notch's bandpass and how deep it goes, and the sign
    // the comb's and the allpass's copies are summed with.
    this.dip = new Svf(sampleRate);
    this.dipDepth = 0;
    this.combMix = 1;
    this.apMix = 1;
  }

  reset() {
    for (const f of this.svf) f.reset();
    this.analog.reset();
    this.one = 0;
    this.apFb = 0;
    this.comb.fill(0);
    this.combAt = 0;
    for (const a of this.allpass) a.reset();
    for (const f of this.formant) f.reset();
    for (const f of this.notches) f.reset();
    this.dip.reset();
  }

  set drive(value) {
    this.analog.setDrive(value);
    this.formantDrive = Math.max(0, value);
  }

  /**
   * The circuit models' multimode response, 0..1 (see AnalogFilter#setMorph), and the formant
   * bank's vowel from back (0) to front (1). Read at tuning time, like the cutoff.
   */
  set morph(value) {
    this.analog.setMorph(value);
    this.front = Math.min(1, Math.max(0, value));
  }

  /** The formant bank's vowel from closed (0) to open (1). Read at tuning time. */
  set open(value) { this.openness = Math.min(1, Math.max(0, value)); }

  /** Tunes whichever structure the mode uses. Cheap for the ones it does not. */
  setCutoff(hz, resonance, mode) {
    // Below zero, the filter as it is at zero with an anti-resonance (see DIP_RESONANCE).
    const anti = resonance < 0 ? Math.min(1, -resonance) : 0;
    if (anti > 0) resonance = 0;
    const nyquist = this.sampleRate * 0.5;
    const f = Math.min(nyquist * 0.49, Math.max(MIN_CUTOFF_HZ, hz));
    const turns = mode === MODE.comb || mode === MODE.allpass;
    const dips = !turns && mode !== MODE.notch && mode !== MODE.formant && mode !== MODE.notches;
    this._setDip(dips ? anti : 0, f);
    this.combMix = 1 - 2 * (turns ? anti : 0);
    this.apMix = this.combMix;
    // The circuit models run oversampled, so they take their own ceiling rather than this one.
    const model = ANALOG_OF_MODE[mode] ?? -1;
    if (model >= 0) {
      this.analog.setModel(model);
      this.analog.setCutoff(hz);
      this.analog.setResonance(resonance);
      return;
    }
    switch (mode) {
      case MODE['lowpass 6']:
      case MODE['highpass 6']:
        this.oneA = 1 - Math.exp((-2 * Math.PI * f) / this.sampleRate);
        return;
      case MODE.comb: {
        // The cutoff IS the comb's pitch: the delay is one period of it, so the teeth land on
        // that note and its harmonics. Resonance is the feedback, which is what makes it ring.
        this.combLen = Math.min(this.comb.length - 2, Math.max(2, this.sampleRate / f));
        this.combFb = Math.min(0.98, Math.max(0, resonance)) * 0.98;
        return;
      }
      case MODE.allpass: {
        // The coefficient every section turns on. One expression rather than a tangent per
        // stage: they are all tuned to the same corner, which is what makes the notches move
        // together.
        const t = Math.tan((Math.PI * f) / this.sampleRate);
        const a = (t - 1) / (t + 1);
        for (const stage of this.allpass) stage.a = a;
        // Feedback round the chain deepens the notches. Kept well under one: an allpass cascade
        // has unity gain, so anything near it rings without ever running out of energy.
        this.apGain = Math.min(1, Math.max(0, resonance)) * 0.7;
        return;
      }
      case MODE.formant:
        this._setFormant(hz, resonance);
        return;
      case MODE.notches:
        this._setNotches(hz, resonance);
        return;
      default: {
        this.svf[0].setCutoff(f, resonance);
        // THE SECOND SECTION OF A CASCADE TAKES NO RESONANCE.
        //
        // Two resonant sections in series multiply their peaks: at the top of the knob each one
        // lifts the corner by a factor of fifty, and the pair by two and a half thousand, which
        // is not a filter with a lot of resonance - it is a filter that destroys the track. One
        // resonant section and one flat one is the usual four-pole arrangement, and it keeps the
        // slope while the peak stays a peak.
        if (CASCADED.has(mode)) this.svf[1].setCutoff(f, 0);
        return;
      }
    }
  }

  /**
   * The formant bank at a point on the vowel plane, a mouth size and a resonance.
   *
   * Morph and Open pick the point; the four vowels round it are blended bilinearly - frequencies,
   * bandwidths and levels alike - so any point is a vowel and moving either is a glide. Cutoff
   * then scales every peak by the same ratio, a bigger or smaller mouth on the same vowel.
   *
   * Resonance scales every bandwidth together: eight times the table's at zero, a voice's own
   * just past the middle, and at the top a thirty-second of it, peaks a few hertz wide that ring
   * and whistle. Narrower peaks pass less of a broad sound, so the bank is lifted by the square
   * root of the narrowing, which holds a saw's level while it rings; and it is trimmed by the
   * level a saw would come out at on this vowel, so the plane plays at one loudness. The peaks are
   * summed with alternating signs, as a parallel bank of a formant synthesizer is, so the valley
   * between two neighbors is a valley rather than the notch two in-phase bandpasses cut there.
   */
  _setFormant(hz, resonance) {
    const scale = Math.cbrt(Math.min(FORMANT_TOP_HZ, Math.max(MIN_CUTOFF_HZ, hz)) / FORMANT_NEUTRAL_HZ);
    const r = Math.min(1, Math.max(0, resonance));
    const r3 = r * r * r;
    const narrow = Math.pow(2, 3 - 5 * r - 3 * r3 * r3);
    const lift = 1 / Math.sqrt(narrow);
    const x = this.front;
    const down = this.openness * (VOWEL_GRID.length - 1);
    const row = Math.min(VOWEL_GRID.length - 2, Math.floor(down));
    const y = down - row;
    const a = VOWEL_GRID[row][0];
    const b = VOWEL_GRID[row][1];
    const c = VOWEL_GRID[row + 1][0];
    const d = VOWEL_GRID[row + 1][1];
    const wa = (1 - x) * (1 - y);
    const wb = x * (1 - y);
    const wc = (1 - x) * y;
    const wd = x * y;
    let power = 0;
    for (let i = 0; i < FORMANT_PEAKS; i++) {
      const center = wa * a.hz[i] + wb * b.hz[i] + wc * c.hz[i] + wd * d.hz[i];
      const width = wa * a.bw[i] + wb * b.bw[i] + wc * c.bw[i] + wd * d.bw[i];
      const level = wa * a.gain[i] + wb * b.gain[i] + wc * c.gain[i] + wd * d.gain[i];
      // A saw's power through a peak of unit height: its bandwidth over its frequency squared.
      power += (level * level * width) / (center * center);
      const k = Math.min(2, Math.max(FORMANT_MIN_DAMPING, (width * narrow) / center));
      this.formant[i].setDamping(center * scale, k);
      this.formantGain[i] = (i & 1 ? -level : level) * lift;
    }
    const trim = FORMANT_LEVEL / Math.sqrt(power);
    for (let i = 0; i < FORMANT_PEAKS; i++) {
      this.formantGain[i] *= trim;
      // The state saturates where this peak's output reaches its share of the headroom.
      this.formantLimit[i] = FORMANT_HEADROOM / (this.formant[i].k * lift * trim);
    }
  }

  /**
   * The notch bank at a cutoff and a resonance, spaced by Morph (see NOTCH_COUNT).
   *
   * Every notch is NOTCH_DEPTH_DB deep and shares one damping from Resonance. The bank is lifted
   * back by what it takes out of a sound level in every octave, held over NOTCH_BAND: the power it
   * removes there is notchLossAt (exact for the analog prototype, overlaps and all), scaled down by
   * however much of the bank's depth is faded at the top, and the lift is one over the square root
   * of what is left. So a narrow bank and a wide one play at about one level, and so does the
   * cluster closing up or spreading out, up to NOTCH_MAX_MAKEUP: a wide bank an octave apart takes
   * out more than that can give back, and is quieter.
   */
  _setNotches(hz, resonance) {
    const r = Math.min(1, Math.max(0, resonance));
    const k = notchDamping(r);
    const depth = NOTCH_DEPTH;
    const ratio = notchRatio(this.front);
    const sr = this.sampleRate;
    const top = sr * NOTCH_TOP;
    const fadeFrom = sr * NOTCH_FADE_FROM;
    let f = Math.max(MIN_CUTOFF_HZ, hz);
    let kept = 0;
    for (let i = 0; i < NOTCH_COUNT; i++) {
      const fade = f <= fadeFrom ? 1 : f >= top ? 0 : (top - f) / (top - fadeFrom);
      const d = depth * fade;
      this.notchDepth[i] = d;
      kept += d * (2 - d);
      this.notches[i].setDamping(Math.min(top, f), k);
      f *= ratio;
    }
    const loss = (notchLossAt(r, this.front) * kept) / (NOTCH_COUNT * depth * (2 - depth));
    this.notchMakeup = notchMakeupFor(loss);
    // Drive is the level INTO the bank and is taken back off at its output: what it changes is how
    // hard the bands saturate and grab, not how loud the passband is. A bank of notches passes most
    // of a sound untouched, so a drive left on its output would be a volume knob eight times over.
    this.notchGain = this.notchMakeup / Math.max(1, this.formantDrive);
    this.notchLimit = NOTCH_HEADROOM / k;
    this.notchGrab = Math.min(1, Math.max(0, (this.formantDrive - 1) / NOTCH_GRAB_DRIVE_RANGE));
  }

  /** The anti-resonance's notch: `depth` 0..1 at `hz`. Starts from rest whenever it comes in. */
  _setDip(depth, hz) {
    if (depth > 0) {
      if (this.dipDepth === 0) this.dip.reset();
      this.dip.setCutoff(hz, DIP_RESONANCE);
    }
    this.dipDepth = depth;
  }

  /** Takes another's tuning, for the other channel of a stereo pair. */
  follow(other) {
    if (other.dipDepth > 0 && this.dipDepth === 0) this.dip.reset();
    this.dip.follow(other.dip);
    this.dipDepth = other.dipDepth;
    this.combMix = other.combMix;
    this.apMix = other.apMix;
    this.svf[0].follow(other.svf[0]);
    this.svf[1].follow(other.svf[1]);
    this.analog.follow(other.analog);
    this.oneA = other.oneA;
    this.combLen = other.combLen;
    this.combFb = other.combFb;
    for (let i = 0; i < ALLPASS_STAGES; i++) this.allpass[i].a = other.allpass[i].a;
    this.apGain = other.apGain;
    for (let i = 0; i < FORMANT_PEAKS; i++) {
      this.formant[i].follow(other.formant[i]);
      this.formantGain[i] = other.formantGain[i];
      this.formantLimit[i] = other.formantLimit[i];
    }
    this.formantDrive = other.formantDrive;
    this.front = other.front;
    this.openness = other.openness;
    for (let i = 0; i < NOTCH_COUNT; i++) {
      this.notches[i].follow(other.notches[i]);
      this.notchDepth[i] = other.notchDepth[i];
    }
    this.notchLimit = other.notchLimit;
    this.notchMakeup = other.notchMakeup;
    this.notchGain = other.notchGain;
    this.notchGrab = other.notchGrab;
  }

  /** Reads the comb line `len` samples back, interpolated, so a swept pitch glides. */
  _combRead(len) {
    const n = this.comb.length;
    const at = this.combAt - len;
    const wrapped = at - Math.floor(at / n) * n;
    const i = Math.floor(wrapped);
    const frac = wrapped - i;
    const a = this.comb[i];
    const b = this.comb[(i + 1) % n];
    return a + (b - a) * frac;
  }

  next(x, mode) {
    const y = this._next(x, mode);
    if (this.dipDepth === 0) return y;
    // The anti-resonance's notch: the normalized band at the cutoff taken back out.
    return y - this.dip.next(y, 2) * this.dip.k * this.dipDepth;
  }

  _next(x, mode) {
    if ((ANALOG_OF_MODE[mode] ?? -1) >= 0) return this.analog.process(x);
    switch (mode) {
      case MODE['lowpass 6']:
        this.one += this.oneA * (x - this.one);
        return this.one;
      case MODE['highpass 6']:
        this.one += this.oneA * (x - this.one);
        return x - this.one;
      case MODE['lowpass 24']:
        return this.svf[1].next(this.svf[0].next(x, 0), 0);
      case MODE['highpass 24']:
        return this.svf[1].next(this.svf[0].next(x, 1), 1);
      case MODE['bandpass 24']:
        // Normalized at each stage - see the note on the bandpass below.
        return this.svf[1].next(this.svf[0].next(x, 2) * this.svf[0].k, 2) * this.svf[1].k;
      case MODE.peak: {
        // The bandpass added back to the signal: a resonant lift at the cutoff that leaves
        // everything either side of it alone. The resonance is the SIZE of the lift here rather
        // than its sharpness, which is what a peak control means everywhere else.
        const band = this.svf[0].next(x, 2) * this.svf[0].k;
        return x + band * (2 - this.svf[0].k) * 4;
      }
      case MODE.comb: {
        const read = this._combRead(this.combLen);
        const write = x + read * this.combFb;
        this.comb[this.combAt] = Number.isFinite(write) ? write : 0;
        this.combAt = (this.combAt + 1) % this.comb.length;
        // Summed rather than replaced: a comb is the sound of a signal against a copy of itself.
        return (x + read * this.combMix) * 0.5;
      }
      case MODE.allpass: {
        let y = x + this.apFb * (this.apGain ?? 0);
        for (const stage of this.allpass) y = stage.next(y);
        this.apFb = Number.isFinite(y) ? y : 0;
        // The phase-turned copy against the original, which is where the notches come from.
        return (x + y * this.apMix) * 0.5;
      }
      case MODE.formant: {
        // Drive is the level into the peaks, and each peak's first integrator - the one that
        // holds its ringing - saturates at its limit, so a driven or ringing vowel growls and
        // compresses rather than climbing without end.
        const u = x * this.formantDrive;
        let y = 0;
        for (let i = 0; i < FORMANT_PEAKS; i++) {
          const f = this.formant[i];
          const v3 = u - f.ic2;
          const v1 = f.a1 * f.ic1 + f.a2 * v3;
          const v2 = f.ic2 + f.a2 * f.ic1 + f.a3 * v3;
          const limit = this.formantLimit[i];
          f.ic1 = limit * softClip((2 * v1 - f.ic1) / limit);
          f.ic2 = 2 * v2 - f.ic2;
          y += v1 * f.k * this.formantGain[i];
        }
        return y;
      }
      case MODE.notches: {
        // Each section takes out its band - u - d·k·bp, a notch d of the way to a full one - from
        // what the one below left. The band state saturates at the limit, and with Drive past one
        // a loud band narrows its own notch (NOTCH_GRAB_THRESHOLD), retuned here per sample from
        // the state as the last sample left it.
        let u = x * this.formantDrive;
        const limit = this.notchLimit;
        const grab = this.notchGrab;
        for (let i = 0; i < NOTCH_COUNT; i++) {
          const f = this.notches[i];
          let k = f.k;
          let a1 = f.a1;
          let a2 = f.a2;
          let a3 = f.a3;
          if (grab > 0) {
            const e = Math.abs(f.ic1) / limit;
            if (e > NOTCH_GRAB_THRESHOLD) {
              k *= 1 - grab * (1 - 0.5 * k) * ((e - NOTCH_GRAB_THRESHOLD) / e);
              const g = f.g;
              a1 = 1 / (1 + g * (g + k));
              a2 = g * a1;
              a3 = g * a2;
            }
          }
          const v3 = u - f.ic2;
          const v1 = a1 * f.ic1 + a2 * v3;
          const v2 = f.ic2 + a2 * f.ic1 + a3 * v3;
          f.ic1 = limit * notchSaturate((2 * v1 - f.ic1) / limit);
          f.ic2 = 2 * v2 - f.ic2;
          u -= this.notchDepth[i] * k * v1;
        }
        return u * this.notchGain;
      }
      case MODE.highpass:
        return this.svf[0].next(x, 1);
      case MODE.bandpass:
        // NORMALIZED: the state-variable core's bandpass output is the textbook one, whose gain
        // at the center is one over the damping - so turning the resonance up made the band
        // thirty decibels louder as well as narrower, which is a volume control nobody asked
        // for and a clipped track at the top of the knob. Multiplying by the damping puts the
        // center at unity at every setting, and the resonance does the one thing it says.
        return this.svf[0].next(x, 2) * this.svf[0].k;
      case MODE.notch:
        return this.svf[0].next(x, 3);
      default:
        return this.svf[0].next(x, 0);
    }
  }
}
