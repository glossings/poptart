// A counter-based random number generator: the n-th number of a stream is a hash of its seed and
// n, so the same stream comes out of both engines sample for sample.
//
// Translated from web-engine/src/dsp/prng.mjs, whose Math.imul and >>> 0 are this uint32_t
// arithmetic.
#pragma once

#include <cstdint>

namespace pd_own {

/** The mixer: 32 bits in, 32 well-scattered bits out. */
inline uint32_t hash32(uint32_t x) {
  x ^= x >> 16;
  x *= 0x7feb352du;
  x ^= x >> 15;
  x *= 0x846ca68bu;
  x ^= x >> 16;
  return x;
}

struct Prng {
  uint32_t seed = 0;
  uint32_t n = 0;

  explicit Prng(uint32_t s = 0) : seed(s) {}
  void reset() { n = 0; }

  uint32_t nextU32() {
    const uint32_t v = hash32(seed + n * 0x9e3779b9u);
    n += 1u;
    return v;
  }

  /** The next number in [0, 1). */
  double next() { return static_cast<double>(nextU32()) / 4294967296.0; }

  /** The next number in [-1, 1). */
  double bipolar() { return next() * 2.0 - 1.0; }
};

}  // namespace pd_own
