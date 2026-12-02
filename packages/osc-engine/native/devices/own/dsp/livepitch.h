// A held voice's pitch, moved while it sounds.
//
// Translated from web-engine/src/dsp/livepitch.mjs, which says what it is for: the offset in
// semitones from the note a voice started on, reached by a straight line over kLivePitchSec when
// the scheduler sends the voice a new pitch. The same arithmetic in the same order, in double.
#pragma once

#include <cmath>

namespace pd_own {

/** How long a voice takes to reach a pitch it is sent: the scheduler's poll interval. */
constexpr double kLivePitchSec = 0.03;

struct LivePitch {
  int steps = 1;
  double value = 0;
  double to = 0;
  double step = 0;
  int left = 0;

  void init(double sampleRate) {
    const double n = std::floor(kLivePitchSec * sampleRate + 0.5);
    steps = n < 1 ? 1 : static_cast<int>(n);
    reset();
  }

  /** Back on the note itself: a new note starts there. */
  void reset() {
    value = 0;
    to = 0;
    step = 0;
    left = 0;
  }

  /** Heads for `offset` semitones from the note, from wherever the line has got to. */
  void aim(double offset) {
    if (!std::isfinite(offset)) return;
    to = offset;
    left = steps;
    step = (offset - value) / steps;
  }

  /** One sample along: the offset for this sample. */
  double next() {
    if (left > 0) {
      value += step;
      if (--left == 0) value = to;
    }
    return value;
  }

  /** `count` samples along at once, for a voice that reads its pitch once a block. */
  void skip(int count) {
    if (left <= 0) return;
    if (count >= left) {
      left = 0;
      value = to;
    } else {
      left -= count;
      value = to - step * left;
    }
  }
};

// SWEEP, as livepitch.mjs says: a note's start Sweep semitones off its pitch, multiplied down a
// sample at a time until a thousandth is left at the end of Sweep time.

/** What is left of a sweep at the end of Sweep time. */
constexpr double kSweepLeft = 0.001;
/** Below this, in semitones, a sweep is over and the voice is on its note. */
constexpr double kSweepLand = 1e-6;

/** The factor a sweep is multiplied by each sample, for a Sweep time of `seconds`. */
inline double sweepFactor(double seconds, double sampleRate) {
  return std::exp(std::log(kSweepLeft) / (std::fmax(1e-4, seconds) * sampleRate));
}

/** The next sample's sweep: `sweep` taken down by `factor`, and 0 once it has landed. */
inline double sweepNext(double sweep, double factor) {
  const double taken = sweep * factor;
  return std::fabs(taken) < kSweepLand ? 0 : taken;
}

}  // namespace pd_own
