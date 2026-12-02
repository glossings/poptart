// A delay line that can sound like a clocked one: clean, a bucket-brigade line, or a cheap
// digital delay chip clocked below its rating.
//
// Both clocked kinds hold a fixed number of samples, so the only way to a longer time is a
// slower clock, and a slower clock is where their sound comes from. Here the line itself stays at
// the engine's rate and is read at a fractional length, as the clean line is; what follows the
// clock is everything around it. Each sample, `clock(length)` works out the clock that length
// would need, and the filters, the sample-and-hold, the noise and the damage all follow it - so a
// length moving at audio rate drags all of that with it, and the smear carries the grit.
//
// bbd: a bucket-brigade line of BBD_STAGES buckets, clocked at stages / (2 * time). In front of
// it a lowpass against aliasing at BBD_FILTER_RATIO of the clock, a compressor (2:1 around
// BBD_REF) and a soft saturation (the buckets' headroom), made up so a held loop keeps its level.
// The clock's own steps are left to the two lowpasses, which take them out as the circuit's do:
// held per clock here, they dulled every repeat by the hold's droop and drained a held loop. After
// it, the line's hiss, rising with the time, the reconstruction lowpass at the same corner, and
// the expander (1:2) that undoes the compressor. Both ends of the compander see the band the
// line passes, so they track each other on a dark echo as on a bright one. The expander lifts the hiss with the signal and
// drops it in the gaps, which is the breathing such a line is known for, and the two detectors
// never quite agree on a transient, which softens attacks the same way.
//
// lofi: a memory of LOFI_WORDS eight-bit words (a sign and seven bits of size) clocked at words / time. Fixed filters made for
// its rated clock (LOFI_RATED_HZ) and nothing that follows a slower one, so below it the clock
// aliases. Every word is rounded to eight bits. Below LOFI_RETAIN_HZ the cells cannot hold their
// charge from one clock to the next and bits read back clear, more of them the slower it goes: at
// the longest times what is heard collapses into crunching noise. That loss is heard on every
// repeat and not written back (`tap.heard` against what `read` returns), so a Feedback of one
// still holds its repeats however broken they sound. The clock itself leaks into the output under
// its rating (`whine()`), which a delay adds to what it plays but does not feed back.
//
// The hiss and the whine follow what the line carries, and a line that has carried nothing above
// -120 dB for a while is written silence: fed silence, either one ends in silence.
//
// The line is passed through again on every repeat, so each repeat is darker, noisier or more
// broken than the one before. A delay keeps its own Tone, Feedback, soft clip and DC blocker
// around this; the line's own saturation and the word's eight bits keep any level it is handed
// bounded.
//
// One line is one channel. `read` takes a tap - the line's own `main`, or `second` for a second
// reader such as the tap a delay sends round a chain in its loop - because the read side holds
// state (the reconstruction filter, the expander) that two taps must not share.

import { Svf, softClip } from './filters.mjs';
import { DelayLine } from './reverb.mjs';

/** The kinds, in the order a Mode control lists them. */
export const CLOCKED_MODES = Object.freeze(['clean', 'bbd', 'lofi']);

/** How many buckets the brigade has: 0.375 s is a clock of about 11 kHz. */
const BBD_STAGES = 8192;
/** The corner of the lowpasses either side of the buckets, as a fraction of the clock. */
const BBD_FILTER_RATIO = 0.35;
/** And the highest it goes, for a short time whose clock is far above anything heard. */
const BBD_TOP_HZ = 16000;
/** The lowpasses' resonance on the state-variable core's scale: close to a Butterworth. */
const BBD_FILTER_RES = 0.3;
/** The level the compander leaves where it is; below it the compressor lifts, above it lowers. */
const BBD_REF = 0.25;
/** The compressor's detector is never read below this: at most 28 dB of lift. */
const BBD_FLOOR = 0.01;
/** The most the expander multiplies by, so a detector caught out by a transient cannot spike. */
const BBD_EXPAND_MAX = 4;
/** The detectors' attack and release, in seconds: both ends of the compander alike. */
const BBD_ATTACK_SEC = 0.002;
const BBD_RELEASE_SEC = 0.03;
/** How hard the buckets are driven into their saturation, and taken back down after it. */
const BBD_DRIVE = 1.5;
/**
 * What the saturation's level is made up by, against the square of the driven detector level:
 * measured, a sine through the line at 220 Hz comes out at its own level from -34 dB to -6 dB
 * (within 0.06 dB a pass, never above).
 */
const BBD_MAKEUP = 0.28;
/** The hiss's peak at BBD_HISS_SEC, rising in proportion to the time. */
const BBD_HISS = 0.002;
const BBD_HISS_SEC = 0.375;

/** How many words the chip holds: 0.375 s is a clock of about 22 kHz. */
const LOFI_WORDS = 8192;
/** The slowest clock the chip is made for. Below it the clock is heard. */
const LOFI_RATED_HZ = 16000;
/** Below this clock the cells lose bits. 2.7 s and longer. */
const LOFI_RETAIN_HZ = 3000;
/** Eight bits, a sign and seven of size: the largest word. */
const LOFI_LEVELS = 127;
/** Under this fraction of a step a word is rounded down to nothing (see `word`). */
const LOFI_DEAD = 1;
/** The fixed filters either side of the memory, made for the rated clock. */
const LOFI_FILTER_HZ = 7000;
/** The clock's leak at its slowest, as a peak level. */
const LOFI_WHINE = 0.005;

/**
 * What the line carries: a follower of what is written into it, over CARRY_SEC. The hiss and the
 * whine are scaled by it up to CARRY_FULL, so they come and go with the sound; below CARRY_FLOOR
 * (-120 dB) the line is taken to be empty and is written silence, so a line fed silence ends in
 * silence rather than in its own noise going round the loop.
 */
const CARRY_SEC = 0.1;
const CARRY_FULL = 0.01;
const CARRY_FLOOR = 1e-6;
/** How fast the chance of a bit's loss rises below LOFI_RETAIN_HZ, and the most it can be. */
const LOFI_ERRORS = 0.1;
const LOFI_MOST_ERRORS = 0.5;

/** One reader's state: the reconstruction filter, the expander's detector, and what it last heard. */
export class ClockedTap {
  constructor(sampleRate) {
    this.post = new Svf(sampleRate);
    this.fixed = new Svf(sampleRate);
    this.fixed.setCutoff(LOFI_FILTER_HZ, BBD_FILTER_RES);
    this.crunch = new Svf(sampleRate);
    this.crunch.setCutoff(LOFI_FILTER_HZ, BBD_FILTER_RES);
    this.env = 0;
    this.heard = 0;   // what the last read sounds like, which is not always what goes round
  }

  reset() {
    this.post.reset();
    this.fixed.reset();
    this.crunch.reset();
    this.env = 0;
    this.heard = 0;
  }
}

export class ClockedLine {
  /** `seed` starts the line's noise; two channels given two seeds hiss apart. */
  constructor(sampleRate, maxSamples, seed = 1) {
    this.sampleRate = sampleRate;
    this.line = new DelayLine(maxSamples);
    this.mode = 0;
    this.pre = new Svf(sampleRate);
    this.fixedPre = new Svf(sampleRate);
    this.fixedPre.setCutoff(LOFI_FILTER_HZ, BBD_FILTER_RES);
    this.main = new ClockedTap(sampleRate);
    this.second = new ClockedTap(sampleRate);
    this.attack = 1 - Math.exp(-1 / (BBD_ATTACK_SEC * sampleRate));
    this.release = 1 - Math.exp(-1 / (BBD_RELEASE_SEC * sampleRate));
    this.seed0 = (seed >>> 0) || 1;
    this.clocked = -1;   // the length the clock was last worked out for
    this.step = 1;       // clock ticks per sample, at most one
    this.hiss = 0;
    this.leak = 0;
    this.errors = 0;
    this.carryCoef = 1 - Math.exp(-1 / (CARRY_SEC * sampleRate));
    this.reset();
  }

  reset() {
    this.line.reset();
    this.pre.reset();
    this.fixedPre.reset();
    this.main.reset();
    this.second.reset();
    this.env = 0;
    this.phase = 0;
    this.held = 0;
    this.carry = 0;
    this.gate = 0;
    this.seed = this.seed0;
  }

  /** 0 clean, 1 bbd, 2 lofi (CLOCKED_MODES). */
  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.clocked = -1;
  }

  /** The next of the line's random numbers: xorshift32, the same sequence on both engines. */
  random() {
    let x = this.seed;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17; x >>>= 0;
    x ^= x << 5; x >>>= 0;
    this.seed = x;
    return x;
  }

  /** Works out the clock a length in samples needs. Once a sample, before `read` and `write`. */
  clock(length) {
    if (length === this.clocked) return;
    this.clocked = length;
    const sec = length / this.sampleRate;
    if (this.mode === 1) {
      const hz = BBD_STAGES / (2 * sec);
      this.pre.setCutoff(Math.min(BBD_TOP_HZ, hz * BBD_FILTER_RATIO), BBD_FILTER_RES);
      this.hiss = (BBD_HISS * sec) / BBD_HISS_SEC;
    } else if (this.mode === 2) {
      const hz = LOFI_WORDS / sec;
      this.step = Math.min(1, hz / this.sampleRate);
      const under = Math.max(0, 1 - hz / LOFI_RATED_HZ);
      this.leak = LOFI_WHINE * under * under;
      const r = LOFI_RETAIN_HZ / hz;
      this.errors = Math.min(LOFI_MOST_ERRORS, Math.max(0, (r * r * r * r - 1) * LOFI_ERRORS));
    }
  }

  /**
   * Follows what is written into a clocked line (see CARRY_SEC), and gives what is to be written:
   * nothing, once the line is empty.
   */
  carried(x) {
    const level = Math.abs(x);
    this.carry += (level - this.carry) * this.carryCoef;
    this.gate = this.carry < CARRY_FLOOR ? 0 : Math.min(1, this.carry / CARRY_FULL);
    return this.gate === 0 ? 0 : x;
  }

  /** One sample into the line. */
  write(input) {
    this.line.write(this.encode(input));
  }

  /**
   * One sample into a line being held (a delay's Freeze): `keep` is what the line already holds a
   * whole loop back, written again untouched, and `hold` (0..1) how far the write has crossed
   * over to it from `input`. Held all the way, the line is a loop that loses nothing - no filter,
   * compander or rounding goes round it again - and its clock-side state waits where it was.
   */
  writeHeld(input, keep, hold) {
    if (hold >= 1) { this.line.write(keep); return; }
    this.line.write(this.encode(input) * (1 - hold) + keep * hold);
  }

  /** What `input` is stored as: the clean line's sample, a bucket's charge or a chip's word. */
  encode(input) {
    if (this.mode === 0) return input;
    const x = this.carried(input);
    if (this.mode === 1) {
      // The compressor listens to its own output, so its detector and the expander's hear the
      // same compressed signal and track each other through a decay: with a loop shorter than
      // their release, a pair that heard different signals would close the loop a little more
      // on every pass and choke a short echo.
      const f = this.pre.next(x, 0);
      const c = (f * BBD_REF) / Math.max(BBD_FLOOR, this.env);
      const level = Math.abs(c);
      this.env += (level - this.env) * (level > this.env ? this.attack : this.release);
      // The saturation, made up by what it takes from a wave of the level the detector hears, so
      // the round trip is unity on average and a Feedback of one holds its repeats: it bends the
      // shape of a loud one without draining a quiet one pass after pass. The compressor lifts a
      // quiet signal into the curve, so without it no level would be left alone.
      const e = BBD_DRIVE * this.env;
      return (softClip(c * BBD_DRIVE) / BBD_DRIVE) * (1 + BBD_MAKEUP * e * e);
    }
    const f = this.fixedPre.next(x, 0);
    this.phase += this.step;
    if (this.phase >= 1) { this.phase -= 1; this.held = this.word(f); }
    return this.held;
  }

  /**
   * A sample as the chip stores it: a sign and seven bits of size.
   *
   * The size is rounded up or down at random, with the chance of up its fraction, so on average a
   * word holds exactly what came in and a loop at a Feedback of one keeps its level. Under
   * LOFI_DEAD of a step it is always rounded down, to nothing: a stray step that the filters round
   * the loop spread into many small samples could otherwise come back as more than one stray
   * step, and keep a loop at less than one ticking for ever. So a loop at less than one dies out
   * to silence, word by word, and one at one loses only what sits that near the middle - the
   * samples about a zero crossing.
   */
  word(x) {
    const y = softClip(x);
    const negative = y < 0;
    const scaled = (negative ? -y : y) * LOFI_LEVELS;
    let size = Math.floor(scaled);
    if (this.random() / 4294967296 < scaled - size && scaled >= LOFI_DEAD) size += 1;
    return (negative ? -size : size) / LOFI_LEVELS;
  }

  /**
   * What lost charge does to a word as it is read: each of its bits, with the chance `errors`,
   * read back as clear - a size bit makes it smaller, the sign bit turns it positive. Returned as
   * the change it makes, which is heard and not fed back: words that lost charge and were written
   * back would drain a held loop, and words made up to their level again would only turn it to
   * noise louder than it began.
   */
  damage(raw) {
    const negative = raw < 0;
    let size = Math.min(LOFI_LEVELS, Math.floor((negative ? -raw : raw) * LOFI_LEVELS + 0.5));
    const was = negative ? -size : size;
    for (let bit = 0; bit < 7; bit++) {
      if (this.random() / 4294967296 < this.errors) size &= ~(1 << bit);
    }
    const positive = !negative || this.random() / 4294967296 < this.errors;
    return ((positive ? size : -size) - was) / LOFI_LEVELS;
  }

  /**
   * The line `length` samples back (at least one), through `tap`'s read side: what goes round a
   * loop. What is heard is `tap.heard`, the same but for a lofi line's lost charge.
   */
  read(length, tap = this.main) {
    const raw = this.line.readHermite(length);
    if (this.mode === 1) {
      tap.post.follow(this.pre);
      const noise = (this.random() / 2147483648 - 1) * this.hiss * this.gate;
      const y = tap.post.next(raw + noise, 0);
      const level = Math.abs(y);
      tap.env += (level - tap.env) * (level > tap.env ? this.attack : this.release);
      tap.heard = y * Math.min(BBD_EXPAND_MAX, tap.env / BBD_REF);
      return tap.heard;
    }
    if (this.mode === 2) {
      const y = tap.fixed.next(raw, 0);
      tap.heard = this.errors > 0 ? y + tap.crunch.next(this.damage(raw), 0) : y;
      return y;
    }
    tap.heard = raw;
    return raw;
  }

  /** The clock leaking into the output, a square at the clock: lofi only, and only below its rating. */
  whine() {
    if (this.mode !== 2) return 0;
    const level = this.leak * this.gate;
    return this.phase < 0.5 ? level : -level;
  }
}
