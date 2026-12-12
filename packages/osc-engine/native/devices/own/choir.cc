// The Choir synth: every note a section of singers, each one resynthesized from measurements of a
// real singer.
//
// Translated from web-engine/src/devices/choir.mjs, line for line, and held to it by
// native-device-parity.test.mjs; the header of the browser file says what it does and why. The
// singers' tables are own/dsp/choir-data.h, generated with choir-data.mjs from the same
// measurements by build/choir/measure-singers.mjs.
//
// CHARACTER is own/dsp/character.h, applied as choir.mjs says: a note's singers move together.

#include "own/pd-own.h"
#include "own/dsp/adsr.h"
#include "own/dsp/filters.h"
#include "own/dsp/character.h"
#include "own/dsp/choir-data.h"
#include "pd-own-ids.h"

#include <cmath>
#include <cstring>

namespace pd_Choir {

namespace ids = pd_ids::Choir;
using namespace pd_own;
namespace data = pd_own::choir_data;

/** The voices a fresh device has room for, as the browser makes at first. Not a most. */
constexpr int kFirstVoices = 8;
/** How long a slide glides with Glide at zero, as the glide's time constant (CHOIR_SLIDE_SEC). */
constexpr double kSlideSec = 0.022;
constexpr int kMaxSingers = 8;
constexpr int kTick = 32;
constexpr int kHarmonics = 80;
constexpr double kTopHz = 11000;
constexpr double kTopFade = 0.05;
constexpr double kJitter = 0.004;
constexpr double kScoopCents = 35;
constexpr double kScoopSec = 0.25;
constexpr double kEntrySec = 0.03;
constexpr double kVibratoHz = 4.8;
constexpr double kVibratoSpreadHz = 1;
constexpr double kVibratoFadeSec = 1.2;
constexpr int kSectionTop[3] = { 52, 61, 68 };
constexpr double kSectionPan[4] = { 0.15, -0.2, 0.35, -0.45 };
constexpr double kPanStep = 0.28;
constexpr double kRegisterSemitones = 48;
constexpr double kRegisterNote = 64;
constexpr double kVoiceGain = 0.32;
constexpr double kSilentPower = 1e-12;
constexpr double kBreathBase = 750;
constexpr int kBreathBands = 9;
constexpr double kBreathK = 0.35;
constexpr double kBreathNorm = 0.8675;
constexpr double kTwoPi = 2 * M_PI;

/** CHOIR_BREATH_SCALE. */
inline double breathScale() { return std::sqrt(4096 / 8.02 / 22050 / 2); }

/** The tables in decibels, once, and every singer's place in them by section. */
struct Tables {
  double envDb[sizeof(data::kEnv) / sizeof(data::kEnv[0])];
  int pool[data::kSections][data::kSingers];
  int poolSize[data::kSections];
  Tables() {
    for (size_t i = 0; i < sizeof(data::kEnv) / sizeof(data::kEnv[0]); ++i) envDb[i] = data::kEnv[i] / 10.0;
    for (int s = 0; s < data::kSections; ++s) {
      poolSize[s] = 0;
      for (int i = 0; i < data::kSingers; ++i) if (data::kSection[i] == s) pool[s][poolSize[s]++] = i;
    }
  }
};
static const Tables kTables;

inline int envAt(int singer, int dynamic, int vowel, int kind) {
  return (((singer * data::kDynamics + dynamic) * data::kVowels + vowel) * 2 + kind) * data::kBins;
}

/** A note's section, from the bass (0) up (choirSection). */
inline int section(double note) {
  for (int i = 0; i < 3; ++i) if (note <= kSectionTop[i]) return i;
  return 3;
}

/** A level in decibels from a blended envelope, read at `hz` between its bins (choirEnvelopeDb). */
inline double envelopeDb(const double* env, int offset, double hz) {
  const double x = data::kBinsPerOctave * std::log2(std::fmax(hz, data::kBinBase) / data::kBinBase);
  int i = static_cast<int>(std::floor(x));
  if (i > data::kBins - 2) i = data::kBins - 2;
  double u = x - i;
  if (u > 1) u = 1;
  return env[offset + i] + (env[offset + i + 1] - env[offset + i]) * u;
}

/** A 32-bit xorshift (ChoirRandom). */
struct Random {
  unsigned int state = 1;
  void seed(unsigned int s) { state = s ? s : 1u; }
  double next() {
    unsigned int s = state;
    s ^= s << 13;
    s ^= s >> 17;
    s ^= s << 5;
    state = s;
    return s / 4294967296.0;
  }
  double gauss() {
    const double a = next();
    const double b = next();
    return std::sqrt(-2 * std::log(a + 1e-12)) * std::cos(kTwoPi * b);
  }
};

/** What every voice reads, worked out once a block from the controls. */
struct Params {
  double env[data::kSingers * 2 * data::kBins];
  double weights[data::kVowels] = { 1, 0, 0, 0, 0 };
  double soft = 0;
  double singers = 4;
  double breath = 1;
  double detune = 7;
  double vibrato = 10;
  double wobble = 1;
  double scatter = 0.04;
  double width = 1;
  double attack = 0.6, decay = 0.1, sustain = 1, release = 1.4;
  double acurve = -4, dcurve = -4, rcurve = -4;
  double glide = 0;
  double level = 0.7;
  const float* levelA = nullptr;
  double bend = 0;
  const float* bendA = nullptr;
};

struct Singer {
  int singer = 0;
  double phase = 0;
  double drift[kHarmonics + 1];
  double sinFrom[kHarmonics + 1];
  double cosFrom[kHarmonics + 1];
  double sinStep[kHarmonics + 1];
  double cosStep[kHarmonics + 1];
  double sinTo[kHarmonics + 1];
  double cosTo[kHarmonics + 1];
  int top = 0;
  double gain = 0;
  double gainStep = 0;
  double inc = 0;
  double detune = 0;
  double vibratoDepth = 1;
  double vibratoHz = kVibratoHz;
  double vibratoPhase = 0;
  double delay = 0;
  int motion = 0;
  bool scoops = true;
  bool fresh = true;
  double panL = 1;
  double panR = 1;

  void init() {
    for (int h = 0; h <= kHarmonics; ++h) {
      drift[h] = 0; sinFrom[h] = 0; cosFrom[h] = 0; sinStep[h] = 0; cosStep[h] = 0; sinTo[h] = 0; cosTo[h] = 0;
    }
    singer = 0; phase = 0; top = 0; gain = 0; gainStep = 0; inc = 0; detune = 0;
    vibratoDepth = 1; vibratoHz = kVibratoHz; vibratoPhase = 0; delay = 0; motion = 0;
    scoops = true; fresh = true; panL = 1; panR = 1;
  }
};

struct Voice {
  double sampleRate = 48000.0;
  const Character* character = nullptr;
  CharacterVoice<1> cv;
  Adsr env;
  Singer singers[kMaxSingers];
  int count = 4;
  int sectionIndex = 0;
  double note = -1;
  double velocity = 1;
  long long age = 0;
  bool releasing = false;
  int holds = 0;
  bool sliding = false;
  double targetHz = 440;
  double currentHz = 440;
  long long time = 0;
  int tickLeft = 0;
  bool ticked = false;
  Random random;
  Random noise;
  Svf bandL[kBreathBands];
  Svf bandR[kBreathBands];
  double breathFromL[kBreathBands];
  double breathFromR[kBreathBands];
  double breathStepL[kBreathBands];
  double breathStepR[kBreathBands];
  double powerL[kBreathBands];
  double powerR[kBreathBands];

  void init(double sr, const Character* c, int slot) {
    sampleRate = sr;
    character = c;
    cv.bind(c, slot);
    env.init(sr);
    for (auto& s : singers) s.init();
    count = 4;
    sectionIndex = 0;
    note = -1;
    velocity = 1;
    age = 0;
    releasing = false;
    holds = 0;
    sliding = false;
    targetHz = 440;
    currentHz = 440;
    time = 0;
    tickLeft = 0;
    ticked = false;
    random.seed(1);
    noise.seed(2);
    const double resonance = (2 - kBreathK) / 1.98;
    for (int k = 0; k < kBreathBands; ++k) {
      const double hz = kBreathBase * std::pow(2.0, k / 2.0);
      bandL[k].init(sr);
      bandR[k].init(sr);
      bandL[k].setCutoff(hz, resonance);
      bandR[k].setCutoff(hz, resonance);
      breathFromL[k] = 0; breathFromR[k] = 0; breathStepL[k] = 0; breathStepR[k] = 0;
      powerL[k] = 0; powerR[k] = 0;
    }
  }

  bool active() const { return env.active(); }

  void noteOn(double n, double vel, const Params& p, unsigned int seed, double glideFrom) {
    const bool fresh = !env.active();
    note = n;
    velocity = vel;
    releasing = false;
    targetHz = midiToHz(n);
    sliding = false;
    currentHz = glideFrom >= 0 && p.glide > 0 ? glideFrom : targetHz;
    if (character->on) cv.noteOn(n);
    if (!fresh && ticked) advance(kTick - tickLeft);
    const int was = fresh ? 0 : count;
    random.seed(seed);
    noise.seed(seed ^ 0x5bd1e995u);
    sectionIndex = section(n);
    const double asked = jsRound(p.singers);
    count = asked < 1 ? 1 : (asked > kMaxSingers ? kMaxSingers : static_cast<int>(asked));
    const int* pool = kTables.pool[sectionIndex];
    const int poolSize = kTables.poolSize[sectionIndex];
    for (int j = 0; j < count; ++j) {
      Singer& s = singers[j];
      Random& r = random;
      s.singer = pool[j % poolSize];
      s.detune = r.gauss();
      s.vibratoDepth = 0.6 + 0.8 * r.next();
      s.vibratoHz = kVibratoHz + kVibratoSpreadHz * r.next();
      s.vibratoPhase = kTwoPi * r.next();
      s.delay = std::fabs(r.gauss()) * p.scatter;
      s.motion = static_cast<int>(std::floor(r.next() * data::kMotionLength[s.singer]));
      const double phase = kTwoPi * r.next();
      if (j >= was) s.phase = phase;
      for (int h = 0; h <= kHarmonics; ++h) {
        const double drift = (r.next() - 0.5) * 0.2;
        if (j >= was) s.drift[h] = drift;
      }
      s.scoops = true;
      if (j >= was) {
        s.gain = 0;
        s.top = 0;
        for (int h = 0; h <= kHarmonics; ++h) { s.sinFrom[h] = 0; s.cosFrom[h] = 0; }
        s.fresh = true;
      }
      s.gainStep = 0;
    }
    if (fresh) {
      for (int k = 0; k < kBreathBands; ++k) {
        bandL[k].reset();
        bandR[k].reset();
        breathFromL[k] = 0;
        breathFromR[k] = 0;
      }
    }
    time = 0;
    tickLeft = 0;
    ticked = false;
    env.gateOn(true);
  }

  void slideTo(double n) {
    note = n;
    targetHz = midiToHz(n);
    sliding = true;
    if (releasing) {
      releasing = false;
      env.resume();
    }
  }

  void noteOff() {
    releasing = true;
    env.gateOff();
  }

  void tick(const Params& p, int t) {
    const double sr = sampleRate;
    const double glide = p.glide > 0 ? p.glide : sliding ? kSlideSec : 0;
    if (glide > 0 && currentHz != targetHz) {
      const double k = 1 - std::exp(-(kTick / sr) / std::fmax(1e-4, glide));
      currentHz += (targetHz - currentHz) * k;
      if (std::fabs(currentHz - targetHz) < 0.01) currentHz = targetHz;
    } else {
      currentHz = targetHz;
    }
    const double bend = p.bendA ? static_cast<double>(p.bendA[t]) : p.bend;
    double played = currentHz * std::pow(2.0, bend / 12);
    if (character->on) {
      cv.skip(kTick, 69 + 12 * std::log2(played / 440));
      played *= std::pow(2.0, cv.cents[0] / 1200);
    }
    const double now = time / sr;
    const double topHz = std::fmin(kTopHz, 0.5 * sr);
    const double fade = kTopFade * sr;
    const double share = 1 / std::sqrt(static_cast<double>(count));
    const double center = kSectionPan[sectionIndex] * p.width;
    const double* envs = p.env;
    const double reg = std::pow(played / midiToHz(kRegisterNote), 12 / kRegisterSemitones);
    for (int k = 0; k < kBreathBands; ++k) { powerL[k] = 0; powerR[k] = 0; }
    for (int j = 0; j < count; ++j) {
      Singer& s = singers[j];
      const double since = now - s.delay;
      double entry = since <= 0 ? 0 : since / kEntrySec;
      if (entry > 1) entry = 1;
      entry = entry * entry * (3 - 2 * entry);
      if (since >= kScoopSec) s.scoops = false;
      double scoop = 0;
      if (s.scoops) {
        const double left = 1 - std::fmax(0.0, since) / kScoopSec;
        scoop = -kScoopCents * left * left;
      }
      const long long length = data::kMotionLength[s.singer];
      const int m = data::kMotionStart[s.singer]
        + static_cast<int>((s.motion + static_cast<long long>(std::floor(now / data::kMotionHop))) % length);
      double vibrato = since <= 0 ? 0 : since / kVibratoFadeSec;
      if (vibrato > 1) vibrato = 1;
      const double cents = s.detune * p.detune + scoop + (data::kMotionCents[m] / 4.0) * p.wobble
        + p.vibrato * s.vibratoDepth * vibrato * std::sin(s.vibratoPhase + kTwoPi * s.vibratoHz * now);
      const double hz = played * std::pow(2.0, cents / 1200);
      s.inc = (kTwoPi * hz) / sr;

      const int at = s.singer * 2 * data::kBins;
      double topD = std::floor(topHz / hz);
      int top = topD > kHarmonics ? kHarmonics : static_cast<int>(topD);
      const double step = kTwoPi * kJitter * std::sqrt((hz * kTick) / sr);
      double power = 0;
      for (int h = 1; h <= top; ++h) {
        const double f = h * hz;
        double a = std::pow(10.0, envelopeDb(envs, at, f) / 20);
        const double edge = (topHz - f) / fade;
        if (edge < 1) a *= edge > 0 ? edge : 0;
        power += a * a;
        s.drift[h] += random.gauss() * step * h;
        s.sinTo[h] = a * std::cos(s.drift[h]);
        s.cosTo[h] = a * std::sin(s.drift[h]);
      }
      for (int h = top + 1; h <= s.top; ++h) { s.sinTo[h] = 0; s.cosTo[h] = 0; }
      const int reach = top > s.top ? top : s.top;
      for (int h = 1; h <= reach; ++h) {
        if (s.fresh) { s.sinFrom[h] = s.sinTo[h]; s.cosFrom[h] = s.cosTo[h]; }
        s.sinStep[h] = (s.sinTo[h] - s.sinFrom[h]) / kTick;
        s.cosStep[h] = (s.cosTo[h] - s.cosFrom[h]) / kTick;
      }
      s.top = reach;
      const double norm = power > kSilentPower ? 1 / std::sqrt(power) : 0;
      const double level = norm * std::pow(10.0, ((data::kMotionDb[m] / 20.0) * p.wobble) / 20) * entry * share * reg;
      if (s.fresh) s.gain = level;
      s.gainStep = (level - s.gain) / kTick;
      s.fresh = false;

      double pan = center + (j - (count - 1) / 2.0) * kPanStep * p.width;
      if (pan < -1) pan = -1; else if (pan > 1) pan = 1;
      const double gl = std::cos(((pan + 1) * M_PI) / 4);
      const double gr = std::sin(((pan + 1) * M_PI) / 4);
      s.panL = gl;
      s.panR = gr;
      for (int k = 0; k < kBreathBands; ++k) {
        const double fc = kBreathBase * std::pow(2.0, k / 2.0);
        const double b = std::pow(10.0, envelopeDb(envs, at + data::kBins, fc) / 20) * level;
        powerL[k] += b * b * gl * gl;
        powerR[k] += b * b * gr * gr;
      }
    }
    const double scale = breathScale() * std::sqrt(sr) * kBreathNorm * p.breath;
    const double nyquist = 0.45 * sr;
    for (int k = 0; k < kBreathBands; ++k) {
      const double audible = kBreathBase * std::pow(2.0, k / 2.0) < nyquist ? 1 : 0;
      const double breathL = std::sqrt(powerL[k]) * scale * audible;
      const double breathR = std::sqrt(powerR[k]) * scale * audible;
      breathStepL[k] = (breathL - breathFromL[k]) / kTick;
      breathStepR[k] = (breathR - breathFromR[k]) / kTick;
    }
  }

  void process(float* outL, float* outR, int count_, int offset, const Params& p) {
    if (!env.active()) return;
    const double ae = character->on ? cv.envScale[0] : 1;
    env.setStages(p.attack * ae, p.decay * ae, p.sustain, p.release * ae, p.acurve, p.dcurve, p.rcurve);
    const double vel = velocity * kVoiceGain;
    const int n = count;
    const double unit = std::sqrt(3.0);
    for (int i = 0; i < count_; ++i) {
      const int t = offset + i;
      if (tickLeft == 0) {
        if (ticked) advance(kTick);
        tick(p, t);
        tickLeft = kTick;
        ticked = true;
      }
      const int k = kTick - tickLeft;
      double left = 0;
      double right = 0;
      for (int j = 0; j < n; ++j) {
        Singer& s = singers[j];
        double ph = s.phase + s.inc;
        if (ph >= kTwoPi) ph -= kTwoPi;
        s.phase = ph;
        const double s1 = std::sin(ph);
        const double c1 = std::cos(ph);
        double sh = s1;
        double ch = c1;
        double sum = 0;
        const int top = s.top;
        for (int h = 1; h <= top; ++h) {
          sum += (s.sinFrom[h] + s.sinStep[h] * k) * sh + (s.cosFrom[h] + s.cosStep[h] * k) * ch;
          const double next = sh * c1 + ch * s1;
          ch = ch * c1 - sh * s1;
          sh = next;
        }
        const double v = sum * (s.gain + s.gainStep * k);
        left += v * s.panL;
        right += v * s.panR;
      }
      const double nl = (2 * noise.next() - 1) * unit;
      const double nr = (2 * noise.next() - 1) * unit;
      for (int b = 0; b < kBreathBands; ++b) {
        left += kBreathK * bandL[b].next(nl, 2) * (breathFromL[b] + breathStepL[b] * k);
        right += kBreathK * bandR[b].next(nr, 2) * (breathFromR[b] + breathStepR[b] * k);
      }
      const double g = env.next() * vel * (p.levelA ? static_cast<double>(p.levelA[t]) : p.level);
      // Summed in double and rounded once, as `outL[i] += left * g` on a Float32Array is.
      outL[i] = static_cast<float>(static_cast<double>(outL[i]) + left * g);
      outR[i] = static_cast<float>(static_cast<double>(outR[i]) + right * g);
      ++time;
      --tickLeft;
    }
  }

  void advance(int k) {
    const bool whole = k >= kTick;
    for (int j = 0; j < count; ++j) {
      Singer& s = singers[j];
      for (int h = 1; h <= s.top; ++h) {
        s.sinFrom[h] = whole ? s.sinTo[h] : s.sinFrom[h] + s.sinStep[h] * k;
        s.cosFrom[h] = whole ? s.cosTo[h] : s.cosFrom[h] + s.cosStep[h] * k;
      }
      s.gain += s.gainStep * k;
    }
    for (int b = 0; b < kBreathBands; ++b) {
      breathFromL[b] += breathStepL[b] * k;
      breathFromR[b] += breathStepR[b] * k;
    }
  }
};

struct Device : pd_own::Device<ids::kCount, 2> {
  Params params;
  Pool<Voice> voices;
  Character character;
  int voiceCount = 8;
  long long clock = 0;
  unsigned int seed = 1;
  struct Event { int at; int kind; double note; double velocity; bool slide; };
  Event events[64];
  int eventCount = 0;
  /** The track's bend per sample while it moves (pd_bend_buffer), null while it holds still. */
  const float* bendBuf = nullptr;

  void pd_init(double sr) {
    sampleRate = sr;
    params = Params();
    character = Character();
    character.init(sr);
    voices.reserve(kFirstVoices, [](Voice&) {});
    int slot = 0;
    for (auto& v : voices) v.init(sr, &character, slot++);
    voiceCount = 8;
    clock = 0;
    bendBuf = nullptr;
    seed = 1;
    eventCount = 0;
  }

  void pd_note_on(float note, float velocity) { pd_note_on_at(note, velocity, 0); }
  void pd_note_off(float note) { pd_note_off_at(note, 0); }

  void pd_note_on_at(float note, float velocity, int offset) {
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 1, note, velocity, false };
  }
  void pd_note_slide(float note, float velocity) { pd_note_slide_at(note, velocity, 0); }
  void pd_note_slide_at(float note, float velocity, int offset) {
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 1, note, velocity, true };
  }

  void pd_note_off_at(float note, int offset) {
    if (note < 0) {
      eventCount = 0;
      for (auto& v : voices) {
        v.holds = 0;
        if (v.active()) v.noteOff();
      }
      return;
    }
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 0, note, 0, false };
  }

  void pd_bend(float semitones) { params.bend = isPlayable(semitones) ? semitones : 0.0; }
  void pd_bend_buffer(const float* values) { bendBuf = values; }

  bool pd_work_wanted() { return voices.wanted(); }
  void pd_work() {
    const double sr = sampleRate;
    const Character* c = &character;
    int slot = voices.size();
    voices.build([sr, c, &slot](Voice& v) { v.init(sr, c, slot++); });
  }
  void pd_character(unsigned int s, double drift, double spread, double tracking) {
    character.set(s, drift, spread, tracking);
  }
  void pd_work_done() { voices.install(); }
  void pd_work_release() { voices.release(); }

  /** A control's value at the END of the call, as the browser's `choirEndOf`. */
  double last(int id, int frames) const {
    return isMoving(id) && frames > 0 ? static_cast<double>(pb[id][frames - 1]) : static_cast<double>(p[id]);
  }

  /** The block's controls, and every singer's envelopes blended to the vowel and dynamic. */
  void prepare(int frames) {
    Params& q = params;
    const double sr = sampleRate;
    const double vowelD = jsRound(last(ids::vowel, frames));
    const int vowel = vowelD < 0 ? 0 : (vowelD > data::kVowels - 1 ? data::kVowels - 1 : static_cast<int>(vowelD));
    const double morph = last(ids::morph, frames);
    const double step = morph > 0 ? frames / (morph * sr) : 1;
    double total = 0;
    for (int v = 0; v < data::kVowels; ++v) {
      const double target = v == vowel ? 1 : 0;
      const double d = target - q.weights[v];
      q.weights[v] += d > step ? step : d < -step ? -step : d;
      total += q.weights[v];
    }
    for (int v = 0; v < data::kVowels; ++v) q.weights[v] /= total;
    double soft = last(ids::soft, frames);
    soft = soft < 0 ? 0 : soft > 1 ? 1 : soft;
    q.soft = soft;
    for (int singer = 0; singer < data::kSingers; ++singer) {
      for (int kind = 0; kind < 2; ++kind) {
        const int out = (singer * 2 + kind) * data::kBins;
        for (int b = 0; b < data::kBins; ++b) q.env[out + b] = 0;
        for (int v = 0; v < data::kVowels; ++v) {
          if (q.weights[v] == 0) continue;
          const int normal = envAt(singer, 0, v, kind);
          const int quiet = envAt(singer, 1, v, kind);
          for (int b = 0; b < data::kBins; ++b) {
            q.env[out + b] += q.weights[v] * (kTables.envDb[normal + b] * (1 - soft) + kTables.envDb[quiet + b] * soft);
          }
        }
      }
    }
    q.singers = last(ids::singers, frames);
    q.breath = last(ids::breath, frames);
    q.detune = last(ids::detune, frames);
    q.vibrato = last(ids::vibrato, frames);
    q.wobble = last(ids::wobble, frames);
    q.scatter = last(ids::scatter, frames);
    q.width = last(ids::width, frames);
    q.attack = last(ids::ampenv_attack, frames);
    q.decay = last(ids::ampenv_decay, frames);
    q.sustain = last(ids::ampenv_sustain, frames);
    q.release = last(ids::ampenv_release, frames);
    q.acurve = last(ids::env_acurve, frames);
    q.dcurve = last(ids::env_dcurve, frames);
    q.rcurve = last(ids::env_rcurve, frames);
    q.glide = last(ids::glide, frames);
    q.level = p[ids::level];
    q.levelA = isMoving(ids::level) ? pb[ids::level] : nullptr;
    q.bendA = bendBuf;
    const double want = jsRound(last(ids::voices, frames));
    const int asked = want < 1 ? 1 : (want > 1e6 ? 1000000 : static_cast<int>(want));
    voices.ask(asked);
    voiceCount = asked < voices.size() ? asked : voices.size();
  }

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

  Voice* slideVoice() {
    Voice* last = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      Voice& v = voices[i];
      if (v.active() && (!last || v.age > last->age)) last = &v;
    }
    return last;
  }

  void startNote(double note, double velocity, bool slide = false) {
    Voice* carried = slide ? slideVoice() : nullptr;
    if (carried) {
      carried->slideTo(note);
      carried->holds = 1;
      carried->age = clock++;
      return;
    }
    Voice* voice = allocate(note);
    const double from = voice->active() && voice->note >= 0 ? midiToHz(voice->note) : -1;
    const int holds = voice->active() && voice->note == note && !voice->releasing ? voice->holds + 1 : 1;
    voice->age = clock++;
    seed = static_cast<unsigned int>(seed * 1664525u + 1013904223u);
    voice->noteOn(note, velocity, params, seed, from);
    voice->holds = holds;
  }

  void stopNote(double note) {
    for (auto& v : voices) {
      if (!(v.active() && v.note == note && !v.releasing)) continue;
      if (--v.holds > 0) continue;
      v.holds = 0;
      v.noteOff();
    }
  }

  void pd_process(int frames) {
    prepare(frames);
    for (int i = 1; i < eventCount; ++i) {
      const Event e = events[i];
      int j = i - 1;
      while (j >= 0 && events[j].at > e.at) { events[j + 1] = events[j]; --j; }
      events[j + 1] = e;
    }
    float* outl = outL();
    float* outr = outR();
    std::memset(outl, 0, sizeof(float) * static_cast<size_t>(frames));
    std::memset(outr, 0, sizeof(float) * static_cast<size_t>(frames));
    int at = 0;
    int next = 0;
    while (at < frames) {
      while (next < eventCount && events[next].at <= at) {
        const Event& e = events[next++];
        if (e.kind == 1) startNote(e.note, e.velocity, e.slide);
        else stopNote(e.note);
      }
      const int until = next < eventCount && events[next].at < frames ? events[next].at : frames;
      const int n = until - at;
      if (n > 0) {
        for (auto& v : voices) if (v.active()) v.process(outl + at, outr + at, n, at, params);
      }
      at = until;
    }
    int kept = 0;
    for (int i = next; i < eventCount; ++i) {
      Event e = events[i];
      e.at = e.at - frames > 0 ? e.at - frames : 0;
      events[kept++] = e;
    }
    eventCount = kept;
  }
};

}  // namespace pd_Choir

extern "C" PdAny* pd_make_Choir() { return new PdAdapter<pd_Choir::Device>(); }
