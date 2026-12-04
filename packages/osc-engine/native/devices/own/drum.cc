// The Drum: a struck body and a burst of noise, one hit per note.
//
// Translated from web-engine/src/devices/drum.mjs. The voice is own/dsp/drum.h, shared with the
// Kit; this is the device that strikes it with its own controls, every one read once, a sample
// into the hit, and kept while it rings. Level is read per sample (see own/pd-own.h). A Click
// Sample reaches it through pd_sample, summed to one channel by the host.

#include "own/pd-own.h"
#include "own/dsp/drum.h"
#include "pd-own-ids.h"

namespace pd_Drum {

namespace ids = pd_ids::Drum;
using namespace pd_own;
using pd_drum::DrumHit;
using pd_drum::Sample;
using Voice = pd_drum::Voice;

/** The voices a fresh device has room for (see the Wavetable's kFirstVoices). */
constexpr int kFirstVoices = 16;
/** The room a fresh device has for click files. */
constexpr int kFirstSampleSlots = 4;

/** The device's base, which is where a hit reads its controls from. */
using Base = pd_own::Device<ids::kCount, 2>;

struct Device : Base {
  Pool<Voice> voices;
  Character character;
  /** The loaded clicks, by Click Sample's option slot. */
  Pool<Sample> samples;
  int voiceCount = 8;
  long long clock = 0;
  unsigned int seed = 1;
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
    samples.reserve(kFirstSampleSlots, [](Sample&) {});
    voiceCount = 8;
    clock = 0;
    seed = 1;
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

  void readParams() {
    const double want = jsRound(p[ids::voices]);
    const int asked = want < 1 ? 1 : (want > 1e6 ? 1000000 : static_cast<int>(want));
    voices.ask(asked);
    voiceCount = asked < voices.size() ? asked : voices.size();
  }

  /** A file the host read for us, for Click Sample: summed to one channel. */
  bool pd_sample(int param, int slot, const PdSample& file) {
    if (param != ids::clicksample || slot < 0) return true;
    if (slot >= samples.size()) { samples.ask(slot + 1); return false; }
    samples[slot] = Sample{ file.mono, file.frames, file.sampleRate > 0 ? file.sampleRate : sampleRate };
    return true;
  }

  bool pd_work_wanted() { return voices.wanted() | samples.wanted(); }
  void pd_work() {
    const double sr = sampleRate;
    const Character* ch = &character;
    int slot = voices.size();
    voices.build([sr, ch, &slot](Voice& v) { v.init(sr, ch, slot++); });
    samples.build([](Sample&) {});
  }
  void pd_work_done() { voices.install(); samples.install(); }

  /** character()'s voice half (drum.mjs's setCharacter). */
  void pd_character(unsigned int seed, double drift, double spread, double tracking) {
    character.set(seed, drift, spread, tracking);
  }
  void pd_work_release() { voices.release(); samples.release(); }

  /** The click file Click Sample is on at sample `j`, or none. */
  const Sample* clickFile(int j) {
    const double index = jsRound(ctl(ids::clicksample, j));
    if (!(index >= 1)) return nullptr;
    const int i = static_cast<int>(index);
    if (i >= samples.size() || !samples[i].data || samples[i].frames <= 0) return nullptr;
    return &samples[i];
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

  void startNote(double note, double velocity, int j) {
    Voice* voice = allocate();
    voice->age = clock++;
    seed = static_cast<unsigned int>(seed * 1664525u + 1013904223u);
    DrumHit h;
    h.pitch = ctl(ids::pitch, j);
    h.material = ctl(ids::material, j);
    h.edge = ctl(ids::edge, j);
    h.decay = ctl(ids::decay, j);
    h.ring = ctl(ids::ring, j);
    h.drop = ctl(ids::drop, j);
    h.click = ctl(ids::click, j);
    h.clickpitch = ctl(ids::clickpitch, j);
    h.clickhp = ctl(ids::clickhp, j);
    h.clicklp = ctl(ids::clicklp, j);
    h.noise = ctl(ids::noise, j);
    h.noisetone = ctl(ids::noisetone, j);
    h.noiselength = ctl(ids::noiselength, j);
    h.noisetail = ctl(ids::noisetail, j);
    h.stutter = ctl(ids::stutter, j);
    h.fm = ctl(ids::fm, j);
    h.fmratio = ctl(ids::fmratio, j);
    h.cutoff = ctl(ids::cutoff, j);
    h.resonance = ctl(ids::resonance, j);
    h.filtersweep = ctl(ids::filtersweep, j);
    h.filterdecay = ctl(ids::filterdecay, j);
    h.drive = ctl(ids::drive, j);
    h.droptime = ctl(ids::droptime, j);
    h.fmdecay = ctl(ids::fmdecay, j);
    h.fmsnap = ctl(ids::fmsnap, j);
    h.fmfeedback = ctl(ids::fmfeedback, j);
    h.fmnoise = ctl(ids::fmnoise, j);
    h.fm2 = ctl(ids::fm2, j);
    h.fm2ratio = ctl(ids::fm2ratio, j);
    h.algorithm = ctl(ids::algorithm, j);
    voice->noteOn(note, velocity, seed, h, clickFile(j));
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
    const auto level = [this](int i) { return ctl(ids::level, i); };
    for (auto& v : voices) if (v.active) v.process(outl, outr, frames, bend, bendBuf, level);
  }
};

}  // namespace pd_Drum

extern "C" PdAny* pd_make_Drum() { return new PdAdapter<pd_Drum::Device>(); }
