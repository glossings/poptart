// Hiss: pinkish noise at a level in dBFS RMS, one independent stream per channel, off at and
// below -120 dBFS.
//
// Translated line for line from web-engine/src/dsp/hiss.mjs.
#pragma once

#include <cmath>
#include <cstdint>

#include "own/dsp/prng.h"

namespace pd_own {

constexpr uint32_t kHissSeed = 0x68697373u;
constexpr double kHissOffDb = -120;
constexpr double kPinkRms = 1.719676;

struct Pink {
  Prng prng;
  double b0 = 0, b1 = 0, b2 = 0;

  void reset() { prng.reset(); b0 = 0; b1 = 0; b2 = 0; }

  double next() {
    const double x = prng.bipolar();
    b0 = 0.99765 * b0 + x * 0.0990460;
    b1 = 0.96300 * b1 + x * 0.2965164;
    b2 = 0.57000 * b2 + x * 1.0526913;
    return b0 + b1 + b2 + x * 0.1848;
  }
};

struct Hiss {
  Pink pink[2];
  double db = kHissOffDb;
  double gain = 0;

  Hiss() {
    pink[0].prng.seed = kHissSeed;
    pink[1].prng.seed = kHissSeed + 1u;
  }

  void reset() { for (auto& p : pink) p.reset(); }

  void set(double dbIn) {
    if (dbIn == db) return;
    if (db <= kHissOffDb) reset();
    db = dbIn;
    gain = dbIn <= kHissOffDb ? 0 : std::pow(10.0, dbIn / 20.0) / kPinkRms;
  }

  bool active() const { return db > kHissOffDb; }

  void process(int ch, double* buf, int count) {
    if (!active()) return;
    for (int i = 0; i < count; ++i) buf[i] += pink[ch].next() * gain;
  }
};

}  // namespace pd_own
