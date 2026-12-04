// The pitch tracker VocalShift and GrainEcho share: YIN on a decimated mono ring.
//
// Translated from web-engine/src/dsp/yin.mjs, the same arithmetic in the same order: see there.

#pragma once

#include <algorithm>
#include <cstdint>

namespace pd_own {

/** A normalized dip under this is a pitch. */
constexpr double kYinThreshold = 0.15;
/** With no dip under the threshold, the best one still counts as pitched under this. */
constexpr double kYinVoiced = 0.35;

/**
 * The period of the latest 2L samples of `ds` (a ring under `mask`, `m` samples written), in its
 * own samples and between them, from lag `lo` up to `L` - or -1 where there is none: no dip under
 * `voiced`. `cm` (L + 1 long) and `win` (2L long) are scratch: the window is copied out of the
 * ring into `win` first, so the lag loop reads straight through it.
 */
inline double yinLag(const double* ds, int64_t mask, int64_t m, int64_t L, int64_t lo, double* cm,
                     double* win, double voiced = kYinVoiced) {
  const int64_t W = L;
  const int64_t base = m - 2 * L;
  double energy = 0;
  for (int64_t j = 0; j < 2 * L; ++j) {
    const double v = ds[(base + j) & mask];
    win[j] = v;
    energy += v * v;
  }
  if (energy < 1e-8 * 2 * L) return -1;
  cm[0] = 1;
  double running = 0;
  for (int64_t tau = 1; tau <= L; ++tau) {
    double d = 0;
    for (int64_t j = 0; j < W; ++j) {
      const double diff = win[j] - win[j + tau];
      d += diff * diff;
    }
    running += d;
    cm[tau] = running > 0 ? (d * static_cast<double>(tau)) / running : 1;
  }
  int64_t tau = -1;
  for (int64_t t = lo; t <= L; ++t) {
    if (cm[t] < kYinThreshold) {
      while (t + 1 <= L && cm[t + 1] < cm[t]) t += 1;
      tau = t;
      break;
    }
  }
  if (tau < 0) {
    int64_t best = lo;
    for (int64_t t = lo + 1; t <= L; ++t) if (cm[t] < cm[best]) best = t;
    if (!(cm[best] < voiced)) return -1;
    tau = best;
  }
  // Between lags: the bottom of the parabola through the dip and its neighbors.
  double exact = static_cast<double>(tau);
  if (tau > 1 && tau < L) {
    const double a = cm[tau - 1];
    const double b = cm[tau];
    const double c = cm[tau + 1];
    const double den = a - 2 * b + c;
    if (den > 0) exact = static_cast<double>(tau) + std::max(-1.0, std::min(1.0, (0.5 * (a - c)) / den));
  }
  return exact;
}

}  // namespace pd_own
