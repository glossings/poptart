// Bit depth and sample-rate reduction: a sample-and-hold from a phase accumulator (off at and
// above 48000 Hz), then rounding to a step of 2^(1 - bits) (off at and above 24 bits).
//
// Translated line for line from web-engine/src/dsp/degrade.mjs.
#pragma once

#include <cmath>

namespace pd_own {

constexpr double kBitsOff = 24;
constexpr double kRateOffHz = 48000;

struct Degrade {
  double sampleRate = 48000;
  double bits = kBitsOff;
  double rate = kRateOffHz;
  double step = 0;
  double phase = 1;
  double held[2] = { 0, 0 };

  void init(double sr) { sampleRate = sr; reset(); }
  void reset() { phase = 1; held[0] = 0; held[1] = 0; }

  void set(double bitsIn, double rateHz) {
    if (rateHz != rate && rate >= kRateOffHz) reset();
    bits = bitsIn;
    rate = rateHz;
    step = bitsIn < kBitsOff ? std::pow(2.0, 1.0 - bitsIn) : 0;
  }

  bool active() const { return bits < kBitsOff || rate < kRateOffHz; }

  void process(double* left, double* right, int count) {
    if (rate < kRateOffHz) {
      const double inc = rate / sampleRate;
      for (int i = 0; i < count; ++i) {
        phase += inc;
        if (phase >= 1) {
          phase -= std::floor(phase);
          held[0] = left[i];
          held[1] = right[i];
        }
        left[i] = held[0];
        right[i] = held[1];
      }
    }
    if (step > 0) {
      const double s = step;
      for (int i = 0; i < count; ++i) {
        left[i] = std::floor(left[i] / s + 0.5) * s;
        right[i] = std::floor(right[i] / s + 0.5) * s;
      }
    }
  }
};

}  // namespace pd_own
