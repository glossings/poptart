// Wow and flutter: the pitch of everything wandering, the way a tape transport's speed does.
//
//   wow      a slow, smoothed-random wander, as the RMS of the pitch deviation in percent
//   flutter  a steady wobble at 4 Hz, as the RMS of the pitch deviation in percent
//
// Both move one delay that the whole stereo signal is read through, so they also shift its timing
// a little - by at most a few milliseconds at the largest settings, well under a millisecond at
// the presets. The read is a 16-point Kaiser-windowed sinc, from a table of 512 fractions with a
// straight line between neighbors: flat to within 0.01 dB up to 18 kHz at 48 kHz, where a
// four-point cubic loses a decibel or more above 12 kHz depending on where the read falls, which
// is heard as the top end breathing with the wobble.
//
// The wow is random but repeatable: a sample-and-hold of a counter-based PRNG (prng.mjs) six
// times a second, smoothed by two one-pole lowpasses at 1 Hz. Its depth is the delay that makes
// that signal's slope (which is what the pitch follows) the asked-for RMS. The delay rests on
// four of its standard deviations, so it does not run out of room.
//
// When a setting changes, the depth glides there over about half a second. Both at 0 is a bypass.
//
// Translated line for line into native/devices/own/dsp/wobble.h.

import { Prng } from './prng.mjs';

export const WOW_SEED = 0x776f7721;
export const WOW_STEP_HZ = 6;
export const WOW_CORNER_HZ = 1;
/** 1 over the RMS of the smoothed wow signal, so it has an RMS of 1 (measured over an hour). */
export const WOW_NORM = 3.532421;
/** The RMS slope of the normalized wow signal, per second (measured likewise). */
export const WOW_SLOPE = 4.676893;
/** Where the wow's delay rests, in its own standard deviations. */
export const WOW_REST = 4;
export const FLUTTER_HZ = 4;
/** Samples of delay under the wobble, so the read always has its points behind it. */
export const WOBBLE_BASE = 8;
export const FRAC_TAPS = 16;
export const FRAC_PHASES = 512;
export const FRAC_BETA = 6;

/** The zeroth-order modified Bessel function, by its series - that shapes the Kaiser window of the read. */
function bessel0(x) {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 30; k++) {
    const h = x / (2 * k);
    term *= h * h;
    sum += term;
  }
  return sum;
}

let fracTable = null;

/**
 * The read's coefficients: FRAC_PHASES + 1 rows of FRAC_TAPS, row r for a fraction of r over
 * FRAC_PHASES, tap j for the sample at offset j - 7 from the one the read falls after. Each row
 * sums to one.
 */
export function fractionTable() {
  if (fracTable) return fracTable;
  const t = new Float64Array((FRAC_PHASES + 1) * FRAC_TAPS);
  const norm = bessel0(FRAC_BETA);
  for (let r = 0; r <= FRAC_PHASES; r++) {
    const frac = r / FRAC_PHASES;
    let sum = 0;
    for (let j = 0; j < FRAC_TAPS; j++) {
      const x = j - (FRAC_TAPS / 2 - 1) - frac;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const u = (x + FRAC_TAPS / 2) / FRAC_TAPS * 2 - 1;
      const w = bessel0(FRAC_BETA * Math.sqrt(Math.max(0, 1 - u * u))) / norm;
      t[r * FRAC_TAPS + j] = sinc * w;
      sum += sinc * w;
    }
    for (let j = 0; j < FRAC_TAPS; j++) t[r * FRAC_TAPS + j] /= sum;
  }
  fracTable = t;
  return t;
}
/** The longest delay the line holds, in seconds. */
export const WOBBLE_MAX_SEC = 0.1;
const WOBBLE_GLIDE_SEC = 0.5;
const WOBBLE_TWO_PI = Math.PI * 2;

export class Wobble {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    let size = 4;
    while (size < WOBBLE_MAX_SEC * sampleRate + 8) size *= 2;
    this.mask = size - 1;
    this.lines = [new Float64Array(size), new Float64Array(size)];
    this.w = 0;
    this.prng = new Prng(WOW_SEED);
    this.a = 1 - Math.exp((-WOBBLE_TWO_PI * WOW_CORNER_HZ) / sampleRate);
    this.g = 1 - Math.exp(-1 / (WOBBLE_GLIDE_SEC * sampleRate));
    this.stepFrames = Math.round(sampleRate / WOW_STEP_HZ);
    this.wowTarget = 0;
    this.flutterTarget = 0;
    this.table = fractionTable();
    this.coef = new Float64Array(FRAC_TAPS);
    this.reset();
  }

  reset() {
    for (const l of this.lines) l.fill(0);
    this.w = 0;
    this.prng.reset();
    this.countdown = 0;
    this.hold = 0;
    this.lp1 = 0;
    this.lp2 = 0;
    this.phase = 0;
    this.wowDepth = 0;
    this.flutterDepth = 0;
  }

  /** wow and flutter as RMS pitch deviation in percent. */
  set(wowPct, flutterPct) {
    const wow = Math.max(0, wowPct) / 100 / WOW_SLOPE;
    const flutter = (Math.max(0, flutterPct) / 100) * Math.SQRT2 / (WOBBLE_TWO_PI * FLUTTER_HZ);
    const wasActive = this.active;
    this.wowTarget = wow;
    this.flutterTarget = flutter;
    if (!this.active) this.reset();
    else if (!wasActive) this.reset(); // coming on: from a still delay, gliding up
  }

  get active() {
    return this.wowTarget > 0 || this.flutterTarget > 0;
  }

  /** Both channels in place. */
  process(left, right, count) {
    if (!this.active) return;
    const sr = this.sampleRate;
    const mask = this.mask;
    const L = this.lines[0];
    const R = this.lines[1];
    const maxD = mask - 4;
    for (let i = 0; i < count; i++) {
      if (--this.countdown <= 0) {
        this.countdown = this.stepFrames;
        this.hold = this.prng.bipolar();
      }
      this.lp1 += this.a * (this.hold - this.lp1);
      this.lp2 += this.a * (this.lp1 - this.lp2);
      const m = this.lp2 * WOW_NORM;
      this.wowDepth += this.g * (this.wowTarget - this.wowDepth);
      this.flutterDepth += this.g * (this.flutterTarget - this.flutterDepth);
      this.phase += FLUTTER_HZ / sr;
      if (this.phase >= 1) this.phase -= 1;
      const sec = this.wowDepth * (WOW_REST + m) + this.flutterDepth * (1 + Math.sin(WOBBLE_TWO_PI * this.phase));
      let d = WOBBLE_BASE + sec * sr;
      if (d < WOBBLE_BASE) d = WOBBLE_BASE;
      else if (d > maxD) d = maxD;
      const w = this.w;
      L[w] = left[i];
      R[w] = right[i];
      const pos = w - d;
      const ip = Math.floor(pos);
      const p = (pos - ip) * FRAC_PHASES;
      const row = Math.floor(p);
      const t = p - row;
      const T = this.table;
      const c = this.coef;
      const r0 = row * FRAC_TAPS;
      const r1 = r0 + FRAC_TAPS;
      for (let j = 0; j < FRAC_TAPS; j++) c[j] = T[r0 + j] + (T[r1 + j] - T[r0 + j]) * t;
      let yl = 0;
      let yr = 0;
      const from = ip - (FRAC_TAPS / 2 - 1);
      for (let j = 0; j < FRAC_TAPS; j++) {
        const k = (from + j) & mask;
        yl += c[j] * L[k];
        yr += c[j] * R[k];
      }
      left[i] = yl;
      right[i] = yr;
      this.w = (w + 1) & mask;
    }
  }
}
