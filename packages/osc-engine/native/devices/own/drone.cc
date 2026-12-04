// The Drone synth: a stack of free-running oscillators on every note, tuned into a chord and
// modulating each other, all of it run through a worn delay and a diffuse wash whose output comes
// back round as frequency modulation into every oscillator.
//
// Translated from web-engine/src/devices/drone.mjs, which says how the shapes are band-limited,
// how Cross and Feedback modulate, how a voice swells and moves, how the delay wears each repeat
// and how the loop is kept stable. The same state, the same arithmetic in the same order, in
// double; the parity test holds the two together. The continuous controls are ramped across the
// call from where the last one ended, or read per sample while audio moves them (see
// own/pd-own.h); the switches once a call, where it ends.
//
// CHARACTER is own/dsp/character.h, applied as drone.mjs says: six oscillators (the stack and the
// sub), the filter's cutoff and the swell's times. No free-running phase: these never restart.
// A moving bend is read per sample, as drone.mjs reads it.

#include "own/pd-own.h"
#include "own/dsp/adsr.h"
#include "own/dsp/clockeddelay.h"
#include "own/dsp/filters.h"
#include "own/dsp/character.h"
#include "own/dsp/reverb.h"
#include "pd-own-ids.h"

#include <cmath>
#include <cstring>

namespace pd_Drone {

namespace ids = pd_ids::Drone;
using namespace pd_own;

constexpr int kFirstVoices = 16;
constexpr int kChords = 8;
constexpr double kIntervals[kChords][5] = {
  { 0, 0, 0, 0, 0 },
  { 0, 12, 24, 0, 12 },
  { 0, 7, 12, 19, 24 },
  { 0, 5, 10, 15, 20 },
  { 0, 7, 16, 23, 26 },
  { 0, 7, 15, 22, 26 },
  { 0, 7, 14, 17, 24 },
  { 0, 2, 3, 5, 7 },
};
constexpr int kModes = 3;
constexpr int kBbd = 1;

constexpr int kStack = 5;
constexpr double kSpread[kStack] = { 0, 0.5, -0.5, 0.25, -0.25 };
constexpr double kDriftSemis = 0.25;
constexpr double kDriftStepSec = 1.3;
constexpr double kDriftSmoothSec = 0.6;
constexpr double kChordGlideSec = 0.06;
constexpr double kStackFadeSec = 0.03;
const double kRolloff = std::log(0.01);
constexpr double kKMax = 0.998;
constexpr double kTop = 0.45;
constexpr double kCrossIndex = 1;
constexpr double kFeedbackIndex = 0.6;
constexpr double kLowHz = 220;
constexpr double kLowMin = 0.5;
constexpr double kLowMax = 2.5;
constexpr double kEnvOctaves = 4;
constexpr double kMotionSemis = 0.3;
constexpr double kMotionCross = 0.5;
constexpr double kMotionOctaves = 2;
constexpr double kMotionPan = 0.5;
constexpr int kModulators = 4;
constexpr double kNoiseHz = 3;
constexpr double kNoiseOctaves = 10;
constexpr double kNoiseGain = 1.5;
constexpr double kSubGain = 0.8;
const double kShapeGain[4] = { 1, std::sqrt(1.5), std::sqrt(1.5), std::sqrt(0.5) };
constexpr double kVoiceGain = 0.33;

constexpr double kDelayMaxSec = 2;
constexpr double kDelayFbMax = 0.96;
constexpr double kToneLow = 300;
constexpr double kToneHigh = 16000;
constexpr double kDelayHp = 40;
constexpr double kDelayGlideSec = 0.08;
constexpr double kDelayModSec = 0.0015;
constexpr double kDelaySpread = 0.03;
constexpr double kWow[kModes] = { 0, 0.001, 0.003 };
constexpr double kWowHz[kModes] = { 0.5, 0.43, 0.61 };
constexpr double kFlutterHz = 6.3;
/** 2.2 s at 96 kHz, as a power of two. */
constexpr int kDelayCapacity = 262144;

constexpr double kWashLines[4] = { 1693, 2083, 2617, 3191 };
constexpr double kWashDiffuse[4] = { 142, 107, 379, 277 };
constexpr double kWashRate = 48000;
constexpr double kWashMaxScale = 1.5;
constexpr double kWashDecayLow = 1.5;
constexpr double kWashDecayRatio = 40;
constexpr double kWashDamp = 0.4;
constexpr double kWashIn = 0.5;
constexpr double kWashOut = 0.6;
constexpr double kWashWobble = 0.002;
constexpr double kWashWobbleHz[4] = { 0.13, 0.17, 0.23, 0.29 };
constexpr double kDiffuseGain = 0.6;
constexpr double kShiftSec = 0.06;
constexpr double kShimmerGain = 0.6;
/** The wash's lines at 96 kHz and their longest, and its diffusers'. */
constexpr int kWashCapacity = 16384;
constexpr int kDiffuseCapacity = 1024;
constexpr int kShiftCapacity = 8192;

constexpr double kReturnGain = 1.5;
constexpr double kReturnDcHz = 10;
constexpr double kReturnReleaseSec = 0.2;
constexpr double kQuiet = 1e-6;
constexpr double kQuietSec = 2;
constexpr double kFlush = 1e-20;
constexpr double kTwoPi = 2 * 3.141592653589793;
constexpr double kHalfPi = 0.5 * 3.141592653589793;
constexpr double kPi = 3.141592653589793;

// The ramped controls, in drone.mjs's DRONE_RAMPED order.
constexpr int kRamped[] = {
  ids::shape, ids::sub, ids::cross, ids::feedback, ids::envfm, ids::cutoff, ids::resonance, ids::drive, ids::noise, ids::motion,
  ids::delay_time, ids::delay_feedback, ids::delay_mod, ids::delay_mix, ids::wash, ids::shimmer, ids::width, ids::level,
  ids::morph, ids::open,
};
constexpr int R_SHAPE = 0;
constexpr int R_SUB = 1;
constexpr int R_CROSS = 2;
constexpr int R_FEEDBACK = 3;
constexpr int R_ENVFM = 4;
constexpr int R_CUTOFF = 5;
constexpr int R_RESONANCE = 6;
constexpr int R_DRIVE = 7;
constexpr int R_NOISE = 8;
constexpr int R_MOTION = 9;
constexpr int R_DTIME = 10;
constexpr int R_DFEEDBACK = 11;
constexpr int R_DMOD = 12;
constexpr int R_DMIX = 13;
constexpr int R_WASH = 14;
constexpr int R_SHIMMER = 15;
constexpr int R_WIDTH = 16;
constexpr int R_LEVEL = 17;
constexpr int R_MORPH = 18;
constexpr int R_OPEN = 19;
constexpr int kRampCount = 20;

/** The soft clip every loop writes through (drone.mjs's droneClip). */
inline double clip(double x) {
  return x >= 1.5 ? 1.0 : (x <= -1.5 ? -1.0 : x - (4 * x * x * x) / 27);
}

// --- small parts ------------------------------------------------------------------------------

struct DroneRandom {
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

inline double hermite(double a, double b, double c, double d, double t) {
  const double c1 = 0.5 * (c - a);
  const double c2 = a - 2.5 * b + 2 * c - 0.5 * d;
  const double c3 = 0.5 * (d - a) + 1.5 * (b - c);
  return ((c3 * t + c2) * t + c1) * t + b;
}

inline double skewed(double p, double skew) {
  const double u = p < skew ? p / skew : (1 - p) / (1 - skew);
  return u * u * (3 - 2 * u) * 2 - 1;
}

struct Lowpass {
  double z = 0;
  void reset() { z = 0; }
  double next(double x, double a) {
    z += a * (x - z);
    if (z > -kFlush && z < kFlush) z = 0;
    return z;
  }
};

inline double coefficient(double hz, double sr) { return 1 - std::exp((-kTwoPi * hz) / sr); }

struct DroneAllpass {
  DelayLine<kDiffuseCapacity> line;
  int length = 4;
  void init(int len) { length = len; line.init(len + 4); }
  void reset() { line.reset(); }
  double next(double x) {
    const double delayed = line.read(length);
    const double v = x - delayed * kDiffuseGain;
    line.write(v);
    return delayed + v * kDiffuseGain;
  }
};

/** What the delay's feedback path reads once a call. */
struct WearK {
  double toneA = 1, hpA = 1;
};

// --- the delay --------------------------------------------------------------------------------

/** One side of the delay: the shared clocked line and the feedback path around it. */
struct DelaySide {
  ClockedLine<kDelayCapacity> line;
  Lowpass tone, hp;

  void init(double sr, unsigned int seed) {
    line.init(sr, static_cast<int>(std::ceil(kDelayMaxSec * 1.1 * sr)) + 8, seed);
    tone.reset();
    hp.reset();
  }

  void reset() {
    line.reset();
    tone.reset();
    hp.reset();
  }

  double next(double x, double delay, double gain, int mode, const WearK& k) {
    line.setMode(mode);
    line.clock(delay);
    const double r = line.read(delay);
    const double toned = tone.next(r, k.toneA);
    const double fb = toned - hp.next(toned, k.hpA);
    const double w = clip(x + gain * fb);
    line.write(isPlayable(w) ? w : 0.0);
    // What is played is what the line sounds like, and the clock's leak: neither is fed back.
    return line.main.heard + line.whine();
  }
};

// --- the wash ---------------------------------------------------------------------------------

struct Shift {
  DelayLine<kShiftCapacity> line;
  int window = 16;
  double phase = 0, step = 1;
  void init(double sr) {
    const double w = jsRound(kShiftSec * sr);
    window = w > 16 ? static_cast<int>(w) : 16;
    line.init(window + 8);
    phase = 0;
    step = 1.0 / window;
  }
  void reset() { line.reset(); phase = 0; }
  double next(double x) {
    line.write(x);
    phase += step;
    if (phase >= 1) phase -= 1;
    const double p2 = phase < 0.5 ? phase + 0.5 : phase - 0.5;
    const double a = line.readLinear(1 + window * (1 - phase));
    const double b = line.readLinear(1 + window * (1 - p2));
    const double wa = 1 - std::fabs(2 * phase - 1);
    return a * wa + b * (1 - wa);
  }
};

struct Wash {
  double sampleRate = 48000;
  double base[4] = { 0, 0, 0, 0 };
  DelayLine<kWashCapacity> lines[4];
  DroneAllpass diffuseL[4], diffuseR[4];
  Lowpass damp[4];
  Shift shift;
  DcBlocker shiftDc;
  double wobble[4] = { 0, 0, 0, 0 };
  double wobbleStep[4] = { 0, 0, 0, 0 };
  double length[4] = { 0, 0, 0, 0 };
  double gain[4] = { 0, 0, 0, 0 };
  double d[4] = { 0, 0, 0, 0 };
  double out[2] = { 0, 0 };

  void init(double sr) {
    sampleRate = sr;
    const double scale = sr / kWashRate;
    for (int i = 0; i < 4; ++i) {
      base[i] = kWashLines[i] * scale;
      lines[i].init(static_cast<int>(std::ceil(base[i] * kWashMaxScale)) + 8);
      const double l = jsRound(kWashDiffuse[i] * scale);
      const double r = jsRound(kWashDiffuse[i] * 1.13 * scale);
      diffuseL[i].init(l > 4 ? static_cast<int>(l) : 4);
      diffuseR[i].init(r > 4 ? static_cast<int>(r) : 4);
      damp[i].reset();
      wobble[i] = 0;
      wobbleStep[i] = kWashWobbleHz[i] / sr;
    }
    shift.init(sr);
    shiftDc.init(sr, 30);
    shiftDc.reset();
  }

  void reset() {
    for (auto& l : lines) l.reset();
    for (auto& a : diffuseL) a.reset();
    for (auto& a : diffuseR) a.reset();
    for (auto& x : damp) x.reset();
    shift.reset();
    shiftDc.reset();
  }

  void setSize(double size) {
    const double s = std::fmin(1.0, std::fmax(0.0, size));
    const double scale = 0.6 + 0.9 * s;
    const double decay = kWashDecayLow * std::pow(kWashDecayRatio, s);
    for (int i = 0; i < 4; ++i) {
      length[i] = base[i] * scale;
      gain[i] = std::pow(10.0, (-3 * length[i]) / (decay * sampleRate));
    }
  }

  void next(double inL, double inR, double shimmer, double width) {
    double l = inL * kWashIn;
    double r = inR * kWashIn;
    for (int i = 0; i < 4; ++i) {
      l = diffuseL[i].next(l);
      r = diffuseR[i].next(r);
    }
    for (int i = 0; i < 4; ++i) {
      wobble[i] += wobbleStep[i];
      if (wobble[i] >= 1) wobble[i] -= 1;
      const double len = length[i] * (1 + kWashWobble * std::sin(kTwoPi * wobble[i]));
      d[i] = damp[i].next(lines[i].readLinear(len), kWashDamp);
    }
    const double sum = 0.5 * (d[0] + d[1] + d[2] + d[3]);
    const double shifted = shiftDc.next(shift.next(sum * 0.5));
    const double keep = 1 - 0.5 * shimmer;
    const double add = shimmer * kShimmerGain * shifted;
    const double h0 = sum;
    const double h1 = 0.5 * (d[0] - d[1] + d[2] - d[3]);
    const double h2 = 0.5 * (d[0] + d[1] - d[2] - d[3]);
    const double h3 = 0.5 * (d[0] - d[1] - d[2] + d[3]);
    const double w0 = clip(gain[0] * (keep * h0 + add) + l);
    const double w1 = clip(gain[1] * (keep * h1 - add) + r);
    const double w2 = clip(gain[2] * (keep * h2 + add) + l);
    const double w3 = clip(gain[3] * (keep * h3 - add) + r);
    lines[0].write(isPlayable(w0) ? w0 : 0.0);
    lines[1].write(isPlayable(w1) ? w1 : 0.0);
    lines[2].write(isPlayable(w2) ? w2 : 0.0);
    lines[3].write(isPlayable(w3) ? w3 : 0.0);
    const double oL = kWashOut * (d[0] + d[2]);
    const double oR = kWashOut * (d[1] + d[3]);
    const double mid = 0.5 * (oL + oR);
    const double side = 0.5 * (oL - oR) * width;
    out[0] = mid + side;
    out[1] = mid - side;
  }
};

// --- the voice --------------------------------------------------------------------------------

/** What every voice reads (drone.mjs's `state`). */
struct Shared {
  double intervals[kStack] = { 0, 0, 0, 0, 0 };
  int stack = 3, type = 0, mode = kBbd;
  double ring = 0;
  double detune = 0, drift = 0, motionRate = 0.04, motionEnd = 0, widthEnd = 0;
  int driftStep = 1;
  double attackStep = 1, releaseStep = 1, fadeK = 1, noiseStep = 0, bend = 0;
  double outL = 0, outR = 0;
};

struct Voice {
  double sampleRate = 48000.0;
  MultiFilter filter;
  DroneRandom random, noiseRandom;
  double note = -1;
  double velocity = 1;
  long long age = 0;
  int holds = 0;
  bool gate = false;
  bool active = false;
  double level = 0, env = 0, pan = 0;
  double phase[kStack], last[kStack], gain[kStack], interval[kStack];
  double drift[kStack], driftMid[kStack], driftTo[kStack], ratio[kStack];
  double k[kStack], asinNorm[kStack], squareK[kStack], squareNorm[kStack];
  double noiseAt[kStack], noisePoints[kStack * 4];
  int driftLeft = 0;
  double subPhase = 0, subOut = 0;
  double modPhase[kModulators], modAt[kModulators], modPoints[kModulators * 4];
  double modRatio[kModulators], modSkew[kModulators], modFrom[kModulators], modStep[kModulators];
  double panL = 0, panR = 0, panLStep = 0, panRStep = 0;
  int from = 0;
  bool fresh = false;
  const Character* character = nullptr;
  CharacterVoice<kStack + 1> cv;

  void init(double sr, const Character* ch, int slot) {
    sampleRate = sr;
    character = ch;
    cv.bind(ch, slot);
    filter.init(sr);
    note = -1; velocity = 1; age = 0; holds = 0; gate = false; active = false;
    level = 0; env = 0; pan = 0;
    for (int i = 0; i < kStack; ++i) {
      phase[i] = last[i] = gain[i] = interval[i] = 0;
      drift[i] = driftMid[i] = driftTo[i] = 0;
      ratio[i] = 1; k[i] = 0; asinNorm[i] = 0; squareK[i] = 0; squareNorm[i] = 0;
      noiseAt[i] = 0;
      for (int q = 0; q < 4; ++q) noisePoints[i * 4 + q] = 0;
    }
    for (int m = 0; m < kModulators; ++m) {
      modPhase[m] = modAt[m] = modRatio[m] = modSkew[m] = modFrom[m] = modStep[m] = 0;
      for (int q = 0; q < 4; ++q) modPoints[m * 4 + q] = 0;
    }
    driftLeft = 0; subPhase = 0; subOut = 0;
    panL = panR = panLStep = panRStep = 0;
    from = 0; fresh = false;
  }

  void start(double n, double vel, unsigned int seed) {
    random.seed(seed);
    noiseRandom.seed(seed ^ 0x9e3779b9u);
    filter.reset();
    level = 0;
    env = 0;
    pan = random.white();
    for (int i = 0; i < kStack; ++i) {
      phase[i] = (random.white() + 1) * 0.5;
      last[i] = 0;
      gain[i] = 0;
      interval[i] = -1;
      drift[i] = random.white();
      driftMid[i] = drift[i];
      driftTo[i] = drift[i];
      noiseAt[i] = 0;
      for (int q = 0; q < 4; ++q) noisePoints[i * 4 + q] = noiseRandom.white();
    }
    driftLeft = 0;
    subPhase = 0;
    subOut = 0;
    for (int m = 0; m < kModulators; ++m) {
      modPhase[m] = (random.white() + 1) * 0.5;
      modAt[m] = 0;
      for (int q = 0; q < 4; ++q) modPoints[m * 4 + q] = random.white();
      modRatio[m] = 1.1 + 0.5 * random.white();
      modSkew[m] = 0.5 + 0.35 * random.white();
      modFrom[m] = 0;
      modStep[m] = 0;
    }
    note = n;
    velocity = vel;
    gate = true;
    active = true;
    fresh = true;
    if (character->on) cv.noteOn(n);
  }

  void retake(double n, double vel) {
    note = n;
    velocity = vel;
    gate = true;
    if (character->on) cv.noteOn(n);
  }

  void noteOff() { gate = false; }

  double modulator(int m) const {
    const int q = m * 4;
    return 0.6 * skewed(modPhase[m], modSkew[m])
      + 0.4 * hermite(modPoints[q], modPoints[q + 1], modPoints[q + 2], modPoints[q + 3], modAt[m]);
  }

  void prepare(int fromAt, int count, const Shared& s) {
    const double sr = sampleRate;
    const int n = count - fromAt;
    from = fromAt;
    driftLeft -= n;
    if (driftLeft <= 0) {
      driftLeft = s.driftStep;
      for (int i = 0; i < kStack; ++i) driftTo[i] = random.white();
    }
    const double dk = 1 - std::exp(-n / (kDriftSmoothSec * sr));
    const double ck = 1 - std::exp(-n / (kChordGlideSec * sr));
    const double hz = midiToHz(note);
    for (int i = 0; i < kStack; ++i) {
      driftMid[i] += (driftTo[i] - driftMid[i]) * dk;
      drift[i] += (driftMid[i] - drift[i]) * dk;
      const double want = s.intervals[i];
      if (interval[i] < 0) interval[i] = want;
      else interval[i] += (want - interval[i]) * ck;
      const double semis = interval[i] + (s.detune * kSpread[i]) / 100 + s.drift * kDriftSemis * drift[i];
      ratio[i] = std::pow(2.0, semis / 12);
      const double kk = std::fmin(kKMax, std::exp((kRolloff * hz * ratio[i]) / (0.5 * sr)));
      k[i] = kk;
      asinNorm[i] = 1 / std::asin(kk);
      squareK[i] = (2 * kk) / (1 - kk * kk);
      squareNorm[i] = 1 / (2 * std::atan(kk));
    }
    const double step = (s.motionRate * n) / sr;
    for (int m = 0; m < kModulators; ++m) {
      const double before = modulator(m);
      const double adv = step * modRatio[m];
      modPhase[m] += adv;
      modPhase[m] -= std::floor(modPhase[m]);
      modAt[m] += adv * 0.7;
      while (modAt[m] >= 1) {
        modAt[m] -= 1;
        const int q = m * 4;
        modPoints[q] = modPoints[q + 1]; modPoints[q + 1] = modPoints[q + 2]; modPoints[q + 2] = modPoints[q + 3];
        modPoints[q + 3] = random.white();
      }
      const double after = modulator(m);
      modFrom[m] = before;
      modStep[m] = n > 0 ? (after - before) / n : 0;
    }
    const double p = std::fmin(1.0, std::fmax(-1.0, s.widthEnd * (0.6 * pan + kMotionPan * s.motionEnd * (modFrom[3] + modStep[3] * n))));
    const double angle = (p + 1) * 0.25 * kPi;
    const double l = std::cos(angle);
    const double r = std::sin(angle);
    if (fresh) {
      panL = l;
      panR = r;
      fresh = false;
    }
    panLStep = n > 0 ? (l - panL) / n : 0;
    panRStep = n > 0 ? (r - panR) / n : 0;
  }

  void finish(int count) {
    const int n = count - from;
    panL += panLStep * n;
    panR += panRStep * n;
  }

  void tick(int j, const double* c, double ret, Shared& s) {
    const double sr = sampleRate;
    const bool on = character->on;
    const double es = on ? cv.envScale[0] : 1;
    if (gate) {
      level += on ? s.attackStep / es : s.attackStep;
      if (level > 1) level = 1;
    } else {
      level -= on ? s.releaseStep / es : s.releaseStep;
      if (level <= 0) {
        level = 0;
        active = false;
        env = 0;
        subOut = 0;
        return;
      }
    }
    const double a = level;
    const double e = a * a * (3 - 2 * a);
    env = e;
    if (on) cv.tick(note);

    const int t = j - from;
    const double motion = c[R_MOTION];
    const double mPitch = modFrom[0] + modStep[0] * t;
    const double mCross = modFrom[1] + modStep[1] * t;
    const double mCut = modFrom[2] + modStep[2] * t;
    const double envfm = c[R_ENVFM];
    const double open = 1 - envfm + envfm * e;

    const double hz = midiToHz(note + s.bend + motion * kMotionSemis * mPitch);
    const double low = std::fmin(kLowMax, std::fmax(kLowMin, std::sqrt(kLowHz / hz)));
    const double cross = c[R_CROSS];
    const double crossIndex = std::fmax(0.0, kCrossIndex * cross * std::sqrt(cross) * low * open * (1 + motion * kMotionCross * mCross));
    const double fbAmt = c[R_FEEDBACK];
    const double fbPhase = kFeedbackIndex * fbAmt * std::sqrt(fbAmt) * low * ret;
    const double shape = std::fmin(3.0, std::fmax(0.0, c[R_SHAPE]));
    const int seg = shape >= 2 ? 2 : (shape >= 1 ? 1 : 0);
    const double blend = shape - seg;
    const double noise = c[R_NOISE] * kNoiseGain;
    const int stack = s.stack;
    const double ring = s.ring;
    const double fade = s.fadeK;
    const double inc = hz / sr;

    double sum = 0;
    double gains = 0;
    for (int i = 0; i < kStack; ++i) {
      const double want = i < stack ? 1 : 0;
      double g = gain[i];
      if (g != want) {
        g += (want - g) * fade;
        if (std::fabs(want - g) < 1e-6) g = want;
        gain[i] = g;
      }
      if (g == 0) { last[i] = 0; continue; }
      gains += g;
      const int partner = (i ^ 1) < stack ? (i ^ 1) : i;
      const int nx = i + 1 < stack ? i + 1 : 0;
      const double src = last[partner] + (last[nx] - last[partner]) * ring;
      double dt = inc * ratio[i];
      if (on) dt *= std::pow(2.0, cv.cents[i] / 1200);
      if (dt > kTop) dt = kTop;
      double ph = phase[i] + dt;
      if (ph >= 1) ph -= 1;
      phase[i] = ph;
      const double theta = kTwoPi * (ph + crossIndex * src + fbPhase);
      const double sn = std::sin(theta);
      const double kk = k[i];
      double w0;
      if (seg == 0) w0 = sn;
      else if (seg == 1) w0 = std::asin(kk * sn) * asinNorm[i];
      else w0 = std::atan2(kk * sn, 1 - kk * std::cos(theta)) * asinNorm[i];
      w0 *= kShapeGain[seg];
      double wave = w0;
      if (blend > 0) {
        double w1;
        if (seg == 0) w1 = std::asin(kk * sn) * asinNorm[i];
        else if (seg == 1) w1 = std::atan2(kk * sn, 1 - kk * std::cos(theta)) * asinNorm[i];
        else w1 = std::atan(squareK[i] * sn) * squareNorm[i];
        wave = w0 + (w1 * kShapeGain[seg + 1] - w0) * blend;
      }
      last[i] = wave;
      double band = 0;
      if (noise > 0) {
        double at0 = noiseAt[i] + s.noiseStep;
        const int q = i * 4;
        double* pts = noisePoints;
        while (at0 >= 1) {
          at0 -= 1;
          pts[q] = pts[q + 1]; pts[q + 1] = pts[q + 2]; pts[q + 2] = pts[q + 3];
          pts[q + 3] = noiseRandom.white();
        }
        noiseAt[i] = at0;
        band = sn * hermite(pts[q], pts[q + 1], pts[q + 2], pts[q + 3], at0);
      }
      sum += g * (wave + noise * band);
    }
    double subInc = inc;
    if (on) subInc *= std::pow(2.0, cv.cents[kStack] / 1200);
    subPhase += subInc * 0.5;
    if (subPhase >= 1) subPhase -= 1;
    const double sub = std::sin(kTwoPi * subPhase);
    subOut = sub * e;
    const double x = (gains > 0 ? sum / std::sqrt(gains) : 0) + c[R_SUB] * kSubGain * sub;

    const double octaves = motion * kMotionOctaves * mCut - envfm * (1 - e) * kEnvOctaves;
    filter.setDrive(c[R_DRIVE]);
    filter.setMorph(c[R_MORPH]);
    filter.setOpen(c[R_OPEN]);
    const double cut = on ? cv.cutoffRatio[0] : 1;
    filter.setCutoff(c[R_CUTOFF] * cut * std::pow(2.0, octaves), c[R_RESONANCE], s.type);
    double y = filter.next(x, s.type);
    if (!isPlayable(y)) {
      filter.reset();
      for (int i = 0; i < kStack; ++i) last[i] = 0;
      y = 0;
    }

    const double out = y * e * velocity * kVoiceGain;
    s.outL += out * (panL + panLStep * t);
    s.outR += out * (panR + panRStep * t);
  }
};

// --- the synth --------------------------------------------------------------------------------

using Base = pd_own::Device<ids::kCount, 2>;

struct Device : Base {
  Pool<Voice> voices;
  Shared shared;
  Character character;
  int voiceCount = 8;
  long long clock = 0;
  unsigned int seed = 1;
  struct Event { int at; int kind; double note; double velocity; };
  Event events[64];
  int eventCount = 0;
  double rampFrom[kRampCount];
  double rampStep[kRampCount];
  bool rampMoving[kRampCount];
  bool primed = false;
  double c[kRampCount];
  DelaySide delayL, delayR;
  Wash wash;
  double wowPhase = 0, flutterPhase = 0;
  double lengthL = -1, lengthR = -1, lengthK = 1;
  DcBlocker returnDc;
  double returnEnv = 0, returnRelease = 0, ret = 0;
  bool awake = false;
  long long quiet = 0, quietFor = 1;
  WearK wearK;
  /** The track's bend (drone.mjs's `bend`), and per sample while it moves (pd_bend_buffer). */
  double bend = 0;
  const float* bendBuf = nullptr;

  void pd_init(double sr) {
    sampleRate = sr;
    character = Character();
    character.init(sr);
    voices.reserve(kFirstVoices, [](Voice&) {});
    int slot = 0;
    for (auto& v : voices) v.init(sr, &character, slot++);
    shared = Shared();
    bend = 0;
    bendBuf = nullptr;
    shared.driftStep = static_cast<int>(jsRound(kDriftStepSec * sr));
    shared.fadeK = 1 - std::exp(-1 / (kStackFadeSec * sr));
    voiceCount = 8;
    clock = 0;
    seed = 1;
    eventCount = 0;
    for (int r = 0; r < kRampCount; ++r) { rampFrom[r] = 0; rampStep[r] = 0; rampMoving[r] = false; c[r] = 0; }
    primed = false;
    delayL.init(sr, 0x6d2b79f5u);
    delayR.init(sr, 0x1b873593u);
    wash.init(sr);
    wowPhase = 0;
    flutterPhase = 0;
    lengthL = -1;
    lengthR = -1;
    lengthK = 1 - std::exp(-1 / (kDelayGlideSec * sr));
    returnDc.init(sr, kReturnDcHz);
    returnDc.reset();
    returnEnv = 0;
    returnRelease = std::exp(-1 / (kReturnReleaseSec * sr));
    ret = 0;
    awake = false;
    quiet = 0;
    quietFor = static_cast<long long>(jsRound(kQuietSec * sr));
    wearK = WearK();
    wearK.hpA = coefficient(kDelayHp, sr);
  }

  void pd_note_on(float note, float velocity) { pd_note_on_at(note, velocity, 0); }
  void pd_note_off(float note) { pd_note_off_at(note, 0); }

  void pd_note_on_at(float note, float velocity, int offset) {
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 1, note, velocity };
  }

  void pd_note_off_at(float note, int offset) {
    if (note < 0) {
      // Every note off at once.
      eventCount = 0;
      for (auto& v : voices) {
        v.holds = 0;
        if (v.active) v.noteOff();
      }
      return;
    }
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 0, note, 0 };
  }

  void pd_bend(float semitones) { bend = isPlayable(semitones) ? semitones : 0.0; }
  void pd_bend_buffer(const float* values) { bendBuf = values; }

  bool pd_work_wanted() { return voices.wanted(); }
  void pd_work() {
    const double sr = sampleRate;
    const Character* ch = &character;
    int slot = voices.size();
    voices.build([sr, ch, &slot](Voice& v) { v.init(sr, ch, slot++); });
  }

  /** character()'s voice half (drone.mjs's setCharacter). */
  void pd_character(unsigned int seed, double drift, double spread, double tracking) {
    character.set(seed, drift, spread, tracking);
  }
  void pd_work_done() { voices.install(); }
  void pd_work_release() { voices.release(); }

  /** A control's value at the END of the call, as the browser's `endOf`. */
  double last(int id, int frames) const {
    return isMoving(id) && frames > 0 ? static_cast<double>(pb[id][frames - 1]) : static_cast<double>(p[id]);
  }

  Voice* allocate(double note) {
    Voice* free = nullptr;
    Voice* oldestReleasing = nullptr;
    Voice* oldest = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      Voice& v = voices[i];
      if (v.active && v.note == note) return &v;
      if (!v.active) { if (!free) free = &v; continue; }
      if (!v.gate && (!oldestReleasing || v.age < oldestReleasing->age)) oldestReleasing = &v;
      if (!oldest || v.age < oldest->age) oldest = &v;
    }
    if (free) return free;
    if (oldestReleasing) return oldestReleasing;
    if (oldest) return oldest;
    return &voices[0];
  }

  void startNote(double note, double velocity, int j, int count) {
    seed = static_cast<unsigned int>(seed * 1664525u + 1013904223u);
    Voice* voice = allocate(note);
    const int holds = voice->active && voice->note == note && voice->gate ? voice->holds + 1 : 1;
    voice->age = clock++;
    if (voice->active) {
      voice->retake(note, velocity);
    } else {
      voice->start(note, velocity, seed);
      voice->prepare(j, count, shared);
    }
    voice->holds = holds;
    awake = true;
    quiet = 0;
  }

  void stopNote(double note) {
    for (auto& v : voices) {
      if (!(v.active && v.note == note && v.gate)) continue;
      if (--v.holds > 0) continue;
      v.holds = 0;
      v.noteOff();
    }
  }

  int activeVoices() {
    int n = 0;
    for (auto& v : voices) if (v.active) ++n;
    return n;
  }

  void prepare(int count) {
    const double sr = sampleRate;
    Shared& s = shared;
    for (int r = 0; r < kRampCount; ++r) {
      const int id = kRamped[r];
      const double end = last(id, count);
      rampMoving[r] = isMoving(id);
      if (!primed) rampFrom[r] = end;
      rampStep[r] = count > 0 ? (end - rampFrom[r]) / count : 0;
    }
    primed = true;
    s.stack = static_cast<int>(std::fmin(kStack, std::fmax(1.0, jsRound(last(ids::stack, count)))));
    const int chord = static_cast<int>(std::fmin(kChords - 1, std::fmax(0.0, jsRound(last(ids::chord, count)))));
    for (int i = 0; i < kStack; ++i) s.intervals[i] = kIntervals[chord][i];
    s.ring = last(ids::ring, count) >= 0.5 ? 1 : 0;
    s.type = static_cast<int>(std::fmin(kFilterModeCount - 1, std::fmax(0.0, jsRound(last(ids::filter_type, count)))));
    s.mode = static_cast<int>(std::fmin(kModes - 1, std::fmax(0.0, jsRound(last(ids::delay_mode, count)))));
    s.detune = last(ids::detune, count);
    s.drift = last(ids::drift, count);
    s.motionRate = last(ids::motion_rate, count);
    s.motionEnd = last(ids::motion, count);
    s.widthEnd = last(ids::width, count);
    s.attackStep = 1 / (std::fmax(0.001, last(ids::attack, count)) * sr);
    s.releaseStep = 1 / (std::fmax(0.001, last(ids::release, count)) * sr);
    s.noiseStep = std::fmin(1.0, (kNoiseHz * std::pow(2.0, kNoiseOctaves * std::fmin(1.0, std::fmax(0.0, last(ids::noise_width, count))))) / sr);
    s.bend = bend;
    WearK& k = wearK;
    const double tone = std::fmin(1.0, std::fmax(0.0, last(ids::delay_tone, count)));
    k.toneA = coefficient(kToneLow * std::pow(kToneHigh / kToneLow, tone), sr);
    wash.setSize(last(ids::size, count));
    // As many voices as asked for, room grown through the work round (see the Analog's).
    const double want = jsRound(last(ids::voices, count));
    const int asked = want < 1 ? 1 : (want > 1e6 ? 1000000 : static_cast<int>(want));
    voices.ask(asked);
    voiceCount = asked < voices.size() ? asked : voices.size();
  }

  void clearLoop() {
    delayL.reset();
    delayR.reset();
    wash.reset();
    returnDc.reset();
    returnEnv = 0;
    ret = 0;
  }

  void loop(double dryL, double dryR, double subMod, float* outl, float* outr, int i) {
    const double sr = sampleRate;
    const int mode = shared.mode;
    const WearK& k = wearK;
    wowPhase += kWowHz[mode] / sr;
    if (wowPhase >= 1) wowPhase -= 1;
    flutterPhase += kFlutterHz / sr;
    if (flutterPhase >= 1) flutterPhase -= 1;
    const double time = std::fmin(kDelayMaxSec, std::fmax(0.001, c[R_DTIME]));
    const double wobble = kWow[mode] * time * (std::sin(kTwoPi * wowPhase) + 0.25 * std::sin(kTwoPi * flutterPhase));
    const double dmod = c[R_DMOD];
    const double smear = dmod * dmod * kDelayModSec * subMod;
    const double spread = kDelaySpread * c[R_WIDTH];
    const double cap = delayL.line.line.mask - 4;
    const double wantL = time * (1 - spread) * sr;
    const double wantR = time * (1 + spread) * sr;
    if (lengthL < 0) { lengthL = wantL; lengthR = wantR; }
    lengthL += (wantL - lengthL) * lengthK;
    lengthR += (wantR - lengthR) * lengthK;
    const double dl = std::fmin(cap, std::fmax(2.0, lengthL + (wobble + smear) * sr));
    const double dr = std::fmin(cap, std::fmax(2.0, lengthR + (wobble - smear) * sr));
    const double gain = kDelayFbMax * std::fmin(1.0, std::fmax(0.0, c[R_DFEEDBACK]));
    const double wetL = delayL.next(dryL, dl, gain, mode, k);
    const double wetR = delayR.next(dryR, dr, gain, mode, k);
    const double mix = std::fmin(1.0, std::fmax(0.0, c[R_DMIX]));
    const double dryG = std::cos(mix * kHalfPi);
    const double wetG = std::sin(mix * kHalfPi);
    const double aL = dryL * dryG + wetL * wetG;
    const double aR = dryR * dryG + wetR * wetG;
    wash.next(aL, aR, std::fmin(1.0, std::fmax(0.0, c[R_SHIMMER])), c[R_WIDTH]);
    const double amount = std::fmin(1.0, std::fmax(0.0, c[R_WASH]));
    const double keepG = std::cos(amount * kHalfPi);
    const double washG = std::sin(amount * kHalfPi);
    double bL = aL * keepG + wash.out[0] * washG;
    double bR = aR * keepG + wash.out[1] * washG;
    if (!isPlayable(bL) || !isPlayable(bR)) {
      clearLoop();
      bL = 0;
      bR = 0;
    }
    const double lvl = c[R_LEVEL];
    // Summed in double and rounded once, as `outL[i] += x` on a Float32Array is.
    outl[i] = static_cast<float>(static_cast<double>(outl[i]) + bL * lvl);
    outr[i] = static_cast<float>(static_cast<double>(outr[i]) + bR * lvl);
    const double x = returnDc.next(clip(0.5 * (bL + bR) * kReturnGain));
    const double ax = x < 0 ? -x : x;
    returnEnv = ax > returnEnv ? ax : returnEnv * returnRelease;
    ret = returnEnv > 1 ? x / returnEnv : x;
    const double loud = (bL < 0 ? -bL : bL) + (bR < 0 ? -bR : bR);
    if (loud < kQuiet) ++quiet;
    else quiet = 0;
  }

  void pd_process(int frames) {
    prepare(frames);
    // In time order, ties in arrival order - a stable sort, as the browser's Array.sort is.
    for (int i = 1; i < eventCount; ++i) {
      const Event e = events[i];
      int j = i - 1;
      while (j >= 0 && events[j].at > e.at) { events[j + 1] = events[j]; --j; }
      events[j + 1] = e;
    }
    float* outl = outL();
    float* outr = outR();
    std::memset(outl, 0, sizeof(float) * static_cast<size_t>(frames));
    std::memset(outr, 0, sizeof(float) * static_cast<size_t>(frames));
    Shared& s = shared;
    for (auto& v : voices) if (v.active) v.prepare(0, frames, s);
    int next = 0;
    for (int i = 0; i < frames; ++i) {
      while (next < eventCount && events[next].at <= i) {
        const Event& e = events[next++];
        if (e.kind == 1) startNote(e.note, e.velocity, i, frames);
        else stopNote(e.note);
      }
      if (!awake) continue;
      for (int r = 0; r < kRampCount; ++r) {
        c[r] = rampMoving[r] ? static_cast<double>(pb[kRamped[r]][i]) : rampFrom[r] + rampStep[r] * i;
      }
      s.bend = bendBuf ? static_cast<double>(bendBuf[i]) : bend;
      s.outL = 0;
      s.outR = 0;
      double subSum = 0;
      double envSum = 0;
      const double r0 = ret;
      for (auto& v : voices) {
        if (!v.active) continue;
        v.tick(i, c, r0, s);
        subSum += v.subOut;
        envSum += v.env;
      }
      const double subMod = subSum / (envSum > 1 ? envSum : 1);
      loop(s.outL, s.outR, subMod, outl, outr, i);
      if (quiet >= quietFor && activeVoices() == 0) awake = false;
    }
    for (auto& v : voices) if (v.active) v.finish(frames);
    for (int r = 0; r < kRampCount; ++r) rampFrom[r] += rampStep[r] * frames;
    for (int r = 0; r < kRampCount; ++r) {
      if (rampMoving[r] && frames > 0) rampFrom[r] = pb[kRamped[r]][frames - 1];
    }
    int kept = 0;
    for (int i = next; i < eventCount; ++i) {
      Event e = events[i];
      e.at = e.at - frames > 0 ? e.at - frames : 0;
      events[kept++] = e;
    }
    eventCount = kept;
  }
};

}  // namespace pd_Drone

extern "C" PdAny* pd_make_Drone() { return new PdAdapter<pd_Drone::Device>(); }
