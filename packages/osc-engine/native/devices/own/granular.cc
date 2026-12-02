// The Granular synth: a sample played as a cloud of grains, one cloud per note.
//
// Translated from web-engine/src/devices/granular.mjs, and held to it sample for sample by
// osc-engine's native-device-parity.test.mjs.
//
// This is the device the SAMPLE PATH was built for: every other one of poptart's own devices
// makes its sound out of its controls, and this one makes it out of a file. The frames arrive
// through `pd_sample` - read out of the buffer sclang already loaded for the sample pack, summed
// to one channel on the non-realtime thread, and handed over as a pointer the host owns (see
// PoptartDevice.cpp's sample stages, and pd-device.h). With no file named the synth is silent,
// which is what the browser does too.
//
// A DRAWN window reaches it through the host's /shape command (pd_shape), sampled by the engine
// as the browser's engine samples one; and what it is doing - the grains in flight - goes back
// to the device window through pd_report, in the order the browser's report() lists them.
//
// CHARACTER is own/dsp/character.h, applied as granular.mjs says: the transposition alone.
// A moving bend is read per sample, at each grain's start, as granular.mjs reads it (pd_bend_buffer).

#include "own/pd-own.h"
#include "own/dsp/adsr.h"
#include "own/dsp/character.h"
#include "pd-own-ids.h"

#include <cmath>
#include <cstring>

namespace pd_Granular {

namespace ids = pd_ids::Granular;
using namespace pd_own;

/**
 * The voices, sample slots and window slots a fresh device has room for: what the controls
 * stopped at before they were open. Not a most - past them the room grows through the work round
 * (pd_own::Pool). An index past anything loaded plays nothing, as an empty slot does.
 */
constexpr int kFirstVoices = 8;
constexpr int kFirstSampleSlots = 32;
constexpr int kMaxGrains = 24;    // per voice

/** The last hundredth of a grain, faded, so a window that ends loud does not click. */
inline double grainTail(double t) { return std::fmin(1.0, (1.0 - t) * 100.0); }

/** The shipped windows, and the room past them a fresh device has for drawn ones. */
constexpr int kWindows = 6;
constexpr int kFirstWindowSlots = kWindows + 8;
/** The points a drawn window is sampled at: the browser engine's SHAPE_POINTS. */
constexpr int kShapePoints = 256;
/** How many grains the window is told about at once (REPORTED_GRAINS). */
constexpr int kReportedGrains = 48;

/** A drawn window, read at `t` - linear between the points the engine sampled. */
inline double drawnWindow(const float* table, int n, double t) {
  const double x = clamp(t, 0.0, 1.0) * (n - 1);
  const int i = static_cast<int>(std::floor(x));
  const double a = table[i];
  const double b = table[i + 1 < n ? i + 1 : n - 1];
  return (a + (b - a) * (x - i)) * grainTail(t);
}

/**
 * One grain's amplitude at `t` through its length, by window shape.
 *
 * The same six shapes the browser ships, in the same order - the order is the control's option
 * list, and an index is what a saved song holds. An index past these with no drawn window in it
 * plays the first, which is what the browser does with an empty shape slot.
 */
inline double grainWindow(int mode, double t) {
  if (mode == 5) return 0.42 - 0.5 * std::cos(2 * M_PI * t) + 0.08 * std::cos(4 * M_PI * t);
  // A grain with a transient of its own: struck at the front, decaying away. This is what makes
  // a cloud read as notes rather than as a pad.
  if (mode == 4) return grainWindow(3, 1.0 - t);
  if (mode == 3) return (t < 0.01 ? t * 100.0 : std::exp(-6.0 * (t - 0.01))) * grainTail(t);
  if (mode == 2) return t < 0.05 ? t * 20.0 : (t > 0.95 ? (1.0 - t) * 20.0 : 1.0);
  if (mode == 1) return 1.0 - std::fabs(t * 2.0 - 1.0);
  return 0.5 - 0.5 * std::cos(2 * M_PI * t);
}

/** The controls, as the browser's own `p` struct holds them. */
struct Params {
  int sample = 0;
  double position = 0.2, spray = 0.05, scan = 0;
  double size = 120, density = 30, pitch = 0, random = 0;
  int window = 0;
  double spread = 0.5, reverse = 0;
  double attack = 0.02, decay = 0.1, sustain = 1, release = 0.3, level = 0.7;
  /** The level per sample while it is moving, else null (the browser's levelA). */
  const float* levelA = nullptr;
  /** The track's .bend(), in semitones: read as each grain starts. */
  double bend = 0;
  /** The bend per sample while it moves (pd_bend_buffer), null while it holds still. */
  const float* bendA = nullptr;
};

/** One loaded file: mono frames at the file's own rate, owned by the host. */
struct Sample {
  const float* data = nullptr;
  int frames = 0;
  double sampleRate = 48000.0;
};

struct Grain {
  bool on = false;
  double pos = 0, from = 0, pan = 0, rate = 1, l = 1, r = 1;
  int len = 1, at = 0;
};

struct Voice {
  double sampleRate = 48000.0;
  Adsr env;
  Grain grains[kMaxGrains];
  double note = -1;
  double velocity = 1;
  int age = 0;
  bool releasing = false;
  int until = 0;
  double scanned = 0;          // how far the scan has moved the position, in samples
  unsigned int seed = 1;
  const Character* character = nullptr;
  CharacterVoice<1> cv;

  void init(double sr, const Character* c, int slot) {
    sampleRate = sr;
    character = c;
    cv.bind(c, slot);
    env.init(sr);
  }

  bool active() const { return env.active(); }

  /**
   * xorshift32, as the browser's voice writes it - and note that ALL THREE SHIFTS ARE UNSIGNED
   * here, where the wavetable's noise has a signed middle shift. They are two different
   * generators in the browser's own source and copying either one over the other would change
   * every grain's start, length and pan.
   */
  double random() {
    unsigned int x = seed;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    seed = x;
    return static_cast<double>(x) / 4294967296.0;
  }

  void noteOn(double n, double vel, unsigned int s) {
    note = n;
    velocity = vel;
    releasing = false;
    seed = s ? s : 1u;
    until = 0;
    scanned = 0;
    for (auto& g : grains) g.on = false;
    env.gateOn(true);
  }

  void noteOff() {
    releasing = true;
    env.gateOff();
  }

  void process(float* outl, float* outr, int count, const Params& p, const Sample* sample,
               const float* drawn, int drawnLength) {
    if (!env.active()) return;
    env.setStages(p.attack, p.decay, p.sustain, p.release, -4, -4, -4);
    const double sr = sampleRate;
    const float* data = sample ? sample->data : nullptr;
    const int len = data ? sample->frames : 0;
    // The file's own rate against the engine's: a sample read at one step a sample plays at its
    // recorded speed only when the two agree.
    const double fileRate = sample ? sample->sampleRate / sr : 1.0;
    double ratioBase = std::pow(2.0, (note - 60 + p.pitch + p.bend) / 12.0) * fileRate;
    const bool on = character->on;
    double played = note + p.pitch + p.bend;
    for (int i = 0; i < count; ++i) {
      // A moving bend, per sample, as granular.mjs reads it.
      if (p.bendA) {
        const double bend = static_cast<double>(p.bendA[i]);
        ratioBase = std::pow(2.0, (note - 60 + p.pitch + bend) / 12.0) * fileRate;
        played = note + p.pitch + bend;
      }
      const double env0 = env.next() * velocity;
      if (on) cv.tick(played);
      if (len > 0 && --until <= 0) {
        until = static_cast<int>(std::fmax(1.0, jsRound((sr / p.density) * (0.8 + 0.4 * random()))));
        Grain* g = nullptr;
        for (auto& one : grains) if (!one.on) { g = &one; break; }
        if (g) {
          const double spray = (random() * 2 - 1) * p.spray * len;
          const double center = std::fmod(p.position * len + scanned + spray + len * 4.0, (double)len);
          g->len = static_cast<int>(std::fmax(32.0, jsRound(p.size * 0.001 * sr)));
          const double tune = on ? std::pow(2.0, cv.cents[0] / 1200) : 1.0;
          g->rate = ratioBase * tune * std::pow(2.0, (p.random * (random() * 2 - 1)) / 12.0);
          if (random() < p.reverse) g->rate = -g->rate;
          g->pos = center;
          g->from = center;
          g->at = 0;
          const double pan = (random() * 2 - 1) * p.spread;
          g->pan = pan;
          g->l = std::cos(((pan + 1) * M_PI) / 4) * M_SQRT2;
          g->r = std::sin(((pan + 1) * M_PI) / 4) * M_SQRT2;
          g->on = true;
        }
      }
      // The scan moves through the file at the same speed whatever note is playing: the note
      // repitches the grains, not the journey through the sample.
      scanned += p.scan * fileRate;
      double l = 0;
      double r = 0;
      if (len > 0) {
        for (auto& g : grains) {
          if (!g.on) continue;
          const double t = static_cast<double>(g.at) / g.len;
          const double w = drawn ? drawnWindow(drawn, drawnLength, t) : grainWindow(p.window, t);
          const double pos = std::fmod(std::fmod(g.pos, (double)len) + len, (double)len);
          const int whole = static_cast<int>(std::floor(pos));
          const double frac = pos - whole;
          const int b = (whole + 1) % len;
          const double v = ((double)data[whole] + ((double)data[b] - (double)data[whole]) * frac) * w;
          l += v * g.l;
          r += v * g.r;
          g.pos += g.rate;
          if (++g.at >= g.len) g.on = false;
        }
      }
      const double gain = env0 * (p.levelA ? static_cast<double>(p.levelA[i]) : p.level) * 0.5;
      // One rounding per voice, as `outL[i] += l * g` on a Float32Array gives: the sum is a
      // double there too, and only the store is a float.
      outl[i] = static_cast<float>((double)outl[i] + l * gain);
      outr[i] = static_cast<float>((double)outr[i] + r * gain);
    }
  }
};

struct Device : pd_own::Device<ids::kCount, 2> {
  Params params;
  Pool<Sample> samples;
  Pool<Voice> voices;
  int voiceCount = 4;
  int clock = 0;
  unsigned int seed = 7;
  Character character;

  struct Event { int kind; double note; double velocity; };
  Event events[64];
  int eventCount = 0;

  void pd_init(double sr) {
    sampleRate = sr;
    voices.reserve(kFirstVoices, [](Voice&) {});
    samples.reserve(kFirstSampleSlots, [](Sample&) {});
    windows.reserve(kFirstWindowSlots, [](Drawn&) {});
    character = Character();
    character.init(sr);
    int slot = 0;
    for (auto& v : voices) v.init(sr, &character, slot++);
    eventCount = 0;
  }

  /** character()'s voice half (granular.mjs's setCharacter). */
  void pd_character(unsigned int seed, double drift, double spread, double tracking) {
    character.set(seed, drift, spread, tracking);
  }

  /** A drawn window, by window slot. Copied: the host's memory is not ours. */
  struct Drawn { float table[kShapePoints]; int length = 0; };
  Pool<Drawn> windows;

  /** A file the host read for us, on the control that takes one: summed to one channel. */
  bool pd_sample(int param, int slot, const PdSample& file) {
    if (param != ids::sample || slot < 0) return true;
    // A slot past the room there is: room is asked for, and the file comes again once it is made.
    if (slot >= samples.size()) { samples.ask(slot + 1); return false; }
    samples[slot] = Sample{ file.mono, file.frames, file.sampleRate > 0 ? file.sampleRate : sampleRate };
    return true;
  }

  /** A window somebody drew, for a window slot past the shipped ones. */
  bool pd_shape(int param, int slot, const float* table, int count) {
    if (param != ids::window || slot < 0 || !table || count <= 0) return true;
    if (slot >= windows.size()) { windows.ask(slot + 1); return false; }
    const int n = count < kShapePoints ? count : kShapePoints;
    Drawn& one = windows[slot];
    std::memcpy(one.table, table, sizeof(float) * static_cast<size_t>(n));
    one.length = n;
    return true;
  }

  bool pd_work_wanted() { return voices.wanted() | samples.wanted() | windows.wanted(); }
  void pd_work() {
    const double sr = sampleRate;
    const Character* c = &character;
    int slot = voices.size();
    voices.build([sr, c, &slot](Voice& v) { v.init(sr, c, slot++); });
    samples.build([](Sample&) {});
    windows.build([](Drawn&) {});
  }
  void pd_work_done() { voices.install(); samples.install(); windows.install(); }
  void pd_work_release() { voices.release(); samples.release(); windows.release(); }

  /**
   * The grains in flight: four floats each - where it started and how far through its life it
   * is, its pan, and the stretch of the file it plays as a share of the file - which is the
   * browser's report() entry by entry, voices in order and grains in order within a voice.
   */
  int pd_report(float* out, int capacity) {
    const int which = params.sample;
    const Sample* sample = (which >= 0 && which < samples.size() && samples[which].data
                            && samples[which].frames > 0) ? &samples[which] : nullptr;
    if (!sample) return 0;
    const double len = sample->frames;
    int n = 0;
    for (auto& v : voices) {
      if (!v.active()) continue;
      for (auto& g : v.grains) {
        if (!g.on) continue;
        if (n / 4 >= kReportedGrains || n + 4 > capacity) return n;
        out[n++] = static_cast<float>(std::fmod(std::fmod(g.from, len) + len, len) / len);
        out[n++] = static_cast<float>(static_cast<double>(g.at) / g.len);
        out[n++] = static_cast<float>(g.pan);
        out[n++] = static_cast<float>((g.len * g.rate) / len);
      }
    }
    return n;
  }

  void pd_note_on(float note, float velocity) {
    if (eventCount < 64) events[eventCount++] = Event{ 1, note, velocity };
  }
  void pd_note_off(float note) {
    if (eventCount < 64) events[eventCount++] = Event{ 0, note, 0 };
  }
  void pd_bend(float semitones) { params.bend = isPlayable(semitones) ? semitones : 0.0; }
  void pd_bend_buffer(const float* values) { params.bendA = values; }

  void readParams() {
    Params& v = params;
    v.sample = jsRoundInt(p[ids::sample]);
    v.position = p[ids::position];
    v.spray = p[ids::spray];
    v.scan = p[ids::scan];
    v.size = p[ids::size];
    v.density = p[ids::density];
    v.pitch = p[ids::pitch];
    v.random = p[ids::random];
    v.window = jsRoundInt(p[ids::window]);
    v.spread = p[ids::spread];
    v.reverse = p[ids::reverse];
    v.attack = p[ids::attack];
    v.decay = p[ids::decay];
    v.sustain = p[ids::sustain];
    v.release = p[ids::release];
    v.level = p[ids::level];
    v.levelA = isMoving(ids::level) ? pb[ids::level] : nullptr;
    // As many as asked for, room grown through the work round (see the Wavetable's).
    const double want = jsRound(p[ids::voices]);
    const int asked = want < 1 ? 1 : (want > 1e6 ? 1000000 : static_cast<int>(want));
    voices.ask(asked);
    voiceCount = asked < voices.size() ? asked : voices.size();
  }

  /**
   * Picks a voice for a note: the one already playing it, a free one, the oldest one already
   * releasing, and finally the oldest sounding voice - the browser's allocate(), which is the
   * wavetable's too.
   */
  Voice* allocate(double note) {
    Voice* free = nullptr;
    Voice* oldestReleasing = nullptr;
    Voice* oldest = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      Voice& v = voices[i];
      if (v.active() && v.note == note && !v.releasing) return &v;
      if (!v.active()) { if (!free) free = &v; continue; }
      if (v.releasing && (!oldestReleasing || v.age < oldestReleasing->age)) oldestReleasing = &v;
      if (!oldest || v.age < oldest->age) oldest = &v;
    }
    if (free) return free;
    if (oldestReleasing) return oldestReleasing;
    if (oldest) return oldest;
    return &voices[0];
  }

  void pd_process(int frames) {
    readParams();
    for (int i = 0; i < eventCount; ++i) {
      if (events[i].kind == 1) {
        Voice* voice = allocate(events[i].note);
        voice->age = clock++;
        seed = seed * 1664525u + 1013904223u;
        voice->noteOn(events[i].note, events[i].velocity, seed);
        if (character.on) voice->cv.noteOn(events[i].note + params.pitch + (params.bendA ? static_cast<double>(params.bendA[0]) : params.bend));
      } else {
        for (auto& v : voices) {
          if (v.active() && v.note == events[i].note && !v.releasing) v.noteOff();
        }
      }
    }
    eventCount = 0;

    const int which = params.sample;
    const Sample* sample = (which >= 0 && which < samples.size() && samples[which].data
                            && samples[which].frames > 0) ? &samples[which] : nullptr;
    float* outl = outL();
    float* outr = outR();
    std::memset(outl, 0, sizeof(float) * static_cast<size_t>(frames));
    std::memset(outr, 0, sizeof(float) * static_cast<size_t>(frames));
    // Every ACTIVE voice renders, not only the first `voiceCount`: the count limits what a new
    // note may take, and a voice above it finishes its note rather than being cut off.
    const int window = params.window;
    const bool isDrawn = window >= 0 && window < windows.size() && windows[window].length > 0;
    const float* table = isDrawn ? windows[window].table : nullptr;
    const int tableLength = isDrawn ? windows[window].length : 0;
    for (auto& v : voices) if (v.active()) v.process(outl, outr, frames, params, sample, table, tableLength);
  }
};

}  // namespace pd_Granular

extern "C" PdAny* pd_make_Granular() { return new PdAdapter<pd_Granular::Device>(); }
