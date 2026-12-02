// The Kick: an analog-style bass drum, one hit per note.
//
// Translated from web-engine/src/devices/kick.mjs, which says what each part is and why. The
// same state, the same arithmetic in the same order, in double; the parity test holds the two
// together. A control a signal moves is read per sample where the browser reads it per sample
// (see own/pd-own.h). A drawn Pitch Env or Amp Env curve reaches it through the host's /shape
// command (pd_shape), sampled by the engine exactly as the browser's engine samples it, and a
// Click Sample through pd_sample, summed to one channel by the host.
//
// CHARACTER is own/dsp/character.h, applied as kick.mjs says: spread alone, on the whole pitch and
// on Decay, one slot for both hits. A moving bend is read per sample, as kick.mjs reads it.

#include "own/pd-own.h"
#include "own/dsp/adsr.h"
#include "own/dsp/character.h"
#include "pd-own-ids.h"

namespace pd_Kick {

namespace ids = pd_ids::Kick;
using namespace pd_own;

constexpr double kSweepMaxSt = 48;
constexpr double kSweepSec = 0.073;
constexpr double kSweepKnee = 0.66;
constexpr double kSweepHoldSec = 0.003;
constexpr double kChargeSec = 0.0005;
constexpr double kPitchLowHz = 20;
constexpr double kPitchHighHz = 20000;
constexpr double kTailNote = 29;
constexpr double kSoftSweep = 0.3;
constexpr double kDriveMin = 0.1;
constexpr double kDriveMax = 6;
constexpr double kCurveKneeMin = 0.02;
constexpr double kCurveKneeMax = 3;
constexpr double kBodyBias = 0.08;
constexpr double kBodyHpHz = 4;
constexpr double kClickRiseSec = 0.0004;
constexpr double kNoiseGain = 0.7;
constexpr double kClickPitchMin = 375;
constexpr double kClickPitchCenter = 1500;
constexpr double kClickPitchMax = 6000;
constexpr double kToneSoftHz = 150;
constexpr double kToneBrightHz = 20000;
constexpr double kSilent = 1e-5;
constexpr double kChokeSec = 0.003;
constexpr double kDriveFull = 1.0 / 48;
constexpr double kDriveNone = 1.0 / 12;
constexpr double kTwoPi = 6.283185307179586;
constexpr double kSqrtHalf = 0.7071067811865476;
/** The points a drawn curve is sampled at: the browser engine's SHAPE_POINTS. */
constexpr int kShapePoints = 256;
/** The room a fresh device has for drawn curves and click files. */
constexpr int kFirstShapeSlots = 8;
constexpr int kFirstSampleSlots = 4;

inline double kickDrive(double drive) { return kDriveMin + (kDriveMax - kDriveMin) * clamp(drive, 0.0, 1.0); }
inline double kickCurveKnee(double curve) { return kCurveKneeMin * std::pow(kCurveKneeMax / kCurveKneeMin, clamp(curve, 0.0, 1.0)); }
inline double kickDrawX(double seconds, double span) { return std::fmax(0.0, seconds) / span; }
inline double kickPitchHz(double y) { return kPitchLowHz * std::pow(kPitchHighHz / kPitchLowHz, y); }
inline double kickPitchY(double hz) { return std::log(std::fmax(1e-9, hz) / kPitchLowHz) / std::log(kPitchHighHz / kPitchLowHz); }
inline double kickSweptHz(double hz, double st, double e) { return hz * (1 + (std::pow(2.0, st / 12) - 1) * e); }

/** A drawn curve, read at `t` - linear between the points the engine sampled. */
inline double drawnAt(const float* table, int n, double t) {
  const double x = clamp(t, 0.0, 1.0) * (n - 1);
  const int i = static_cast<int>(std::floor(x));
  const double a = table[i];
  const double b = table[i + 1 < n ? i + 1 : n - 1];
  return a + (b - a) * (x - i);
}

/**
 * A drawn pitch curve's level `x` of the way along it, for a note whose level is `noteY`: the
 * curve with its points on the note at 0, then each sample's share of the note (kick.mjs's
 * kickDrawnPitchAt). Held at its end past 1.
 */
inline double drawnPitchAt(const float* table, int length, double x, double noteY) {
  const int half = length >> 1;
  const double pos = clamp(x, 0.0, 1.0) * (half - 1);
  const int i = static_cast<int>(std::floor(pos));
  const int k = i + 1 < half ? i + 1 : half - 1;
  const double f = pos - i;
  const double base = table[i] + (static_cast<double>(table[k]) - table[i]) * f;
  const double share = table[half + i] + (static_cast<double>(table[half + k]) - table[half + i]) * f;
  return base + share * noteY;
}

/** The trigger pulse at sample `n` of a hit whose pulse ends at `edge` samples, both edges band-limited. */
inline double gateAt(long long n, double edge) {
  const double nd = static_cast<double>(n);
  double g = nd < edge ? 1.0 : 0.0;
  if (n == 0) g -= 0.5;
  if (nd < edge && edge <= nd + 1) {
    const double p = nd + 1 - edge;
    g -= p * p * 0.5;
  } else if (nd - 1 < edge && edge <= nd) {
    const double p = nd - edge;
    g += (1 - p) * (1 - p) * 0.5;
  }
  return g;
}

/** A drawn curve: a Pitch Env's is twice the points, its second half each sample's share of the note. */
struct Drawn { float table[2 * kShapePoints]; int length = 0; };

/** One loaded click: mono frames at the file's own rate, owned by the host. */
struct Sample {
  const float* data = nullptr;
  int frames = 0;
  double sampleRate = 48000.0;
};

/** The fixed sweep, stepped a sample at a time (kick.mjs's KickSweep). */
struct Sweep {
  double kc = 0, kFall = 0, hold = 0;
  double edge = 0, charge = 0, fall = 1;

  void init(double sr) {
    kc = 1 - std::exp(-1 / (kChargeSec * sr));
    kFall = std::exp(-1 / (kSweepSec * sr));
    hold = kSweepHoldSec * sr;
    start(0);
  }

  void start(double e) { edge = e; charge = 0; fall = 1; }

  double next(double nd) {
    if (nd < edge) {
      charge += (1 - charge) * kc;
      return charge;
    }
    if (nd < edge + hold) return charge;
    const double e = (1 + kSweepKnee) * fall - kSweepKnee;
    fall *= kFall;
    return e > 0 ? charge * e : 0.0;
  }
};

/** The device's base, which is where a voice reads a moving control from. */
using Base = pd_own::Device<ids::kCount, 2>;

struct Voice {
  double sampleRate = 48000.0;
  bool active = false;
  long long n = 0;
  double note = 0;
  double noteY = 0;
  double span = 0.4;
  double velocity = 1;
  double sweepScale = 1;
  long long age = 0;
  double phase = 0, edge = 0, env = 1;
  const Drawn* pitchTable = nullptr;
  const Drawn* ampTable = nullptr;
  Sweep sweep;
  int choke = -1;
  unsigned int state = 1;
  double hpIn = 0, hpOut = 0, lp = 0;
  double tickPhase = 0, clp = 0;
  const Sample* sample = nullptr;
  double spos = 0, sstep = 1;
  double floorHz = 0;
  double hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0;
  double tune = 0, decayScale = 1;

  void init(double sr) { sampleRate = sr; sweep.init(sr); reset(); age = 0; }

  void reset() {
    active = false;
    n = 0; note = 0; noteY = 0; span = 0.4; velocity = 1; sweepScale = 1;
    phase = 0; edge = 0;
    pitchTable = nullptr;
    ampTable = nullptr;
    sweep.start(0);
    env = 1;
    choke = -1;
    state = 1;
    hpIn = 0; hpOut = 0; lp = 0;
    tickPhase = 0; clp = 0;
    sample = nullptr;
    spos = 0; sstep = 1;
    floorHz = 0;
    hx1 = 0; hx2 = 0; hy1 = 0; hy2 = 0;
    tune = 0;
    decayScale = 1;
  }

  void noteOn(double nn, double vel, unsigned int seed, double clickMs, const Drawn* pt, const Drawn* at,
              const Sample* file, double sweepSt, double lengthMs) {
    const long long keepAge = age;
    reset();
    age = keepAge;
    active = true;
    note = nn;
    velocity = vel;
    sweepScale = 1 - kSoftSweep * (1 - clamp(vel, 0.0, 1.0));
    state = seed ? seed : 1u;
    edge = std::fmax(0.0, clickMs) * 0.001 * sampleRate;
    sweep.start(edge);
    pitchTable = pt;
    ampTable = at;
    noteY = kickPitchY(midiToHz(nn));
    span = std::fmax(1.0, lengthMs) * 0.001;
    if (file) {
      const double sr = sampleRate;
      sample = file;
      sstep = file->sampleRate / sr;
      if (pt) {
        floorHz = kickPitchHz(drawnPitchAt(pt->table, pt->length, 0, noteY));
      } else {
        const double st = clamp(sweepSt, 0.0, kSweepMaxSt) * sweepScale;
        floorHz = midiToHz(kTailNote) * std::pow(2.0, st / 12);
      }
    }
  }

  int chokeLength() const {
    const double c = jsRound(kChokeSec * sampleRate);
    return c < 1 ? 1 : static_cast<int>(c);
  }

  void chokeOff() { if (active && choke < 0) choke = chokeLength(); }

  double white() {
    unsigned int x = state;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    state = x;
    return static_cast<double>(x) / 2147483648.0 - 1.0;
  }

  /** Renders `count` samples, bent by `held`, or per sample by `bendA` while it moves (else null). */
  void process(float* outL, float* outR, int count, double held, const float* bendA, const Base& c) {
    const double sr = sampleRate;
    const double hpA = std::exp((-kTwoPi * kBodyHpHz) / sr);
    const double kRise = std::exp(-1 / (kClickRiseSec * sr));
    double lastTone = -1;
    double kTone = 1;
    double lastDecay = -1;
    double lastCurve = -1;
    double knee = 1;
    double kEnv = 1;
    double lastHp = -1;
    double hb0 = 0, hb1 = 0, hb2 = 0, ha1 = 0, ha2 = 0;
    double lastLp = -1;
    double kClick = 1;
    for (int i = 0; i < count; ++i) {
      if (!active) break;
      const long long nn = n;
      const double nd = static_cast<double>(nn);

      const double bend = bendA ? static_cast<double>(bendA[i]) : held;
      double hz;
      if (pitchTable) {
        hz = kickPitchHz(drawnPitchAt(pitchTable->table, pitchTable->length, kickDrawX(nd / sr, span), noteY)) * std::pow(2.0, (bend + tune) / 12);
      } else {
        const double st = clamp(c.ctl(ids::sweep, i), 0.0, kSweepMaxSt) * sweepScale;
        hz = kickSweptHz(midiToHz(kTailNote + bend + tune), st, sweep.next(nd));
      }
      hz = std::fmin(0.49 * sr, hz);

      const double decay = std::fmax(1e-3, c.ctl(ids::decay, i)) * decayScale;
      double level;
      if (ampTable) {
        const double x = nd / (decay * sr);
        const double v = x < 1 ? drawnAt(ampTable->table, ampTable->length, x) : 0.0;
        level = v > 0 ? v : 0.0;
      } else {
        const double curve = c.ctl(ids::dcurve, i);
        if (decay != lastDecay || curve != lastCurve) {
          knee = kickCurveKnee(curve);
          kEnv = std::exp(-std::log((1 + knee) / knee) / (decay * sr));
          lastDecay = decay;
          lastCurve = curve;
        }
        const double envNow = (1 + knee) * env - knee;
        level = envNow > 0 ? envNow : 0.0;
        env *= kEnv;
      }

      const double pitch = clamp(c.ctl(ids::clickpitch, i), kClickPitchMin, kClickPitchMax);
      double src = 0;
      bool sounding = false;
      if (sample) {
        const float* d = sample->data;
        const int len = sample->frames;
        if (spos < len) {
          const long long k = static_cast<long long>(std::floor(spos));
          const double f = spos - static_cast<double>(k);
          const double a = d[k];
          const double b = k + 1 < len ? static_cast<double>(d[k + 1]) : 0.0;
          src = a + (b - a) * f;
          spos += sstep * (pitch / kClickPitchCenter);
          sounding = true;
        }
      } else if (nd <= edge + 1) {
        const double gate = gateAt(nn, edge);
        const double shape = clamp(c.ctl(ids::clicktone, i), 0.0, 1.0);
        const double pulse = gate * (1 - std::pow(kRise, nd));
        if (shape < 0.5) {
          const double w = shape * 2;
          const double tick = pulse * std::sin(kTwoPi * tickPhase);
          src = (1 - w) * tick + w * pulse;
        } else {
          const double w = (shape - 0.5) * 2;
          src = (1 - w) * pulse + w * white() * kNoiseGain * gate;
        }
        tickPhase += pitch / sr;
        if (tickPhase >= 1) tickPhase -= 1;
      }

      const double hpHz = std::fmin(0.45 * sr, std::fmax(floorHz, c.ctl(ids::clickhp, i)));
      if (hpHz != lastHp) {
        const double w = (kTwoPi * hpHz) / sr;
        const double cw = std::cos(w);
        const double alpha = std::sin(w) / (2 * kSqrtHalf);
        const double a0 = 1 + alpha;
        hb0 = (1 + cw) / 2 / a0;
        hb1 = -(1 + cw) / a0;
        hb2 = hb0;
        ha1 = (-2 * cw) / a0;
        ha2 = (1 - alpha) / a0;
        lastHp = hpHz;
      }
      const double y = hb0 * src + hb1 * hx1 + hb2 * hx2 - ha1 * hy1 - ha2 * hy2;
      hx2 = hx1; hx1 = src;
      hy2 = hy1; hy1 = y;
      const double lpHz = clamp(c.ctl(ids::clicklp, i), 1.0, 0.49 * sr);
      if (lpHz != lastLp) {
        kClick = 1 - std::exp((-kTwoPi * lpHz) / sr);
        lastLp = lpHz;
      }
      clp += kClick * (y - clp);
      const double click = c.ctl(ids::click, i) * velocity * clp;

      const double ratio = hz / sr;
      const double room = clamp((kDriveNone - ratio) / (kDriveNone - kDriveFull), 0.0, 1.0);
      const double drive = kDriveMin + (kickDrive(c.ctl(ids::drive, i)) - kDriveMin) * room;
      const double body = -std::sin(kTwoPi * phase) * level;
      phase += ratio;
      if (phase >= 1) phase -= 1;
      const double lift = std::tanh(drive * kBodyBias);
      const double shaped = (std::tanh(drive * (body + click + kBodyBias)) - lift) / (std::tanh(drive * (1 + kBodyBias)) - lift);
      hpOut = hpA * (hpOut + shaped - hpIn);
      hpIn = shaped;

      const double tone = clamp(c.ctl(ids::tone, i), 0.0, 1.0);
      if (tone != lastTone) {
        kTone = 1 - std::exp((-kTwoPi * kToneSoftHz * std::pow(kToneBrightHz / kToneSoftHz, tone)) / sr);
        lastTone = tone;
      }
      lp += kTone * (hpOut - lp);
      double gain = velocity * c.ctl(ids::level, i);
      if (choke >= 0) {
        gain *= static_cast<double>(choke) / chokeLength();
        choke -= 1;
        if (choke < 0) active = false;
      }
      const double v = lp * gain;
      outL[i] = static_cast<float>(outL[i] + v);
      outR[i] = static_cast<float>(outR[i] + v);
      n = nn + 1;

      if (level == 0 && !sounding && nd > edge + 1 && std::fabs(click) < kSilent
          && std::fabs(lp) < kSilent && std::fabs(hpOut) < kSilent) active = false;
    }
    if (!isPlayable(lp + hpOut + phase + clp + hy1)) reset();
  }
};

struct Device : Base {
  Voice voices[2];
  Character character;
  CharacterVoice<1> cv;
  /** The drawn curves, by option slot: Pitch Env's and Amp Env's, each numbered on its own. */
  Pool<Drawn> pitchShapes;
  Pool<Drawn> ampShapes;
  /** The loaded clicks, by Click Sample's option slot. */
  Pool<Sample> samples;
  long long clock = 0;
  unsigned int seed = 1;
  double bend = 0;
  /** The bend per sample while it moves (pd_bend_buffer), null while it holds still. */
  const float* bendBuf = nullptr;
  double lastNote = -1;
  bool played = false;
  struct Event { double note; double velocity; };
  Event events[64];
  int eventCount = 0;

  void pd_init(double sr) {
    sampleRate = sr;
    for (auto& v : voices) v.init(sr);
    character = Character();
    character.init(sr);
    cv.bind(&character, 0);
    pitchShapes.reserve(kFirstShapeSlots, [](Drawn&) {});
    ampShapes.reserve(kFirstShapeSlots, [](Drawn&) {});
    samples.reserve(kFirstSampleSlots, [](Sample&) {});
    clock = 0;
    seed = 1;
    bend = 0;
    bendBuf = nullptr;
    played = false;
    eventCount = 0;
  }

  void pd_note_on(float note, float velocity) {
    if (eventCount < 64) events[eventCount++] = { note, velocity };
  }

  /** A hit plays out whatever the note's length; all notes off fades whatever is sounding. */
  void pd_note_off(float note) {
    if (note < 0) {
      eventCount = 0;
      for (auto& v : voices) v.chokeOff();
    }
  }

  /** character()'s voice half (kick.mjs's setCharacter). */
  void pd_character(unsigned int seed, double drift, double spread, double tracking) {
    character.set(seed, drift, spread, tracking);
  }

  void pd_bend(float semitones) { bend = isPlayable(semitones) ? semitones : 0.0; }
  void pd_bend_buffer(const float* values) { bendBuf = values; }

  /** A curve somebody drew, for a Pitch Env or Amp Env slot past the fixed one. */
  bool pd_shape(int param, int slot, const float* table, int count) {
    Pool<Drawn>* pool = param == ids::pitchenv ? &pitchShapes : (param == ids::ampenv ? &ampShapes : nullptr);
    if (!pool || slot < 0 || !table || count <= 0) return true;
    if (slot >= pool->size()) { pool->ask(slot + 1); return false; }
    const int n = count < 2 * kShapePoints ? count : 2 * kShapePoints;
    Drawn& one = (*pool)[slot];
    std::memcpy(one.table, table, sizeof(float) * static_cast<size_t>(n));
    one.length = n;
    return true;
  }

  /** A file the host read for us, for Click Sample: summed to one channel. */
  bool pd_sample(int param, int slot, const PdSample& file) {
    if (param != ids::clicksample || slot < 0) return true;
    if (slot >= samples.size()) { samples.ask(slot + 1); return false; }
    samples[slot] = Sample{ file.mono, file.frames, file.sampleRate > 0 ? file.sampleRate : sampleRate };
    return true;
  }

  /** The note last played, for the picture of a drawn curve (kick.mjs's report). */
  int pd_report(float* out, int capacity) {
    if (!played || capacity < 1) return 0;
    out[0] = static_cast<float>(lastNote);
    return 1;
  }

  bool pd_work_wanted() { return pitchShapes.wanted() | ampShapes.wanted() | samples.wanted(); }
  void pd_work() {
    pitchShapes.build([](Drawn&) {});
    ampShapes.build([](Drawn&) {});
    samples.build([](Sample&) {});
  }
  void pd_work_done() { pitchShapes.install(); ampShapes.install(); samples.install(); }
  void pd_work_release() { pitchShapes.release(); ampShapes.release(); samples.release(); }

  const Drawn* drawn(int param, Pool<Drawn>& pool) {
    const double index = jsRound(p[param]);
    if (!(index >= 1)) return nullptr;
    const int i = static_cast<int>(index);
    if (i >= pool.size() || pool[i].length <= 0) return nullptr;
    return &pool[i];
  }

  const Sample* clickFile() {
    const double index = jsRound(p[ids::clicksample]);
    if (!(index >= 1)) return nullptr;
    const int i = static_cast<int>(index);
    if (i >= samples.size() || !samples[i].data || samples[i].frames <= 0) return nullptr;
    return &samples[i];
  }

  void startNote(double note, double velocity) {
    Voice* voice = nullptr;
    for (auto& v : voices) if (!v.active) { voice = &v; break; }
    if (!voice) voice = voices[0].age <= voices[1].age ? &voices[0] : &voices[1];
    for (auto& v : voices) if (&v != voice) v.chokeOff();
    seed = static_cast<unsigned int>(seed * 1664525u + 1013904223u);
    voice->noteOn(note, velocity, seed, p[ids::clicklength], drawn(ids::pitchenv, pitchShapes), drawn(ids::ampenv, ampShapes),
                  clickFile(), p[ids::sweep], p[ids::length]);
    if (character.on) {
      cv.noteOn(note);
      voice->tune = cv.spreadCents[0] / 100;
      voice->decayScale = cv.envScale[0];
    }
    voice->age = clock++;
    lastNote = note;
    played = true;
  }

  void pd_process(int frames) {
    for (int i = 0; i < eventCount; ++i) startNote(events[i].note, events[i].velocity);
    eventCount = 0;
    float* outl = outL();
    float* outr = outR();
    std::memset(outl, 0, sizeof(float) * static_cast<size_t>(frames));
    std::memset(outr, 0, sizeof(float) * static_cast<size_t>(frames));
    for (auto& v : voices) if (v.active) v.process(outl, outr, frames, bend, bendBuf, *this);
  }
};

}  // namespace pd_Kick

extern "C" PdAny* pd_make_Kick() { return new PdAdapter<pd_Kick::Device>(); }
