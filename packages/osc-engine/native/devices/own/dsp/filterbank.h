// The filter bank under Filterbank and Resonator: many band-passes side by side, each with its own level
// every sample, and the moving picture (scroll, ripple or random) those levels are read from.
//
// Translated from web-engine/src/dsp/filterbank.mjs, which says what the picture is, why the wave
// is stable at every setting (sub-steps keep its Courant number under 1/sqrt(2)), and how a band
// is scaled. The one thing this side does that the browser's does not is GROW ITS ARRAYS OFF THE
// AUDIO THREAD: a bank has as many bands as it is asked for, so its arrays are made bigger in the
// device's work round (Store below) and the device plays with the room it has until they land.
#pragma once

#include <cmath>
#include <cstring>

#include "own/pd-own.h"
#include "own/dsp/prng.h"

namespace pd_own {

constexpr double kAudibleLow = 20;
constexpr double kAudibleHigh = 20000;
constexpr double kTwoOverPi = 2 / 3.141592653589793;
constexpr double kFbPi = 3.141592653589793;
constexpr double kFbSqrt2 = 1.4142135623730951;

inline double fbClamp01(double x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
/** Where the top of Cutoff starts carrying the corner past the top of the range. */
constexpr double kFilterOpenFrom = 10000;
/** Resonance's Q at 1, over its Q at 0 (1/sqrt(2)): Q runs from 1/sqrt(2) to 8. */
constexpr double kResonanceSpan = 8 * kFbSqrt2;
constexpr double kFbSqrt1_2 = 0.7071067811865476;
/** The time constant a band's weight follows a new setting with, in seconds. */
constexpr double kWeightTime = 0.005;
constexpr double kFbPhiInv = 0.6180339887498949;
/** Snapshots of Shape a scroll keeps for every cell it crosses. */
constexpr int kSnapshotsPerCell = 512;
/** The time constant a band's output level follows its setting with in choke, in seconds. */
constexpr double kChokeTime = 0.005;
/** Even: how long a band's power is followed over, the most it lifts a band, how often it looks. */
constexpr double kEvenTime = 0.4;
constexpr double kEvenLiftDb = 24;
constexpr int kEvenEvery = 16;
constexpr double kEvenFloor = 1e-20;
/** How long Even follows the bank's power over, with its gains and without, to keep the level. */
constexpr double kEvenLevelTime = 2;

/** The smooth curve through four points, at `t` (0..1) between the middle two. */
inline double fbHermite(double a, double b, double c, double d, double t) {
  const double c1 = 0.5 * (c - a);
  const double c2 = a - 2.5 * b + 2 * c - 0.5 * d;
  const double c3 = 0.5 * (d - a) + 1.5 * (b - c);
  return ((c3 * t + c2) * t + c1) * t + b;
}

/** Point number `j` of the random line `seed`, 0..1: the same number every time. */
inline double linePoint(uint32_t seed, int64_t j) {
  return static_cast<double>(hash32(seed + static_cast<uint32_t>(j) * 0x9e3779b9u)) / 4294967296.0;
}

/** The random line a cell's side follows, and where along it the cell takes its new points. */
inline uint32_t cellSeed(int k, int side) {
  return hash32(0x68e31da4u + static_cast<uint32_t>(2 * k + side) * 0x85ebca6bu);
}
inline double cellOffset(int k, int side) {
  const double v = (2 * k + side + 1) * kFbPhiInv;
  return v - std::floor(v);
}

/**
 * The filter's weight for a band at `freq` Hz (see filterbank.mjs's filterWeight): exactly 1 for
 * every band with a low-pass at 20 kHz and no resonance.
 */
inline double filterWeight(double freq, double cutoff, double resonance, double slope) {
  const double fc = cutoff < kAudibleLow ? kAudibleLow : (cutoff > kAudibleHigh ? kAudibleHigh : cutoff);
  const double open = fbClamp01(std::log2(fc / kFilterOpenFrom));
  const double r = open >= 1 ? 0 : (freq / fc) * (1 - open * open);
  const double q = kFbSqrt1_2 * std::pow(kResonanceSpan, fbClamp01(resonance));
  const double rq = r / q;
  const double e = 1 - r * r;
  const double d = std::sqrt(e * e + rq * rq);
  const double s = fbClamp01(slope);
  const double bp = (kFbSqrt2 * r) / d;
  if (s < 0.5) {
    const double lp = 1 / d;
    return lp + (bp - lp) * (2 * s);
  }
  return bp + ((r * r) / d - bp) * (2 * s - 1);
}

/**
 * N arrays of doubles, all `cap` long, that grow and keep what they held - the browser's Store.
 *
 *   ask(n)     audio thread: room for n is wanted.
 *   wanted()   audio thread, from pd_work_wanted: whether a round should grow them.
 *   build()    the non-realtime thread: the new, zeroed arrays.
 *   install()  audio thread: the old contents copied in, the pointers swapped. No allocation.
 *   release()  the non-realtime thread: the old arrays freed.
 */
template <int N>
struct Store {
  double* a[N] = { nullptr };
  int cap = 0;
  int want = 0;
  int building = 0;
  double* fresh[N] = { nullptr };
  int freshCap = 0;
  double* old[N] = { nullptr };

  Store() = default;
  Store(const Store&) = delete;
  Store& operator=(const Store&) = delete;
  ~Store() {
    for (int i = 0; i < N; ++i) { delete[] a[i]; delete[] fresh[i]; delete[] old[i]; }
  }

  void ask(int n) { if (n > cap && n > want) want = n; }
  bool wanted() {
    if (want <= cap) return false;
    building = want;
    return true;
  }
  void build() {
    if (building <= cap || freshCap) return;
    int size = building;
    if (size < 2 * cap) size = 2 * cap;
    for (int i = 0; i < N; ++i) fresh[i] = new double[static_cast<size_t>(size)]();
    freshCap = size;
  }
  void install() {
    if (!freshCap) return;
    for (int i = 0; i < N; ++i) {
      if (cap > 0) std::memcpy(fresh[i], a[i], sizeof(double) * static_cast<size_t>(cap));
      old[i] = a[i];
      a[i] = fresh[i];
      fresh[i] = nullptr;
    }
    cap = freshCap;
    freshCap = 0;
    if (want <= cap) want = 0;
  }
  void release() {
    for (int i = 0; i < N; ++i) { delete[] old[i]; old[i] = nullptr; }
  }
  /** Room for n now: pd_init, on the non-realtime thread, before the device plays. */
  void reserve(int n) {
    ask(n);
    if (wanted()) { build(); install(); release(); }
  }
  void fill(int which, double v) { for (int k = 0; k < cap; ++k) a[which][k] = v; }
};

/** A list handed over for an option slot (see pd_shape): the host's floats, pointed at. */
struct ListRef {
  const float* table = nullptr;
  int count = 0;
};

/** The value of a list of levels at `pos`: the last triple covering it, 0 for none, 1 with no list. */
inline double listLevel(const ListRef* list, double pos) {
  if (!list || !list->table) return 1;
  double v = 0;
  const float* t = list->table;
  for (int i = 0; i + 2 < list->count; i += 3) {
    if (pos >= t[i] && pos < t[i + 1]) v = t[i + 2];
  }
  return v;
}

inline double pitchHz(double pitch) { return 440 * std::pow(2.0, (pitch - 69) / 12); }

/** The moving picture: one level per cell for each side, every sample. */
struct ShapeField {
  enum { uL, pL, xL, uR, pR, xR, lvL, lvR,
    rkL, raL, rbL, rcL, rdL, rkR, raR, rbR, rcR, rdR, skL, svL, skR, svR, kArrays };
  Store<kArrays> cells;
  // The scroll's past: a ring of snapshots (see filterbank.mjs).
  Store<1> past;
  int ring = 0;
  int head = 0;
  int written = 0;
  double sum = 0;
  int summed = 0;
  int n = 0;
  double phase = 0;
  int mode = 0;
  double skew = 1;
  double adv = 0;
  double whole = 1;
  bool reverse = false;
  double stereo = 0;
  double whereL = 0, whereR = 0;
  int sub = 1;
  double c2 = 0;
  double lambda = 1;
  bool primed = false;
  // How many cells hold the picture: past them, a bank that has just grown.
  int filled = 0;
  // How far along the random lines are, in points; and the share of a second one sample is.
  double line = 0;
  double perSample = 0;

  double* A(int which) { return cells.a[which]; }
  double* hist() { return past.a[0]; }

  void reset() {
    for (int i = 0; i < kArrays; ++i) cells.fill(i, 0);
    past.fill(0, 0);
    ring = 0;
    head = 0;
    written = 0;
    sum = 0;
    summed = 0;
    phase = 0;
    primed = false;
    filled = 0;
    line = 0;
  }

  /** Room for n cells, and the snapshots a scroll keeps across them. */
  void ask(int count) {
    cells.ask(count + 1);
    past.ask(count * kSnapshotsPerCell + 2);
  }
  /** How many cells there is room for. */
  int room() const {
    const int a = cells.cap > 0 ? cells.cap - 1 : 0;
    const int b = past.cap > 2 ? (past.cap - 2) / kSnapshotsPerCell : 0;
    return a < b ? a : b;
  }
  /** The work round, for both stores (see Store). */
  void reserve(int count) { cells.reserve(count + 1); past.reserve(count * kSnapshotsPerCell + 2); }
  bool wanted() {
    const bool a = cells.wanted();
    const bool b = past.wanted();
    return a || b;
  }
  void build() { cells.build(); past.build(); }
  void install() { cells.install(); past.install(); }
  void release() { cells.release(); past.release(); }

  void setup(int count, double sampleRate, int m, double scroll, double where, double speed, double damping, double st) {
    n = count;
    mode = m;
    skew = n > 1 ? std::log(0.5) / std::log(1 - 0.5 / n) : 1;
    perSample = 1 / sampleRate;
    adv = std::fabs(scroll) * kSnapshotsPerCell;
    whole = sampleRate;
    reverse = scroll < 0;
    stereo = fbClamp01(st);
    whereL = fbClamp01(where);
    whereR = whereL + stereo * ((1 - whereL) - whereL);
    const double raw = std::fmax(0.0, speed) / sampleRate;
    sub = static_cast<int>(std::fmax(1.0, std::ceil(raw * kFbSqrt2)));
    const double c = raw / sub;
    c2 = c * c;
    lambda = std::pow(1 - fbClamp01(damping), 2 * c);
  }

  void tick(double shape, double rate, double depth) {
    if (n <= 0) return;
    double* lL = A(lvL);
    double* lR = A(lvR);
    const int need = n * kSnapshotsPerCell + 2;
    if (!primed) {
      double* a = A(uL); double* b = A(pL); double* c = A(uR); double* d = A(pR);
      for (int k = 0; k <= n; ++k) { a[k] = shape; b[k] = shape; c[k] = shape; d[k] = shape; }
      double* h = hist();
      for (int j = 0; j < need; ++j) h[j] = shape;
      ring = need;
      head = 0;
      written = need;
      sum = 0;
      summed = 0;
      primed = true;
      filled = n;
    }
    if (need > ring) lengthen(need);
    if (n < filled) filled = n;
    if (n > filled) {
      // Bands just added carry on from the top of the bank as it was, rather than starting silent
      // and waiting for Shape to ripple into them. (A scroll's past is already there to read.)
      double* a = A(uL); double* b = A(pL); double* c = A(uR); double* d = A(pR);
      const int top = filled - 1;
      for (int k = filled; k <= n; ++k) { a[k] = a[top]; b[k] = b[top]; c[k] = c[top]; d[k] = d[top]; }
      filled = n;
    }
    if (mode == 1) {
      for (int s = 0; s < sub; ++s) {
        stepSide(A(uL), A(pL), A(xL), whereL, shape);
        if (stereo > 0) stepSide(A(uR), A(pR), A(xR), whereR, shape);
      }
      double* a = A(uL); double* b = A(pL); double* c = A(uR); double* d = A(pR);
      for (int k = 0; k < n; ++k) {
        lL[k] = fbClamp01(a[k]);
        if (stereo > 0) {
          lR[k] = fbClamp01(c[k]);
        } else {
          c[k] = a[k];
          d[k] = b[k];
          lR[k] = lL[k];
        }
      }
      return;
    }
    if (mode == 2 || mode == 3) {
      line += std::fmax(0.0, rate) * perSample;
      const double dp = fbClamp01(depth);
      const bool step = mode == 3;
      for (int k = 0; k < n; ++k) {
        double u = step ? stepAt(k, 0, A(skL), A(svL)) : lineAt(k, 0, A(rkL), A(raL), A(rbL), A(rcL), A(rdL));
        lL[k] = fbClamp01(shape * (1 - dp + dp * u));
        if (stereo > 0) {
          const double own = step ? stepAt(k, 1, A(skR), A(svR)) : lineAt(k, 1, A(rkR), A(raR), A(rbR), A(rcR), A(rdR));
          u += stereo * (own - u);
          lR[k] = fbClamp01(shape * (1 - dp + dp * u));
        } else {
          lR[k] = lL[k];
        }
      }
      return;
    }
    phase += adv;
    sum += shape;
    summed += 1;
    double* h = hist();
    while (phase >= whole) {
      phase -= whole;
      head = head + 1 < ring ? head + 1 : 0;
      h[head] = summed > 0 ? sum / summed : shape;
      if (written < ring) written += 1;
      sum = 0;
      summed = 0;
    }
    const int last = n - 1;
    for (int k = 0; k < n; ++k) {
      const int fwd = reverse ? last - k : k;
      const int back = last - fwd;
      lL[k] = fbClamp01(ageValue(shape, fwd));
      lR[k] = fbClamp01(ageValue(shape, fwd + stereo * (back - fwd)));
    }
  }

  /** The ring made longer for a bank that has grown, turned round in place (see filterbank.mjs). */
  void lengthen(int need) {
    double* h = hist();
    const int len = ring;
    const int from = head + 1 < len ? head + 1 : 0;
    auto flip = [h](int a, int b) {
      for (int i = a, j = b - 1; i < j; ++i, --j) {
        const double t = h[i];
        h[i] = h[j];
        h[j] = t;
      }
    };
    flip(0, from);
    flip(from, len);
    flip(0, len);
    head = len - 1;
    ring = need;
  }

  double snapshot(int j) {
    const int at = j < written ? j : written - 1;
    const int i = head - at;
    return hist()[i < 0 ? i + ring : i];
  }

  double lineAt(int k, int side, double* rk, double* ra, double* rb, double* rc, double* rd) {
    const double at = line + cellOffset(k, side);
    const double jf = std::floor(at);
    if (rk[k] != jf + 1) {
      const uint32_t seed = cellSeed(k, side);
      const int64_t j = static_cast<int64_t>(jf);
      ra[k] = linePoint(seed, j - 1);
      rb[k] = linePoint(seed, j);
      rc[k] = linePoint(seed, j + 1);
      rd[k] = linePoint(seed, j + 2);
      rk[k] = jf + 1;
    }
    return fbClamp01(fbHermite(ra[k], rb[k], rc[k], rd[k], at - jf));
  }

  double stepAt(int k, int side, double* sk, double* sv) {
    const double jf = std::floor(line + cellOffset(k, side));
    if (sk[k] != jf + 1) {
      sv[k] = std::pow(linePoint(cellSeed(k, side), static_cast<int64_t>(jf)), skew);
      sk[k] = jf + 1;
    }
    return sv[k];
  }

  double ageValue(double shape, double age) {
    const double ph = phase / whole;
    const double a = age * kSnapshotsPerCell;
    if (a <= ph) return ph > 0 ? shape + (snapshot(0) - shape) * (a / ph) : shape;
    const double x = a - ph;
    const double jf = std::floor(x);
    const int j = static_cast<int>(jf);
    const double f = x - jf;
    const double v = snapshot(j);
    return v + (snapshot(j + 1) - v) * f;
  }

  void stepSide(double* u, double* p, double* nx, double where, double drive) {
    const int last = n - 1;
    const double lam = lambda;
    for (int k = 0; k < n; ++k) {
      const double left = k > 0 ? u[k - 1] : (n > 1 ? u[1] : u[0]);
      const double right = k < last ? u[k + 1] : (n > 1 ? u[last - 1] : u[last]);
      const double uk = u[k];
      nx[k] = uk + lam * (uk - p[k]) + c2 * (left + right - 2 * uk);
    }
    const double at = where * last;
    const double jf = std::floor(at);
    const int j = static_cast<int>(jf);
    const double f = at - jf;
    nx[j] += (1 - f) * (drive - nx[j]);
    if (j < last) nx[j + 1] += f * (drive - nx[j + 1]);
    for (int k = 0; k < n; ++k) {
      p[k] = u[k];
      u[k] = nx[k];
    }
  }

  double levelAt(const double* lv, double x) const {
    if (n <= 0) return 1;
    const double jf = std::floor(x);
    const int j = static_cast<int>(jf);
    const double f = x - jf;
    if (f == 0 || j >= n - 1) return lv[j < n ? j : n - 1];
    return lv[j] + (lv[j + 1] - lv[j]) * f;
  }

  bool playable() {
    double s = phase + line + sum + (written > 0 ? snapshot(0) : 0);
    const double* a = A(uL); const double* c = A(uR);
    for (int k = 0; k < n; ++k) s += a[k] + c[k];
    return isPlayable(s);
  }
};

/** The bands: a tuning and a level each, and a stereo band-pass apiece (see filterbank.mjs). */
struct BandBank {
  enum { a1, a2, a3, b1, b2, b3, gL, gR, x, amp, on, ic1L, ic2L, ic1R, ic2R, note, vel, held, hz, w, wt,
    feed, oL, oR, rc, fL, fR, qL, qR, eL, eR, gnL, gnR, kArrays };
  Store<kArrays> bands;
  int count = 0;
  // The filter: off on a bank that never sets it (the Filterbank's), and with it choke and Even.
  bool weighting = false;
  bool choke = false;
  int weighted = 0;
  double wCoef = 0;
  int outFrom = 0;
  double oCoef = 0;
  double even = 0;
  double eCoef = 0;
  double lCoef = 0;
  int64_t clock = 0;
  double sumEL = 0, sumER = 0, sumQL = 0, sumQR = 0;
  bool evenOn = false;
  int evened = 0;
  double plainL = 0, plainR = 0, litL = 0, litR = 0;

  double* A(int which) { return bands.a[which]; }

  void reset() {
    const int zeroed[] = { ic1L, ic2L, ic1R, ic2R, fL, fR, qL, qR, eL, eR };
    for (int k : zeroed) bands.fill(k, 0);
    clock = 0;
    sumEL = 0; sumER = 0; sumQL = 0; sumQR = 0;
    evenOn = false;
    outFrom = 0;
    plainL = 0; plainR = 0; litL = 0; litR = 0;
  }

  void tune(int i, double freq, double k, double dln, double pan, double sampleRate) {
    tune(i, freq, k, dln, pan, sampleRate, freq, k);
  }

  /** The right side tuned to `freqR` with damping `kR`; `hz` is then the pitch between the two. */
  void tune(int i, double freq, double k, double dln, double pan, double sampleRate, double freqR, double kR) {
    A(hz)[i] = freqR == freq ? freq : std::sqrt(freq * freqR);
    const double nyquist = sampleRate * 0.5;
    if (!(freq > 0 && freq < nyquist && freqR > 0 && freqR < nyquist)) {
      A(on)[i] = 0;
      return;
    }
    double g = std::tan((kFbPi * freq) / sampleRate);
    A(a1)[i] = 1 / (1 + g * (g + k));
    A(a2)[i] = g * A(a1)[i];
    A(a3)[i] = g * A(a2)[i];
    g = std::tan((kFbPi * freqR) / sampleRate);
    A(b1)[i] = 1 / (1 + g * (g + kR));
    A(b2)[i] = g * A(b1)[i];
    A(b3)[i] = g * A(b2)[i];
    const double angle = ((pan + 1) * kFbPi) / 4;
    A(gL)[i] = std::sqrt(kTwoOverPi * dln * k) * kFbSqrt2 * std::cos(angle);
    A(gR)[i] = std::sqrt(kTwoOverPi * dln * kR) * kFbSqrt2 * std::sin(angle);
    A(rc)[i] = 1 - std::exp((-2 * kFbPi * freq * k) / sampleRate);
    A(on)[i] = 1;
  }

  /**
   * The filter's weights, after the bands are tuned: each band's from its `hz`. A band the bank
   * did not have last time starts at its weight; the rest follow it over kWeightTime.
   */
  void filter(double cutoff, double resonance, double slope, bool chokeIt, double sampleRate) {
    weighting = true;
    choke = chokeIt;
    wCoef = 1 - std::exp(-1 / (kWeightTime * sampleRate));
    oCoef = 1 - std::exp(-1 / (kChokeTime * sampleRate));
    const double* HZ = A(hz);
    double* W = A(w);
    double* WT = A(wt);
    for (int i = 0; i < count; ++i) {
      const double t = filterWeight(HZ[i], cutoff, resonance, slope);
      WT[i] = t;
      if (i >= weighted) W[i] = t;
    }
    weighted = count;
  }

  /** How much Even evens out the bands, 0..1. */
  void evenOut(double amount, double sampleRate) {
    even = fbClamp01(amount);
    eCoef = 1 - std::exp(-1 / (kEvenTime * sampleRate));
    lCoef = 1 - std::exp(-1 / (kEvenLevelTime * sampleRate));
  }

  void run(ShapeField& field, double xl, double xr, double* out) {
    if (!weighting) {
      runPlain(field, xl, xr, out);
      return;
    }
    const double* lvL = field.A(ShapeField::lvL);
    const double* lvR = field.A(ShapeField::lvR);
    double* A1 = A(a1); double* A2 = A(a2); double* A3 = A(a3);
    double* B1 = A(b1); double* B2 = A(b2); double* B3 = A(b3);
    double* GL = A(gL); double* GR = A(gR); double* X = A(x); double* AMP = A(amp); double* ON = A(on);
    double* I1L = A(ic1L); double* I2L = A(ic2L); double* I1R = A(ic1R); double* I2R = A(ic2R);
    double* W = A(w); const double* WT = A(wt); const double* FEED = A(feed);
    double* OL = A(oL); double* OR = A(oR); const double* RC = A(rc);
    double* FL = A(fL); double* FR = A(fR); double* QL = A(qL); double* QR = A(qR);
    double* EL = A(eL); double* ER = A(eR); double* GNL = A(gnL); double* GNR = A(gnR);
    const double wc = wCoef;
    const double oc = oCoef;
    const double ec = eCoef;
    const int fresh = choke ? outFrom : 0;
    const bool look = even > 0 && (clock % kEvenEvery == 0 || !evenOn);
    const int evenedNow = evenOn ? evened : 0;
    const double meanL = (sumEL + kEvenFloor) / (sumQL + kEvenFloor);
    const double meanR = (sumER + kEvenFloor) / (sumQR + kEvenFloor);
    const double lift = std::pow(10.0, kEvenLiftDb / 20);
    double evenL = 0, evenR = 0;
    double sEL = 0, sER = 0, sQL = 0, sQR = 0;
    double yl = 0;
    double yr = 0;
    for (int i = 0; i < count; ++i) {
      const double wi = W[i] + (WT[i] - W[i]) * wc;
      W[i] = wi;
      if (ON[i] == 0) continue;
      const double levL = field.levelAt(lvL, X[i]) * AMP[i];
      const double levR = field.levelAt(lvR, X[i]) * AMP[i];
      const double fd = FEED[i];
      double inL, inR;
      double outGL = 1, outGR = 1;
      if (choke) {
        if (i >= fresh) {
          OL[i] = levL * wi;
          OR[i] = levR * wi;
        } else {
          OL[i] += (levL * wi - OL[i]) * oc;
          OR[i] += (levR * wi - OR[i]) * oc;
        }
        inL = fd;
        inR = fd;
        outGL = OL[i];
        outGR = OR[i];
      } else {
        inL = levL * fd * wi;
        inR = levR * fd * wi;
      }
      double c1 = A1[i];
      double c2 = A2[i];
      double c3 = A3[i];
      double ic1 = I1L[i];
      double ic2 = I2L[i];
      double v3 = xl * inL - ic2;
      double v1 = c1 * ic1 + c2 * v3;
      double v2 = ic2 + c2 * ic1 + c3 * v3;
      I1L[i] = 2 * v1 - ic1;
      I2L[i] = 2 * v2 - ic2;
      double bandL = v1 * GL[i];
      c1 = B1[i];
      c2 = B2[i];
      c3 = B3[i];
      ic1 = I1R[i];
      ic2 = I2R[i];
      v3 = xr * inR - ic2;
      v1 = c1 * ic1 + c2 * v3;
      v2 = ic2 + c2 * ic1 + c3 * v3;
      I1R[i] = 2 * v1 - ic1;
      I2R[i] = 2 * v2 - ic2;
      double bandR = v1 * GR[i];
      const double r = RC[i];
      FL[i] += (inL * inL - FL[i]) * r;
      FR[i] += (inR * inR - FR[i]) * r;
      QL[i] += (FL[i] - QL[i]) * ec;
      QR[i] += (FR[i] - QR[i]) * ec;
      EL[i] += (bandL * bandL - EL[i]) * ec;
      ER[i] += (bandR * bandR - ER[i]) * ec;
      sEL += EL[i];
      sER += ER[i];
      sQL += QL[i];
      sQR += QR[i];
      if (even > 0) {
        if (look || i >= evenedNow) {
          GNL[i] = std::pow(std::fmin(lift, std::sqrt((meanL * (QL[i] + kEvenFloor)) / (EL[i] + kEvenFloor))), even);
          GNR[i] = std::pow(std::fmin(lift, std::sqrt((meanR * (QR[i] + kEvenFloor)) / (ER[i] + kEvenFloor))), even);
        }
        evenL += bandL * GNL[i] * outGL;
        evenR += bandR * GNR[i] * outGR;
      }
      yl += bandL * outGL;
      yr += bandR * outGR;
    }
    const double lc = lCoef;
    plainL += (yl * yl - plainL) * lc;
    plainR += (yr * yr - plainR) * lc;
    if (even > 0) {
      if (!evenOn) {
        litL = plainL;
        litR = plainR;
      }
      litL += (evenL * evenL - litL) * lc;
      litR += (evenR * evenR - litR) * lc;
      yl = evenL * std::sqrt((plainL + kEvenFloor) / (litL + kEvenFloor));
      yr = evenR * std::sqrt((plainR + kEvenFloor) / (litR + kEvenFloor));
    }
    outFrom = choke ? count : 0;
    evenOn = even > 0;
    evened = count;
    sumEL = sEL; sumER = sER; sumQL = sQL; sumQR = sQR;
    clock += 1;
    out[0] = yl;
    out[1] = yr;
  }

  /** One sample through a bank with no filter, choke or Even (the Filterbank's). */
  void runPlain(ShapeField& field, double xl, double xr, double* out) {
    const double* lvL = field.A(ShapeField::lvL);
    const double* lvR = field.A(ShapeField::lvR);
    double* A1 = A(a1); double* A2 = A(a2); double* A3 = A(a3);
    double* B1 = A(b1); double* B2 = A(b2); double* B3 = A(b3);
    double* GL = A(gL); double* GR = A(gR); double* X = A(x); double* AMP = A(amp); double* ON = A(on);
    double* I1L = A(ic1L); double* I2L = A(ic2L); double* I1R = A(ic1R); double* I2R = A(ic2R);
    double yl = 0;
    double yr = 0;
    for (int i = 0; i < count; ++i) {
      if (ON[i] == 0) continue;
      const double levL = field.levelAt(lvL, X[i]) * AMP[i];
      const double levR = field.levelAt(lvR, X[i]) * AMP[i];
      double c1 = A1[i];
      double c2 = A2[i];
      double c3 = A3[i];
      double ic1 = I1L[i];
      double ic2 = I2L[i];
      double v3 = xl * levL - ic2;
      double v1 = c1 * ic1 + c2 * v3;
      double v2 = ic2 + c2 * ic1 + c3 * v3;
      I1L[i] = 2 * v1 - ic1;
      I2L[i] = 2 * v2 - ic2;
      yl += v1 * GL[i];
      c1 = B1[i];
      c2 = B2[i];
      c3 = B3[i];
      ic1 = I1R[i];
      ic2 = I2R[i];
      v3 = xr * levR - ic2;
      v1 = c1 * ic1 + c2 * v3;
      v2 = ic2 + c2 * ic1 + c3 * v3;
      I1R[i] = 2 * v1 - ic1;
      I2R[i] = 2 * v2 - ic2;
      yr += v1 * GR[i];
    }
    out[0] = yl;
    out[1] = yr;
  }

  /**
   * What the bands are doing, for the device window: [count, frequency..., level...] of every
   * band below Nyquist, in the browser's BandBank#report order. Returns the floats written.
   */
  int report(ShapeField& field, float* out, int capacity) {
    const double* ON = A(on);
    int n = 0;
    for (int i = 0; i < count; ++i) if (ON[i] != 0) n += 1;
    if (capacity < 1 + 2 * n) return 0;
    out[0] = static_cast<float>(n);
    const double* lvL = field.A(ShapeField::lvL);
    const double* lvR = field.A(ShapeField::lvR);
    int k = 0;
    for (int i = 0; i < count; ++i) {
      if (ON[i] == 0) continue;
      out[1 + k] = static_cast<float>(A(hz)[i]);
      double level;
      if (!weighting) {
        level = ((field.levelAt(lvL, A(x)[i]) + field.levelAt(lvR, A(x)[i])) / 2) * A(amp)[i];
      } else if (choke) {
        level = ((A(oL)[i] + A(oR)[i]) / 2) * A(feed)[i];
      } else {
        level = ((field.levelAt(lvL, A(x)[i]) + field.levelAt(lvR, A(x)[i])) / 2) * A(amp)[i] * A(feed)[i] * A(w)[i];
      }
      out[1 + n + k] = static_cast<float>(level);
      k += 1;
    }
    return 1 + 2 * n;
  }
  /** The room a report needs: everything report() can write. */
  int reportRoom() const { return 1 + 2 * bands.cap; }

  bool playable() {
    double s = 0;
    const double* a = A(ic1L); const double* b = A(ic2L); const double* c = A(ic1R); const double* d = A(ic2R);
    const double* e = A(eL); const double* f = A(eR);
    for (int i = 0; i < count; ++i) s += a[i] + b[i] + c[i] + d[i] + e[i] + f[i];
    return isPlayable(s);
  }
};

/** Option slots of lists, by slot: grown through the work round like everything else here. */
struct ListSlots {
  Pool<ListRef> slots;
  /** Returns false while there is no room for `slot` yet, as pd_shape must. */
  bool put(int slot, const float* table, int count) {
    if (slot < 0) return true;
    // Room is asked for while half of it is still spare, so a list rarely has to wait for any.
    if (2 * (slot + 1) > slots.size()) slots.ask(2 * (slot + 1));
    if (slot >= slots.size()) return false;
    slots[slot] = ListRef{ table, count };
    return true;
  }
  const ListRef* at(int slot) {
    if (slot < 1 || slot >= slots.size()) return nullptr;
    const ListRef& one = slots[slot];
    return one.table ? &one : nullptr;
  }
};

}  // namespace pd_own
