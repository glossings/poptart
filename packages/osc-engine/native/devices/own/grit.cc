// The Grit effect: noise that follows the signal, a smear around every partial, then drive, crush
// and compression, in that order.
//
// Translated line for line from web-engine/src/devices/grit.mjs, where each stage and where it
// comes from is described.

#include "own/pd-own.h"
#include "own/dsp/biquad.h"
#include "own/dsp/dynamics.h"
#include "own/dsp/filters.h"
#include "own/dsp/hiss.h"
#include "own/dsp/oversample.h"
#include "own/dsp/prng.h"
#include "own/dsp/shapers.h"
#include "pd-own-ids.h"

namespace pd_Grit {

namespace ids = pd_ids::Grit;
using namespace pd_own;

constexpr double kNoiseGain = 0.5;
constexpr double kFollowAttackMs = 1;
constexpr double kNoiseQ = 0.7;
constexpr double kPinkGain = 2.4 / kPinkRms;
constexpr double kDustHz = 1000;
constexpr double kSmearGain = 1.5;
constexpr double kTiltDb = 12;
constexpr double kCrushBitsTop = 16;
constexpr double kCrushBitsBottom = 2;
constexpr double kCrushRateTop = 24000;
constexpr double kCrushRateBottom = 1000;
constexpr double kCrushJitter = 0.3;
constexpr double kCompThresholdDb = -30;
constexpr double kCompRatio = 8;
constexpr double kCompKneeDb = 6;
constexpr double kCompAttackMs = 0.1;
constexpr double kCompReleaseMs = 150;
constexpr double kCompReferenceDb = -12;
constexpr double kDcHz = 8;
constexpr uint32_t kSeed = 0x67726974u;

/** Four-point Hermite between b and c, at `t` in 0..1 (Drone's). */
inline double gritHermite(double a, double b, double c, double d, double t) {
  const double c1 = 0.5 * (c - a);
  const double c2 = a - 2.5 * b + 2 * c - 0.5 * d;
  const double c3 = 0.5 * (d - a) + 1.5 * (b - c);
  return ((c3 * t + c2) * t + c1) * t + b;
}

/** The smear's random line: four points through a Hermite curve, a new point every 1/step samples. */
struct GritLine {
  Prng prng;
  double points[4] = { 0, 0, 0, 0 };
  double at = 0;

  void init(uint32_t seed) { prng.seed = seed; reset(); }

  void reset() {
    prng.reset();
    at = 0;
    for (int q = 0; q < 4; ++q) points[q] = prng.bipolar();
  }

  double next(double step) {
    double t = at + step;
    while (t >= 1) {
      t -= 1;
      points[0] = points[1]; points[1] = points[2]; points[2] = points[3];
      points[3] = prng.bipolar();
    }
    at = t;
    return gritHermite(points[0], points[1], points[2], points[3], t);
  }
};

/** One channel: its follower, noise, smear, band split, oversamplers, hold and coupling. */
struct GritChannel {
  Detector follower;
  Prng noise;
  Pink pink;
  Biquad band;
  GritLine line;
  OnePole split;
  Oversampler over;
  Oversampler dryOver;
  Prng jitter;
  double hold = 0;
  double phase = 0;
  DcBlocker dc;
  double dry[kBlock] = { 0 };
  double pre[kBlock] = { 0 };
  double wet[kBlock] = { 0 };
  double aligned[kBlock] = { 0 };

  void init(double sr, int ch) {
    const uint32_t c = static_cast<uint32_t>(ch);
    follower.init(sr);
    noise.seed = kSeed + c;
    pink.prng.seed = (kSeed ^ 0x70696e6bu) + c;
    line.init((kSeed ^ 0x736d6561u) + c);
    split.init(sr);
    over.setFactor(2);
    dryOver.setFactor(2);
    jitter.seed = (kSeed ^ 0x686f6c64u) + c;
    dc.init(sr, kDcHz);
    reset();
  }

  void reset() {
    follower.reset();
    noise.reset();
    pink.reset();
    band.reset();
    line.reset();
    split.reset();
    over.reset();
    dryOver.reset();
    jitter.reset();
    hold = 0;
    phase = 0;
    dc.reset();
  }
};

/** The noise's gain for a type and a band-pass center: unit RMS out of the band-pass at the follower's full scale. */
inline double gritNoiseGain(int type, double toneHz, double sampleRate) {
  if (type == 1) return kPinkGain;
  const double nyquist = sampleRate / 2;
  const double width = (M_PI / 2) * std::fmax(1.0, toneHz) / kNoiseQ;
  const double white = std::sqrt(3.0) * std::sqrt(nyquist / std::fmin(nyquist, width));
  return type == 2 ? white * std::sqrt(sampleRate / kDustHz) : white;
}

struct Device : pd_own::Device<ids::kCount> {
  GritChannel channels[2];
  Detector detector;
  double lastDecay = -1;
  double lastTone = -1;
  double lastCrossover = -1;
  int lastType = -1;
  double noiseGain = -1;
  double makeup = -1;
  double lastDrive = -1;
  double makeupTo = 1;
  double driveGain[kBlock] = { 0 };
  double tiltLow[kBlock] = { 0 };
  double tiltHigh[kBlock] = { 0 };

  void pd_init(double sr) {
    sampleRate = sr;
    for (int ch = 0; ch < 2; ++ch) channels[ch].init(sr, ch);
    detector.init(sr);
    detector.setTimes(kCompAttackMs, kCompReleaseMs);
    lastDecay = -1;
    lastTone = -1;
    lastCrossover = -1;
    lastType = -1;
    noiseGain = -1;
    makeup = -1;
    lastDrive = -1;
    makeupTo = 1;
  }

  void pd_process(int frames) {
    const double sr = sampleRate;
    const int count = frames;
    const int type = static_cast<int>(clamp(jsRound(p[ids::noisetype]), 0.0, 2.0));
    const int crushMode = static_cast<int>(clamp(jsRound(p[ids::crushmode]), 0.0, 2.0));
    const double decay = p[ids::noisedecay];
    if (decay != lastDecay) {
      for (auto& c : channels) c.follower.setTimes(kFollowAttackMs, decay * 1000);
      lastDecay = decay;
    }
    const double toneHz = p[ids::noisetone];
    if (toneHz != lastTone) {
      for (auto& c : channels) c.band.glideTo(kBandPass, toneHz, 0, kNoiseQ, sr, count);
      lastTone = toneHz;
    }
    const double crossover = p[ids::crossover];
    if (crossover != lastCrossover) {
      for (auto& c : channels) c.split.glideTo(crossover, count);
      lastCrossover = crossover;
    }
    const double noiseTo = gritNoiseGain(type, toneHz, sr);
    if (noiseGain < 0 || type != lastType) noiseGain = noiseTo;
    lastType = type;
    const double noiseFrom = noiseGain;
    const double noiseStep = (noiseTo - noiseFrom) / std::fmax(1.0, count);

    const bool driveMoving = isMoving(ids::drive);
    const bool tiltMoving = isMoving(ids::tilt);
    double lastTilt = 0;
    double low = 1;
    double high = 1;
    for (int i = 0; i < count; ++i) {
      driveGain[i] = driveMoving || i == 0 ? dbToGain(ctl(ids::drive, i)) : driveGain[0];
      const double t = tiltMoving || i == 0 ? ctl(ids::tilt, i) : lastTilt;
      if (i == 0 || t != lastTilt) {
        const double tilt = clamp(t, -1.0, 1.0);
        const double up = dbToGain(kTiltDb * tilt);
        const double down = 1 / up;
        const double norm = 1 / std::sqrt((up * up + down * down) / 2);
        high = up * norm;
        low = down * norm;
        lastTilt = t;
      }
      tiltLow[i] = low;
      tiltHigh[i] = high;
    }
    const double driveEnd = driveGain[count - 1];
    if (driveEnd != lastDrive) {
      makeupTo = autoGainFor(kSoft, driveEnd, 0, 0.5);
      lastDrive = driveEnd;
    }
    if (makeup < 0) makeup = makeupTo;
    const double makeupFrom = makeup;
    const double makeupStep = (makeupTo - makeupFrom) / std::fmax(1.0, count);
    const double* drives = driveGain;
    auto curve = [drives](double v, int i) { return shape(v, kSoft, drives[i], 0, 0.5); };
    auto identity = [](double v, int) { return v; };

    for (int ch = 0; ch < 2; ++ch) {
      GritChannel& c = channels[ch];
      const float* input = ch == 0 ? inL() : inR();
      for (int i = 0; i < count; ++i) {
        const double x = input[i];
        c.dry[i] = x;
        const double step = std::fmin(1.0, std::fmax(0.0, ctl(ids::smearwidth, i)) / sr);
        const double line = c.line.next(step);
        const double smear = clamp(ctl(ids::smear, i), 0.0, 1.0);
        double y = x + smear * kSmearGain * (x * line);
        const double env = c.follower.next(std::fabs(x));
        double source;
        if (type == 2) {
          const double density = kDustHz * std::fmin(1.0, env) / sr;
          source = c.noise.next() < density ? c.noise.bipolar() : 0;
        } else if (type == 1) {
          source = c.pink.next();
        } else {
          source = c.noise.bipolar();
        }
        const double noise = c.band.next(source) * (noiseFrom + noiseStep * i);
        const double amount = clamp(ctl(ids::noise, i), 0.0, 1.0);
        y += amount * kNoiseGain * env * noise;
        const double lo = c.split.next(y);
        c.pre[i] = lo * tiltLow[i] + (y - lo) * tiltHigh[i];
      }
      c.over.process(c.pre, c.wet, count, curve);
      c.dryOver.process(c.dry, c.aligned, count, identity);

      const bool useRate = crushMode != 0;
      const bool useBits = crushMode != 1;
      for (int i = 0; i < count; ++i) {
        const double mk = makeupFrom + makeupStep * i;
        const double amount = clamp(ctl(ids::crush, i), 0.0, 1.0);
        if (!(amount > 0)) { c.wet[i] *= mk; continue; }
        const double v = c.wet[i];
        bool take = true;
        if (useRate) {
          const double target = kCrushRateTop * std::pow(kCrushRateBottom / kCrushRateTop, amount);
          if (target < sr) {
            c.phase += (target * (1 - kCrushJitter * 0.5 * c.jitter.next())) / sr;
            take = c.phase >= 1;
            if (take) c.phase -= std::floor(c.phase);
          }
        }
        if (take) {
          if (useBits) {
            const double bits = kCrushBitsTop - (kCrushBitsTop - kCrushBitsBottom) * amount;
            const double levels = std::pow(2.0, bits - 1);
            const double clamped = v < -1 ? -1 : (v > 1 ? 1 : v);
            c.hold = jsRound(clamped * levels) / levels;
          } else {
            c.hold = v;
          }
        }
        c.wet[i] = c.hold * mk;
      }
    }

    GritChannel& left = channels[0];
    GritChannel& right = channels[1];
    double lastAmount = -1;
    double threshold = 0;
    double ratio = 1;
    double makeupDb = 0;
    float* outLeft = outL();
    float* outRight = outR();
    for (int i = 0; i < count; ++i) {
      const double l = left.wet[i];
      const double r = right.wet[i];
      const double env = detector.next(std::fmax(std::fabs(l), std::fabs(r)));
      const double amount = clamp(ctl(ids::compress, i), 0.0, 1.0);
      double g = 1;
      if (amount > 0) {
        if (amount != lastAmount) {
          threshold = kCompThresholdDb * amount;
          ratio = 1 + (kCompRatio - 1) * amount;
          makeupDb = -gainComputer(kCompReferenceDb, threshold, ratio, kCompKneeDb);
          lastAmount = amount;
        }
        g = dbToGain(gainComputer(dbOf(env), threshold, ratio, kCompKneeDb) + makeupDb);
      }
      const double mix = clamp(ctl(ids::mix, i), 0.0, 1.0);
      const double gain = dbToGain(ctl(ids::output, i));
      const double wetL = left.dc.next(l * g);
      const double wetR = right.dc.next(r * g);
      outLeft[i] = static_cast<float>((left.aligned[i] * (1 - mix) + wetL * mix) * gain);
      outRight[i] = static_cast<float>((right.aligned[i] * (1 - mix) + wetR * mix) * gain);
    }
    noiseGain = noiseTo;
    makeup = makeupTo;
    if (!isPlayable(detector.env)) detector.reset();
    if (count > 0) {
      if (!isPlayable(outLeft[count - 1]) || !isPlayable(left.follower.env)) left.reset();
      if (!isPlayable(outRight[count - 1]) || !isPlayable(right.follower.env)) right.reset();
    }
  }
};

}  // namespace pd_Grit

extern "C" PdAny* pd_make_Grit() { return new PdAdapter<pd_Grit::Device>(); }
