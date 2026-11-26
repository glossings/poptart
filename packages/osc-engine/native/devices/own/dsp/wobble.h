// Wow and flutter: one delay the whole stereo signal is read through, moved by a smoothed-random
// wander (wow) and a 4 Hz sine (flutter), each given as the RMS of the pitch deviation in percent.
// The read is a 16-point Kaiser-windowed sinc from a table of 512 fractions.
//
// Translated line for line from web-engine/src/dsp/wobble.mjs, which says why.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

#include "own/pd-own.h"
#include "own/dsp/prng.h"

namespace pd_own {

constexpr uint32_t kWowSeed = 0x776f7721u;
constexpr double kWowStepHz = 6;
constexpr double kWowCornerHz = 1;
constexpr double kWowNorm = 3.532421;
constexpr double kWowSlope = 4.676893;
constexpr double kWowRest = 4;
constexpr double kFlutterHz = 4;
constexpr double kWobbleBase = 8;
constexpr int kFracTaps = 16;
constexpr int kFracPhases = 512;
constexpr double kFracBeta = 6;
constexpr double kWobbleMaxSec = 0.1;
constexpr double kWobbleGlideSec = 0.5;

inline double bessel0(double x) {
  double sum = 1, term = 1;
  for (int k = 1; k < 30; ++k) {
    const double h = x / (2 * k);
    term *= h * h;
    sum += term;
  }
  return sum;
}

/** The read's coefficients: kFracPhases + 1 rows of kFracTaps, each row summing to one. */
inline const double* fractionTable() {
  static double t[(kFracPhases + 1) * kFracTaps];
  static bool ready = false;
  if (!ready) {
    const double norm = bessel0(kFracBeta);
    for (int r = 0; r <= kFracPhases; ++r) {
      const double frac = static_cast<double>(r) / kFracPhases;
      double sum = 0;
      for (int j = 0; j < kFracTaps; ++j) {
        const double x = j - (kFracTaps / 2 - 1) - frac;
        const double sinc = x == 0 ? 1.0 : std::sin(M_PI * x) / (M_PI * x);
        const double u = (x + kFracTaps / 2) / kFracTaps * 2 - 1;
        const double w = bessel0(kFracBeta * std::sqrt(std::fmax(0.0, 1 - u * u))) / norm;
        t[r * kFracTaps + j] = sinc * w;
        sum += sinc * w;
      }
      for (int j = 0; j < kFracTaps; ++j) t[r * kFracTaps + j] /= sum;
    }
    ready = true;
  }
  return t;
}

struct Wobble {
  double sampleRate = 48000;
  int mask = 0;
  std::vector<double> lines[2];
  int w = 0;
  Prng prng{ kWowSeed };
  double a = 0, g = 0;
  int stepFrames = 8000;
  double wowTarget = 0, flutterTarget = 0;
  int countdown = 0;
  double hold = 0, lp1 = 0, lp2 = 0, phase = 0, wowDepth = 0, flutterDepth = 0;
  const double* table = nullptr;
  double coef[kFracTaps] = { 0 };

  /** Allocates: call off the audio thread (pd_init). */
  void init(double sr) {
    sampleRate = sr;
    int size = 4;
    while (size < kWobbleMaxSec * sr + 8) size *= 2;
    mask = size - 1;
    for (auto& l : lines) l.assign(static_cast<size_t>(size), 0.0);
    a = 1 - std::exp((-2 * M_PI * kWowCornerHz) / sr);
    g = 1 - std::exp(-1 / (kWobbleGlideSec * sr));
    stepFrames = jsRoundInt(sr / kWowStepHz);
    table = fractionTable();
    reset();
  }

  void reset() {
    for (auto& l : lines) std::fill(l.begin(), l.end(), 0.0);
    w = 0;
    prng.reset();
    countdown = 0;
    hold = 0;
    lp1 = 0;
    lp2 = 0;
    phase = 0;
    wowDepth = 0;
    flutterDepth = 0;
  }

  bool active() const { return wowTarget > 0 || flutterTarget > 0; }

  void set(double wowPct, double flutterPct) {
    const double wow = std::fmax(0.0, wowPct) / 100 / kWowSlope;
    const double flutter = (std::fmax(0.0, flutterPct) / 100) * M_SQRT2 / (2 * M_PI * kFlutterHz);
    const bool wasActive = active();
    wowTarget = wow;
    flutterTarget = flutter;
    if (!active()) reset();
    else if (!wasActive) reset();
  }

  void process(double* left, double* right, int count) {
    if (!active()) return;
    const double sr = sampleRate;
    const double maxD = mask - 4;
    double* L = lines[0].data();
    double* R = lines[1].data();
    for (int i = 0; i < count; ++i) {
      if (--countdown <= 0) {
        countdown = stepFrames;
        hold = prng.bipolar();
      }
      lp1 += a * (hold - lp1);
      lp2 += a * (lp1 - lp2);
      const double m = lp2 * kWowNorm;
      wowDepth += g * (wowTarget - wowDepth);
      flutterDepth += g * (flutterTarget - flutterDepth);
      phase += kFlutterHz / sr;
      if (phase >= 1) phase -= 1;
      const double sec = wowDepth * (kWowRest + m) + flutterDepth * (1 + std::sin(2 * M_PI * phase));
      double d = kWobbleBase + sec * sr;
      if (d < kWobbleBase) d = kWobbleBase;
      else if (d > maxD) d = maxD;
      L[w] = left[i];
      R[w] = right[i];
      const double pos = w - d;
      const double ipd = std::floor(pos);
      const int ip = static_cast<int>(ipd);
      const double p = (pos - ipd) * kFracPhases;
      const double rowd = std::floor(p);
      const int row = static_cast<int>(rowd);
      const double t = p - rowd;
      const double* r0 = table + row * kFracTaps;
      const double* r1 = r0 + kFracTaps;
      for (int j = 0; j < kFracTaps; ++j) coef[j] = r0[j] + (r1[j] - r0[j]) * t;
      double yl = 0, yr = 0;
      const int from = ip - (kFracTaps / 2 - 1);
      for (int j = 0; j < kFracTaps; ++j) {
        const int k = (from + j) & mask;
        yl += coef[j] * L[k];
        yr += coef[j] * R[k];
      }
      left[i] = yl;
      right[i] = yr;
      w = (w + 1) & mask;
    }
  }
};

}  // namespace pd_own
