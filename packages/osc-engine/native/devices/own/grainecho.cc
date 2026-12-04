// The GrainEcho effect: a delay whose repeats are grains rather than copies.
//
// Translated from web-engine/src/devices/grainecho.mjs. Each grain reads from around the delay
// time, windowed, transposed and panned, with what comes out fed back into the buffer - so the
// repeats smear and scatter instead of arriving whole. The grains are divided by how many
// overlap and DC-blocked before they are heard or fed back, and what is heard is lifted by as
// much as the grains canceled. Freeze stops the writing and stands the write head still, so the
// grains go on reading what the buffer caught.
//
// Scale moves each grain's transposition onto the nearest step of a scale, counted from its root
// (the lower step when two are as near); the scale arrives as a list in an option slot, as the
// Resonator's does. Random Size varies each grain's length evenly on a log scale, from
// Size / (1 + 3r) to Size * (1 + 3r), with one more draw made only when it is above 0, and the
// grains are divided by as much as their deeper overlap is louder. Follow Pitch snaps the note
// a grain lands on instead, from YIN's pitch (dsp/yin.h, VocalShift's) of the buffer where it
// starts reading, falling back to the interval where there is none. Both are the browser's own rules: see grainecho.mjs's header.

#include "own/pd-own.h"
#include "own/dsp/sync.h"
#include "own/dsp/filterbank.h"
#include "own/dsp/yin.h"
#include "pd-own-ids.h"

namespace pd_GrainEcho {

namespace ids = pd_ids::GrainEcho;
using namespace pd_own;

constexpr double kGrainMaxSec = 4.0;
constexpr int kMaxGrains = 48;
/** Where the DC blocker on the grains starts to let through, in Hz. */
constexpr double kDcHz = 20.0;
/** How fast the level match follows the grains, in seconds. */
constexpr double kMatchSec = 0.03;
/** The most the level match lifts the grains: 30 dB. */
constexpr double kMatchMax = 32.0;
/** How long Freeze takes to stop the writing, and to start it again. */
constexpr double kFreezeSec = 0.01;
/** Four seconds at 96 kHz. Above that rate the buffer stops growing and the delay is shorter. */
constexpr int kCapacity = 384000;
/** How far Random Size reaches: at 1, a grain is from a quarter of Size to four times it. */
constexpr double kSizeReach = 3.0;
/** Follow Pitch's tracker: samples averaged into one, how often it measures, and its range. */
constexpr int kFollowDecimate = 4;
constexpr double kFollowHopSec = 0.01;
constexpr double kFollowLowHz = 50;
constexpr double kFollowHighHz = 1500;
/** A pitch is only trusted under this aperiodicity (YIN's dip): stricter than VocalShift. */
constexpr double kFollowVoiced = 0.2;
/** Room for the tracker up to a rate of 204.8 kHz, and for a measurement per hop of the buffer. */
constexpr int kFollowMaxLags = 1024;
constexpr int kFollowRing = 4096;
constexpr int kFollowMaxHops = 1024;

/** A transposition moved to the nearest step of a scale [root, period, interval...] (snapToScale). */
inline double snapToScale(double st, const ListRef* table) {
  if (!table || !table->table || table->count < 3) return st;
  const double period = table->table[1];
  if (!(period > 0)) return st;
  double best = st;
  double dist = INFINITY;
  for (int i = 2; i < table->count; ++i) {
    const double step = table->table[i];
    const double pt = step + std::floor((st - step) / period + 0.5) * period;
    const double d = std::fabs(pt - st);
    if (d < dist || (d == dist && pt < best)) { best = pt; dist = d; }
  }
  return best;
}

/** How far a grain's length may stray either way at Random Size `r`, as a ratio. */
inline double sizeReach(double r) { return 1 + kSizeReach * r; }

/** The mean length of grains drawn at Random Size `r`, as a share of Size: exactly 1 at 0. */
inline double sizeMean(double r) {
  if (!(r > 0)) return 1;
  const double a = sizeReach(r);
  return (a - 1 / a) / (2 * std::log(a));
}

/** How loud Hann grains overlapping `o` deep are, as power (overlapPower in grainecho.mjs). */
inline double overlapPower(double o) { return 0.375 * o + 0.25 * o * o; }

inline double unit(double v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

/** One grain: where it reads, how far through it is, its rate and pan. */
struct DelayGrain {
  bool on = false;
  double pos = 0;
  double len = 1;
  int at = 0;
  double rate = 1;
  double l = 1;
  double r = 1;
};

struct Device : pd_own::Device<ids::kCount> {
  int size = 0;
  float bufL[kCapacity] = { 0 };
  float bufR[kCapacity] = { 0 };
  int write = 0;
  DelayGrain grains[kMaxGrains];
  int until = 0;              // samples until the next grain starts
  unsigned int seed = 0x2545f491u;
  double bpm = 120;
  double dcK = 1;
  double dcInL = 0, dcInR = 0, dcOutL = 0, dcOutR = 0;
  double matchK = 0;
  double heard = 0, whole = 0;
  double hold = 0;       // how far the writing is stopped (Freeze), 0..1
  double holdStep = 1;
  ListSlots scales;
  // Follow Pitch (see grainecho.mjs).
  double fRing[kFollowRing] = { 0 };
  double fCm[kFollowMaxLags + 1] = { 0 };
  double fWin[2 * kFollowMaxLags] = { 0 };
  double pitchAt[kFollowMaxHops] = { 0 };
  int64_t fLags = 0, fLo = 2, fMask = 0, fM = 0;
  double fSum = 0;
  int fPhase = 0;
  int hop = 1, hopPhase = 0;
  double lastPitch = 0;

  void pd_init(double sr) {
    sampleRate = sr;
    size = static_cast<int>(std::ceil(sr * kGrainMaxSec));
    if (size > kCapacity) size = kCapacity;
    for (int i = 0; i < size; ++i) { bufL[i] = 0; bufR[i] = 0; }
    write = 0;
    for (auto& g : grains) g = DelayGrain();
    until = 0;
    seed = 0x2545f491u;
    bpm = 120;
    dcK = 1 - (2 * M_PI * kDcHz) / sr;
    dcInL = 0; dcInR = 0; dcOutL = 0; dcOutR = 0;
    matchK = std::exp(-1 / (kMatchSec * sr));
    heard = 0; whole = 0;
    hold = 0;
    holdStep = 1.0 / (kFreezeSec * sr);
    scales.slots.reserve(2, [](ListRef&) {});
    fLags = static_cast<int64_t>(std::floor(sr / kFollowLowHz / kFollowDecimate));
    if (fLags > kFollowMaxLags) fLags = kFollowMaxLags;
    fLo = std::max<int64_t>(2, static_cast<int64_t>(std::floor(std::ceil(sr / kFollowHighHz) / kFollowDecimate)));
    int64_t ring = 256;
    while (ring < 4 * fLags) ring *= 2;
    fMask = ring - 1;
    for (auto& v : fRing) v = 0;
    for (auto& v : pitchAt) v = 0;
    fM = 0; fSum = 0; fPhase = 0;
    hop = std::max(1, static_cast<int>(jsRound(kFollowHopSec * sr)));
    while (static_cast<int>(std::ceil(static_cast<double>(size) / hop)) > kFollowMaxHops) hop += 1;
    hopPhase = 0;
    lastPitch = 0;
  }

  /** One written frame into the tracker, and a measurement every hop. */
  void follow(double l, double r) {
    fSum += (l + r) * 0.5;
    if (++fPhase == kFollowDecimate) {
      fRing[fM & fMask] = fSum / kFollowDecimate;
      fM += 1;
      fSum = 0;
      fPhase = 0;
    }
    if (++hopPhase == hop) {
      hopPhase = 0;
      const double exact = yinLag(fRing, fMask, fM, fLags, fLo, fCm, fWin, kFollowVoiced);
      const double period = exact < 0 ? 0 : exact * kFollowDecimate;
      // Kept where the window it measured is centered: half of it behind the head.
      const int64_t center = (static_cast<int64_t>(write) - fLags * kFollowDecimate + static_cast<int64_t>(size) * 4) % size;
      pitchAt[center / hop] = period;
      lastPitch = period;
    }
  }

  /** The pitch period measured `back` samples behind the write head, or 0 for none. */
  double pitchBack(double back) {
    if (back < static_cast<double>(fLags * kFollowDecimate)) return lastPitch;
    const int64_t d = std::min<int64_t>(size - 1, static_cast<int64_t>(std::floor(back)));
    return pitchAt[((write - d + size) % size) / hop];
  }

  /** The nearest pitch period with one within `reach` of `back` either way, or 0 (pitchNear). */
  double pitchNear(double back, double reach) {
    const int64_t steps = static_cast<int64_t>(std::floor(reach / hop));
    for (int64_t k = 0; k <= steps; ++k) {
      const double later = pitchBack(std::fmax(0.0, back - static_cast<double>(k * hop)));
      if (later > 0) return later;
      const double earlier = pitchBack(back + static_cast<double>(k * hop));
      if (earlier > 0) return earlier;
    }
    return 0;
  }

  /** A scale for the Scale control's option slot. */
  bool pd_shape(int param, int slot, const float* table, int count) {
    if (param != ids::scale || !table || count <= 0) return true;
    return scales.put(slot, table, count);
  }

  bool pd_work_wanted() { return scales.slots.wanted(); }
  void pd_work() { scales.slots.build([](ListRef&) {}); }
  void pd_work_done() { scales.slots.install(); }
  void pd_work_release() { scales.slots.release(); }

  /** The scale the grains snap to this block - the one the Scale control points at - or none. */
  const ListRef* scaleInForce() {
    const int slot = jsRoundInt(p[ids::scale]);
    const ListRef* table = slot >= 1 ? scales.at(slot) : nullptr;
    return table && table->count >= 3 ? table : nullptr;
  }

  void pd_transport(double tempo, double seconds) { (void)seconds; bpm = tempo; }

  /** A deterministic 0..1, so the cloud is the same cloud every play. */
  double random() {
    unsigned int x = seed;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    seed = x;
    return static_cast<double>(x) / 4294967296.0;
  }

  void pd_process(int frames) {
    const int sync = jsRoundInt(p[ids::sync]);
    const float* inl = inL();
    const float* inr = inR();
    float* outl = outL();
    float* outr = outR();

    const double holdTo = p[ids::freeze] >= 0.5 ? 1.0 : 0.0;
    const ListRef* scaleNow = scaleInForce();
    const bool following = scaleNow != nullptr && p[ids::followpitch] >= 0.5;
    for (int i = 0; i < frames; ++i) {
      const double l = inl[i];
      const double r = inr[i];
      if (hold != holdTo) hold = holdTo > hold ? std::fmin(1.0, hold + holdStep) : std::fmax(0.0, hold - holdStep);
      // Held all the way, the write head stands still, and a grain gains on it by its whole rate.
      const bool still = hold == 1;
      // Start a grain when one is due.
      if (--until <= 0) {
        // Guarded on the way into an int, which the browser's number does not have to be: a
        // density of zero is an infinite wait there and undefined behavior here.
        const double density = ctl(ids::density, i);
        const double wait = jsRound(sampleRate / density * (0.7 + 0.6 * random()));
        until = (isPlayable(wait) && wait < 1e9) ? static_cast<int>(wait) : (1 << 30);
        if (until < 1) until = 1;
        DelayGrain* g = nullptr;
        for (auto& one : grains) if (!one.on) { g = &one; break; }
        if (g) {
          const double time =
              std::fmin(kGrainMaxSec * 0.9, syncedSeconds(sync, bpm, ctl(ids::time, i)));
          const double spray = ctl(ids::spray, i) * time * (random() * 2 - 1);
          const double back = std::fmax(0.001, time + spray) * sampleRate;
          // Varied only when asked, so at 0 the grains draw exactly what they always have.
          const double rs = unit(ctl(ids::randomsize, i));
          const double vary = rs > 0 ? std::pow(sizeReach(rs), random() * 2 - 1) : 1.0;
          double len = std::fmax(32.0, jsRound(ctl(ids::size, i) * vary * 0.001 * sampleRate));
          const double offset = ctl(ids::pitch, i) + ctl(ids::random, i) * (random() * 2 - 1);
          double st = offset;
          if (scaleNow) {
            // Following, the note it lands on is snapped, from the pitch where it is centered.
            const double period = following ? pitchNear(back, len * 0.5) : 0;
            const double root = scaleNow->table[0];
            if (period > 0) {
              const double heard = 69 + 12 * std::log2(sampleRate / (period * 440));
              st = snapToScale(heard + offset - root, scaleNow) + root - heard;
            } else {
              st = snapToScale(offset, scaleNow);
            }
          }
          const double rate = std::pow(2.0, st / 12.0);
          // A grain read faster than time passes gains on the write head by (rate - 1) samples a
          // sample, and one read slower falls behind. It has to stay inside the recorded audio
          // for its whole life; one too long to fit either way is shortened.
          const double ahead = still ? rate : rate - 1;
          if (ahead > 0 && ahead * len > size - 8) {
            len = std::fmax(32.0, std::floor((size - 8) / ahead));
          }
          const double gains = ahead > 0 ? ahead * len : 0;
          const double loses = rate < 1 ? (1 - rate) * len : 0;
          const double start = std::fmin(size - 2 - loses, std::fmax(2 + gains, back + len * 0.5));
          g->len = len;
          g->rate = rate;
          g->pos = std::fmod(write - start + size * 4.0, static_cast<double>(size));
          g->at = 0;
          const double pan = (random() * 2 - 1) * ctl(ids::spread, i);
          g->l = std::cos(((pan + 1) * M_PI) / 4) * M_SQRT2;
          g->r = std::sin(((pan + 1) * M_PI) / 4) * M_SQRT2;
          g->on = true;
        }
      }
      double wetL = 0;
      double wetR = 0;
      double wetMono = 0;  // the grains summed, before panning
      double wSum = 0;     // their windows summed
      double wPow = 0;     // each grain's power, weighted by its window
      for (auto& g : grains) {
        if (!g.on) continue;
        const double w = 0.5 - 0.5 * std::cos((2 * M_PI * g.at) / g.len);
        const double pos = g.pos;
        const int whole = static_cast<int>(std::floor(pos));
        const double frac = pos - whole;
        const int a = whole % size;
        const int b = (a + 1) % size;
        const double sl = bufL[a] + (bufL[b] - bufL[a]) * frac;
        const double sr2 = bufR[a] + (bufR[b] - bufR[a]) * frac;
        const double read = (sl + sr2) * 0.5;
        const double mono = read * w;
        wetL += mono * g.l;
        wetR += mono * g.r;
        wetMono += mono;
        wSum += w;
        wPow += w * read * read;
        g.pos += g.rate;
        if (g.pos >= size) g.pos -= size;
        if (++g.at >= g.len) g.on = false;
      }
      // Two Hann windows overlapping half way sum to one; more than that is brought back to it.
      // Grains of varied length overlap as the mean length's would.
      const double even = std::fmin(kMaxGrains, ctl(ids::size, i) * 0.001 * ctl(ids::density, i));
      const double mean = sizeMean(unit(ctl(ids::randomsize, i)));
      const double overlap = std::fmin(kMaxGrains, even * mean);
      // That holds while the grains read the same place, as at no pitch and no spray. Read from
      // places drifting apart - any pitch does that - they partly cancel, and the more overlap,
      // the more is lost. So what is heard is lifted back to the level the grains would have
      // together in step: by Cauchy-Schwarz never below it, so the lift is never under one. What
      // is fed back is not lifted: there the canceling is what keeps a dense cloud from ringing.
      heard = matchK * heard + (1 - matchK) * wetMono * wetMono;
      whole = matchK * whole + (1 - matchK) * wSum * wPow;
      const double lift = std::fmin(kMatchMax, std::fmax(1.0, std::sqrt((whole + 1e-12) / (heard + 1e-12))));
      // Varied grains overlap deeper, and are brought down by as much as that is louder.
      const double deeper = overlap > even ? std::sqrt(overlapPower(overlap) / overlapPower(even)) : 1.0;
      const double norm = 1 / (std::fmax(1.0, even * 0.5) * deeper);
      const double rawL = wetL * norm;
      const double rawR = wetR * norm;
      wetL = rawL - dcInL + dcK * dcOutL;
      wetR = rawR - dcInR + dcK * dcOutR;
      dcInL = rawL; dcInR = rawR;
      dcOutL = wetL; dcOutR = wetR;
      const double fb = ctl(ids::feedback, i);
      // A number that cannot be played is stored as silence: kept, it would come back round the
      // feedback for as long as the device lives.
      const double keepL = l + std::tanh(wetL * fb);
      const double keepR = r + std::tanh(wetR * fb);
      // Freezing, what is written crosses over to what the buffer already holds; frozen, nothing is.
      if (!still) {
        double wl = isPlayable(keepL) ? keepL : 0.0;
        double wr = isPlayable(keepR) ? keepR : 0.0;
        if (hold > 0) {
          wl = wl * (1 - hold) + bufL[write] * hold;
          wr = wr * (1 - hold) + bufR[write] * hold;
        }
        bufL[write] = static_cast<float>(wl);
        bufR[write] = static_cast<float>(wr);
        write = (write + 1) % size;
        if (following) follow(wl, wr);
      }
      const double mix = ctl(ids::mix, i);
      outl[i] = static_cast<float>(l + (wetL * lift - l) * mix);
      outr[i] = static_cast<float>(r + (wetR * lift - r) * mix);
    }
  }
};

}  // namespace pd_GrainEcho

extern "C" PdAny* pd_make_GrainEcho() { return new PdAdapter<pd_GrainEcho::Device>(); }
