// The FM synth: eight operators and a modulation matrix.
//
// Translated from web-engine/src/devices/fmsynth.mjs. No fixed algorithms: every operator can
// modulate every operator, itself included, by an amount in the matrix, and the classic
// algorithms are settings of that matrix rather than a list to pick from. Phase modulation
// throughout, which is what every FM synth since the first has actually done.
//
// The ramping in `Ramped` is not an optimization, it is the sound: a matrix cell, an operator's
// level and ratio, and the depth are read on every sample of every voice and arrive once a block,
// and taking the new number at the block edge puts sidebands either side of everything sounding at
// the block rate - a buzz riding the note for as long as a control is moving.
//
// CHARACTER is own/dsp/character.h, applied as fmsynth.mjs says: each operator an oscillator of
// its own with its own envelope tolerance, and a fixed operator without the tracking.

#include "own/pd-own.h"
#include "own/dsp/adsr.h"
#include "own/dsp/character.h"
#include "own/dsp/livepitch.h"
#include "pd-own-ids.h"

namespace pd_FM {

namespace ids = pd_ids::FM;
using namespace pd_own;

constexpr int kOps = 8;
/** How long a slide glides with Glide at zero, as the glide's time constant (fmsynth.mjs's FM_SLIDE_SEC). */
constexpr double kSlideSec = 0.022;
/** The voices a fresh device has room for: the old most, and no most (see the Wavetable's kFirstVoices). */
constexpr int kFirstVoices = 12;

/** A wave at a phase in cycles, in -1..1, cheap enough for eight a sample a voice. */
inline double wave(int shape, double phase) {
  const double q = phase - std::floor(phase);
  switch (shape) {
    case 1: return q < 0.5 ? q * 4 - 1 : 3 - q * 4;
    case 2: return q * 2 - 1;
    case 3: return q < 0.5 ? 1 : -1;
    default: return std::sin(2.0 * M_PI * q);
  }
}

/**
 * A ratio as written, to six significant figures (fmsynth.mjs's exactRatio), rounded exactly as the
 * browser rounds it. Every intermediate goes through a volatile, so -ffast-math can neither fuse
 * the multiply and add nor turn the division into a multiply by a reciprocal - either would land a
 * whole ratio a hair off it, and off the browser.
 */
inline double exactRatio(double v) {
  volatile double s = v < 1 ? 1e6 : v < 10 ? 1e5 : 1e4;
  volatile double scaled = v * s;
  volatile double whole = std::floor(scaled + 0.5);
  volatile double out = whole / s;
  return out;
}

/** Values that reach their new setting ACROSS a block rather than at its edge. */
template <int N>
struct Ramped {
  double value[N];
  double target[N];
  double step[N];
  int moving[N];
  int movingCount = 0;

  void init(double fill) {
    for (int i = 0; i < N; ++i) { value[i] = fill; target[i] = fill; step[i] = 0; }
    movingCount = 0;
  }

  /** Where entry `i` should be by the end of the block. */
  void aim(int i, double want) { if (isPlayable(want)) target[i] = want; }

  /** Works out this block's per-sample increments, and which entries have one. */
  void begin(int samples) {
    movingCount = 0;
    for (int i = 0; i < N; ++i) {
      const double d = target[i] - value[i];
      if (d == 0) { step[i] = 0; continue; }
      step[i] = samples > 0 ? d / samples : 0;
      moving[movingCount++] = i;
    }
  }

  /** After the block, every entry is exactly where it was aimed - no drift over a long sweep. */
  void commit() {
    for (int r = 0; r < movingCount; ++r) value[moving[r]] = target[moving[r]];
    movingCount = 0;
  }

  /** Entry `i` at sample `t` of the block. */
  double at(int i, int t) const { return value[i] + step[i] * t; }
};

/** The per-block snapshot of every control, by operator. */
struct FmParams {
  double detune[kOps];
  int fixed[kOps];
  int waveShape[kOps];
  double attack[kOps];
  double decay[kOps];
  double sustain[kOps];
  double release[kOps];
  double velocity[kOps];
  Ramped<kOps * kOps> matrix;
  Ramped<kOps> level;
  Ramped<kOps> ratio;
  Ramped<1> depth;
  // Until the first block a ratio, a level, a matrix cell and the depth have nowhere to ramp from: they start
  // where they are set (fmsynth.mjs).
  bool started = false;
  double glide = 0;
  double sweep = 0, sweepTime = 0.05;  // Sweep (see own/dsp/livepitch.h)
  double out = 0.6;
  // The output level per sample while it is moving, else null.
  const float* outA = nullptr;
  double bend = 0;
  /** While a bend moves (pd_bend_buffer): the frequency ratio it makes, per sample, else null. */
  float bendRatio[kBlock] = { 0 };
  const float* bendRatioA = nullptr;

  void init() {
    for (int o = 0; o < kOps; ++o) {
      detune[o] = 0;
      fixed[o] = 0;
      waveShape[o] = 0;
      attack[o] = 0.005;
      decay[o] = 0.3;
      sustain[o] = 0.7;
      release[o] = 0.3;
      velocity[o] = 0.5;
    }
    matrix.init(0);
    level.init(0);
    ratio.init(1);
    depth.init(0.5);
    started = false;
    glide = 0;
    sweep = 0;
    sweepTime = 0.05;
    out = 0.6;
    outA = nullptr;
    bend = 0;
    bendRatioA = nullptr;
  }

  /** Called once per block, with the whole block's length, before any voice renders. */
  void beginBlock(int samples) {
    if (!started) {
      for (int i = 0; i < kOps; ++i) ratio.value[i] = ratio.target[i];
      for (int i = 0; i < kOps; ++i) level.value[i] = level.target[i];
      for (int i = 0; i < kOps * kOps; ++i) matrix.value[i] = matrix.target[i];
      depth.value[0] = depth.target[0];
      started = true;
    }
    matrix.begin(samples);
    level.begin(samples);
    ratio.begin(samples);
    depth.begin(samples);
  }

  /** And once after, so the next block starts where this one finished. */
  void commitBlock() {
    matrix.commit();
    level.commit();
    ratio.commit();
    depth.commit();
  }
};

struct FmVoice {
  double sampleRate = 48000.0;
  double phase[kOps] = { 0 };
  double last[kOps] = { 0 };
  // Scratch for the controls that are moving: a voice follows the ramp into its own copy rather
  // than advancing the shared one, which the next voice of the block would then read spent.
  double mtx[kOps * kOps] = { 0 };
  double lvl[kOps] = { 0 };
  double inc[kOps] = { 0 };
  // What a phase step is made of, for a ratio that moves: the base frequency and its tuning.
  double incBase[kOps] = { 0 };
  double incTune[kOps] = { 0 };
  Adsr envs[kOps];
  LivePitch live;
  double id = 0;
  double note = -1;
  double velocity = 1;
  long long age = 0;
  bool releasing = false;
  double targetHz = 440;
  double currentHz = 440;
  bool sliding = false;  // a slide (slideTo): with Glide at zero it glides over kSlideSec
  double sweep = 0, sweepK = 1;  // how far from the note the voice still is (Sweep)
  const Character* character = nullptr;
  CharacterVoice<kOps> cv;

  void init(double sr, const Character* c, int slot) {
    sampleRate = sr;
    character = c;
    cv.bind(c, slot);
    for (auto& e : envs) e.init(sr);
    live.init(sr);
    id = 0;
    for (int o = 0; o < kOps; ++o) { phase[o] = 0; last[o] = 0; }
    note = -1;
    velocity = 1;
    age = 0;
    releasing = false;
    targetHz = 440;
    currentHz = 440;
    sliding = false;
  }

  bool active() const {
    for (const auto& e : envs) if (e.active()) return true;
    return false;
  }

  void noteOn(double n, double vel, const FmParams& p, double glideFrom, double noteId = 0) {
    note = n;
    id = noteId;
    live.reset();
    velocity = vel;
    releasing = false;
    targetHz = midiToHz(n);
    sliding = false;
    currentHz = glideFrom > 0 && p.glide > 0 ? glideFrom : targetHz;
    sweep = isPlayable(p.sweep) ? p.sweep : 0;
    sweepK = sweepFactor(p.sweepTime, sampleRate);
    for (int o = 0; o < kOps; ++o) { phase[o] = 0; last[o] = 0; }
    if (character->on) {
      // Every note restarts the operators, so every note is a fresh start for character too.
      cv.noteOn(n);
      const double hz = targetHz;
      for (int o = 0; o < kOps; ++o) phase[o] = cv.phase(o, hz, 0);
    }
    for (auto& e : envs) e.gateOn(true);
  }

  /** A slide into `n`: the pitch glides there over Glide, the envelopes carry on (see Sig#slide). */
  void slideTo(double n, double noteId = 0) {
    note = n;
    id = noteId;
    live.reset();
    targetHz = midiToHz(n);
    sliding = true;
    if (releasing) {
      releasing = false;
      for (auto& e : envs) e.resume();
    }
  }

  void noteOff() {
    releasing = true;
    for (auto& e : envs) e.gateOff();
  }

  void process(float* outl, float* outr, int count, int offset, FmParams& p) {
    if (!active()) return;
    const double glide = p.glide > 0 ? p.glide : sliding ? kSlideSec : 0;
    if (glide > 0 && currentHz != targetHz) {
      const double k = 1 - std::exp(-(count / sampleRate) / std::fmax(1e-4, glide));
      currentHz += (targetHz - currentHz) * k;
      if (std::fabs(currentHz - targetHz) < 0.01) currentHz = targetHz;
    } else {
      currentHz = targetHz;
    }
    // A held note's moved pitch, read once a call as the glide is (fmsynth.mjs).
    const double livePitch = live.value;
    live.skip(count);
    const double hz = livePitch != 0 ? currentHz * std::pow(2.0, livePitch / 12) : currentHz;
    // Character: each operator's offset for this call, and its envelope's tolerance. A fixed
    // operator does not follow the keyboard, so the tracking share comes back off it.
    const bool on = character->on;
    double track = 0;
    if (on) {
      const double playing = 69 + 12 * std::log2(currentHz / 440) + livePitch + sweep + p.bend;
      cv.skip(count, playing);
      const double amount = character->tracking;
      track = amount > 0 ? amount * characterTrackCents(playing) : 0;
    }
    for (int o = 0; o < kOps; ++o) {
      // A fixed operator holds its frequency; the rest follow the note, bent - by the call's bend
      // while it is still, per sample below while it moves.
      const double base = p.fixed[o] ? 100.0
                                     : hz * (!p.bendRatioA && p.bend ? std::pow(2.0, p.bend / 12.0) : 1.0);
      // Off, the arithmetic is written exactly as it was without character, so the compiler
      // cannot arrange it any differently: this synth's matrix is chaotic, and a last bit counts.
      if (on) {
        const double oc = p.fixed[o] ? cv.cents[o] - track : cv.cents[o];
        const double tune = std::pow(2.0, (p.detune[o] + oc) / 1200.0);
        inc[o] = (base * p.ratio.value[o] * tune) / sampleRate;
        incBase[o] = base;
        incTune[o] = tune;
        const double es = cv.envScale[o];
        envs[o].setStages(p.attack[o] * es, p.decay[o] * es, p.sustain[o], p.release[o] * es, -4, -4, -4);
      } else {
        const double tune = std::pow(2.0, p.detune[o] / 1200.0);
        inc[o] = (base * p.ratio.value[o] * tune) / sampleRate;
        incBase[o] = base;
        incTune[o] = tune;
        envs[o].setStages(p.attack[o], p.decay[o], p.sustain[o], p.release[o], -4, -4, -4);
      }
    }
    const double vel = velocity;
    // A still control is read straight out of the block's values; one that is moving is followed
    // per sample. Nothing moving is the usual case, and then this costs nothing.
    const bool mMoving = p.matrix.movingCount > 0;
    const bool lMoving = p.level.movingCount > 0;
    const bool dMoving = p.depth.movingCount > 0;
    double* matrix = mMoving ? mtx : p.matrix.value;
    double* level = lMoving ? lvl : p.level.value;
    if (mMoving) for (int i = 0; i < kOps * kOps; ++i) mtx[i] = p.matrix.value[i];
    if (lMoving) for (int i = 0; i < kOps; ++i) lvl[i] = p.level.value[i];

    for (int i = 0; i < count; ++i) {
      // Where this sample sits in the WHOLE block, not in this piece of it: the block is cut at
      // every note edge, and a ramp that restarted at each cut would step at the cuts instead.
      const int t = offset + i;
      for (int r = 0; r < p.matrix.movingCount; ++r) matrix[p.matrix.moving[r]] = p.matrix.at(p.matrix.moving[r], t);
      for (int r = 0; r < p.level.movingCount; ++r) level[p.level.moving[r]] = p.level.at(p.level.moving[r], t);
      // A moving ratio moves the phase step, so the phase itself stays continuous.
      for (int r = 0; r < p.ratio.movingCount; ++r) {
        const int o = p.ratio.moving[r];
        inc[o] = (incBase[o] * p.ratio.at(o, t) * incTune[o]) / sampleRate;
      }
      const double depth = (dMoving ? p.depth.at(0, t) : p.depth.value[0]) * 4;
      double bent = p.bendRatioA ? static_cast<double>(p.bendRatioA[t]) : 1.0;
      // A sweep under way, per sample, on the operators that follow the note (fmsynth.mjs).
      if (sweep != 0) {
        bent *= std::pow(2.0, sweep / 12);
        sweep = sweepNext(sweep, sweepK);
      }

      double sum = 0;
      for (int o = 0; o < kOps; ++o) {
        const double env = envs[o].next() * (1 - p.velocity[o] + p.velocity[o] * vel);
        // The phase this operator reads: its own, plus everything modulating it from the last
        // sample - itself included, which is the matrix's diagonal: an operator's feedback.
        double mod = 0;
        for (int from = 0; from < kOps; ++from) {
          const double amount = matrix[from * kOps + o];
          if (amount > 0) mod += amount * depth * last[from];
        }
        const double v = wave(p.waveShape[o], phase[o] + mod) * env;
        last[o] = v;
        phase[o] += p.fixed[o] ? inc[o] : inc[o] * bent;
        if (phase[o] >= 1) phase[o] -= 1;
        sum += v * level[o];
      }
      const double g = (p.outA ? static_cast<double>(p.outA[offset + i]) : p.out) * 0.5;
      // Summed in double and rounded once, which is what `outL[i] += sum * g` does to a
      // Float32Array: rounding the voice's contribution first and adding it in float would
      // round twice, and eight voices of that is a difference from the browser for nothing.
      outl[i] = static_cast<float>(static_cast<double>(outl[i]) + sum * g);
      outr[i] = static_cast<float>(static_cast<double>(outr[i]) + sum * g);
    }
  }
};

// The parameter layout readParams depends on.
static_assert(ids::op1_ratio == ids::op1_level + 1, "an operator's controls are level, ratio, detune, fixed, wave, attack, decay, sustain, release, velocity");
static_assert(ids::op1_detune == ids::op1_level + 2, "an operator's controls moved");
static_assert(ids::op1_fixed == ids::op1_level + 3, "an operator's controls moved");
static_assert(ids::op1_wave == ids::op1_level + 4, "an operator's controls moved");
static_assert(ids::op1_attack == ids::op1_level + 5, "an operator's controls moved");
static_assert(ids::op1_decay == ids::op1_level + 6, "an operator's controls moved");
static_assert(ids::op1_sustain == ids::op1_level + 7, "an operator's controls moved");
static_assert(ids::op1_release == ids::op1_level + 8, "an operator's controls moved");
static_assert(ids::op1_velocity == ids::op1_level + 9, "an operator's controls moved");
static_assert(ids::op2_level == ids::op1_level + 10, "the operators are ten controls apart");
static_assert(ids::op8_level == ids::op1_level + 70, "the operators are ten controls apart");
static_assert(ids::mod_1_8 == ids::mod_1_1 + 7, "the matrix runs to-within-from");
static_assert(ids::mod_8_8 == ids::mod_1_1 + 63, "the matrix is one block of sixty-four");

struct Device : pd_own::Device<ids::kCount, 2> {
  FmParams params;
  Pool<FmVoice> voices;
  Character character;
  int voiceCount = 8;
  long long clock = 0;
  // Notes come with their offset into the block (pd-device.h's noteOnAt), because the matrix
  // ramps across the whole block: the block is cut at each note here, as the browser's process
  // cuts it, with the ramp read at the sample's place in the WHOLE block.
  struct Event { int at; int kind; double note; double velocity; bool slide; double id; };
  /** The track's bend per sample while it moves (pd_bend_buffer), null while it holds still. */
  const float* bendBuf = nullptr;
  Event events[64];
  int eventCount = 0;

  void pd_init(double sr) {
    sampleRate = sr;
    params.init();
    character = Character();
    character.init(sr);
    voices.reserve(kFirstVoices, [](FmVoice&) {});
    int slot = 0;
    for (auto& v : voices) v.init(sr, &character, slot++);
    voiceCount = 8;
    clock = 0;
    eventCount = 0;
  }

  void pd_note_on(float note, float velocity) { pd_note_on_at(note, velocity, 0); }
  void pd_note_off(float note) { pd_note_off_at(note, 0); }

  void pd_note_on_at(float note, float velocity, int offset) {
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 1, note, velocity, false, 0 };
  }
  void pd_note_slide(float note, float velocity) { pd_note_slide_at(note, velocity, 0); }
  void pd_note_slide_at(float note, float velocity, int offset) {
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 1, note, velocity, true, 0 };
  }
  /** A note with an id, its off, and a pitch it moves to (fmsynth.mjs's queueNoteOn with one). */
  void pd_note_id_on_at(float note, float velocity, int slide, float id, int offset) {
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 1, note, velocity, slide != 0, id };
  }
  void pd_note_id_off_at(float note, float id, int offset) {
    if (note < 0) { pd_note_off_at(note, offset); return; }
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 0, note, 0, false, id };
  }
  void pd_note_pitch_at(float id, float pitch, int offset) {
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 2, pitch, 0, false, id };
  }

  void pd_note_off_at(float note, int offset) {
    if (note < 0) {
      // Every note off at once.
      eventCount = 0;
      for (auto& v : voices) if (v.active()) v.noteOff();
      return;
    }
    if (eventCount < 64) events[eventCount++] = { offset > 0 ? offset : 0, 0, note, 0, false, 0 };
  }

  void pd_bend(float semitones) { params.bend = isPlayable(semitones) ? semitones : 0.0; }
  void pd_bend_buffer(const float* values) { bendBuf = values; }

  /**
   * The controls, in real units, as the browser's setParams unpacks them.
   *
   * Each operator's ten controls are ten consecutive entries and the matrix is one block of
   * sixty-four, which is the descriptor's own order - asserted below rather than trusted, since a
   * control inserted in the middle of that list would otherwise quietly move every operator's
   * settings onto the operator before it.
   */
  /** A control's value at the END of the call: what a ramped control is aimed at. */
  double last(int id, int frames) const {
    return isMoving(id) && frames > 0 ? static_cast<double>(pb[id][frames - 1]) : static_cast<double>(p[id]);
  }

  void readParams(int frames) {
    FmParams& f = params;
    for (int o = 0; o < kOps; ++o) {
      const int base = ids::op1_level + o * 10;
      // The ramped ones are aimed at where the block ends, as the browser's setParams does.
      f.level.aim(o, last(base + 0, frames));
      f.ratio.aim(o, exactRatio(last(base + 1, frames)));
      f.detune[o] = p[base + 2];
      f.fixed[o] = p[base + 3] >= 0.5 ? 1 : 0;
      f.waveShape[o] = jsRoundInt(p[base + 4]);
      f.attack[o] = p[base + 5];
      f.decay[o] = p[base + 6];
      f.sustain[o] = p[base + 7];
      f.release[o] = p[base + 8];
      f.velocity[o] = p[base + 9];
      for (int to = 0; to < kOps; ++to) f.matrix.aim(o * kOps + to, last(ids::mod_1_1 + o * kOps + to, frames));
    }
    f.depth.aim(0, last(ids::depth, frames));
    f.glide = p[ids::glide];
    f.sweep = p[ids::sweep];
    f.sweepTime = p[ids::sweeptime];
    f.out = p[ids::level];
    f.outA = isMoving(ids::level) ? pb[ids::level] : nullptr;
    // As many as asked for, room grown through the work round (see the Wavetable's).
    const double want = jsRound(p[ids::voices]);
    const int asked = want < 1 ? 1 : (want > 1e6 ? 1000000 : static_cast<int>(want));
    voices.ask(asked);
    voiceCount = asked < voices.size() ? asked : voices.size();
  }

  bool pd_work_wanted() { return voices.wanted(); }
  void pd_work() {
    const double sr = sampleRate;
    const Character* c = &character;
    int slot = voices.size();
    voices.build([sr, c, &slot](FmVoice& v) { v.init(sr, c, slot++); });
  }

  /** character()'s voice half (fmsynth.mjs's setCharacter). */
  void pd_character(unsigned int seed, double drift, double spread, double tracking) {
    character.set(seed, drift, spread, tracking);
  }
  void pd_work_done() { voices.install(); }
  void pd_work_release() { voices.release(); }

  FmVoice* allocate(double note, double id = 0) {
    FmVoice* free = nullptr;
    FmVoice* oldestReleasing = nullptr;
    FmVoice* oldest = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      FmVoice& v = voices[i];
      if (id == 0 && v.active() && v.note == note && v.id == 0 && !v.releasing) return &v;
      if (!v.active()) { if (!free) free = &v; continue; }
      if (v.releasing && (!oldestReleasing || v.age < oldestReleasing->age)) oldestReleasing = &v;
      if (!oldest || v.age < oldest->age) oldest = &v;
    }
    if (free) return free;
    if (oldestReleasing) return oldestReleasing;
    if (oldest) return oldest;
    return &voices[0];
  }

  /** The voice a slide carries on: the one that started last, while it is still sounding. */
  FmVoice* slideVoice() {
    FmVoice* last = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      FmVoice& v = voices[i];
      if (v.active() && (!last || v.age > last->age)) last = &v;
    }
    return last;
  }

  void startNote(double note, double velocity, bool slide = false, double id = 0) {
    FmVoice* carried = slide ? slideVoice() : nullptr;
    if (carried) {
      carried->slideTo(note, id);
      carried->age = clock++;
      return;
    }
    FmVoice* voice = allocate(note, id);
    const double from = voice->active() && voice->note >= 0 ? midiToHz(voice->note) : -1;
    voice->age = clock++;
    voice->noteOn(note, velocity, params, from, id);
  }

  /** Ends `note`, or with an id the voice that note took and no other. */
  void stopNote(double note, double id = 0) {
    for (auto& v : voices) if (v.active() && !v.releasing && (id != 0 ? v.id == id : v.note == note && v.id == 0)) v.noteOff();
  }

  /** Moves the held note `id` to `pitch` (fmsynth.mjs's movePitch). */
  void movePitch(double id, double pitch) {
    for (auto& v : voices) if (v.active() && v.id == id) v.live.aim(pitch - v.note);
  }

  void pd_process(int frames) {
    readParams(frames);
    // The ramps are worked out for the WHOLE block and committed after it.
    params.beginBlock(frames);
    // A moving bend as the ratio it makes, per sample (fmsynth.mjs's setBend).
    if (bendBuf) {
      for (int i = 0; i < frames; ++i) params.bendRatio[i] = static_cast<float>(std::pow(2.0, static_cast<double>(bendBuf[i]) / 12));
      params.bendRatioA = params.bendRatio;
    } else {
      params.bendRatioA = nullptr;
    }
    // In time order, ties in arrival order - a stable sort, as the browser's Array.sort is.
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
        if (e.kind == 1) startNote(e.note, e.velocity, e.slide, e.id);
        else if (e.kind == 2) movePitch(e.id, e.note);
        else stopNote(e.note, e.id);
      }
      const int until = next < eventCount && events[next].at < frames ? events[next].at : frames;
      const int n = until - at;
      if (n > 0) {
        for (auto& v : voices) if (v.active()) v.process(outl + at, outr + at, n, at, params);
      }
      at = until;
    }
    // Anything due after this block waits for the next one, at its place in that one.
    int kept = 0;
    for (int i = next; i < eventCount; ++i) {
      Event e = events[i];
      e.at = e.at - frames > 0 ? e.at - frames : 0;
      events[kept++] = e;
    }
    eventCount = kept;
    params.commitBlock();
  }
};

}  // namespace pd_FM

extern "C" PdAny* pd_make_FM() { return new PdAdapter<pd_FM::Device>(); }
