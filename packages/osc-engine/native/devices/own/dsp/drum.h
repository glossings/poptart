// The Drum's voice: a struck body and a burst of noise, one hit per voice. Shared by the Drum
// (own/drum.cc), which strikes it with its controls, and the Kit (own/kit.cc), which strikes it
// with the sound a note picks.
//
// Translated from web-engine/src/devices/drum.mjs, which says what the body's modes are, how
// Material moves them and how the noise's bursts are laid out. The same state, the same
// arithmetic in the same order, in double; the parity test holds the two together. A hit is
// struck with a DrumHit, every sound control as it stood at the strike, and keeps it while it
// rings; Level is read per sample through the device's own `level(i)`.
//
// CHARACTER is own/dsp/character.h, applied as drum.mjs says: spread alone, per voice, on the
// body's modes together and on Decay and Drop Time. A moving bend retunes the body per sample, as
// drum.mjs's does. The two FM operators, FM Snap, FM Feedback, FM Noise and the Algorithm are
// drum.mjs's, the same arithmetic in the same order.
#pragma once

#include <cmath>

#include "own/pd-own.h"
#include "own/dsp/adsr.h"
#include "own/dsp/filters.h"
#include "own/dsp/character.h"

namespace pd_drum {

using namespace pd_own;

constexpr int kModes = 6;
constexpr double kBarRatios[kModes] = { 1, 2.76, 5.40, 8.93, 2.65, 2.92 };
constexpr double kBarLevels[kModes] = { 1, 0.45, 0.25, 0.15, 0, 0 };
constexpr double kMembraneRatios[kModes] = { 1, 1.59, 2.14, 2.30, 2.65, 2.92 };
constexpr double kMembraneLevels[kModes] = { 1, 0.25, 0.18, 0.14, 0.1, 0.08 };
constexpr double kGapSec = 0.015;
constexpr int kBursts = 3;
constexpr double kBurstSec = 0.02;
constexpr double kEdgePower = 4;
constexpr double kTailLevel = 0.3;
constexpr double kTailLength = 8;
constexpr double kDriveGain = 12;
constexpr double kDriveBlend = 4;
constexpr double kFmDepth = 6;
constexpr int kFmSnaps = 10;
constexpr double kFmSnap[kFmSnaps] = { 0.25, 0.5, 1, 2, 3, 4, 5, 6, 7, 8 };
constexpr double kFbDepth = 4.5;
const double kFmNoiseGain = std::sqrt(1.5);
constexpr int kAlgSeries = 0;
constexpr int kAlgParallel = 1;
constexpr int kAlgPair = 2;
constexpr unsigned int kFmNoiseSeed = 0x5bd1e995u;
constexpr double kResMakeup = 0.5;
constexpr double kCutoffTop = 20000;
constexpr double kLadderK = 3.99;
constexpr double kFmFull = 0.35;
constexpr double kFmNone = 0.5;
constexpr double kClickSec = 0.003;
constexpr double kClickGain = 1.5;
constexpr double kClickHpMin = 20;
constexpr double kClickLpMax = 20000;
constexpr double kClickPitchSt = 24;
constexpr double kSqrtHalf = 0.7071067811865476;
constexpr double kNoiseRes = 0.3;
constexpr double kBlFull = 0.4;
constexpr double kBlNone = 0.45;
constexpr double kSilent = 1e-5;
constexpr double kLn1000 = 6.907755278982137;
constexpr double kTwoPi = 2 * 3.141592653589793;
constexpr double kMinSec = 0.001;

/** One loaded click: mono frames at the file's own rate, owned by the host. */
struct Sample {
  const float* data = nullptr;
  int frames = 0;
  double sampleRate = 48000.0;
};

/** What a hit is struck with: drum.mjs's DRUM_HIT_FIELDS, in real units. */
struct DrumHit {
  double pitch = 0, material = 1, edge = 0, decay = 0.4, ring = 0, drop = 2;
  double click = 0.2, clickpitch = 0, clickhp = kClickHpMin, clicklp = kClickLpMax;
  double noise = 0.1, noisetone = 3000, noiselength = 0.15, noisetail = 0, stutter = 0;
  double fm = 0, fmratio = 1, cutoff = kCutoffTop, resonance = 0, filtersweep = 0, filterdecay = 0.2;
  double drive = 0;
  double droptime = 0.05, fmdecay = 0.2, fmsnap = 1, fmfeedback = 0, fmnoise = 0, fm2 = 0, fm2ratio = 1, algorithm = 0;
};

/** The body's modes at a Material and an Edge (drum.mjs's drumModes). Returns the loudness gain. */
inline double drumModes(double material, double edge, double* ratios, double* levels) {
  const double m = std::fmin(1.0, std::fmax(0.0, material));
  const double e = kEdgePower * std::fmin(1.0, std::fmax(0.0, edge));
  double sum = 0;
  if (m <= 0.5) {
    const double u = m * 2;
    for (int k = 0; k < kModes; ++k) {
      ratios[k] = kBarRatios[k];
      levels[k] = (k == 0 ? 1.0 : u * kBarLevels[k]) * std::pow(ratios[k], e);
      sum += levels[k] * levels[k];
    }
  } else {
    const double u = (m - 0.5) * 2;
    for (int k = 0; k < kModes; ++k) {
      ratios[k] = kBarRatios[k] * std::pow(kMembraneRatios[k] / kBarRatios[k], u);
      levels[k] = (kBarLevels[k] + u * (kMembraneLevels[k] - kBarLevels[k])) * std::pow(ratios[k], e);
      sum += levels[k] * levels[k];
    }
  }
  return 1 / std::sqrt(sum);
}

/** The bandpassed noise's gain to white noise's loudness (drum.mjs's noiseGain). */
inline double noiseGain(double tone, double sampleRate) {
  const double k = 2 - 1.98 * kNoiseRes;
  const double f = std::fmin(sampleRate * 0.25, std::fmax(20.0, tone));
  return std::sqrt((2 * k) / std::sin((kTwoPi * f) / sampleRate));
}

/** drum.mjs's driveShape: a soft saturator, flat at plus and minus one from three on. */
inline double driveShape(double x) {
  if (x < -3) return -1;
  if (x > 3) return 1;
  const double x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

/** drum.mjs's drive: the dry sound blended into the saturated one over the first quarter. */
inline double drive(double x, double amount) {
  if (!(amount > 0)) return x;
  const double g = 1 + (kDriveGain - 1) * amount;
  const double w = std::fmin(1.0, kDriveBlend * amount);
  return (1 - w) * x + (w * driveShape(g * x)) / driveShape(g);
}

/** A ratio held by FM Snap (drum.mjs's drumSnap): each boundary the geometric mean of its neighbors, by squares. */
inline double drumSnap(double ratio) {
  const double r2 = ratio * ratio;
  int i = 0;
  while (i < kFmSnaps - 1 && r2 >= kFmSnap[i] * kFmSnap[i + 1]) ++i;
  return kFmSnap[i];
}

/** A value held to a float's precision, through a volatile so -ffast-math keeps the rounding. */
inline double held(double x) {
  volatile float v = static_cast<float>(x);
  return v;
}

/** How much of a link's FM is left when its sidebands reach `reach` of the rate (drum.mjs's fmFade). */
inline double fmFade(double reach) {
  return reach <= kFmFull ? 1.0 : (reach >= kFmNone ? 0.0 : (kFmNone - reach) / (kFmNone - kFmFull));
}

/** How much of a sine at `inc` cycles a sample is left (drum.mjs's blFade). */
inline double blFade(double inc) {
  return inc < kBlFull ? 1.0 : (inc >= kBlNone ? 0.0 : (kBlNone - inc) / (kBlNone - kBlFull));
}

/** xorshift32 on an unsigned int: the browser's sequence exactly. */
struct DrumNoise {
  unsigned int state = 1;
  void seed(unsigned int s) { state = s ? s : 1u; }
  double white() {
    unsigned int x = state;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    state = x;
    return static_cast<double>(x) / 2147483648.0 - 1.0;
  }
};

struct Voice {
  double sampleRate = 48000.0;
  double phase[kModes] = { 0 };
  double env[kModes] = { 0 };
  double ratios[kModes] = { 0 };
  double levels[kModes] = { 0 };
  double gains[kModes] = { 0 };
  double burstAt[kBursts] = { 0 };
  DrumNoise rng;
  Svf filter;
  DrumNoise fmRng;
  Svf fmFilter;
  Ladder ladder;
  double note = -1;
  double velocity = 1;
  long long age = 0;
  bool active = false;
  double t = 0;
  double dropEnv = 0, burst = 0, tail = 0;
  int nextBurst = kBursts;
  double tailAt = 0;
  bool tailOn = true;
  double click = 0, lastWhite = 0;
  const Sample* sample = nullptr;
  double spos = 0, sstep = 1;
  bool hpOn = false, lpOn = false;
  double hb0 = 0, hb1 = 0, hb2 = 0, ha1 = 0, ha2 = 0, kLp = 1;
  double hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0, clp = 0;
  // What the hit was struck with (see noteOn).
  double norm = 1, pitch = 0, drop = 0, dropG = 0, clickLevel = 0, mix = 0, toneGain = 1, tailG = 0, burstG = 0;
  double slowLevel = 0, slowG = 0, driveAmount = 0, slow = 0;
  double topRatio = 0;
  double fm = 0, fmRatio = 1, cutoff = kCutoffTop, resonance = 0, sweep = 0, sweepG = 0, sweepEnv = 0, fmPhase = 0;
  double fm2 = 0, fm2Ratio = 1, feedback = 0, fmNoise = 0, fmG = 0, fmEnv = 0, fmPhase2 = 0, fb1 = 0, fb2 = 0;
  double noiseInc = -1, noiseGainV = 0;
  int algorithm = kAlgSeries;
  double gain = 1;
  bool filtered = false;
  const Character* character = nullptr;
  CharacterVoice<1> cv;
  double detune = 0;

  void init(double sr, const Character* ch, int slot) {
    sampleRate = sr;
    character = ch;
    cv.bind(ch, slot);
    detune = 0;
    filter.init(sr);
    fmFilter.init(sr);
    ladder.init(sr);
    note = -1; velocity = 1; age = 0; active = false;
    reset();
  }

  void reset() {
    for (int k = 0; k < kModes; ++k) { phase[k] = 0; env[k] = 0; }
    t = 0;
    dropEnv = 0;
    burst = 0;
    tail = 0;
    slow = 0;
    nextBurst = kBursts;
    tailAt = 0;
    tailOn = true;
    click = 0;
    lastWhite = 0;
    spos = 0;
    hx1 = 0; hx2 = 0; hy1 = 0; hy2 = 0;
    clp = 0;
    sweepEnv = 0;
    fmPhase = 0;
    fmPhase2 = 0;
    fmEnv = 0;
    fb1 = 0;
    fb2 = 0;
    noiseInc = -1;
    noiseGainV = 0;
    filter.reset();
    fmFilter.reset();
    ladder.reset();
  }

  /** Starts a hit struck with `h`; `g` scales the whole hit under Level (the Kit's sound level). */
  void noteOn(double n, double vel, unsigned int seed, const DrumHit& h, const Sample* file, double g = 1) {
    gain = g;
    reset();
    note = n;
    velocity = vel;
    active = true;
    for (int k = 0; k < kModes; ++k) env[k] = 1;
    dropEnv = 1;
    click = 1;
    rng.seed(seed);
    const double sr = sampleRate;
    const bool on = character->on;
    if (on) cv.noteOn(n);
    detune = on ? cv.spreadCents[0] / 100 : 0;
    const double es = on ? cv.envScale[0] : 1;
    norm = drumModes(h.material, h.edge, ratios, levels);
    const double decay = std::fmax(kMinSec, h.decay) * es;
    const double d = decay * sr;
    const double tilt = 1 - std::fmin(1.0, std::fmax(0.0, h.ring));
    for (int k = 0; k < kModes; ++k) gains[k] = std::exp((-kLn1000 * std::pow(ratios[k], tilt)) / d);
    dropG = std::exp(-1 / (std::fmax(kMinSec, h.droptime) * es * sr));
    pitch = h.pitch;
    drop = h.drop;
    clickLevel = h.click;
    sample = file;
    const double st = std::fmin(kClickPitchSt, std::fmax(-kClickPitchSt, h.clickpitch));
    sstep = file ? (file->sampleRate / sr) * std::pow(2.0, st / 12) : 1.0;
    const double floorHz = file ? midiToHz(n + pitch + std::fmax(0.0, drop)) : 0.0;
    const double hpHz = std::fmin(0.45 * sr, std::fmax(floorHz, h.clickhp));
    hpOn = hpHz > kClickHpMin;
    if (hpOn) {
      const double w = (kTwoPi * hpHz) / sr;
      const double cw = std::cos(w);
      const double alpha = std::sin(w) / (2 * kSqrtHalf);
      const double a0 = 1 + alpha;
      hb0 = (1 + cw) / 2 / a0;
      hb1 = -(1 + cw) / a0;
      hb2 = hb0;
      ha1 = (-2 * cw) / a0;
      ha2 = (1 - alpha) / a0;
    }
    const double lpHz = h.clicklp;
    lpOn = lpHz < kClickLpMax;
    kLp = 1 - std::exp((-kTwoPi * std::fmin(0.49 * sr, std::fmax(1.0, lpHz))) / sr);
    mix = std::fmin(1.0, std::fmax(0.0, h.noise));
    const double tone = h.noisetone;
    filter.setCutoff(tone, kNoiseRes);
    toneGain = noiseGain(tone, sr);
    const double snap = std::fmax(kMinSec, h.noiselength);
    tailG = std::exp(-kLn1000 / (snap * sr));
    burstG = std::exp(-kLn1000 / (std::fmin(kBurstSec, snap) * sr));
    const double tl = std::fmin(1.0, std::fmax(0.0, h.noisetail));
    slowLevel = kTailLevel * tl * tl;
    slowG = std::exp(-kLn1000 / (kTailLength * snap * sr));
    driveAmount = std::fmin(1.0, std::fmax(0.0, h.drive));
    fm = kFmDepth * std::fmin(1.0, std::fmax(0.0, h.fm));
    const bool snapped = h.fmsnap >= 0.5;
    fmRatio = snapped ? drumSnap(h.fmratio) : h.fmratio;
    fm2 = std::fmin(1.0, std::fmax(0.0, h.fm2));
    fm2Ratio = snapped ? drumSnap(h.fm2ratio) : h.fm2ratio;
    feedback = kFbDepth * std::fmin(1.0, std::fmax(0.0, h.fmfeedback));
    fmNoise = std::fmin(1.0, std::fmax(0.0, h.fmnoise));
    const double alg = jsRound(h.algorithm);
    algorithm = alg >= kAlgPair ? kAlgPair : (alg >= kAlgParallel ? kAlgParallel : kAlgSeries);
    fmG = std::exp(-kLn1000 / (std::fmax(kMinSec, h.fmdecay) * sr));
    fmEnv = 1;
    fmRng.seed(seed ^ kFmNoiseSeed);
    cutoff = h.cutoff;
    resonance = h.resonance;
    sweep = h.filtersweep;
    sweepG = std::exp(-kLn1000 / (std::fmax(kMinSec, h.filterdecay) * sr));
    sweepEnv = 1;
    filtered = !(cutoff >= kCutoffTop && sweep >= 0);
    if (filtered) tune(cutoff);
    topRatio = 0;
    for (int k = 0; k < kModes; ++k) if (levels[k] > 0 && ratios[k] > topRatio) topRatio = ratios[k];
    const double gap = std::fmin(1.0, std::fmax(0.0, h.stutter)) * kGapSec * sr;
    for (int b = 0; b < kBursts; ++b) burstAt[b] = jsRound(b * gap);
    nextBurst = 0;
    tailAt = jsRound(kBursts * gap);
    tailOn = false;
  }

  /** drum.mjs's tune: the lowpass, with Resonance reaching nearly to oscillation. */
  void tune(double hz) {
    ladder.setCutoff(hz, 0);
    ladder.k = kLadderK * std::fmin(1.0, std::fmax(0.0, resonance));
  }

  /**
   * Renders `count` samples with what the hit was struck with; Level per sample (`level(i)`, the
   * device's control), and the bend per sample while it moves (`bendA`, else null).
   */
  template <class Level>
  void process(float* outL, float* outR, int count, double bend, const float* bendA, const Level& level) {
    const double sr = sampleRate;
    double hz = midiToHz(note + pitch + (bendA ? static_cast<double>(bendA[0]) : bend) + detune);
    const double clickG = std::exp(-kLn1000 / (kClickSec * sr));
    const double clickGain = (sample ? 1.0 : kClickGain) * velocity * clickLevel;

    for (int i = 0; i < count; ++i) {
      if (bendA && i > 0) hz = midiToHz(note + pitch + static_cast<double>(bendA[i]) + detune);
      const double semis = drop * dropEnv;
      dropEnv *= dropG;
      const double f = (hz * (semis > 1e-6 ? std::pow(2.0, semis / 12) : 1.0)) / sr;
      double bend = 0;
      double pair = 0;
      if (fm > 0 || fm2 > 0) {
        const double e = fmEnv;
        const int alg = algorithm;
        const double r1 = fmRatio;
        const double r2 = fm2Ratio;
        const double i2 = kFmDepth * fm2 * e;
        const double top1 = alg == kAlgSeries && fm2 > 0 ? r1 + (i2 + 1) * r2 : r1;
        // With feedback on, the operators step by increments held to a float (drum.mjs).
        const double inc1 = feedback > 0 ? held(f * r1) : f * r1;
        const double inc2 = feedback > 0 ? held(f * r2) : f * r2;
        double o1 = 0;
        double index = 0;
        if (fm > 0) {
          index = fm * e;
          double arg = kTwoPi * fmPhase;
          if (feedback > 0) arg += feedback * 0.5 * (fb1 + fb2);
          if (alg == kAlgSeries && fm2 > 0) {
            arg += i2 * fmFade(f * top1) * std::sin(kTwoPi * fmPhase2);
          }
          o1 = std::sin(arg);
          // Kept to a float's precision (drum.mjs).
          fb2 = fb1;
          fb1 = held(o1);
          if (fmNoise > 0) {
            const double inc = f * r1;
            if (inc != noiseInc) {
              noiseInc = inc;
              fmFilter.setCutoff(inc * sr, kNoiseRes);
              noiseGainV = noiseGain(inc * sr, sr) * kFmNoiseGain;
            }
            const double nz = fmFilter.next(fmRng.white(), 2) * noiseGainV;
            o1 = (1 - fmNoise) * o1 + fmNoise * nz;
          }
          bend = index * fmFade(f * (topRatio + (index + 1) * top1)) * o1;
          fmPhase += inc1;
          if (fmPhase >= 1) fmPhase -= std::floor(fmPhase);
        }
        if (fm2 > 0) {
          if (alg == kAlgParallel) {
            bend += i2 * fmFade(f * (topRatio + (i2 + 1) * r2)) * std::sin(kTwoPi * fmPhase2);
          } else if (alg == kAlgPair) {
            const double pm = index > 0 ? index * fmFade(f * (r2 + (index + 1) * top1)) * o1 : 0.0;
            pair = fm2 * e * blFade(f * r2) * std::sin(kTwoPi * fmPhase2 + pm);
          }
          fmPhase2 += inc2;
          if (fmPhase2 >= 1) fmPhase2 -= std::floor(fmPhase2);
        }
        fmEnv = e * fmG;
      }
      double body = 0;
      for (int k = 0; k < kModes; ++k) {
        if (levels[k] > 0) {
          const double inc = f * ratios[k];
          const double bl = blFade(inc);
          if (bl > 0) body += levels[k] * env[k] * bl * std::sin(kTwoPi * phase[k] + bend);
          phase[k] += inc;
          if (phase[k] >= 1) phase[k] -= std::floor(phase[k]);
        }
        env[k] *= gains[k];
      }

      while (nextBurst < kBursts && t >= burstAt[nextBurst]) {
        burst = 1;
        ++nextBurst;
      }
      if (!tailOn && t >= tailAt) {
        tail = 1;
        slow = 1;
        tailOn = true;
      }
      const double w = rng.white();
      const double stages = tail + slowLevel * slow;
      const double lv = burst > stages ? burst : stages;
      const double noise = filter.next(w, 2) * toneGain * lv;
      burst *= burstG;
      tail *= tailG;
      slow *= slowG;
      double clk = 0;
      if (sample) {
        const float* d = sample->data;
        const int len = sample->frames;
        if (spos < len) {
          const long long k = static_cast<long long>(std::floor(spos));
          const double fr = spos - static_cast<double>(k);
          const double a = d[k];
          const double b = k + 1 < len ? static_cast<double>(d[k + 1]) : 0.0;
          clk = a + (b - a) * fr;
          spos += sstep;
        }
      } else {
        clk = (w - lastWhite) * click;
        click *= clickG;
      }
      lastWhite = w;
      if (hpOn) {
        const double y = hb0 * clk + hb1 * hx1 + hb2 * hx2 - ha1 * hy1 - ha2 * hy2;
        hx2 = hx1; hx1 = clk;
        hy2 = hy1; hy1 = y;
        clk = y;
      }
      if (lpOn) {
        clp += kLp * (clk - clp);
        clk = clp;
      }
      t = t + 1;

      double x = ((1 - mix) * norm * body + (1 - mix) * pair + mix * noise + clickGain * clk) * velocity;
      if (filtered) {
        if (sweep != 0) tune(cutoff * std::pow(2.0, (sweep * sweepEnv) / 12));
        x = ladder.next(x) * (1 + kResMakeup * ladder.k);
      }
      sweepEnv *= sweepG;
      const double v = drive(x, driveAmount) * level(i) * gain;
      outL[i] = static_cast<float>(outL[i] + v);
      outR[i] = static_cast<float>(outR[i] + v);
    }

    if (!isPlayable(filter.ic1 + filter.ic2 + phase[0] + env[0] + hy1 + clp)) {
      reset();
      active = false;
      return;
    }
    const bool ringing = filtered && std::fabs(ladder.s[0]) + std::fabs(ladder.s[1]) + std::fabs(ladder.s[2]) + std::fabs(ladder.s[3]) >= kSilent;
    const bool clicking = (sample ? spos < sample->frames : click >= kSilent) || std::fabs(hy1) + std::fabs(clp) >= kSilent;
    const bool pairing = algorithm == kAlgPair && fm2 * fmEnv >= kSilent;
    if (tailOn && env[0] < kSilent && !pairing && tail < kSilent && slowLevel * slow < kSilent && burst < kSilent && !clicking && !ringing) active = false;
  }
};

}  // namespace pd_drum
