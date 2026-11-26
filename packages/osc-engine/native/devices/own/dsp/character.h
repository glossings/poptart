// The voice half of character(): what makes every synth's voices behave like analog voices -
// drift, spread, tracking and free-running phase.
//
// Translated line for line from web-engine/src/dsp/character.mjs, which says what each of them
// is, how big, and why it is hashed rather than drawn. The integers are the same integers (the
// browser's Math.imul is a 32-bit multiply on unsigned ints here), and the arithmetic on them is
// in double in the same order, so the parity test holds a synth with character on to the same
// tolerance as one without.
//
// APPLYING IT TO A SYNTH, as analog.cc does:
//
//   1. The device owns one Character, sized for the sample rate in pd_init, and takes the engine's
//      word through the hook the adapter finds (pd-device.h's PdTakesCharacter):
//        Character character;                         // character.init(sr) in pd_init
//        void pd_character(unsigned int seed, double drift, double spread, double tracking) {
//          character.set(seed, drift, spread, tracking);
//        }
//   2. Each voice owns a CharacterVoice<N>, N its oscillators, bound to its slot when it is made:
//        CharacterVoice<2> cv;                        // cv.bind(&character, slot)
//   3. At note on, when character.on: cv.noteOn(note), then a phase is cv.phase(o, hz, fallback).
//   4. Per sample, when character.on: cv.tick(note), and cv.cents[o] / 100 added to oscillator o's
//      pitch in semitones (cv.skip(n, note) once a call for a synth that sets its pitch per call).
//   5. A filter's cutoff times cv.cutoffRatio[f], an envelope's times times cv.envScale[e].
//   The drums read cv.spreadCents[o] and cv.envScale[e] after cv.noteOn(note), and never tick.
#pragma once

#include <cmath>

namespace pd_own {

constexpr int kCharacterPeriod = 64;
constexpr double kCharacterMax = 4;
constexpr double kCharacterDriftCents = 1;
constexpr double kCharacterDriftHz[3] = { 0.03, 0.12, 0.48 };
constexpr double kCharacterDriftSmoothHz = 2;
constexpr double kCharacterSpreadTuneCents = 1.5;
constexpr double kCharacterSpreadCutoffCents = 25;
constexpr double kCharacterSpreadEnv = 0.03;
constexpr double kCharacterTrackHighCents = -3;
constexpr double kCharacterTrackLowCents = 2;
constexpr double kCharacterTrackNote = 60;
constexpr double kCharacterTrackSpan = 36;
constexpr double kCharacterFreeHz = 150;
constexpr int kCharacterFilters = 4;
constexpr int kCharacterEnvelopes = 8;

constexpr unsigned int kCharacterLaneDrift = 16;
constexpr unsigned int kCharacterLaneTune = 1u << 20;
constexpr unsigned int kCharacterLaneCutoff = 2u << 20;
constexpr unsigned int kCharacterLaneEnv = 3u << 20;
constexpr unsigned int kCharacterLanePhase = 4u << 20;
constexpr unsigned int kCharacterFirstStep = 4;

inline double characterClamp(double x) {
  return std::isfinite(x) ? (x < 0 ? 0 : (x > kCharacterMax ? kCharacterMax : x)) : 0;
}

inline unsigned int characterMix(unsigned int h) {
  h ^= h >> 16;
  h *= 0x7feb352du;
  h ^= h >> 15;
  h *= 0x846ca68bu;
  h ^= h >> 16;
  return h;
}

inline unsigned int characterHash(unsigned int seed, unsigned int slot, unsigned int lane, unsigned int step) {
  unsigned int h = characterMix(seed ^ ((slot + 1u) * 0x9e3779b9u));
  h = characterMix(h ^ ((lane + 1u) * 0x85ebca6bu));
  return characterMix(h ^ step);
}

inline double characterBipolar(unsigned int seed, unsigned int slot, unsigned int lane, unsigned int step) {
  return static_cast<double>(characterHash(seed, slot, lane, step)) / 2147483648.0 - 1.0;
}

inline double characterTrackCents(double note) {
  const double x = (note - kCharacterTrackNote) / kCharacterTrackSpan;
  const double a = (kCharacterTrackHighCents - kCharacterTrackLowCents) / 2;
  const double b = (kCharacterTrackHighCents + kCharacterTrackLowCents) / 2;
  return a * x + b * x * x;
}

struct Character {
  unsigned int seed = 0;
  double drift = 0, spread = 0, tracking = 0;
  bool on = false;
  bool free = false;
  int version = 0;
  double poleK[3] = { 0, 0, 0 };
  double poleGain[3] = { 0, 0, 0 };
  double smoothK = 0;
  double driftNorm = 0;

  void init(double sampleRate) {
    const double steps = sampleRate / kCharacterPeriod;
    for (int k = 0; k < 3; ++k) {
      const double a = 1 - std::exp((-2 * 3.141592653589793 * kCharacterDriftHz[k]) / steps);
      poleK[k] = a;
      poleGain[k] = std::sqrt((3 * (2 - a)) / a);
    }
    smoothK = 1 - std::exp((-2 * 3.141592653589793 * kCharacterDriftSmoothHz) / steps);
    double kept = 0;
    for (int k = 0; k < 3; ++k) kept += kCharacterDriftSmoothHz / (kCharacterDriftSmoothHz + kCharacterDriftHz[k]);
    driftNorm = 1 / std::sqrt(kept);
  }

  void set(unsigned int s, double d, double sp, double t) {
    if (s != seed) {
      seed = s;
      ++version;
    }
    drift = characterClamp(d);
    spread = characterClamp(sp);
    tracking = characterClamp(t);
    free = drift > 0 || spread > 0;
    on = free || tracking > 0;
  }
};

template <int N>
struct CharacterVoice {
  const Character* character = nullptr;
  unsigned int slot = 0;
  double cents[N] = {};
  double inc[N] = {};
  double poles[N * 3] = {};
  double smooth[N] = {};
  double spreadCents[N] = {};
  double cutoffRatio[kCharacterFilters] = { 1, 1, 1, 1 };
  double envScale[kCharacterEnvelopes] = { 1, 1, 1, 1, 1, 1, 1, 1 };
  int left = 0;
  unsigned int step = kCharacterFirstStep;
  unsigned int notes = 0;
  int version = -1;
  double spreadAt = -1;

  /** Binds the voice to its device's settings and its slot, starting it as a fresh one. */
  void bind(const Character* c, int s) {
    *this = CharacterVoice();
    character = c;
    slot = static_cast<unsigned int>(s);
  }

  void seedFrom() {
    const Character& c = *character;
    version = c.version;
    step = kCharacterFirstStep;
    spreadAt = -1;
    for (int o = 0; o < N; ++o) {
      double sum = 0;
      for (int k = 0; k < 3; ++k) {
        const unsigned int lane = kCharacterLaneDrift + static_cast<unsigned int>(o * 3 + k);
        poles[o * 3 + k] = (characterBipolar(c.seed, slot, lane, 0) + characterBipolar(c.seed, slot, lane, 1)
          + characterBipolar(c.seed, slot, lane, 2));
        sum += poles[o * 3 + k];
      }
      smooth[o] = sum;
    }
  }

  void spreadNow() {
    const Character& c = *character;
    const double s = c.spread;
    if (s == spreadAt) return;
    spreadAt = s;
    for (int o = 0; o < N; ++o) {
      spreadCents[o] = s * kCharacterSpreadTuneCents * characterBipolar(c.seed, slot, kCharacterLaneTune + static_cast<unsigned int>(o), 0);
    }
    for (int f = 0; f < kCharacterFilters; ++f) {
      const double cs = s * kCharacterSpreadCutoffCents * characterBipolar(c.seed, slot, kCharacterLaneCutoff + static_cast<unsigned int>(f), 0);
      cutoffRatio[f] = std::pow(2.0, cs / 1200);
    }
    for (int e = 0; e < kCharacterEnvelopes; ++e) {
      envScale[e] = 1 + s * kCharacterSpreadEnv * characterBipolar(c.seed, slot, kCharacterLaneEnv + static_cast<unsigned int>(e), 0);
    }
  }

  double target(int o, double track) {
    const Character& c = *character;
    double wander = 0;
    if (c.drift > 0) {
      const int base = o * 3;
      for (int k = 0; k < 3; ++k) {
        const double x = characterBipolar(c.seed, slot, kCharacterLaneDrift + static_cast<unsigned int>(base + k), step) * c.poleGain[k];
        poles[base + k] += (x - poles[base + k]) * c.poleK[k];
        wander += poles[base + k];
      }
      smooth[o] += (wander - smooth[o]) * c.smoothK;
      wander = smooth[o] * c.driftNorm * c.drift * kCharacterDriftCents;
    }
    return wander + spreadCents[o] + track;
  }

  void advance(double note) {
    const Character& c = *character;
    if (version != c.version) seedFrom();
    spreadNow();
    const double track = c.tracking > 0 ? c.tracking * characterTrackCents(note) : 0;
    for (int o = 0; o < N; ++o) inc[o] = (target(o, track) - cents[o]) / kCharacterPeriod;
    step += 1u;
    left = kCharacterPeriod;
  }

  void noteOn(double note) {
    advance(note);
    for (int o = 0; o < N; ++o) {
      cents[o] += inc[o] * kCharacterPeriod;
      inc[o] = 0;
    }
    notes += 1u;
  }

  double phase(int o, double hz, double fallback) const {
    const Character& c = *character;
    if (!c.free || !(hz >= kCharacterFreeHz)) return fallback;
    return static_cast<double>(characterHash(c.seed, slot, kCharacterLanePhase + static_cast<unsigned int>(o), notes)) / 4294967296.0;
  }

  void tick(double note) {
    if (left <= 0) advance(note);
    --left;
    for (int o = 0; o < N; ++o) cents[o] += inc[o];
  }

  void skip(int n, double note) {
    int rest = n;
    while (rest > 0) {
      if (left <= 0) advance(note);
      const int take = rest < left ? rest : left;
      for (int o = 0; o < N; ++o) cents[o] += inc[o] * take;
      left -= take;
      rest -= take;
    }
  }
};

}  // namespace pd_own
