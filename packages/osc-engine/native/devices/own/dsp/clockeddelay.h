// A delay line that can sound like a clocked one: clean, a bucket-brigade line, or a cheap
// digital delay chip clocked below its rating.
//
// Translated from web-engine/src/dsp/clockeddelay.mjs, which says how each kind is built and why.
// Both clocked kinds hold a fixed number of samples, so a longer time is a slower clock; the line
// itself stays at the engine's rate and is read at a fractional length, and everything around it
// - the filters, the sample-and-hold, the hiss, the damage - follows the clock that length would
// need, worked out every sample by clock().
//
// A lofi line rounds its words at random, so on average a word holds what came in and a Feedback
// of one holds its repeats; its lost charge is heard on every read (tap.heard) and not written
// back. The hiss and the whine follow what the line carries, and a line that has carried nothing above
// -120 dB for a while is written silence: fed silence, either clocked kind ends in silence.
//
// One line is one channel. read() takes a tap, the line's own `main` or its `second`, because the
// read side holds state that two taps must not share.
#pragma once

#include <cmath>

#include "own/dsp/filters.h"
#include "own/dsp/reverb.h"
#include "own/pd-own.h"

namespace pd_own {

constexpr double kBbdStages = 8192;
constexpr double kBbdFilterRatio = 0.35;
constexpr double kBbdTopHz = 16000;
constexpr double kBbdFilterRes = 0.3;
constexpr double kBbdRef = 0.25;
constexpr double kBbdFloor = 0.01;
constexpr double kBbdExpandMax = 4;
constexpr double kBbdAttackSec = 0.002;
constexpr double kBbdReleaseSec = 0.03;
constexpr double kBbdDrive = 1.5;
constexpr double kBbdMakeup = 0.28;
constexpr double kBbdHiss = 0.002;
constexpr double kBbdHissSec = 0.375;

constexpr double kLofiWords = 8192;
constexpr double kLofiRatedHz = 16000;
constexpr double kLofiRetainHz = 3000;
constexpr double kLofiLevels = 127;
constexpr double kLofiFilterHz = 7000;
/** Under this fraction of a step a word is rounded down to nothing. */
constexpr double kLofiDead = 1;
constexpr double kLofiWhine = 0.005;
constexpr double kLofiErrors = 0.1;
constexpr double kLofiMostErrors = 0.5;

/** What the line carries, followed over this; the hiss and whine scale with it up to kCarryFull. */
constexpr double kCarrySec = 0.1;
constexpr double kCarryFull = 0.01;
/** Below this the line is taken to be empty and is written silence. */
constexpr double kCarryFloor = 1e-6;

/** One reader's state: the reconstruction filter, the expander's detector, and what it last heard. */
struct ClockedTap {
  Svf post;
  Svf fixed;
  Svf crunch;
  double env = 0;
  double heard = 0;   // what the last read sounds like, which is not always what goes round

  void init(double sr) {
    post.init(sr);
    fixed.init(sr);
    fixed.setCutoff(kLofiFilterHz, kBbdFilterRes);
    crunch.init(sr);
    crunch.setCutoff(kLofiFilterHz, kBbdFilterRes);
    env = 0;
    heard = 0;
  }

  void reset() {
    post.reset();
    fixed.reset();
    crunch.reset();
    env = 0;
    heard = 0;
  }
};

template <int Capacity>
struct ClockedLine {
  double sampleRate = 48000.0;
  DelayLine<Capacity> line;
  int mode = 0;
  Svf pre;
  Svf fixedPre;
  ClockedTap main;
  ClockedTap second;
  double attack = 0;
  double release = 0;
  unsigned int seed0 = 1;
  unsigned int seed = 1;
  double clocked = -1;   // the length the clock was last worked out for
  double step = 1;       // clock ticks per sample, at most one
  double hiss = 0;
  double leak = 0;
  double errors = 0;
  double env = 0;
  double phase = 0;
  double held = 0;
  double carryCoef = 0;
  double carry = 0;
  double gate = 0;

  /** `seed` starts the line's noise; two channels given two seeds hiss apart. */
  void init(double sr, int maxSamples, unsigned int seedIn) {
    sampleRate = sr;
    line.init(maxSamples);
    mode = 0;
    pre.init(sr);
    fixedPre.init(sr);
    fixedPre.setCutoff(kLofiFilterHz, kBbdFilterRes);
    main.init(sr);
    second.init(sr);
    attack = 1.0 - std::exp(-1.0 / (kBbdAttackSec * sr));
    release = 1.0 - std::exp(-1.0 / (kBbdReleaseSec * sr));
    seed0 = seedIn != 0 ? seedIn : 1u;
    clocked = -1;
    step = 1;
    hiss = 0;
    leak = 0;
    errors = 0;
    carryCoef = 1.0 - std::exp(-1.0 / (kCarrySec * sr));
    reset();
  }

  void reset() {
    line.reset();
    pre.reset();
    fixedPre.reset();
    main.reset();
    second.reset();
    env = 0;
    phase = 0;
    held = 0;
    carry = 0;
    gate = 0;
    seed = seed0;
  }

  /** 0 clean, 1 bbd, 2 lofi. */
  void setMode(int m) {
    if (m == mode) return;
    mode = m;
    clocked = -1;
  }

  /** The next of the line's random numbers: xorshift32, the same sequence on both engines. */
  unsigned int random() {
    unsigned int x = seed;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    seed = x;
    return x;
  }

  /** Works out the clock a length in samples needs. Once a sample, before read() and write(). */
  void clock(double length) {
    if (length == clocked) return;
    clocked = length;
    const double sec = length / sampleRate;
    if (mode == 1) {
      const double hz = kBbdStages / (2 * sec);
      pre.setCutoff(std::fmin(kBbdTopHz, hz * kBbdFilterRatio), kBbdFilterRes);
      hiss = (kBbdHiss * sec) / kBbdHissSec;
    } else if (mode == 2) {
      const double hz = kLofiWords / sec;
      step = std::fmin(1.0, hz / sampleRate);
      const double under = std::fmax(0.0, 1 - hz / kLofiRatedHz);
      leak = kLofiWhine * under * under;
      const double r = kLofiRetainHz / hz;
      errors = std::fmin(kLofiMostErrors, std::fmax(0.0, (r * r * r * r - 1) * kLofiErrors));
    }
  }

  /** Follows what is written into a clocked line, and gives what is to be written: nothing, once it is empty. */
  double carried(double x) {
    const double level = std::fabs(x);
    carry += (level - carry) * carryCoef;
    gate = carry < kCarryFloor ? 0.0 : std::fmin(1.0, carry / kCarryFull);
    return gate == 0 ? 0.0 : x;
  }

  /** One sample into the line. */
  void write(double input) { line.write(encode(input)); }

  /**
   * One sample into a line being held (a delay's Freeze): `keep`, what the line holds a whole
   * loop back, written again untouched, crossed over to from `input` by `hold` (0..1).
   */
  void writeHeld(double input, double keep, double hold) {
    if (hold >= 1) { line.write(keep); return; }
    line.write(encode(input) * (1 - hold) + keep * hold);
  }

  /** What `input` is stored as: the clean line's sample, a bucket's charge or a chip's word. */
  double encode(double input) {
    if (mode == 0) return input;
    const double x = carried(input);
    if (mode == 1) {
      // The compressor listens to its own output, so it and the expander track through a decay.
      const double f = pre.next(x, 0);
      const double c = (f * kBbdRef) / std::fmax(kBbdFloor, env);
      const double level = std::fabs(c);
      env += (level - env) * (level > env ? attack : release);
      // The saturation, made up so the round trip is unity on average (see the browser's).
      const double e = kBbdDrive * env;
      return (softClip(c * kBbdDrive) / kBbdDrive) * (1 + kBbdMakeup * e * e);
    }
    const double f = fixedPre.next(x, 0);
    phase += step;
    if (phase >= 1) { phase -= 1; held = word(f); }
    return held;
  }

  /**
   * A sample as the chip stores it: a sign and seven bits of size, rounded up or down at random
   * with the chance of up its fraction, and under kLofiDead of a step rounded down to nothing.
   */
  double word(double x) {
    const double y = softClip(x);
    const bool negative = y < 0;
    const double scaled = (negative ? -y : y) * kLofiLevels;
    int size = static_cast<int>(std::floor(scaled));
    if (static_cast<double>(random()) / 4294967296.0 < scaled - size && scaled >= kLofiDead) size += 1;
    return (negative ? -size : size) / kLofiLevels;
  }

  /** What lost charge does to a word as it is read, as the change it makes: heard, not fed back. */
  double damage(double raw) {
    const bool negative = raw < 0;
    int size = static_cast<int>(std::fmin(kLofiLevels, std::floor((negative ? -raw : raw) * kLofiLevels + 0.5)));
    const int was = negative ? -size : size;
    for (int bit = 0; bit < 7; ++bit) {
      if (static_cast<double>(random()) / 4294967296.0 < errors) size &= ~(1 << bit);
    }
    const bool positive = !negative || static_cast<double>(random()) / 4294967296.0 < errors;
    return ((positive ? size : -size) - was) / kLofiLevels;
  }

  /**
   * The line `length` samples back (at least one), through `tap`'s read side: what goes round a
   * loop. What is heard is `tap.heard`, the same but for a lofi line's lost charge.
   */
  double read(double length, ClockedTap& tap) {
    const double raw = line.readHermite(length);
    if (mode == 1) {
      tap.post.follow(pre);
      const double noise = (static_cast<double>(random()) / 2147483648.0 - 1) * hiss * gate;
      const double y = tap.post.next(raw + noise, 0);
      const double level = std::fabs(y);
      tap.env += (level - tap.env) * (level > tap.env ? attack : release);
      tap.heard = y * std::fmin(kBbdExpandMax, tap.env / kBbdRef);
      return tap.heard;
    }
    if (mode == 2) {
      const double y = tap.fixed.next(raw, 0);
      tap.heard = errors > 0 ? y + tap.crunch.next(damage(raw), 0) : y;
      return y;
    }
    tap.heard = raw;
    return raw;
  }

  double read(double length) { return read(length, main); }

  /** The clock leaking into the output, a square at the clock: lofi only, below its rating. */
  double whine() const {
    if (mode != 2) return 0;
    const double level = leak * gate;
    return phase < 0.5 ? level : -level;
  }
};

}  // namespace pd_own
