// The GrainEcho effect: a delay whose repeats are grains rather than copies.
//
// Translated from web-engine/src/devices/grainecho.mjs. Each grain reads from around the delay
// time, windowed, transposed and panned, with what comes out fed back into the buffer - so the
// repeats smear and scatter instead of arriving whole. The grains are divided by how many
// overlap and DC-blocked before they are heard or fed back, and what is heard is lifted by as
// much as the grains canceled. Freeze stops the writing and stands the write head still, so the
// grains go on reading what the buffer caught.

#include "own/pd-own.h"
#include "own/dsp/sync.h"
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
          double len = std::fmax(32.0, jsRound(ctl(ids::size, i) * 0.001 * sampleRate));
          const double rate =
              std::pow(2.0, (ctl(ids::pitch, i) + ctl(ids::random, i) * (random() * 2 - 1)) / 12.0);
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
      const double overlap = std::fmin(kMaxGrains, ctl(ids::size, i) * 0.001 * ctl(ids::density, i));
      // That holds while the grains read the same place, as at no pitch and no spray. Read from
      // places drifting apart - any pitch does that - they partly cancel, and the more overlap,
      // the more is lost. So what is heard is lifted back to the level the grains would have
      // together in step: by Cauchy-Schwarz never below it, so the lift is never under one. What
      // is fed back is not lifted: there the canceling is what keeps a dense cloud from ringing.
      heard = matchK * heard + (1 - matchK) * wetMono * wetMono;
      whole = matchK * whole + (1 - matchK) * wSum * wPow;
      const double lift = std::fmin(kMatchMax, std::fmax(1.0, std::sqrt((whole + 1e-12) / (heard + 1e-12))));
      const double norm = 1 / std::fmax(1.0, overlap * 0.5);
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
      }
      const double mix = ctl(ids::mix, i);
      outl[i] = static_cast<float>(l + (wetL * lift - l) * mix);
      outr[i] = static_cast<float>(r + (wetR * lift - r) * mix);
    }
  }
};

}  // namespace pd_GrainEcho

extern "C" PdAny* pd_make_GrainEcho() { return new PdAdapter<pd_GrainEcho::Device>(); }
