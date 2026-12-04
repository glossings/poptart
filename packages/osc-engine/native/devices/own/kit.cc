// The Kit: eight struck sounds on one track, each the Drum's body and noise, every hit a little
// different and every sound slowly wandering.
//
// Translated from web-engine/src/devices/kit.mjs, which says how a note picks a sound and moves it
// off its home note, how the
// Sounds list is read and how Spread and Drift are shaped. The voice is the Drum's
// (own/dsp/drum.h); the drift lines are the filter bank's random lines (own/dsp/filterbank.h),
// read where the device is in samples played (`played`): the browser's frames plus the sample a
// note lands on, which is where the host cuts the block here. A Sounds list reaches it through
// pd_shape, as a Filterbank's Levels do, and is read at each strike.

#include <cstdint>
#include <cstring>

#include "own/pd-own.h"
#include "own/dsp/drum.h"
#include "own/dsp/filterbank.h"
#include "pd-own-ids.h"

namespace pd_Kit {

namespace ids = pd_ids::Kit;
using namespace pd_own;
using pd_drum::DrumHit;
using pd_drum::DrumNoise;
using Voice = pd_drum::Voice;

/** The voices a fresh device has room for (see the Wavetable's kFirstVoices). */
constexpr int kFirstVoices = 16;
constexpr int kSounds = 8;
constexpr int kFields = 28;
constexpr double kFirstNote = 36;
constexpr double kSoundSpacing = 12;
constexpr double kBodyNote = 60;
constexpr unsigned int kSpreadSeed = 0x2f6b1d93u;

/** kit.mjs's KIT_FIELDS, by place. */
enum Field { fPitch, fMaterial, fEdge, fDecay, fRing, fDrop, fClick, fNoise, fNoiseTone, fNoiseLength,
  fNoiseTail, fStutter, fFm, fFmRatio, fCutoff, fResonance, fFilterSweep, fFilterDecay, fDrive,
  fDropTime, fFmDecay, fFmSnap, fFmFeedback, fFmNoise, fFm2, fFm2Ratio, fAlgorithm, fLevel };

/** kit.mjs's KIT_RANGES: each field's range, the Drum control's of the same id. */
constexpr double kRanges[kFields][2] = {
  { -48, 48 }, { 0, 1 }, { 0, 1 }, { 0.01, 4 }, { 0, 1 }, { 0, 48 }, { 0, 1 }, { 0, 1 }, { 100, 16000 }, { 0.01, 2 },
  { 0, 1 }, { 0, 1 }, { 0, 1 }, { 0.25, 8 }, { 40, 20000 }, { 0, 1 }, { -96, 96 }, { 0.005, 4 }, { 0, 1 },
  { 0.001, 2 }, { 0.005, 4 }, { 0, 1 }, { 0, 1 }, { 0, 1 }, { 0, 1 }, { 0.25, 8 }, { 0, 2 }, { 0, 1 },
};

/** kit.mjs's KIT_SOUNDS: boom, rim, snare, clap, clave, tom, wood block, conga, with Drop Time at DROP_SHARE of Decay. */
constexpr double kSoundsTable[kSounds][kFields] = {
  { -18, 0.2, 0, 1, 0, 6, 0.2, 0.05, 500, 0.05, 0, 0, 0, 1, 120, 0.85, 48, 0.12, 0, 0.12, 0.2, 1, 0, 0, 0, 1, 0, 0.9 },
  { 10.47, 0.75, 0.3, 0.025, 0, 0, 1, 0.7, 2500, 0.015, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.003, 0.2, 1, 0, 0, 0, 1, 0, 0.6 },
  { -7.26, 0.8, 0, 0.21, 0, 6, 0.3, 0.45, 7000, 0.19, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.0252, 0.2, 1, 0, 0, 0, 1, 0, 0.7 },
  { 0, 0, 0, 0.1, 0, 0, 0, 1, 1100, 0.12, 0.5, 0.77, 0, 1, 20000, 0, 0, 0.2, 0, 0.012, 0.2, 1, 0, 0, 0, 1, 0, 0.7 },
  { 38.53, 0, 0, 0.065, 0, 0, 0.1, 0, 6000, 0.02, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.0078, 0.2, 1, 0, 0, 0, 1, 0, 0.5 },
  { -11.46, 0.05, 0, 0.4, 0, 1, 0.15, 0.02, 1500, 0.05, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.048, 0.2, 1, 0, 0, 0, 1, 0, 0.8 },
  { 28.31, 1, 0, 0.3, 0, 0, 0.5, 0.3, 3000, 0.03, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.036, 0.2, 1, 0, 0, 0, 1, 0, 0.5 },
  { -7.94, 1, 0, 0.9, 0, 0.5, 0.3, 0.1, 800, 0.08, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.108, 0.2, 1, 0, 0, 0, 1, 0, 0.8 },
};

/** kit.mjs's KIT_SPREAD and KIT_DRIFT. */
constexpr double kSpreadPitch = 1.5, kSpreadDecay = 0.4, kSpreadClick = 0.2, kSpreadTone = 0.5, kSpreadLevel = 3;
constexpr double kDriftPitch = 2, kDriftDecay = 0.5, kDriftClick = 0.25, kDriftTone = 0.75, kDriftMaterial = 0.2;
constexpr int kDrifted = 5;
constexpr double kDriftMinSec = 4;
constexpr double kDriftSpanSec = 10;

/** The sound a note plays, 0..7 (kit.mjs's kitSound). */
inline int kitSound(double note) {
  const double x = note - (kFirstNote - kSoundSpacing / 2);
  double s = std::floor(x / kSoundSpacing);
  // Checked by multiplying back, which is exact: -ffast-math may divide by multiplying by the
  // reciprocal, which can put a note on a home a hair below it and in the sound before.
  if (x - kSoundSpacing * s >= kSoundSpacing) s += 1;
  else if (x - kSoundSpacing * s < 0) s -= 1;
  return s < 0 ? 0 : (s > kSounds - 1 ? kSounds - 1 : static_cast<int>(s));
}

/** How far a note is from sound `s`'s home, in semitones (kit.mjs's kitOffset). */
inline double kitOffset(double note, int s) { return note - (kFirstNote + kSoundSpacing * s); }

/** Whether a float is a number, by its bits: -ffast-math lets the compiler assume isfinite. */
inline bool finiteBits(float x) {
  uint32_t b;
  std::memcpy(&b, &x, sizeof b);
  return (b & 0x7f800000u) != 0x7f800000u;
}

/** Field `f` of sound `s` from a Sounds list (kit.mjs's kitValue). */
inline double kitValue(const ListRef* list, int s, int f) {
  const int t = 3 * (s * kFields + f) + 2;
  if (!list || !list->table || t >= list->count || !finiteBits(list->table[t])) return kSoundsTable[s][f];
  const double v = list->table[t];
  return v < kRanges[f][0] ? kRanges[f][0] : (v > kRanges[f][1] ? kRanges[f][1] : v);
}

/** One drift line (kit.mjs's kitLine). */
struct Line {
  uint32_t seed = 0;
  double spacing = 1;
  double offset = 0;
  void make(int s, int k) {
    seed = hash32(0x6b1d5e37u + static_cast<uint32_t>(s * kDrifted + k) * 0x85ebca6bu);
    spacing = kDriftMinSec + kDriftSpanSec * (static_cast<double>(hash32(seed ^ 0x2545f491u)) / 4294967296.0);
    offset = static_cast<double>(hash32(seed ^ 0x68e31da4u)) / 4294967296.0;
  }
  /** Where the line is at `sec` seconds, -1..1 (kit.mjs's kitDrift). */
  double at(double sec) const {
    const double pos = sec / spacing + offset;
    const double jf = std::floor(pos);
    const int64_t j = static_cast<int64_t>(jf);
    const double y = 2 * fbHermite(linePoint(seed, j - 1), linePoint(seed, j), linePoint(seed, j + 1), linePoint(seed, j + 2), pos - jf) - 1;
    return y < -1 ? -1 : (y > 1 ? 1 : y);
  }
};

inline double clampField(double x, int f) { return x < kRanges[f][0] ? kRanges[f][0] : (x > kRanges[f][1] ? kRanges[f][1] : x); }

struct Device : pd_own::Device<ids::kCount, 2> {
  Pool<Voice> voices;
  Character character;
  ListSlots sounds;
  Line lines[kSounds][kDrifted];
  DrumNoise spreadRng;
  int voiceCount = 8;
  long long clock = 0;
  unsigned int seed = 1;
  int64_t played = 0;
  double bend = 0;
  /** The bend per sample while it moves (pd_bend_buffer), null while it holds still. */
  const float* bendBuf = nullptr;
  struct Event { double note; double velocity; };
  Event events[64];
  int eventCount = 0;

  void pd_init(double sr) {
    sampleRate = sr;
    character = Character();
    character.init(sr);
    voices.reserve(kFirstVoices, [](Voice&) {});
    int slot = 0;
    for (auto& v : voices) v.init(sr, &character, slot++);
    sounds.slots.reserve(2, [](ListRef&) {});
    for (int s = 0; s < kSounds; ++s) for (int k = 0; k < kDrifted; ++k) lines[s][k].make(s, k);
    spreadRng.seed(kSpreadSeed);
    voiceCount = 8;
    clock = 0;
    seed = 1;
    played = 0;
    bend = 0;
    bendBuf = nullptr;
    eventCount = 0;
  }

  void pd_note_on(float note, float velocity) {
    if (eventCount < 64) events[eventCount++] = { note, velocity };
  }

  /** A hit plays out. A stop (a negative note) drops only the hits not yet started. */
  void pd_note_off(float note) {
    if (note < 0) eventCount = 0;
  }

  void pd_bend(float semitones) { bend = isPlayable(semitones) ? semitones : 0.0; }
  void pd_bend_buffer(const float* values) { bendBuf = values; }

  /** A Sounds list, for its option slot. */
  bool pd_shape(int param, int slot, const float* table, int count) {
    if (param != ids::sounds || !table || count <= 0) return true;
    return sounds.put(slot, table, count);
  }

  void readParams() {
    const double want = jsRound(p[ids::voices]);
    const int asked = want < 1 ? 1 : (want > 1e6 ? 1000000 : static_cast<int>(want));
    voices.ask(asked);
    voiceCount = asked < voices.size() ? asked : voices.size();
  }

  bool pd_work_wanted() {
    const bool a = voices.wanted();
    const bool b = sounds.slots.wanted();
    return a || b;
  }
  void pd_work() {
    const double sr = sampleRate;
    const Character* ch = &character;
    int slot = voices.size();
    voices.build([sr, ch, &slot](Voice& v) { v.init(sr, ch, slot++); });
    sounds.slots.build([](ListRef&) {});
  }
  void pd_work_done() { voices.install(); sounds.slots.install(); }
  void pd_work_release() { voices.release(); sounds.slots.release(); }

  /** character()'s voice half (drum.mjs's setCharacter). */
  void pd_character(unsigned int s, double drift, double spread, double tracking) {
    character.set(s, drift, spread, tracking);
  }

  Voice* allocate() {
    Voice* oldest = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      Voice& v = voices[i];
      if (!v.active) return &v;
      if (!oldest || v.age < oldest->age) oldest = &v;
    }
    return oldest ? oldest : &voices[0];
  }

  /** Starts a hit of the sound the note picks, struck with Spread and Drift at sample `j`. */
  void startNote(double note, double velocity, int j) {
    Voice* voice = allocate();
    voice->age = clock++;
    seed = static_cast<unsigned int>(seed * 1664525u + 1013904223u);
    const int slot = jsRoundInt(ctl(ids::sounds, j));
    const ListRef* table = slot >= 1 ? sounds.at(slot) : nullptr;
    const int s = kitSound(note);
    DrumHit h;
    h.pitch = kitValue(table, s, fPitch);
    h.material = kitValue(table, s, fMaterial);
    h.edge = kitValue(table, s, fEdge);
    h.decay = kitValue(table, s, fDecay);
    h.ring = kitValue(table, s, fRing);
    h.drop = kitValue(table, s, fDrop);
    h.click = kitValue(table, s, fClick);
    h.noise = kitValue(table, s, fNoise);
    h.noisetone = kitValue(table, s, fNoiseTone);
    h.noiselength = kitValue(table, s, fNoiseLength);
    h.noisetail = kitValue(table, s, fNoiseTail);
    h.stutter = kitValue(table, s, fStutter);
    h.fm = kitValue(table, s, fFm);
    h.fmratio = kitValue(table, s, fFmRatio);
    h.cutoff = kitValue(table, s, fCutoff);
    h.resonance = kitValue(table, s, fResonance);
    h.filtersweep = kitValue(table, s, fFilterSweep);
    h.filterdecay = kitValue(table, s, fFilterDecay);
    h.drive = kitValue(table, s, fDrive);
    h.droptime = kitValue(table, s, fDropTime);
    h.fmdecay = kitValue(table, s, fFmDecay);
    h.fmsnap = kitValue(table, s, fFmSnap);
    h.fmfeedback = kitValue(table, s, fFmFeedback);
    h.fmnoise = kitValue(table, s, fFmNoise);
    h.fm2 = kitValue(table, s, fFm2);
    h.fm2ratio = kitValue(table, s, fFm2Ratio);
    h.algorithm = kitValue(table, s, fAlgorithm);
    double level = kitValue(table, s, fLevel);
    const double offset = kitOffset(note, s);
    h.pitch += offset;
    h.noisetone *= std::pow(2.0, offset / 12);
    h.clickpitch = clamp(offset, -pd_drum::kClickPitchSt, pd_drum::kClickPitchSt);
    const double spread = std::fmin(1.0, std::fmax(0.0, ctl(ids::spread, j)));
    const double r0 = spreadRng.white();
    const double r1 = spreadRng.white();
    const double r2 = spreadRng.white();
    const double r3 = spreadRng.white();
    const double r4 = spreadRng.white();
    double pitch = h.pitch + spread * kSpreadPitch * r0;
    double decay = h.decay * std::pow(2.0, spread * kSpreadDecay * r1);
    double click = h.click + spread * kSpreadClick * r2;
    double tone = h.noisetone * std::pow(2.0, spread * kSpreadTone * r3);
    level *= std::pow(10.0, (spread * kSpreadLevel * r4) / 20);
    double material = h.material;
    const double drift = std::fmin(1.0, std::fmax(0.0, ctl(ids::drift, j)));
    if (drift > 0) {
      const double sec = static_cast<double>(played + j) / sampleRate;
      const Line* ln = lines[s];
      pitch += drift * kDriftPitch * ln[0].at(sec);
      decay *= std::pow(2.0, drift * kDriftDecay * ln[1].at(sec));
      click += drift * kDriftClick * ln[2].at(sec);
      tone *= std::pow(2.0, drift * kDriftTone * ln[3].at(sec));
      material += drift * kDriftMaterial * ln[4].at(sec);
    }
    h.pitch = clampField(pitch, fPitch);
    // Drop Time stretched as far as Decay was (kit.mjs).
    const double stored = h.decay;
    h.decay = clampField(decay, fDecay);
    h.droptime = clampField(h.droptime * (h.decay / stored), fDropTime);
    h.click = clampField(click, fClick);
    h.noisetone = clampField(tone, fNoiseTone);
    h.material = clampField(material, fMaterial);
    voice->noteOn(kBodyNote, velocity, seed, h, nullptr, level);
  }

  void pd_process(int frames) {
    readParams();
    // A call starts at its notes; they are struck a sample in, where the call has one (drum.mjs).
    for (int i = 0; i < eventCount; ++i) startNote(events[i].note, events[i].velocity, frames > 1 ? 1 : 0);
    eventCount = 0;
    float* outl = outL();
    float* outr = outR();
    std::memset(outl, 0, sizeof(float) * static_cast<size_t>(frames));
    std::memset(outr, 0, sizeof(float) * static_cast<size_t>(frames));
    const auto lv = [this](int i) { return ctl(ids::level, i); };
    for (auto& v : voices) if (v.active) v.process(outl, outr, frames, bend, bendBuf, lv);
    played += frames;
  }
};

}  // namespace pd_Kit

extern "C" PdAny* pd_make_Kit() { return new PdAdapter<pd_Kit::Device>(); }
