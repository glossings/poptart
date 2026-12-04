// The filters: a state-variable core, a four-pole ladder, a one-pole tone control, a DC blocker,
// and the multi-mode filter that fronts all of them.
//
// Translated from web-engine/src/dsp/filters.mjs. Both main filters are the topology-preserving
// form rather than the textbook one, for the reason given there: the naive forms' cutoff drifts
// from where it was asked for as it approaches a quarter of the sample rate.
#pragma once

#include <cmath>

#include "own/pd-own.h"
#include "own/dsp/analog.h"
#include "own/dsp/notch-tables.h"

namespace pd_own {

/**
 * Every response the Filter device offers, in panel order. SLOPES ARE SEPARATE ENTRIES: a slope
 * only means anything on the pass modes, so a knob for it would do nothing most of the time.
 *
 * The names are in web-engine/src/dsp/filters.mjs (FILTER_MODES) and the ORDER IS THAT LIST'S -
 * an index here is what a song holds.
 */
enum FilterMode {
  kLowpass6 = 0, kLowpass12, kLowpass24,
  kHighpass6, kHighpass12, kHighpass24,
  kBandpass12, kBandpass24,
  kModeNotch, kModePeak,
  kLadder,
  kComb, kAllpassMode, kFormant, kNotchBank,
  // The circuit models after the ladder, in ANALOG_MODELS' order.
  kModeDiode, kModeSallen, kModeStatevar, kModeCmos, kModeOta, kModePolar, kModeDiodePair,
  kFilterModeCount,
};

/** For each mode, the circuit model it runs, or -1 for the modes that are not one. */
inline int analogOfMode(int mode) {
  switch (mode) {
    case kLadder: return kAnalogLadder;
    case kModeDiode: return kAnalogDiode;
    case kModeSallen: return kAnalogSallen;
    case kModeStatevar: return kAnalogStatevar;
    case kModeCmos: return kAnalogCmos;
    case kModeOta: return kAnalogOta;
    case kModePolar: return kAnalogPolar;
    case kModeDiodePair: return kAnalogDiodePair;
    default: return -1;
  }
}

/**
 * The vowel plane the formant mode moves over (the browser's VOWEL_GRID): rows from closed to
 * open, each back then front, each vowel five peaks as frequency, bandwidth and level in dB.
 * Frequencies and bandwidths from Klatt, "Software for a cascade/parallel formant synthesizer",
 * JASA 67(3), 1980, Tables I and II; levels what that paper's cascade branch gives each peak.
 */
constexpr int kFormantPeaks = 5;
constexpr int kVowelRows = 3;
struct Vowel { double hz[kFormantPeaks]; double bw[kFormantPeaks]; double db[kFormantPeaks]; };
constexpr Vowel kVowelGrid[kVowelRows][2] = {
  { { { 320, 900, 2200, 3300, 3750 }, { 65, 110, 140, 250, 200 }, { 0, -11.1, -29.9, -44.4, -52.0 } },     // oo
    { { 290, 2070, 2960, 3300, 3750 }, { 60, 200, 400, 250, 200 }, { 0, -14.6, -15.3, -13.8, -25.6 } } },  // ee
  { { { 540, 1100, 2300, 3300, 3750 }, { 80, 70, 70, 250, 200 }, { 0, -1.9, -15.0, -34.5, -42.4 } },       // oh
    { { 530, 1680, 2500, 3300, 3750 }, { 60, 90, 200, 250, 200 }, { 0, -4.6, -14.5, -23.6, -32.5 } } },    // eh
  { { { 700, 1220, 2600, 3300, 3750 }, { 130, 70, 160, 250, 200 }, { 0, 3.5, -14.4, -22.6, -31.6 } },      // ah
    { { 620, 1660, 2430, 3300, 3750 }, { 70, 150, 320, 250, 200 }, { 0, -6.6, -16.6, -23.0, -31.6 } } },  // ae
};
/** Where Cutoff leaves the peaks on the table: every decade from it is a third of a decade. */
constexpr double kFormantNeutralHz = 2000.0;
constexpr double kFormantTopHz = 20000.0;
/** The level the bank is trimmed to. */
constexpr double kFormantLevel = 0.11;
/** Where each peak's state saturates, in units of that peak's own level in the trimmed bank. */
constexpr double kFormantHeadroom = 6.0;
/** The narrowest a peak gets, as damping. */
constexpr double kFormantMinDamping = 0.002;

constexpr double kMinCutoffHz = 20.0;

/**
 * The notch bank (the browser's NOTCH_COUNT and what follows it): six notches in series spaced by
 * one ratio - Cutoff the lowest, Morph the ratio, Resonance the width, Drive the level into
 * them and how hard a loud one tightens.
 */
constexpr int kNotchCount = 6;
/** Morph's spacing: a parabola in the log of the ratio through 1.2, 1.61 in the middle, and 2. */
constexpr double kNotchRatioClose = 1.2;
constexpr double kNotchRatioMiddle = 1.61;
constexpr double kNotchRatioOctave = 2.0;
/** Resonance is the width alone, damping exponential from widest to narrowest; every notch is
 *  kNotchDepthDb deep at its center at every Resonance (see the browser's notch-shape.mjs). */
constexpr double kNotchWidest = 2.0;
constexpr double kNotchNarrowest = 0.25;
constexpr double kNotchDepthDb = -60.0;
/** Faded out from the first share of the sample rate, gone at (and never tuned past) the second. */
constexpr double kNotchFadeFrom = 0.4;
constexpr double kNotchTop = 0.45;
/** The most the loudness makeup lifts the bank. */
constexpr double kNotchMaxMakeup = 4.0;
/** Where each notch's band state saturates, as the input level at its frequency that reaches it. */
constexpr double kNotchHeadroom = 8.0;
/** Resonance grab: k' = k(1 - G·q·(e - t)/e) over the threshold t, G = (drive - 1)/7, q = 1 - k/2. */
constexpr double kNotchGrabThreshold = 0.05;
constexpr double kNotchGrabDriveRange = 7.0;
/** Each notch's band-state saturation: exactly linear to half the limit, then bending to it. */
constexpr double kNotchKnee = 0.5;
inline double notchSaturate(double x) {
  const double a = x < 0 ? -x : x;
  if (a <= kNotchKnee) return x;
  const double t = (a - kNotchKnee) / (1 - kNotchKnee);
  const double y = kNotchKnee + ((1 - kNotchKnee) * t) / (1 + t);
  return x < 0 ? -y : y;
}
/** How many points the notch tables (notch-tables.h) have along Resonance and along Morph. */
constexpr int kNotchTablePoints = 17;

/** The ratio between neighboring notches at a Morph of 0..1. */
inline double notchRatio(double morph) {
  const double m = clamp(morph, 0.0, 1.0);
  const double logClose = std::log(kNotchRatioClose);
  const double bend = 2 * (std::log(kNotchRatioClose) + std::log(kNotchRatioOctave) - 2 * std::log(kNotchRatioMiddle));
  const double slope = std::log(kNotchRatioOctave) - std::log(kNotchRatioClose) - bend;
  return std::exp(logClose + m * (slope + m * bend));
}
inline double notchDamping(double r) { return kNotchWidest * std::pow(kNotchNarrowest / kNotchWidest, r); }
/** Every notch's depth, 0..1 of the way to a full notch: sixty decibels is a thousandth left. */
constexpr double kNotchDepth = 0.999;

static_assert(sizeof(kNotchLossTable) / sizeof(double) == kNotchTablePoints * kNotchTablePoints, "notch-tables.h is the wrong size");

/** The loudness makeup for a loss, as a gain, held over eleven octaves (the browser's NOTCH_BAND). */
inline double notchMakeupFor(double loss) {
  return std::fmin(kNotchMaxMakeup, 1 / std::sqrt(std::fmax(1 / (kNotchMaxMakeup * kNotchMaxMakeup), 1 - loss / std::log(2000.0))));
}

/** The power the bank takes out, read bilinearly from kNotchLossTable (the browser's notchLossAt). */
inline double notchLossAt(double r, double m) {
  const int n = kNotchTablePoints;
  const double y = clamp(r, 0.0, 1.0) * (n - 1);
  const double x = clamp(m, 0.0, 1.0) * (n - 1);
  int row = static_cast<int>(std::floor(y));
  int col = static_cast<int>(std::floor(x));
  if (row > n - 2) row = n - 2;
  if (col > n - 2) col = n - 2;
  const double fy = y - row;
  const double fx = x - col;
  const double* t = kNotchLossTable;
  const double top = t[row * n + col] + (t[row * n + col + 1] - t[row * n + col]) * fx;
  const double bottom = t[(row + 1) * n + col] + (t[(row + 1) * n + col + 1] - t[(row + 1) * n + col]) * fx;
  return top + (bottom - top) * fy;
}

/**
 * A topology-preserving state-variable filter: lowpass, highpass, bandpass and notch off the
 * same two integrators, so switching mode costs nothing and never re-tunes the filter.
 */
struct Svf {
  double sampleRate = 48000.0;
  double ic1 = 0, ic2 = 0;
  double g = 0, k = 2, a1 = 0, a2 = 0, a3 = 0;

  void init(double sr) { sampleRate = sr; setCutoff(1000, 0); }
  void reset() { ic1 = 0; ic2 = 0; }

  /** `resonance` is 0..1, mapped so that 1 is just short of self-oscillation. */
  void setCutoff(double hz, double resonance) {
    setDamping(hz, 2.0 - 1.98 * clamp(resonance, 0.0, 1.0));
  }

  /** Tunes to a frequency and a damping `k` (one over the Q) directly. */
  void setDamping(double hz, double damping) {
    const double nyquist = sampleRate * 0.5;
    const double f = std::fmin(nyquist * 0.99, std::fmax(kMinCutoffHz, hz));
    g = std::tan((M_PI * f) / sampleRate);
    k = damping;
    a1 = 1.0 / (1.0 + g * (g + k));
    a2 = g * a1;
    a3 = g * a2;
  }

  /** Takes another filter's tuning, so a stereo pair costs one tangent a sample and not two. */
  void follow(const Svf& o) { g = o.g; k = o.k; a1 = o.a1; a2 = o.a2; a3 = o.a3; }

  /** One sample, in one of the core's four shapes (0 lowpass, 1 highpass, 2 bandpass, 3 notch). */
  double next(double input, int mode) {
    const double v3 = input - ic2;
    const double v1 = a1 * ic1 + a2 * v3;
    const double v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    switch (mode) {
      case 1: return input - k * v1 - v2;    // highpass
      case 2: return v1;                     // bandpass
      case 3: return input - k * v1;         // notch
      default: return v2;                    // lowpass
    }
  }
};

/** A cheap, well-behaved saturator for the ladder's feedback path. */
inline double softClip(double x) {
  if (x < -3) return -1;
  if (x > 3) return 1;
  const double x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

/**
 * A four-pole ladder lowpass with a saturated feedback path, one saturator for the whole loop:
 * the Drum's filter. The Filter device's `ladder` mode is the circuit model in analog.h. The feedback is solved at the loop's input rather
 * than taken a sample late, so the resonance peak lands on the number the cutoff says.
 */
struct Ladder {
  double sampleRate = 48000.0;
  double s[4] = { 0, 0, 0, 0 };
  double G = 0, G4 = 0, k = 0, drive = 1;

  void init(double sr) { sampleRate = sr; setCutoff(1000, 0); }
  void reset() { s[0] = s[1] = s[2] = s[3] = 0; }

  void setCutoff(double hz, double resonance) {
    const double nyquist = sampleRate * 0.5;
    const double f = std::fmin(nyquist * 0.49, std::fmax(kMinCutoffHz, hz));
    const double g = std::tan((M_PI * f) / sampleRate);
    G = g / (1 + g);
    G4 = G * G * G * G;
    // Four is where the linear loop self-oscillates; the top of the knob stops just short of it.
    k = 4.0 * clamp(resonance, 0.0, 1.0) * 0.98;
  }

  void follow(const Ladder& o) { G = o.G; G4 = o.G4; k = o.k; drive = o.drive; }

  double next(double input) {
    // What the four stages would output right now with nothing new at the input.
    const double settled = (1 - G) * (G * G * G * s[0] + G * G * s[1] + G * s[2] + s[3]);
    const double u = softClip((input * drive - k * settled) / (1 + k * G4));
    double x = u;
    for (int i = 0; i < 4; ++i) {
      const double v = (x - s[i]) * G;
      const double y = v + s[i];
      s[i] = y + v;
      x = y;
    }
    return x;
  }
};

/** A one-pole lowpass, used where a filter is a tone control rather than an instrument. */
struct OnePole {
  double sampleRate = 48000.0;
  double a = 1, target = 1, z = 0;
  int steps = 0;

  void init(double sr) { sampleRate = sr; setCutoff(20000); }
  void reset() { z = 0; }

  double coefficient(double hz) const {
    const double nyquist = sampleRate * 0.5;
    const double f = std::fmin(nyquist * 0.99, std::fmax(1.0, hz));
    return 1.0 - std::exp((-2.0 * M_PI * f) / sampleRate);
  }

  void setCutoff(double hz) { a = coefficient(hz); target = a; steps = 0; }

  /** Aims at a corner, reached over `steps` samples - a tone control inside a feedback path. */
  void glideTo(double hz, int inSteps) {
    target = coefficient(hz);
    steps = inSteps > 0 ? inSteps : 0;
    if (steps == 0) a = target;
  }

  double next(double input) {
    if (steps > 0) {
      a += (target - a) / steps;
      steps -= 1;
    }
    z += a * (input - z);
    return z;
  }
};

/**
 * A DC blocker. A waveshaper fed an asymmetric drive puts an offset on its output, and an offset
 * costs headroom on every later stage without being audible itself.
 */
struct DcBlocker {
  double r = 0, x1 = 0, y1 = 0;

  void init(double sampleRate, double cutoffHz = 20.0) {
    // The pole has to be placed in radians per sample, not cycles.
    r = std::fmax(0.0, 1.0 - (2.0 * M_PI * cutoffHz) / sampleRate);
  }
  void reset() { x1 = 0; y1 = 0; }

  double next(double input) {
    const double y = input - x1 + r * y1;
    x1 = input;
    y1 = y;
    return y;
  }
};

/** One first-order allpass: unity gain, a phase turn that sweeps with the coefficient. */
struct Allpass1 {
  double a = 0, x1 = 0, y1 = 0;
  void reset() { x1 = 0; y1 = 0; }
  double next(double x) {
    const double y = a * (x + y1) - x1;
    x1 = x;
    y1 = y;
    return y;
  }
};

/** How long the comb mode's delay line is, in seconds: the lowest note it can be tuned to. */
constexpr double kCombMaxSec = 0.05;
/** How many allpass sections the allpass mode runs. Four is two notches, which is the sound. */
constexpr int kAllpassStages = 4;
/** The comb line, sized for the highest rate a server is likely to run at. */
constexpr int kCombMax = static_cast<int>(kCombMaxSec * 192000.0) + 8;

/**
 * Every filter response behind one interface, so a device switching mode does not switch code.
 * A few hundred bytes of state per channel that is mostly asleep, against one filter that can be
 * any of these without the device knowing which.
 */
/**
 * Below zero the resonance is anti-resonance: a notch at the cutoff, deeper toward -1 (see the
 * browser's filters.mjs). The notch's bandpass is tuned at this resonance, a Q of about one.
 */
constexpr double kDipResonance = 0.5;

struct MultiFilter {
  double sampleRate = 48000.0;
  Svf svf[2];
  AnalogFilter analog;
  double one = 0;        // the one-pole's state, for the 6 dB slopes
  double oneA = 0;
  double apFb = 0;       // what the allpass chain last put out, for its feedback
  float comb[kCombMax] = { 0 };
  int combSize = 0;      // how much of the line this sample rate uses
  int combAt = 0;
  double combLen = 100;
  double combFb = 0;
  Allpass1 allpass[kAllpassStages];
  double apGain = 0;
  // The formant mode: five bandpasses, each one's signed gain and saturation limit, the level
  // into them, and the point on the vowel plane.
  Svf formant[kFormantPeaks];
  double formantGain[kFormantPeaks] = { 0, 0, 0, 0, 0 };
  double formantLimit[kFormantPeaks] = { 1, 1, 1, 1, 1 };
  double formantDrive = 1;
  double front = 0;
  double openness = 0.5;
  double vowelGain[kVowelRows][2][kFormantPeaks] = {};
  // The notch bank: six notch sections, each one's depth, the band states' saturation limit, the
  // makeup gain and how hard they grab.
  Svf notches[kNotchCount];
  double notchDepth[kNotchCount] = { 0, 0, 0, 0, 0, 0 };
  double notchLimit = 1;
  double notchMakeup = 1;
  double notchGain = 1;
  double notchGrab = 0;
  // Anti-resonance: the notch's bandpass and its depth, and the sign the comb's and the
  // allpass's copies are summed with.
  Svf dip;
  double dipDepth = 0;
  double combMix = 1;
  double apMix = 1;

  void init(double sr) {
    sampleRate = sr;
    dip.init(sr);
    dipDepth = 0;
    combMix = 1;
    apMix = 1;
    for (auto& f : svf) f.init(sr);
    analog.init(sr);
    for (auto& f : formant) f.init(sr);
    for (auto& f : notches) f.init(sr);
    for (int r = 0; r < kVowelRows; ++r)
      for (int c = 0; c < 2; ++c)
        for (int i = 0; i < kFormantPeaks; ++i) vowelGain[r][c][i] = std::pow(10.0, kVowelGrid[r][c].db[i] / 20.0);
    combSize = static_cast<int>(std::ceil(kCombMaxSec * sr)) + 4;
    if (combSize > kCombMax) combSize = kCombMax;
    reset();
  }

  void reset() {
    for (auto& f : svf) f.reset();
    analog.reset();
    one = 0;
    apFb = 0;
    for (int i = 0; i < combSize; ++i) comb[i] = 0;
    combAt = 0;
    for (auto& a : allpass) a.reset();
    for (auto& f : formant) f.reset();
    for (auto& f : notches) f.reset();
    dip.reset();
  }

  void setDrive(double value) { analog.setDrive(value); formantDrive = std::fmax(0.0, value); }
  /** The circuits' multimode response, and the formant bank's vowel from back to front. */
  void setMorph(double value) { analog.setMorph(value); front = clamp(value, 0.0, 1.0); }
  /** The formant bank's vowel from closed to open. */
  void setOpen(double value) { openness = clamp(value, 0.0, 1.0); }

  /**
   * The formant bank at a point on the vowel plane (see the browser's MultiFilter#_setFormant):
   * the four vowels round it blended bilinearly, every peak scaled by Cutoff, every bandwidth by
   * Resonance, lifted by the square root of the narrowing and trimmed to one loudness.
   */
  void setFormant(double hz, double resonance) {
    const double scale = std::cbrt(std::fmin(kFormantTopHz, std::fmax(kMinCutoffHz, hz)) / kFormantNeutralHz);
    const double r = clamp(resonance, 0.0, 1.0);
    const double r3 = r * r * r;
    const double narrow = std::pow(2.0, 3 - 5 * r - 3 * r3 * r3);
    const double lift = 1 / std::sqrt(narrow);
    const double x = front;
    const double down = openness * (kVowelRows - 1);
    int row = static_cast<int>(std::floor(down));
    if (row > kVowelRows - 2) row = kVowelRows - 2;
    const double y = down - row;
    const Vowel& a = kVowelGrid[row][0];
    const Vowel& b = kVowelGrid[row][1];
    const Vowel& c = kVowelGrid[row + 1][0];
    const Vowel& d = kVowelGrid[row + 1][1];
    const double* ga = vowelGain[row][0];
    const double* gb = vowelGain[row][1];
    const double* gc = vowelGain[row + 1][0];
    const double* gd = vowelGain[row + 1][1];
    const double wa = (1 - x) * (1 - y);
    const double wb = x * (1 - y);
    const double wc = (1 - x) * y;
    const double wd = x * y;
    double power = 0;
    for (int i = 0; i < kFormantPeaks; ++i) {
      const double center = wa * a.hz[i] + wb * b.hz[i] + wc * c.hz[i] + wd * d.hz[i];
      const double width = wa * a.bw[i] + wb * b.bw[i] + wc * c.bw[i] + wd * d.bw[i];
      const double level = wa * ga[i] + wb * gb[i] + wc * gc[i] + wd * gd[i];
      power += (level * level * width) / (center * center);
      const double k = std::fmin(2.0, std::fmax(kFormantMinDamping, (width * narrow) / center));
      formant[i].setDamping(center * scale, k);
      formantGain[i] = ((i & 1) ? -level : level) * lift;
    }
    const double trim = kFormantLevel / std::sqrt(power);
    for (int i = 0; i < kFormantPeaks; ++i) {
      formantGain[i] *= trim;
      formantLimit[i] = kFormantHeadroom / (formant[i].k * lift * trim);
    }
  }

  /**
   * The notch bank at a cutoff and a resonance, spaced by Morph (the browser's
   * MultiFilter#_setNotches): one damping and depth for every notch, faded at the top, and lifted
   * back by the power it takes out of a sound level in every octave over eleven octaves.
   */
  void setNotches(double hz, double resonance) {
    const double r = clamp(resonance, 0.0, 1.0);
    const double k = notchDamping(r);
    const double depth = kNotchDepth;
    const double ratio = notchRatio(front);
    const double top = sampleRate * kNotchTop;
    const double fadeFrom = sampleRate * kNotchFadeFrom;
    double f = std::fmax(kMinCutoffHz, hz);
    double kept = 0;
    for (int i = 0; i < kNotchCount; ++i) {
      const double fade = f <= fadeFrom ? 1.0 : f >= top ? 0.0 : (top - f) / (top - fadeFrom);
      const double d = depth * fade;
      notchDepth[i] = d;
      kept += d * (2 - d);
      notches[i].setDamping(std::fmin(top, f), k);
      f *= ratio;
    }
    const double loss = (notchLossAt(r, front) * kept) / (kNotchCount * depth * (2 - depth));
    notchMakeup = notchMakeupFor(loss);
    // Drive is the level into the bank, taken back off at its output: it changes how hard the bands
    // saturate and grab, not how loud the passband is.
    notchGain = notchMakeup / std::fmax(1.0, formantDrive);
    notchLimit = kNotchHeadroom / k;
    notchGrab = clamp((formantDrive - 1) / kNotchGrabDriveRange, 0.0, 1.0);
  }

  /** Tunes whichever structure the mode uses. Cheap for the ones it does not. */
  /** The anti-resonance's notch: `depth` 0..1 at `hz`. Starts from rest whenever it comes in. */
  void setDip(double depth, double hz) {
    if (depth > 0) {
      if (dipDepth == 0) dip.reset();
      dip.setCutoff(hz, kDipResonance);
    }
    dipDepth = depth;
  }

  void setCutoff(double hz, double resonance, int mode) {
    // Below zero, the filter as it is at zero with an anti-resonance.
    const double anti = resonance < 0 ? std::fmin(1.0, -resonance) : 0.0;
    if (anti > 0) resonance = 0;
    const double nyquist = sampleRate * 0.5;
    const double f = std::fmin(nyquist * 0.49, std::fmax(kMinCutoffHz, hz));
    const bool turns = mode == kComb || mode == kAllpassMode;
    const bool dips = !turns && mode != kModeNotch && mode != kFormant && mode != kNotchBank;
    setDip(dips ? anti : 0.0, f);
    combMix = 1 - 2 * (turns ? anti : 0.0);
    apMix = combMix;
    // The circuit models run oversampled, so they take their own ceiling rather than this one.
    const int model = analogOfMode(mode);
    if (model >= 0) {
      analog.setModel(model);
      analog.setCutoff(hz);
      analog.setResonance(resonance);
      return;
    }
    switch (mode) {
      case kLowpass6:
      case kHighpass6:
        oneA = 1.0 - std::exp((-2.0 * M_PI * f) / sampleRate);
        return;
      case kComb: {
        // The cutoff IS the comb's pitch: the delay is one period of it. Resonance is the
        // feedback, which is what makes it ring.
        combLen = std::fmin(combSize - 2, std::fmax(2.0, sampleRate / f));
        combFb = clamp(resonance, 0.0, 0.98) * 0.98;
        return;
      }
      case kAllpassMode: {
        const double t = std::tan((M_PI * f) / sampleRate);
        const double a = (t - 1) / (t + 1);
        for (auto& stage : allpass) stage.a = a;
        apGain = clamp(resonance, 0.0, 1.0) * 0.7;
        return;
      }
      case kFormant:
        setFormant(hz, resonance);
        return;
      case kNotchBank:
        setNotches(hz, resonance);
        return;
      default:
        svf[0].setCutoff(f, resonance);
        // THE SECOND SECTION OF A CASCADE TAKES NO RESONANCE: two resonant sections in series
        // multiply their peaks, which is not a filter with a lot of resonance.
        if (mode == kLowpass24 || mode == kHighpass24 || mode == kBandpass24) {
          svf[1].setCutoff(f, 0);
        }
        return;
    }
  }

  void follow(const MultiFilter& o) {
    if (o.dipDepth > 0 && dipDepth == 0) dip.reset();
    dip.follow(o.dip);
    dipDepth = o.dipDepth;
    combMix = o.combMix;
    apMix = o.apMix;
    svf[0].follow(o.svf[0]);
    svf[1].follow(o.svf[1]);
    analog.follow(o.analog);
    oneA = o.oneA;
    combLen = o.combLen;
    combFb = o.combFb;
    for (int i = 0; i < kAllpassStages; ++i) allpass[i].a = o.allpass[i].a;
    apGain = o.apGain;
    for (int i = 0; i < kFormantPeaks; ++i) {
      formant[i].follow(o.formant[i]);
      formantGain[i] = o.formantGain[i];
      formantLimit[i] = o.formantLimit[i];
    }
    formantDrive = o.formantDrive;
    front = o.front;
    openness = o.openness;
    for (int i = 0; i < kNotchCount; ++i) {
      notches[i].follow(o.notches[i]);
      notchDepth[i] = o.notchDepth[i];
    }
    notchLimit = o.notchLimit;
    notchMakeup = o.notchMakeup;
    notchGain = o.notchGain;
    notchGrab = o.notchGrab;
  }

  /** Reads the comb line `len` samples back, interpolated, so a swept pitch glides. */
  double combRead(double len) const {
    const double n = combSize;
    const double at = combAt - len;
    const double wrapped = at - std::floor(at / n) * n;
    const int i = static_cast<int>(std::floor(wrapped));
    const double frac = wrapped - i;
    const double a = comb[i];
    const double b = comb[(i + 1) % combSize];
    return a + (b - a) * frac;
  }

  double next(double x, int mode) {
    const double y = nextRaw(x, mode);
    if (dipDepth == 0) return y;
    // The anti-resonance's notch: the normalized band at the cutoff taken back out.
    return y - dip.next(y, 2) * dip.k * dipDepth;
  }

  double nextRaw(double x, int mode) {
    if (analogOfMode(mode) >= 0) return analog.process(x);
    switch (mode) {
      case kLowpass6:
        one += oneA * (x - one);
        return one;
      case kHighpass6:
        one += oneA * (x - one);
        return x - one;
      case kLowpass24:
        return svf[1].next(svf[0].next(x, 0), 0);
      case kHighpass24:
        return svf[1].next(svf[0].next(x, 1), 1);
      case kBandpass24:
        // Normalized at each stage - see the note on the bandpass below.
        return svf[1].next(svf[0].next(x, 2) * svf[0].k, 2) * svf[1].k;
      case kModePeak: {
        // The bandpass added back to the signal: a resonant lift at the cutoff that leaves
        // everything either side of it alone.
        const double band = svf[0].next(x, 2) * svf[0].k;
        return x + band * (2 - svf[0].k) * 4;
      }
      case kComb: {
        const double read = combRead(combLen);
        const double write = x + read * combFb;
        comb[combAt] = isPlayable(write) ? static_cast<float>(write) : 0.f;
        combAt = (combAt + 1) % combSize;
        // Summed rather than replaced: a comb is a signal against a copy of itself.
        return (x + read * combMix) * 0.5;
      }
      case kAllpassMode: {
        double y = x + apFb * apGain;
        for (auto& stage : allpass) y = stage.next(y);
        apFb = isPlayable(y) ? y : 0;
        return (x + y * apMix) * 0.5;
      }
      case kFormant: {
        // Drive is the level into the peaks, and each peak's first integrator saturates at its
        // limit, so a driven or ringing vowel growls rather than climbing without end.
        const double u = x * formantDrive;
        double y = 0;
        for (int i = 0; i < kFormantPeaks; ++i) {
          Svf& f = formant[i];
          const double v3 = u - f.ic2;
          const double v1 = f.a1 * f.ic1 + f.a2 * v3;
          const double v2 = f.ic2 + f.a2 * f.ic1 + f.a3 * v3;
          const double limit = formantLimit[i];
          f.ic1 = limit * softClip((2 * v1 - f.ic1) / limit);
          f.ic2 = 2 * v2 - f.ic2;
          y += v1 * f.k * formantGain[i];
        }
        return y;
      }
      case kNotchBank: {
        // Each section takes its band out of what the one below left, d of the way to a full
        // notch; the band state saturates at the limit, and past Drive one a loud band tightens
        // its own notch, retuned per sample from the state the last sample left.
        double u = x * formantDrive;
        const double limit = notchLimit;
        const double grab = notchGrab;
        for (int i = 0; i < kNotchCount; ++i) {
          Svf& f = notches[i];
          double k = f.k, a1 = f.a1, a2 = f.a2, a3 = f.a3;
          if (grab > 0) {
            const double e = std::fabs(f.ic1) / limit;
            if (e > kNotchGrabThreshold) {
              k *= 1 - grab * (1 - 0.5 * k) * ((e - kNotchGrabThreshold) / e);
              const double g = f.g;
              a1 = 1 / (1 + g * (g + k));
              a2 = g * a1;
              a3 = g * a2;
            }
          }
          const double v3 = u - f.ic2;
          const double v1 = a1 * f.ic1 + a2 * v3;
          const double v2 = f.ic2 + a2 * f.ic1 + a3 * v3;
          f.ic1 = limit * notchSaturate((2 * v1 - f.ic1) / limit);
          f.ic2 = 2 * v2 - f.ic2;
          u -= notchDepth[i] * k * v1;
        }
        return u * notchGain;
      }
      case kHighpass12:
        return svf[0].next(x, 1);
      case kBandpass12:
        // NORMALIZED: the core's bandpass output has a gain of one over the damping at the
        // center, so turning the resonance up made the band louder as well as narrower.
        return svf[0].next(x, 2) * svf[0].k;
      case kModeNotch:
        return svf[0].next(x, 3);
      default:
        return svf[0].next(x, 0);
    }
  }
};

}  // namespace pd_own
