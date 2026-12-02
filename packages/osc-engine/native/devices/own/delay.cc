// The Delay effect: a stereo delay line with feedback, a filter in the loop and tempo sync.
//
// Translated from web-engine/src/devices/delay.mjs. A change of length is glided rather than
// jumped, which pitches the tail for a moment the way a tape delay does and never clicks; a Time
// with a signal patched onto it is followed every sample, and only a jump in it glides. The Mode
// is what the line is: clean, a bucket-brigade line or a delay chip clocked below its rating
// (own/dsp/clockeddelay.h).
//
// A chain in the feedback loop: the repeats leave through the second output pair, run through the
// chain on the track, and come back on the key pair. The engine says how late they come back
// (pd_loop: the UGen's block plus the chain's devices), and the tap that goes out reads that much
// early. With no chain it is the plain delay, sample for sample.
//
// Feedback past one bends what is fed back toward a curve that never reaches the clip's corner;
// the Low Cut is a highpass in the loop, out of it at the bottom of its range; Freeze writes each
// line what it held a whole loop back, untouched (see the browser's delay.mjs).

#include "own/pd-own.h"
#include "own/dsp/clockeddelay.h"
#include "own/dsp/filters.h"
#include "own/dsp/reverb.h"
#include "own/dsp/sync.h"
#include "pd-own-ids.h"

namespace pd_Delay {

namespace ids = pd_ids::Delay;
using namespace pd_own;

constexpr double kMaxSec = 4.0;
/** The Low Cut's floor, in Hz: there it is out of the loop. */
constexpr double kLowcutMin = 20.0;
/** How long Freeze, and the Low Cut leaving or joining the loop, take to cross over. */
constexpr double kDelayFreezeSec = 0.01;
/** Four seconds at 96 kHz, as a power of two: what the line costs, once, when a delay opens. */
constexpr int kLineCapacity = 524288;

/**
 * The soft clip on what is fed back, so a feedback near one saturates instead of running away.
 * A cubic with unity slope at zero that flattens out exactly where it meets the clamp.
 */
inline double clipTail(double x) {
  return x >= 1.5 ? 1.0 : (x <= -1.5 ? -1.0 : x - (4 * x * x * x) / 27);
}

/**
 * What is fed back at a Feedback past one, before the soft clip: bent toward x / sqrt(1 + (x /
 * 1.5)^2) by as much as the Feedback is past one, all of it at 1.5.
 */
inline double bendTail(double x, double fb) {
  if (fb <= 1) return x;
  const double k = std::fmin(1.0, (fb - 1) * 2);
  const double u = x / 1.5;
  return x + (x / std::sqrt(1 + u * u) - x) * k;
}

/**
 * A step in a moving Time larger than this, in seconds within one sample, is a jump rather than a
 * movement, and glides as a set value does.
 */
constexpr double kJumpSec = 0.0005;

/** The two lines' noise seeds, so the sides hiss apart. */
constexpr unsigned int kSeeds[2] = { 0x9e3779b9u, 0x85ebca6bu };

/** What a block shares between the plain delay and the looped one. */
struct Block {
  int mode;
  int sync;
  bool moving;
  double cutTo;    // where the Low Cut is going: in the loop (1) or out of it (0)
  double holdTo;   // and the Freeze
};

// Four in (its own pair and the loop's return) and four out (its own pair and the loop's send).
struct Device : pd_own::Device<ids::kCount, 4, 4> {
  ClockedLine<kLineCapacity> clocked[2];
  OnePole tones[2];
  // The Low Cut: a lowpass taken away, `cut` how far it is in the loop.
  OnePole lows[2];
  double cut = 0;
  double lastLowcut = -1;
  double hold = 0;   // how far the loop is held (Freeze), 0..1
  double fade = 1;
  // AC coupling for what goes round the loop, after the Tone (see the browser's delay.mjs).
  DcBlocker dcs[2];
  double length[2] = { 0, 0 };   // the delay each channel is actually at, in samples
  double target[2] = { 0, 0 };   // and the one it was last heading for
  double bpm = 120;
  double lastTone = -1;
  double loopSec = -1;   // how late the loop's chain returns, in seconds; below zero, no loop

  void pd_init(double sr) {
    sampleRate = sr;
    const int want = static_cast<int>(std::ceil(sr * kMaxSec)) + 4;
    for (int c = 0; c < 2; ++c) clocked[c].init(sr, want, kSeeds[c]);
    for (auto& t : tones) t.init(sr);
    for (auto& l : lows) l.init(sr);
    for (auto& d : dcs) d.init(sr);
    cut = 0;
    lastLowcut = -1;
    hold = 0;
    fade = 1.0 / (kDelayFreezeSec * sr);
    length[0] = 0;
    length[1] = 0;
    target[0] = 0;
    target[1] = 0;
    bpm = 120;
    lastTone = -1;
    loopSec = -1;
  }

  void pd_transport(double tempo, double seconds) { (void)seconds; bpm = tempo; }

  /** How late a chain in the feedback loop comes back, in seconds, or below zero for none. */
  void pd_loop(double seconds) { loopSec = std::isfinite(seconds) && seconds >= 0 ? seconds : -1; }

  void reset() {
    for (auto& c : clocked) c.reset();
    for (auto& t : tones) t.reset();
    for (auto& l : lows) l.reset();
    for (auto& d : dcs) d.reset();
    cut = 0;
    hold = 0;
  }

  /** The mode, the Tone, and whether the Time is moving per sample. A synced time never is. */
  Block begin(int frames) {
    const int mode = static_cast<int>(clamp(jsRound(p[ids::mode]), 0, 2));
    for (auto& c : clocked) c.setMode(mode);
    const double tone = p[ids::tone];
    if (tone != lastTone) {
      for (auto& t : tones) t.glideTo(tone, frames);
      lastTone = tone;
    }
    const double lowcut = p[ids::lowcut];
    if (lowcut != lastLowcut) {
      for (auto& l : lows) l.glideTo(lowcut, frames);
      lastLowcut = lowcut;
    }
    const int sync = jsRoundInt(p[ids::sync]);
    const bool moving = isMoving(ids::time) && syncedSeconds(sync, bpm, -1) < 0;
    return { mode, sync, moving, lowcut > kLowcutMin ? 1.0 : 0.0, p[ids::freeze] >= 0.5 ? 1.0 : 0.0 };
  }

  /** Moves the Low Cut's place in the loop and the Freeze one sample toward where they are going. */
  void step(const Block& b) {
    if (cut != b.cutTo) cut = b.cutTo > cut ? std::fmin(1.0, cut + fade) : std::fmax(0.0, cut - fade);
    if (hold != b.holdTo) hold = b.holdTo > hold ? std::fmin(1.0, hold + fade) : std::fmax(0.0, hold - fade);
  }

  /** A repeat on its way back into channel `c`'s line: Tone, Low Cut, Feedback, bend, clip, DC. */
  double feed(int c, double x, double fb) {
    double y = tones[c].next(x);
    if (cut > 0) y -= lows[c].next(y) * cut;
    else lows[c].reset();
    return dcs[c].next(clipTail(bendTail(y * fb, fb)));
  }

  /** Writes a sample into each line; held, each is written what it held a whole loop back. */
  void writeLines(double wL, double wR, double lenL, double lenR, bool pingpong) {
    if (hold == 0) {
      clocked[0].write(wL);
      clocked[1].write(wR);
      return;
    }
    const double keepL = clocked[0].line.read(static_cast<int>(std::fmax(1.0, jsRound(lenL))));
    const double keepR = clocked[1].line.read(static_cast<int>(std::fmax(1.0, jsRound(lenR))));
    clocked[0].writeHeld(wL, pingpong ? keepR : keepL, hold);
    clocked[1].writeHeld(wR, pingpong ? keepL : keepR, hold);
  }

  /** A channel's line `length` back: linear for a clean line at a set time, as it always was. */
  double tapAt(int c, double length, int mode, bool cubic, ClockedTap& tap) {
    if (mode != 0) return clocked[c].read(length, tap);
    return cubic ? clocked[c].line.readHermite(length) : clocked[c].line.readLinear(length);
  }

  void pd_process(int frames) {
    if (loopSec >= 0) { processLoop(frames); return; }
    // No chain in the loop: nothing goes out of the second pair.
    std::memset(out(2), 0, sizeof(float) * static_cast<size_t>(frames));
    std::memset(out(3), 0, sizeof(float) * static_cast<size_t>(frames));
    const Block b = begin(frames);
    const double seconds = clamp(syncedSeconds(b.sync, bpm, p[ids::time]), 0.001, kMaxSec);
    const bool pingpong = p[ids::pingpong] >= 0.5;
    const double spread = p[ids::spread];
    const double most = kMaxSec * sampleRate - 2;
    const double firstL = seconds * sampleRate;
    // The right side sits later by the spread, up to half again the time.
    const double firstR = std::fmin(most, firstL * (1 + 0.5 * spread));
    // The length approaches its target over about twenty milliseconds, which is a glide and not
    // a jump: a set that sweeps the time hears a pitch bend, as it would from a tape. A Time
    // moving per sample is followed per sample, and only what jumps glides.
    const double k = 1.0 - std::exp(-1.0 / (0.02 * sampleRate));
    const double jump = kJumpSec * sampleRate;
    const bool cubic = b.moving || b.mode != 0;

    const float* inl = inL();
    const float* inr = inR();
    float* outl = outL();
    float* outr = outR();
    double lenL = length[0] != 0 ? length[0] : firstL;
    double lenR = length[1] != 0 ? length[1] : firstR;
    double targetL = b.moving && target[0] != 0 ? target[0] : firstL;
    double targetR = b.moving && target[1] != 0 ? target[1] : firstR;

    for (int i = 0; i < frames; ++i) {
      step(b);
      if (b.moving) {
        const double nextL = clamp(ctl(ids::time, i), 0.001, kMaxSec) * sampleRate;
        const double nextR = std::fmin(most, nextL * (1 + 0.5 * spread));
        if (std::fabs(nextL - targetL) <= jump) lenL += nextL - targetL;
        if (std::fabs(nextR - targetR) <= jump) lenR += nextR - targetR;
        targetL = nextL;
        targetR = nextR;
      }
      lenL += (targetL - lenL) * k;
      lenR += (targetR - lenR) * k;
      const double fb = ctl(ids::feedback, i);
      const double mix = ctl(ids::mix, i);
      const double dryL = inl[i];
      const double dryR = inr[i];
      clocked[0].clock(lenL);
      clocked[1].clock(lenR);
      const double readL = tapAt(0, lenL, b.mode, cubic, clocked[0].main);
      const double readR = tapAt(1, lenR, b.mode, cubic, clocked[1].main);
      // Ping-pong feeds each side's repeat into the other line; a plain delay feeds it back into
      // its own. The input enters on the left in ping-pong, so the first repeat is right.
      const double fedL = feed(0, pingpong ? readR : readL, fb);
      const double fedR = feed(1, pingpong ? readL : readR, fb);
      if (pingpong) writeLines((dryL + dryR) * 0.5 + fedL, fedR, lenL, lenR, true);
      else writeLines(dryL + fedL, dryR + fedR, lenL, lenR, false);
      // A lofi line's lost charge and its clock's whine are heard and not fed back.
      const double wetL = b.mode == 2 ? clocked[0].main.heard + clocked[0].whine() : readL;
      const double wetR = b.mode == 2 ? clocked[1].main.heard + clocked[1].whine() : readR;
      outl[i] = static_cast<float>(dryL + (wetL - dryL) * mix);
      outr[i] = static_cast<float>(dryR + (wetR - dryR) * mix);
    }
    length[0] = lenL;
    length[1] = lenR;
    target[0] = targetL;
    target[1] = targetR;
    if (frames > 0 && !isPlayable(outl[frames - 1])) reset();
  }

  /**
   * The delay with a chain in its feedback loop: the repeat taken out through the second pair
   * and brought back in on the key. The output tap reads the time; the tap that goes out reads it
   * early by the way round, so every repeat lands on the grid. A time shorter than the way round
   * is held at it. The tap that goes out has a read side of its own (the line's `second`).
   */
  void processLoop(int frames) {
    const Block b = begin(frames);
    const double seconds = clamp(syncedSeconds(b.sync, bpm, p[ids::time]), 0.001, kMaxSec);
    const bool pingpong = p[ids::pingpong] >= 0.5;
    const double spread = p[ids::spread];
    const double most = kMaxSec * sampleRate - 2;
    const double trip = std::fmin(most, loopSec * sampleRate);
    const double firstL = std::fmax(trip, seconds * sampleRate);
    const double firstR = std::fmax(trip, std::fmin(most, seconds * sampleRate * (1 + 0.5 * spread)));
    const double k = 1.0 - std::exp(-1.0 / (0.02 * sampleRate));
    const double jump = kJumpSec * sampleRate;
    const bool cubic = b.moving || b.mode != 0;

    const float* inl = inL();
    const float* inr = inR();
    const float* backl = keyL();
    const float* backr = keyR();
    float* outl = outL();
    float* outr = outR();
    float* sendl = out(2);
    float* sendr = out(3);
    double lenL = length[0] != 0 ? length[0] : firstL;
    double lenR = length[1] != 0 ? length[1] : firstR;
    double targetL = b.moving && target[0] != 0 ? target[0] : firstL;
    double targetR = b.moving && target[1] != 0 ? target[1] : firstR;

    for (int i = 0; i < frames; ++i) {
      step(b);
      if (b.moving) {
        const double s = clamp(ctl(ids::time, i), 0.001, kMaxSec) * sampleRate;
        const double nextL = std::fmax(trip, s);
        const double nextR = std::fmax(trip, std::fmin(most, s * (1 + 0.5 * spread)));
        if (std::fabs(nextL - targetL) <= jump) lenL += nextL - targetL;
        if (std::fabs(nextR - targetR) <= jump) lenR += nextR - targetR;
        targetL = nextL;
        targetR = nextR;
      }
      lenL += (targetL - lenL) * k;
      lenR += (targetR - lenR) * k;
      const double fb = ctl(ids::feedback, i);
      const double mix = ctl(ids::mix, i);
      const double dryL = inl[i];
      const double dryR = inr[i];
      clocked[0].clock(lenL);
      clocked[1].clock(lenR);
      const double readL = tapAt(0, lenL, b.mode, cubic, clocked[0].main);
      const double readR = tapAt(1, lenR, b.mode, cubic, clocked[1].main);
      const double retL = backl[i];
      const double retR = backr[i];
      // Held, the line loops on its own and what comes back from the chain is left out.
      const double fedL = feed(0, pingpong ? retR : retL, fb);
      const double fedR = feed(1, pingpong ? retL : retR, fb);
      if (pingpong) writeLines((dryL + dryR) * 0.5 + fedL, fedR, lenL, lenR, true);
      else writeLines(dryL + fedL, dryR + fedR, lenL, lenR, false);
      // After the write, a tap of one is the sample just written. A length still gliding up to a
      // longer way round reads no nearer than that sample.
      sendl[i] = static_cast<float>(tapAt(0, std::fmax(1.0, lenL - trip + 1), b.mode, cubic, clocked[0].second));
      sendr[i] = static_cast<float>(tapAt(1, std::fmax(1.0, lenR - trip + 1), b.mode, cubic, clocked[1].second));
      const double wetL = b.mode == 2 ? clocked[0].main.heard + clocked[0].whine() : readL;
      const double wetR = b.mode == 2 ? clocked[1].main.heard + clocked[1].whine() : readR;
      outl[i] = static_cast<float>(dryL + (wetL - dryL) * mix);
      outr[i] = static_cast<float>(dryR + (wetR - dryR) * mix);
    }
    length[0] = lenL;
    length[1] = lenR;
    target[0] = targetL;
    target[1] = targetR;
    if (frames > 0 && !isPlayable(outl[frames - 1])) reset();
  }
};

}  // namespace pd_Delay

extern "C" PdAny* pd_make_Delay() { return new PdAdapter<pd_Delay::Device>(); }
