// The voice half of character(): what makes every synth's voices behave like analog voices.
//
// One switch for the whole of poptart, three amounts here, and nothing on the synths' panels:
//
//   DRIFT     each oscillator wanders out of tune on its own, slowly: about one cent rms at one,
//             most of it below half a hertz, with a spectrum close to 1/f - three one-pole
//             lowpassed noises a quarter of the way apart from 0.03 Hz to 0.48 Hz, equal in power,
//             summed, and the sum lowpassed again at 2 Hz so nothing in it is fast enough to hear
//             as a wobble. Every oscillator of every voice has its own, which is what reads as alive;
//             the same wander on every voice would fuse into one and read as an effect.
//   SPREAD    each voice slot is a set of components with their own tolerances, fixed for the
//             slot: its oscillators sit up to 1.5 cents either way of the note, its filters up to
//             25 cents either way of their cutoff, its envelopes up to 3% longer or shorter. Each
//             is drawn evenly across its range at one and scaled by the amount.
//   TRACKING  the keyboard scaling of an oscillator that is not quite exponential, the same on
//             every voice: in tune at middle C, flat above it and sharp below, on one smooth curve
//             - three cents flat three octaves up, two sharp three octaves down, at one.
//
// And one thing with no amount of its own, FREE-RUNNING PHASE: while drift or spread is on, an
// oscillator does not restart its cycle when a key goes down, because an analog oscillator was
// never stopped. Where it is when the note starts has nothing to do with the note, so it is drawn
// rather than run: a phase per oscillator per note from the voice's own stream. Under 150 Hz a
// note still starts where the synth starts it, because a kick or a sub has to hit the same way
// every time.
//
// The amounts are numbers, zero off and one the analog preset, up to four. With all three at zero
// a synth does exactly what it did before any of this existed, to the bit: every synth reads
// `character.on` before touching anything here, and nothing below runs.
//
// DETERMINISTIC, AND THE SAME ON BOTH ENGINES. Nothing here reads a clock or Math.random. Every
// number is a 32-bit integer hash of (the device's seed, the voice slot, a lane, a step) - the
// lane says which oscillator and what for, the step counts the voice's control steps, or its notes
// for a phase - written with Math.imul so own/dsp/character.h computes the same integers on
// unsigned ints. The device's seed is the engine's: a hash of the track and the slot (characterSeed),
// so two tracks playing the same synth do not drift together and a song drifts the same way every
// time it plays.
//
// CHEAP. Everything moves at control rate: a new value every CHARACTER_PERIOD samples, counted by
// the voice itself rather than by the host's block (64 on the desktop's server, 128 in a browser,
// cut at every note either way), and ramped in a straight line between, so the two engines walk
// the same path. A step is three hashes and three one-poles per oscillator; a sample is one add.
//
// APPLYING IT TO A SYNTH is a few lines, the same in every synth (analog.mjs is the reference, and
// analog.cc beside it):
//
//   1. The synth owns one Character and answers the engine:
//        this.character = new Character(sampleRate);
//        setCharacter(seed, drift, spread, tracking) { this.character.set(seed, drift, spread, tracking); }
//   2. Each voice owns one CharacterVoice, made with its slot (its index in the voice list) and how
//      many oscillators it has:
//        this.cv = new CharacterVoice(synth.character, slot, 2);
//   3. At note on, when character.on: `cv.noteOn(note)` first, then an oscillator's starting phase
//      is `cv.phase(o, hz, whatTheSynthWouldUse)`.
//   4. Per sample, when character.on: `cv.tick(note)` and add `cv.cents[o] / 100` to oscillator
//      o's pitch in semitones. A synth that works out its pitch once a call calls `cv.skip(n, note)`
//      for the call instead and reads cents the same way.
//   5. Where the voice has them: a filter's cutoff times `cv.cutoffRatio[f]`, an envelope's stage
//      times times `cv.envScale[e]` (both 1 until the first note on).
//   Drums, which have no drift and no free phase, read `cv.spreadCents[o]` and `cv.envScale[e]`
//   after `cv.noteOn(note)`, and never tick.
//
// Translated line for line in osc-engine/native/devices/own/dsp/character.h.

/** Samples between two control steps. */
export const CHARACTER_PERIOD = 64;
/** The most any amount goes to. */
export const CHARACTER_MAX = 4;
/** Drift at one: an oscillator's wander, rms, in cents. */
export const CHARACTER_DRIFT_CENTS = 1;
/** The corners of the three noises the wander is summed from, in Hz. */
export const CHARACTER_DRIFT_HZ = Object.freeze([0.03, 0.12, 0.48]);
/** Where the summed wander is smoothed. */
export const CHARACTER_DRIFT_SMOOTH_HZ = 2;
/** Spread at one: how far either way a slot's oscillators, filters and envelopes sit. */
export const CHARACTER_SPREAD_TUNE_CENTS = 1.5;
export const CHARACTER_SPREAD_CUTOFF_CENTS = 25;
export const CHARACTER_SPREAD_ENV = 0.03;
/** Tracking at one: cents three octaves above middle C, and three below. */
export const CHARACTER_TRACK_HIGH_CENTS = -3;
export const CHARACTER_TRACK_LOW_CENTS = 2;
/** The note tracking is in tune at, and how far its curve's ends are. */
export const CHARACTER_TRACK_NOTE = 60;
const CHARACTER_TRACK_SPAN = 36;
/** Under this an oscillator starts where the synth starts it, character or not. */
export const CHARACTER_FREE_HZ = 150;
/** How many filters and envelopes a slot can have tolerances for (eight: one per FM operator). */
export const CHARACTER_FILTERS = 4;
export const CHARACTER_ENVELOPES = 8;

// The lanes of a slot's stream: which oscillator, and what for.
const CHARACTER_LANE_DRIFT = 16;     // + 3 per oscillator + the noise
const CHARACTER_LANE_TUNE = 1 << 20; // + the oscillator
const CHARACTER_LANE_CUTOFF = 2 << 20;
const CHARACTER_LANE_ENV = 3 << 20;
const CHARACTER_LANE_PHASE = 4 << 20;
/** The first steps of a drift lane are its starting point; the walk takes the ones after. */
const CHARACTER_FIRST_STEP = 4;

const characterClamp = (x) => (Number.isFinite(x) ? Math.min(CHARACTER_MAX, Math.max(0, x)) : 0);

/** A 32-bit finalizer: every bit of the input moves about half of the output's. */
function characterMix(h) {
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

/** The slot's stream: an unsigned 32-bit number for (seed, slot, lane, step). */
export function characterHash(seed, slot, lane, step) {
  let h = characterMix((seed ^ Math.imul(slot + 1, 0x9e3779b9)) >>> 0);
  h = characterMix((h ^ Math.imul(lane + 1, 0x85ebca6b)) >>> 0);
  return characterMix((h ^ step) >>> 0);
}

/** The same, as a number evenly across -1..1. */
export function characterBipolar(seed, slot, lane, step) {
  return characterHash(seed, slot, lane, step) / 2147483648 - 1;
}

/**
 * A device's seed from where it sits: FNV-1a over the track's id, a colon and the slot. The
 * engines both call this, so a song's devices are seeded the same on either.
 */
export function characterSeed(trackId, slot) {
  const text = `${trackId}:${slot}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xffff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Tracking at one, in cents, for a note: 0 at middle C, a smooth curve through both ends. */
export function characterTrackCents(note) {
  const x = (note - CHARACTER_TRACK_NOTE) / CHARACTER_TRACK_SPAN;
  // a x + b x^2 through (1, high) and (-1, low).
  const a = (CHARACTER_TRACK_HIGH_CENTS - CHARACTER_TRACK_LOW_CENTS) / 2;
  const b = (CHARACTER_TRACK_HIGH_CENTS + CHARACTER_TRACK_LOW_CENTS) / 2;
  return a * x + b * x * x;
}

/** One synth's settings: what the engine said, and what every voice works from. */
export class Character {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.seed = 0;
    this.drift = 0;
    this.spread = 0;
    this.tracking = 0;
    /** Anything at all: a synth reads this and nothing else while it is false. */
    this.on = false;
    /** Whether oscillators run free (drift or spread on). */
    this.free = false;
    /** Bumped when the seed changes, which is a different set of components in every slot. */
    this.version = 0;
    // The three one-poles of the wander, run once a step: each one's coefficient, and the gain
    // that brings its output to a variance of one from a noise evenly across -1..1.
    const steps = sampleRate / CHARACTER_PERIOD;
    this.poleK = new Float64Array(3);
    this.poleGain = new Float64Array(3);
    for (let k = 0; k < 3; k++) {
      const a = 1 - Math.exp((-2 * Math.PI * CHARACTER_DRIFT_HZ[k]) / steps);
      this.poleK[k] = a;
      this.poleGain[k] = Math.sqrt((3 * (2 - a)) / a);
    }
    this.smoothK = 1 - Math.exp((-2 * Math.PI * CHARACTER_DRIFT_SMOOTH_HZ) / steps);
    // The smoothing takes a little of each noise's power, f / (f + corner) of it: this puts the
    // sum back to a variance of one.
    let kept = 0;
    for (let k = 0; k < 3; k++) kept += CHARACTER_DRIFT_SMOOTH_HZ / (CHARACTER_DRIFT_SMOOTH_HZ + CHARACTER_DRIFT_HZ[k]);
    this.driftNorm = 1 / Math.sqrt(kept);
  }

  /** The engine's word: the device's seed and the three amounts. */
  set(seed, drift, spread, tracking) {
    const s = (Number.isFinite(seed) ? seed : 0) >>> 0;
    if (s !== this.seed) {
      this.seed = s;
      this.version++;
    }
    this.drift = characterClamp(drift);
    this.spread = characterClamp(spread);
    this.tracking = characterClamp(tracking);
    this.free = this.drift > 0 || this.spread > 0;
    this.on = this.free || this.tracking > 0;
  }
}

/** One voice slot's components: its oscillators' wander and tolerances, its filters', its envelopes'. */
export class CharacterVoice {
  constructor(character, slot, oscillators) {
    this.character = character;
    this.slot = slot >>> 0;
    this.count = Math.max(1, oscillators | 0);
    /** Each oscillator's offset right now, in cents: drift, spread and tracking together. */
    this.cents = new Float64Array(this.count);
    this.inc = new Float64Array(this.count);
    this.poles = new Float64Array(this.count * 3);
    this.smooth = new Float64Array(this.count);
    /** Each oscillator's fixed tolerance, in cents (spread alone, for the drums). */
    this.spreadCents = new Float64Array(this.count);
    /** Each filter's cutoff, as a ratio to what the synth would set. */
    this.cutoffRatio = new Float64Array(CHARACTER_FILTERS).fill(1);
    /** Each envelope's stage times, as a ratio to what the synth would set. */
    this.envScale = new Float64Array(CHARACTER_ENVELOPES).fill(1);
    this.left = 0;
    this.step = CHARACTER_FIRST_STEP;
    this.notes = 0;
    this.version = -1;
    this.spreadAt = -1;
  }

  /** The slot's components and the wander's starting point, from the device's seed. */
  _seed() {
    const c = this.character;
    const seed = c.seed;
    const slot = this.slot;
    this.version = c.version;
    this.step = CHARACTER_FIRST_STEP;
    this.spreadAt = -1;
    for (let o = 0; o < this.count; o++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) {
        // Where the noise would be had it been running all along: three even draws summed and
        // brought to a variance of one, which is near enough to the one-pole's own spread.
        const lane = CHARACTER_LANE_DRIFT + o * 3 + k;
        this.poles[o * 3 + k] = (characterBipolar(seed, slot, lane, 0) + characterBipolar(seed, slot, lane, 1)
          + characterBipolar(seed, slot, lane, 2));
        sum += this.poles[o * 3 + k];
      }
      this.smooth[o] = sum;
    }
  }

  /** The fixed offsets at the current amount of spread, worked out again only when it moves. */
  _spread() {
    const c = this.character;
    const seed = c.seed;
    const slot = this.slot;
    const s = c.spread;
    if (s === this.spreadAt) return;
    this.spreadAt = s;
    for (let o = 0; o < this.count; o++) {
      this.spreadCents[o] = s * CHARACTER_SPREAD_TUNE_CENTS * characterBipolar(seed, slot, CHARACTER_LANE_TUNE + o, 0);
    }
    for (let f = 0; f < CHARACTER_FILTERS; f++) {
      const cents = s * CHARACTER_SPREAD_CUTOFF_CENTS * characterBipolar(seed, slot, CHARACTER_LANE_CUTOFF + f, 0);
      this.cutoffRatio[f] = Math.pow(2, cents / 1200);
    }
    for (let e = 0; e < CHARACTER_ENVELOPES; e++) {
      this.envScale[e] = 1 + s * CHARACTER_SPREAD_ENV * characterBipolar(seed, slot, CHARACTER_LANE_ENV + e, 0);
    }
  }

  /** Where every oscillator is going next: the wander a step on, the tolerance, the tracking. */
  _target(o, note, track) {
    const c = this.character;
    const poles = this.poles;
    let wander = 0;
    if (c.drift > 0) {
      const base = o * 3;
      for (let k = 0; k < 3; k++) {
        const x = characterBipolar(c.seed, this.slot, CHARACTER_LANE_DRIFT + base + k, this.step) * c.poleGain[k];
        poles[base + k] += (x - poles[base + k]) * c.poleK[k];
        wander += poles[base + k];
      }
      this.smooth[o] += (wander - this.smooth[o]) * c.smoothK;
      // Three noises of variance one, summed and smoothed: driftNorm brings that to one cent.
      wander = this.smooth[o] * c.driftNorm * c.drift * CHARACTER_DRIFT_CENTS;
    }
    return wander + this.spreadCents[o] + track;
  }

  _advance(note) {
    const c = this.character;
    if (this.version !== c.version) this._seed();
    this._spread();
    const track = c.tracking > 0 ? c.tracking * characterTrackCents(note) : 0;
    for (let o = 0; o < this.count; o++) {
      this.inc[o] = (this._target(o, note, track) - this.cents[o]) / CHARACTER_PERIOD;
    }
    this.step = (this.step + 1) >>> 0;
    this.left = CHARACTER_PERIOD;
  }

  /**
   * A note starts on this slot. Every offset goes straight to where it is for the new note, with
   * no ramp from the last one, and the note is counted for the free phases.
   */
  noteOn(note) {
    this._advance(note);
    for (let o = 0; o < this.count; o++) {
      this.cents[o] += this.inc[o] * CHARACTER_PERIOD;
      this.inc[o] = 0;
    }
    this.notes = (this.notes + 1) >>> 0;
  }

  /**
   * Oscillator o's phase, 0..1, at the start of a note at `hz`: free-running while drift or spread
   * is on and the note is at CHARACTER_FREE_HZ or above, `fallback` (what the synth would start
   * it at) otherwise.
   */
  phase(o, hz, fallback) {
    const c = this.character;
    if (!c.free || !(hz >= CHARACTER_FREE_HZ)) return fallback;
    return characterHash(c.seed, this.slot, CHARACTER_LANE_PHASE + o, this.notes) / 4294967296;
  }

  /** One sample on, playing `note` (semitones, as the synth plays it). */
  tick(note) {
    if (this.left <= 0) this._advance(note);
    this.left--;
    const cents = this.cents;
    const inc = this.inc;
    for (let o = 0; o < this.count; o++) cents[o] += inc[o];
  }

  /** `n` samples on at once, for a synth that sets its pitch once a call. */
  skip(n, note) {
    let rest = n;
    while (rest > 0) {
      if (this.left <= 0) this._advance(note);
      const take = Math.min(rest, this.left);
      for (let o = 0; o < this.count; o++) this.cents[o] += this.inc[o] * take;
      this.left -= take;
      rest -= take;
    }
  }
}
