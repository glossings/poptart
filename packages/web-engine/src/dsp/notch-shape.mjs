// The notch bank's shape: how many notches, how Morph spaces them, how Resonance widens and
// deepens them, and the loudness makeup's law. Shared by the filter (dsp/filters.mjs) and by the
// script that works out its tables (build/notch-tables.mjs), so the numbers baked into
// notch-tables.mjs come from the same formulas the filter plays with. Translated in
// osc-engine/native/devices/own/dsp/filters.h.

/**
 * THE NOTCH BANK: six notches in series, spaced by one ratio, so a cluster of holes moves across a
 * sound together. On a simple harmonic tone each notch deletes a harmonic as it passes and the
 * gaps between them stand out as moving peaks - formants that are not there, which is the talking
 * quality. Cutoff is the lowest notch, Morph the ratio between neighbors, Resonance how wide they
 * are, Drive the level into them and how hard each one grabs (see dsp/filters.mjs's NOTCH_GRAB_THRESHOLD).
 */
export const NOTCH_COUNT = 6;

/**
 * The spacing Morph reaches: close at zero, an octave at one, and 1.61 in the middle - the ratio
 * at which a sweep crosses a harmonic series one harmonic at a time rather than several at once.
 * The curve is a parabola in the logarithm of the ratio through those three points, rising all
 * the way (its slope at the top is still more than half its slope at the bottom).
 */
export const NOTCH_RATIO_CLOSE = 1.2;
export const NOTCH_RATIO_MIDDLE = 1.61;
export const NOTCH_RATIO_OCTAVE = 2;
const NOTCH_LOG_CLOSE = Math.log(NOTCH_RATIO_CLOSE);
const NOTCH_LOG_BEND = 2 * (Math.log(NOTCH_RATIO_CLOSE) + Math.log(NOTCH_RATIO_OCTAVE) - 2 * Math.log(NOTCH_RATIO_MIDDLE));
const NOTCH_LOG_SLOPE = Math.log(NOTCH_RATIO_OCTAVE) - Math.log(NOTCH_RATIO_CLOSE) - NOTCH_LOG_BEND;

/** The ratio between neighboring notches at a Morph of 0..1. */
export function notchRatio(morph) {
  const m = Math.min(1, Math.max(0, morph));
  return Math.exp(NOTCH_LOG_CLOSE + m * (NOTCH_LOG_SLOPE + m * NOTCH_LOG_BEND));
}

/**
 * Resonance is the width alone: the widest notch (damping two, a Q of a half, about two octaves
 * across) at zero and the narrowest (a Q of four, about a quarter of its frequency across) at one,
 * the damping moving exponentially between. No narrower than that: a notch much thinner than the
 * gap between a low note's harmonics spends most of a sweep between two of them. Every notch is a hole NOTCH_DEPTH_DB deep at its center at every
 * Resonance. Depth used to follow Resonance too - wide meant shallow, deep meant narrow - and on a
 * harmonic sound that carved nothing: the shallow notches barely dented a harmonic and the deep
 * ones were narrow enough to sit between two. Wide and deep is what takes a harmonic out as the
 * bank sweeps over it; at zero and close together the bank is one broad, deep scoop.
 */
export const NOTCH_WIDEST = 2;
export const NOTCH_NARROWEST = 0.25;
export const NOTCH_DEPTH_DB = -60;

/**
 * The band the loudness makeup holds a sound's level over, in natural-log units of frequency:
 * eleven octaves, the audible band and a little - the span over which pink noise came out at one
 * level, within two and a half decibels, at every Resonance and Morph. See MultiFilter#_setNotches.
 */
export const NOTCH_BAND = Math.log(2000);

/** The most the makeup lifts the bank, as a gain. */
export const NOTCH_MAX_MAKEUP = 4;

/** The damping of every notch at a Resonance, and every notch's depth, 0..1 of the way to a full notch. */
export const notchDamping = (r) => NOTCH_WIDEST * Math.pow(NOTCH_NARROWEST / NOTCH_WIDEST, r);
// Written out rather than computed, so both engines hold the same double: sixty decibels is a
// thousandth left.
export const NOTCH_DEPTH = 0.999;

/** The loudness makeup for a loss, as a gain: what MultiFilter#_setNotches lifts the bank by. */
export const notchMakeupFor = (loss) => Math.min(NOTCH_MAX_MAKEUP, 1 / Math.sqrt(Math.max(1 / (NOTCH_MAX_MAKEUP * NOTCH_MAX_MAKEUP), 1 - loss / NOTCH_BAND)));

/** How many points the tables have along Resonance and along Morph. */
export const NOTCH_TABLE_POINTS = 17;
