// Gain-compensated saturation: tanh(k (x + e x^2)) / k, mostly odd-order and level-dependent, its
// gain at -18 dBFS RMS divided out, run at twice the sample rate.
//
// Translated line for line from web-engine/src/dsp/saturation.mjs, which says why.
#pragma once

#include <cmath>

#include "own/pd-own.h"
#include "own/dsp/oversample.h"
#include "own/dsp/filters.h"

namespace pd_own {

/** The RMS level the stage is level-neutral at: -18 dBFS. */
inline double saturationLevel() { return std::pow(10.0, -18.0 / 20.0); }
constexpr double kSaturationK = 8.2;
constexpr double kSaturationE = 0.063;
constexpr double kSaturationDcHz = 1.0;

inline double saturate(double x, double k, double e) { return std::tanh(k * (x + e * x * x)) / k; }

/** The curve's RMS gain on Gaussian noise at `level` RMS, its mean taken off. */
inline double saturationGain(double k, double e, double level) {
  const int steps = 1600;
  const double dz = 16.0 / steps;
  double m1 = 0, m2 = 0, w = 0;
  for (int i = 0; i <= steps; ++i) {
    const double z = -8 + i * dz;
    const double p = std::exp(-0.5 * z * z);
    const double y = saturate(z * level, k, e);
    m1 += p * y;
    m2 += p * y * y;
    w += p;
  }
  m1 /= w;
  m2 /= w;
  return std::sqrt(std::fmax(0.0, m2 - m1 * m1)) / level;
}

struct Saturation {
  Oversampler os[2];
  DcBlocker dc[2];
  double drive = 0, k = 0, e = 0, comp = 1;

  void init(double sampleRate) {
    for (auto& o : os) o.setFactor(2);
    for (auto& d : dc) d.init(sampleRate, kSaturationDcHz);
  }

  void reset() {
    for (auto& o : os) o.reset();
    for (auto& d : dc) d.reset();
  }

  void setDrive(double driveIn) {
    const double d = std::fmax(0.0, driveIn);
    if (d == drive) return;
    if (drive == 0) reset();
    drive = d;
    if (d == 0) return;
    k = kSaturationK * d;
    e = kSaturationE * d;
    comp = 1.0 / saturationGain(k, e, saturationLevel());
  }

  bool active() const { return drive > 0; }

  void process(int ch, double* buf, int count) {
    if (drive == 0) return;
    const double kk = k, ee = e, cc = comp;
    os[ch].process(buf, buf, count, [kk, ee, cc](double x, int) { return saturate(x, kk, ee) * cc; });
    for (int i = 0; i < count; ++i) buf[i] = dc[ch].next(buf[i]);
  }
};

}  // namespace pd_own
