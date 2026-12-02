// The Wavetable synth: two wavetable oscillators, a sub, noise and an amplitude envelope.
//
// Translated from web-engine/src/dsp/voice.mjs and src/devices/wavetable.mjs. What is NOT here is
// as much of the design as what is: no filter, no LFO, no modulation matrix - poptart already has
// a modulation system, and a filter belongs on the chain after this, where an env() on its cutoff
// is the filter envelope and where it is one device shared by every synth.
//
// CROSS-MODULATION is the one thing that changes the shape of the render: an oscillator whose
// warp switch names another source is rendered a sample at a time, interleaved with what it
// reads, so the block is walked sample by sample when either oscillator is bent that way and
// oscillator by oscillator when neither is.
//
// A table loaded from a SAMPLE - `.param("Table", "mysample")` - reaches this through the host's
// sample path as mono frames, and is cut into frames and band-limited OFF the audio thread
// through the work calls (pd-device.h): the browser does the same work on its main thread before
// it posts the pyramid. Until the table is built its slot plays the first table, which is what
// the browser plays before a table has arrived.
//
// CHARACTER is own/dsp/character.h, applied as wavetable.mjs says: every unison copy of both
// oscillators and the sub an oscillator of its own, and the amplitude envelope's tolerance.
//
// SWEEP, A NOTE'S ID and a held voice's moving pitch (own/dsp/livepitch.h) are as wavetable.mjs and
// voice.mjs say; so is a moving bend, read per sample through each oscillator's cents.

#include "own/pd-own.h"
#include "own/dsp/adsr.h"
#include "own/dsp/character.h"
#include "own/dsp/livepitch.h"
#include "own/dsp/oscillator.h"
#include "own/dsp/tables.h"
#include "own/dsp/warp.h"
#include "pd-own-ids.h"

namespace pd_Wavetable {

namespace ids = pd_ids::Wavetable;
using namespace pd_own;

/**
 * The voices and table slots a fresh device has room for. Not a most: a count or a slot past
 * them grows the room through the work round (pd_own::Pool). These are what the controls stopped
 * at before they were open, so anything a song asked for then plays at once.
 */
constexpr int kFirstVoices = 16;
/** How long a slide glides with Glide at zero, as the glide's time constant (dsp/voice.mjs's VOICE_SLIDE_SEC). */
constexpr double kSlideSec = 0.022;
constexpr int kFirstTableSlots = 64;
/** Character's oscillators in a voice: osc 1's unison copies, then osc 2's, then the sub. */
constexpr int kCharacterOsc2 = kMaxUnison;
constexpr int kCharacterSub = kMaxUnison * 2;
constexpr int kCharacterOscillators = kMaxUnison * 2 + 1;

/** A small deterministic noise source, so a patch with noise in it still renders reproducibly. */
struct Noise {
  unsigned int state = 1;
  void seed(unsigned int s) { state = s ? s : 1u; }
  double next() {
    // xorshift32 - cheap, white enough for a noise oscillator, and identical on every machine.
    //
    // The middle shift is SIGNED, which is what the browser's does: `x ^= x >> 17` on a value
    // that has been through `>>> 0` reads it as a 32-bit signed integer and carries the sign
    // down. That is not the textbook xorshift and it does not matter that it is not - what
    // matters is that it is the same sequence on both engines, so a patch with noise in it
    // sounds the same. The other two shifts are unsigned there, as they are here.
    unsigned int x = state;
    x ^= x << 13;
    x ^= static_cast<unsigned int>(static_cast<int>(x) >> 17);
    x ^= x << 5;
    state = x;
    return (static_cast<double>(x) / 2147483648.0) - 1.0;
  }
};

/** The snapshot of every control, shared by all voices. */
struct VoiceParams {
  double osc1Level = 0.5, osc1Position = 0, osc1Warp = 0;
  int osc1WarpMode = 0;
  double osc1Phase = 0, osc1Octave = 0, osc1Semis = 0, osc1Cents = 0;
  double osc1Unison = 1, osc1Detune = 15, osc1Pan = 0.5, osc1PhaseRand = 1;
  int osc1Table = 0;

  double osc2Level = 0, osc2Position = 0, osc2Warp = 0;
  int osc2WarpMode = 0;
  double osc2Phase = 0, osc2Octave = 0, osc2Semis = 0, osc2Cents = 0;
  double osc2Unison = 1, osc2Detune = 15, osc2Pan = 0.5, osc2PhaseRand = 1;
  int osc2Table = 0;

  double subLevel = 0, subOctave = -1, subShape = 0;
  double noiseLevel = 0;

  double ampAttack = 0.005, ampDecay = 0.1, ampSustain = 0.8, ampRelease = 0.15;
  double envAttackCurve = -4, envDecayCurve = -4, envReleaseCurve = -4, envScale = 1;

  double glide = 0;
  double sweep = 0, sweepTime = 0.05;  // Sweep (see own/dsp/livepitch.h)
  int glideMode = 0;  // 0 legato (from a voice still sounding), 1 always - see Device
  double level = 0.7;
  /** Pitch bend in semitones, on every voice at once - the track's .bend(), not a knob. */
  double bend = 0;
  /** While a bend moves (pd_bend_buffer): each oscillator's cents with it added, per sample. */
  bool bendMoving = false;
  float bendCents1[kBlock] = { 0 };
  float bendCents2[kBlock] = { 0 };
  float bendCentsSub[kBlock] = { 0 };
};

/** The device's base, which is where a voice reads a moving control from. */
using Base = pd_own::Device<ids::kCount, 2>;

struct Voice {
  double sampleRate = 48000.0;
  WavetableOscillator osc1;
  WavetableOscillator osc2;
  WavetableOscillator sub;
  Noise noise;
  Adsr ampEnv;
  LivePitch live;

  double note = -1;
  double id = 0;
  double velocity = 1;
  long long age = 0;
  bool releasing = false;
  int holds = 0;  // note-ons on `note` still waiting for their offs (see Device)
  unsigned claimMark = 0;  // which set of note-ons last took this voice (see Device::startNotes)
  double targetHz = 440;
  double currentHz = 440;
  bool sliding = false;  // a slide (slideTo): with Glide at zero it glides over kSlideSec
  // Sweep: how far from the note the voice still is, and each oscillator's cents with it added.
  double sweep = 0, sweepK = 1;
  float sweepCents1[kBlock] = { 0 };
  float sweepCents2[kBlock] = { 0 };
  float sweepCentsSub[kBlock] = { 0 };

  // Scratch: the oscillators add into these and the level reads them.
  float bufL[kBlock] = { 0 };
  float bufR[kBlock] = { 0 };
  const Character* character = nullptr;
  CharacterVoice<kCharacterOscillators> cv;

  void init(double sr, const Character* c, int slot) {
    sampleRate = sr;
    character = c;
    cv.bind(c, slot);
    osc1.init(sr);
    osc2.init(sr);
    sub.init(sr);
    ampEnv.init(sr);
    live.init(sr);
    note = -1;
    id = 0;
    velocity = 1;
    age = 0;
    releasing = false;
    holds = 0;
  }

  bool active() const { return ampEnv.active(); }

  void noteOn(double n, double vel, const VoiceParams& p, unsigned int seed, double glideFrom, double noteId = 0) {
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

    osc1.phaseRand = p.osc1PhaseRand;
    osc2.phaseRand = p.osc2PhaseRand;
    sub.phaseRand = 0;
    osc1.start(seed);
    osc2.start(seed ^ 0x9e3779b9u);
    sub.start(seed ^ 0x85ebca6bu);
    noise.seed(seed ^ 0xc2b2ae35u);

    // Character: every note restarts the oscillators, so every note is a fresh start for it too.
    // Each copy runs free from 150 Hz up (at its oscillator's octave); below, it starts where
    // the unison spread above put it.
    if (character->on) {
      cv.noteOn(n);
      const double hz1 = targetHz * std::pow(2.0, p.osc1Octave);
      const double hz2 = targetHz * std::pow(2.0, p.osc2Octave);
      const double hzSub = targetHz * std::pow(2.0, p.subOctave);
      for (int v = 0; v < kMaxUnison; ++v) {
        osc1.phases[v] = cv.phase(v, hz1, osc1.phases[v]);
        osc2.phases[v] = cv.phase(kCharacterOsc2 + v, hz2, osc2.phases[v]);
      }
      sub.phases[0] = cv.phase(kCharacterSub, hzSub, sub.phases[0]);
    }

    // A voice taken while it is still sounding keeps its envelope level: clearing it is a click
    // on the steal, and a steal is the one place clicks hide.
    ampEnv.gateOn(true);
  }

  /** A slide into `n`: the pitch glides there over Glide, the envelope carries on (see Sig#slide). */
  void slideTo(double n, double noteId = 0) {
    note = n;
    id = noteId;
    live.reset();
    targetHz = midiToHz(n);
    sliding = true;
    if (releasing) {
      releasing = false;
      ampEnv.resume();
    }
  }

  void noteOff() {
    releasing = true;
    ampEnv.gateOff();
  }

  /** Silences the voice outright. Used when a voice has to be taken before it finished. */
  void kill() {
    ampEnv.reset();
    note = -1;
    id = 0;
    releasing = false;
    holds = 0;
  }

  void setTables(const Table* t1, const Table* t2, const Table* subT) {
    osc1.setTable(t1);
    osc2.setTable(t2);
    sub.setTable(subT);
  }

  /** Hands an oscillator its controls for the block. */
  void aim(WavetableOscillator& osc, double baseHz, double octave, double levelWant,
           double phaseWant, double semisWant, double centsWant, double positionWant,
           double warpWant, int warpMode, double unison, double detune, double pan) {
    osc.frequency = baseHz * std::pow(2.0, octave);
    osc.level = levelWant;
    osc.phase = phaseWant;
    osc.semis = semisWant;
    osc.cents = centsWant;
    osc.position = positionWant;
    osc.warpAmount = warpWant;
    osc.warpMode = warpMode;
    osc.unison = unison;
    osc.detuneCents = detune;
    osc.panSpread = pan;
  }

  /** One sample of an oscillator bent by whatever its cross-mode names. */
  void bent(WavetableOscillator& osc, CrossMod cross, double amount, WavetableOscillator& other,
            double noiseSample, int i) {
    if (!cross.is()) { osc.sample(i, bufL, bufR); return; }
    const double mod = cross.source == kSourceOsc ? other.last
                     : (cross.source == kSourceSub ? sub.last : noiseSample);
    if (cross.kind == kCrossFm) osc.sample(i, bufL, bufR, 0, 1 + fmDepth(amount) * mod);
    else if (cross.kind == kCrossPm) osc.sample(i, bufL, bufR, pmDepth(amount) * mod);
    else osc.sample(i, bufL, bufR, 0, 1, 1 + amount * (mod - 1));
  }

  /** Renders one block and adds it into the output, reading the moving controls per sample. */
  void process(float* outL, float* outR, int count, const VoiceParams& p, const Base& c) {
    if (!ampEnv.active()) return;
    for (int i = 0; i < count; ++i) { bufL[i] = 0; bufR[i] = 0; }

    // Glide is a per-block approach toward the target, which is plenty: a glide shorter than a
    // block is instant anyway, and anything audible lasts tens of blocks.
    const double glide = p.glide > 0 ? p.glide : sliding ? kSlideSec : 0;
    if (glide > 0 && currentHz != targetHz) {
      const double blockSec = count / sampleRate;
      const double k = 1 - std::exp(-blockSec / std::fmax(1e-4, glide));
      currentHz += (targetHz - currentHz) * k;
      if (std::fabs(currentHz - targetHz) < 0.01) currentHz = targetHz;
    } else {
      currentHz = targetHz;
    }
    // A held note's moved pitch, read once a call as the glide is.
    const double livePitch = live.value;
    live.skip(count);
    const double hz = livePitch != 0 ? currentHz * std::pow(2.0, livePitch / 12) : currentHz;
    // A still bend moves the note; a moving one rides each oscillator's cents, per sample.
    const double baseHz = !p.bendMoving && p.bend ? hz * std::pow(2.0, p.bend / 12.0) : hz;

    // Character: every copy's offset for this call, as a ratio on its frequency.
    const bool on = character->on;
    if (on) {
      cv.skip(count, 69 + 12 * std::log2(currentHz / 440) + livePitch + sweep + p.bend);
      for (int v = 0; v < kMaxUnison; ++v) {
        osc1.characterRatios[v] = std::pow(2.0, cv.cents[v] / 1200);
        osc2.characterRatios[v] = std::pow(2.0, cv.cents[kCharacterOsc2 + v] / 1200);
      }
      sub.characterRatios[0] = std::pow(2.0, cv.cents[kCharacterSub] / 1200);
    }
    osc1.characterOn = on;
    osc2.characterOn = on;
    sub.characterOn = on;

    aim(osc1, baseHz, p.osc1Octave, p.osc1Level, p.osc1Phase, p.osc1Semis, p.osc1Cents,
        p.osc1Position, p.osc1Warp, p.osc1WarpMode, p.osc1Unison, p.osc1Detune, p.osc1Pan);
    aim(osc2, baseHz, p.osc2Octave, p.osc2Level, p.osc2Phase, p.osc2Semis, p.osc2Cents,
        p.osc2Position, p.osc2Warp, p.osc2WarpMode, p.osc2Unison, p.osc2Detune, p.osc2Pan);
    sub.frequency = baseHz * std::pow(2.0, p.subOctave);
    sub.position = p.subShape;
    sub.level = p.subLevel;
    sub.cents = 0;
    // The moving controls, per sample, as voice.mjs's _aimOscillator hands them over.
    auto arr = [&c](int id) -> const float* { return c.isMoving(id) ? c.pb[id] : nullptr; };
    osc1.levelA = arr(ids::osc1_level); osc1.phaseA = arr(ids::osc1_phase);
    osc1.semisA = arr(ids::osc1_semi); osc1.centsA = arr(ids::osc1_cents);
    osc1.positionA = arr(ids::osc1_position); osc1.warpAmountA = arr(ids::osc1_warp);
    osc2.levelA = arr(ids::osc2_level); osc2.phaseA = arr(ids::osc2_phase);
    osc2.semisA = arr(ids::osc2_semi); osc2.centsA = arr(ids::osc2_cents);
    osc2.positionA = arr(ids::osc2_position); osc2.warpAmountA = arr(ids::osc2_warp);
    sub.levelA = arr(ids::sub_level);
    sub.positionA = nullptr;
    sub.centsA = nullptr;
    if (p.bendMoving) {
      osc1.centsA = p.bendCents1;
      osc2.centsA = p.bendCents2;
      sub.centsA = p.bendCentsSub;
    }
    // A sweep under way rides each oscillator's cents, per sample (voice.mjs's _sweepBlock).
    if (sweep != 0) {
      const float* a1 = osc1.centsA; const double c1 = osc1.cents;
      const float* a2 = osc2.centsA; const double c2 = osc2.cents;
      const float* aSub = sub.centsA;
      for (int i = 0; i < count; ++i) {
        const double cents = sweep * 100;
        sweepCents1[i] = static_cast<float>((a1 ? static_cast<double>(a1[i]) : c1) + cents);
        sweepCents2[i] = static_cast<float>((a2 ? static_cast<double>(a2[i]) : c2) + cents);
        sweepCentsSub[i] = static_cast<float>((aSub ? static_cast<double>(aSub[i]) : 0.0) + cents);
        sweep = sweepNext(sweep, sweepK);
      }
      osc1.centsA = sweepCents1;
      osc2.centsA = sweepCents2;
      sub.centsA = sweepCentsSub;
    }

    const CrossMod cross1 = crossModOf(p.osc1WarpMode);
    const CrossMod cross2 = crossModOf(p.osc2WarpMode);
    // A source another oscillator reads has to render even at zero level.
    osc1.heard = cross2.source == kSourceOsc;
    osc2.heard = cross1.source == kSourceOsc;
    sub.heard = cross1.source == kSourceSub || cross2.source == kSourceSub;
    const bool wantNoise = c.isMoving(ids::noise_level) || p.noiseLevel > 0
        || cross1.source == kSourceNoise || cross2.source == kSourceNoise;

    if (!cross1.is() && !cross2.is()) {
      osc1.process(bufL, bufR, count);
      osc2.process(bufL, bufR, count);
      sub.process(bufL, bufR, count);
      if (wantNoise) {
        for (int i = 0; i < count; ++i) {
          const double v = noise.next() * c.ctl(ids::noise_level, i);
          bufL[i] = static_cast<float>(static_cast<double>(bufL[i]) + v);
          bufR[i] = static_cast<float>(static_cast<double>(bufR[i]) + v);
        }
      }
    } else {
      // Interleaved: each sample of osc 1, then osc 2, then the sub, reading each other as they
      // go. Osc 2 bending osc 1 is heard the same sample, osc 1 bending osc 2 a sample late,
      // which is the one-sample feedback delay every FM synth has somewhere.
      const bool on1 = osc1.begin(count);
      const bool on2 = osc2.begin(count);
      const bool onSub = sub.begin(count);
      double noiseSample = 0;
      for (int i = 0; i < count; ++i) {
        if (wantNoise) {
          noiseSample = noise.next();
          const double v = noiseSample * c.ctl(ids::noise_level, i);
          bufL[i] = static_cast<float>(static_cast<double>(bufL[i]) + v);
          bufR[i] = static_cast<float>(static_cast<double>(bufR[i]) + v);
        }
        if (on1) bent(osc1, cross1, c.ctl(ids::osc1_warp, i), osc2, noiseSample, i);
        if (on2) bent(osc2, cross2, c.ctl(ids::osc2_warp, i), osc1, noiseSample, i);
        if (onSub) sub.sample(i, bufL, bufR);
      }
    }

    const double ae = on ? cv.envScale[0] : 1;
    ampEnv.setStages(p.ampAttack * ae, p.ampDecay * ae, p.ampSustain, p.ampRelease * ae,
                     p.envAttackCurve, p.envDecayCurve, p.envReleaseCurve, p.envScale);

    for (int i = 0; i < count; ++i) {
      const double g = ampEnv.next() * velocity * c.ctl(ids::level, i);
      outL[i] = static_cast<float>(static_cast<double>(outL[i]) + bufL[i] * g);
      outR[i] = static_cast<float>(static_cast<double>(outR[i]) + bufR[i] * g);
    }
  }
};

struct Device : Base {
  VoiceParams params;
  Pool<Voice> voices;
  Character character;
  int voiceCount = 8;
  unsigned claimSerial = 0;
  long long clock = 0;       // bumped per note, so "oldest" has a meaning
  unsigned int seed = 1;
  struct Event { int kind; double note; double velocity; bool slide; double id; };
  /** The track's bend per sample while it moves (pd_bend_buffer), null while it holds still. */
  const float* bendBuf = nullptr;
  Event events[64];
  int eventCount = 0;

  /** A file handed over and not yet built. Audio thread. */
  struct Pending { const float* mono = nullptr; int frames = 0; int frameLength = 0; };
  /**
   * One table slot: the table loaded from a file (null where nothing has been built yet), the
   * file handed over and not yet built (newest wins), and the round in flight - what work()
   * builds from, what it built, and what workDone retired.
   */
  struct Slot {
    Table* loaded = nullptr;
    Pending pending;
    Pending request;
    Table* built = nullptr;
    Table* retired = nullptr;
  };
  Pool<Slot> slots;
  int pendingCount = 0;

  ~Device() {
    for (Slot& one : slots) { delete one.loaded; delete one.built; delete one.retired; }
  }

  void pd_init(double sr) {
    sampleRate = sr;
    // Builds the shipped tables the first time any Wavetable is opened - on this thread, which
    // is the non-realtime one (a device is created there), never on the audio thread.
    builtInTables();
    subTable();
    voices.reserve(kFirstVoices, [](Voice&) {});
    slots.reserve(kFirstTableSlots, [](Slot&) {});
    character = Character();
    character.init(sr);
    int slot = 0;
    for (auto& v : voices) v.init(sr, &character, slot++);
    params = VoiceParams();
    voiceCount = 8;
    clock = 0;
    seed = 1;
    eventCount = 0;
  }

  void pd_note_on(float note, float velocity) {
    if (eventCount < 64) events[eventCount++] = { 1, note, velocity, false, 0 };
  }

  void pd_note_slide(float note, float velocity) {
    if (eventCount < 64) events[eventCount++] = { 1, note, velocity, true, 0 };
  }

  /**
   * A note with an id, its off and a pitch it moves to (wavetable.mjs's queueNoteOn with one,
   * queueNoteOff, queueNotePitch). The host cuts the render where each lands, so the offset is
   * always the start of the coming call.
   */
  void pd_note_id_on_at(float note, float velocity, int slide, float id, int offset) {
    (void)offset;
    if (eventCount < 64) events[eventCount++] = { 1, note, velocity, slide != 0, id };
  }
  void pd_note_id_off_at(float note, float id, int offset) {
    (void)offset;
    if (note < 0) { pd_note_off(note); return; }
    if (eventCount < 64) events[eventCount++] = { 0, note, 0, false, id };
  }
  void pd_note_pitch_at(float id, float pitch, int offset) {
    (void)offset;
    if (eventCount < 64) events[eventCount++] = { 2, pitch, 0, false, id };
  }

  void pd_note_off(float note) {
    if (note < 0) {
      eventCount = 0;
      for (auto& v : voices) {
        v.holds = 0;
        if (v.active()) v.noteOff();
      }
      return;
    }
    if (eventCount < 64) events[eventCount++] = { 0, note, 0, false, 0 };
  }

  void pd_bend(float semitones) { params.bend = isPlayable(semitones) ? semitones : 0.0; }
  void pd_bend_buffer(const float* values) { bendBuf = values; }

  /** A moving bend added to each oscillator's cents, per sample (wavetable.mjs's _bendBlock). */
  void bendBlock(int count) {
    VoiceParams& v = params;
    const double c1 = v.osc1Cents;
    const double c2 = v.osc2Cents;
    const float* c1A = isMoving(ids::osc1_cents) ? pb[ids::osc1_cents] : nullptr;
    const float* c2A = isMoving(ids::osc2_cents) ? pb[ids::osc2_cents] : nullptr;
    for (int i = 0; i < count; ++i) {
      const double cents = static_cast<double>(bendBuf[i]) * 100;
      v.bendCents1[i] = static_cast<float>((c1A ? static_cast<double>(c1A[i]) : c1) + cents);
      v.bendCents2[i] = static_cast<float>((c2A ? static_cast<double>(c2A[i]) : c2) + cents);
      v.bendCentsSub[i] = static_cast<float>(cents);
    }
  }

  /** The table an index names; a slot nothing has been loaded into plays the first table. */
  const Table* tableFor(int index) {
    const std::vector<Table>& tables = builtInTables();
    const int i = index < 0 ? 0 : index;
    if (i < static_cast<int>(tables.size())) return &tables[static_cast<size_t>(i)];
    if (i < slots.size() && slots[i].loaded) return slots[i].loaded;
    return &tables[0];
  }

  /**
   * A file for a table slot. Audio thread: only the pointer is kept here, and the table is built
   * in work(). A slot inside the shipped list is not a slot a file can take, as in the browser,
   * where the option list's own entries are the shipped tables.
   */
  bool pd_sample(int param, int slot, const PdSample& file) {
    if (param != ids::osc1_table && param != ids::osc2_table) return true;
    if (slot < static_cast<int>(builtInTables().size())) return true;
    if (!file.mono || file.frames <= 0) return true;
    // A slot past the room there is: room is asked for, and the file comes again once it is made.
    if (slot >= slots.size()) { slots.ask(slot + 1); return false; }
    Slot& one = slots[slot];
    if (!one.pending.mono) ++pendingCount;
    one.pending = Pending{ file.mono, file.frames, file.frameLength };
    return true;
  }

  bool pd_work_wanted() {
    const bool grow = voices.wanted() | slots.wanted();
    if (pendingCount == 0) return grow;
    for (Slot& one : slots) {
      one.request = one.pending;
      one.pending = Pending();
    }
    pendingCount = 0;
    return true;
  }

  void pd_work() {
    const double sr = sampleRate;
    const Character* c = &character;
    int slot = voices.size();
    voices.build([sr, c, &slot](Voice& v) { v.init(sr, c, slot++); });
    slots.build([](Slot&) {});
    for (Slot& one : slots) {
      if (!one.request.mono) continue;
      one.built = new Table(tableFromFile("loaded", one.request.mono, one.request.frames, one.request.frameLength));
      one.request = Pending();
    }
  }

  void pd_work_done() {
    voices.install();
    slots.install();
    for (Slot& one : slots) {
      if (!one.built) continue;
      one.retired = one.loaded;
      one.loaded = one.built;
      one.built = nullptr;
      // Nothing may go on reading the table being retired: a voice on this slot moves to the new
      // one now rather than at its next block, since the old one is freed on another thread.
      for (auto& v : voices) {
        if (v.osc1.table == one.retired) v.osc1.setTable(one.loaded);
        if (v.osc2.table == one.retired) v.osc2.setTable(one.loaded);
      }
    }
  }

  /** character()'s voice half (wavetable.mjs's setCharacter). */
  void pd_character(unsigned int seed, double drift, double spread, double tracking) {
    character.set(seed, drift, spread, tracking);
  }

  void pd_work_release() {
    voices.release();
    slots.release();
    for (Slot& one : slots) { delete one.retired; one.retired = nullptr; }
  }

  /** The controls, in real units, as the browser's setParams unpacks them into its struct. */
  void readParams() {
    VoiceParams& v = params;
    v.osc1Level = p[ids::osc1_level];
    v.osc1Table = jsRoundInt(p[ids::osc1_table]);
    v.osc1Position = p[ids::osc1_position];
    v.osc1Warp = p[ids::osc1_warp];
    v.osc1WarpMode = jsRoundInt(p[ids::osc1_warpmode]);
    v.osc1Phase = p[ids::osc1_phase];
    v.osc1Octave = p[ids::osc1_octave];
    v.osc1Semis = p[ids::osc1_semi];
    v.osc1Cents = p[ids::osc1_cents];
    v.osc1Unison = p[ids::osc1_unison];
    v.osc1Detune = p[ids::osc1_detune];
    v.osc1Pan = p[ids::osc1_spread];
    v.osc1PhaseRand = p[ids::osc1_phaserand];

    v.osc2Level = p[ids::osc2_level];
    v.osc2Table = jsRoundInt(p[ids::osc2_table]);
    v.osc2Position = p[ids::osc2_position];
    v.osc2Warp = p[ids::osc2_warp];
    v.osc2WarpMode = jsRoundInt(p[ids::osc2_warpmode]);
    v.osc2Phase = p[ids::osc2_phase];
    v.osc2Octave = p[ids::osc2_octave];
    v.osc2Semis = p[ids::osc2_semi];
    v.osc2Cents = p[ids::osc2_cents];
    v.osc2Unison = p[ids::osc2_unison];
    v.osc2Detune = p[ids::osc2_detune];
    v.osc2Pan = p[ids::osc2_spread];
    v.osc2PhaseRand = p[ids::osc2_phaserand];

    v.subLevel = p[ids::sub_level];
    v.subOctave = p[ids::sub_octave];
    v.subShape = p[ids::sub_shape];
    v.noiseLevel = p[ids::noise_level];

    v.ampAttack = p[ids::ampenv_attack];
    v.ampDecay = p[ids::ampenv_decay];
    v.ampSustain = p[ids::ampenv_sustain];
    v.ampRelease = p[ids::ampenv_release];
    v.envAttackCurve = p[ids::env_acurve];
    v.envDecayCurve = p[ids::env_dcurve];
    v.envReleaseCurve = p[ids::env_rcurve];
    v.envScale = p[ids::env_scale];

    v.glide = p[ids::glide];
    v.sweep = p[ids::sweep];
    v.sweepTime = p[ids::sweeptime];
    v.glideMode = static_cast<int>(jsRound(p[ids::glide_mode]));
    v.level = p[ids::level];
    // As many as asked for: past the room there is, room is asked for and the voices made so far
    // play until it arrives.
    const double want = jsRound(p[ids::voices]);
    const int asked = want < 1 ? 1 : (want > 1e6 ? 1000000 : static_cast<int>(want));
    voices.ask(asked);
    voiceCount = asked < voices.size() ? asked : voices.size();
  }

  /**
   * Picks a voice for a note: the one already playing it, a free one, the oldest one already
   * releasing, and finally the oldest sounding voice.
   *
   * Stealing the oldest RELEASING voice before any held one is what keeps a held chord intact
   * while a fast part runs over the top of it.
   */
  Voice* allocate(double note, double id = 0) {
    Voice* free = nullptr;
    Voice* oldestReleasing = nullptr;
    Voice* oldest = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      Voice& v = voices[i];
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
  Voice* slideVoice() {
    Voice* last = nullptr;
    for (int i = 0; i < voiceCount; ++i) {
      Voice& v = voices[i];
      if (v.active() && (!last || v.age > last->age)) last = &v;
    }
    return last;
  }

  void startNote(double note, double velocity, bool slide = false, double id = 0) {
    Voice* carried = slide ? slideVoice() : nullptr;
    if (carried) {
      carried->slideTo(note, id);
      carried->holds = 1;
      carried->age = clock++;
      return;
    }
    Voice* voice = allocate(note, id);
    // Glide slides from whatever this voice was last playing, which is how a monophonic lead
    // with one voice glides between its notes.
    const double from = voice->active() && voice->note >= 0 ? midiToHz(voice->note) : -1;
    play(voice, note, velocity, from, id);
  }

  /** Starts `note` on `voice`, counting it as one more hold when the voice already held it. */
  void play(Voice* voice, double note, double velocity, double from, double id = 0) {
    const int holds = id == 0 && voice->active() && voice->note == note && voice->id == 0 && !voice->releasing ? voice->holds + 1 : 1;
    voice->setTables(tableFor(params.osc1Table), tableFor(params.osc2Table), &subTable());
    voice->age = clock++;
    seed = static_cast<unsigned int>(seed * 1664525u + 1013904223u);
    voice->noteOn(note, velocity, params, seed, from, id);
    voice->holds = holds;
  }

  /** Moves the held note `id` to `pitch` (wavetable.mjs's movePitch). */
  void movePitch(double id, double pitch) {
    for (auto& v : voices) if (v.active() && v.id == id) v.live.aim(pitch - v.note);
  }

  /**
   * Note-ons that start together (events[from, to)). Legato plays them in order, as they came.
   * Always deals them as a set: a note already on a voice of its own pitch first, then the rest,
   * each sliding from the nearest pitch nobody in the set has claimed. The browser's
   * WavetableSynth#startNotes, step for step.
   */
  void startNotes(int from, int to) {
    // A slide carries the voice that sounded last on, whatever the glide mode; the rest of the
    // set closes up behind it, in order.
    bool anySlide = false;
    for (int i = from; i < to; ++i) if (events[i].slide) { anySlide = true; break; }
    if (anySlide) {
      for (int i = from; i < to; ++i) if (events[i].slide) startNote(events[i].note, events[i].velocity, true, events[i].id);
      int kept = from;
      for (int i = from; i < to; ++i) if (!events[i].slide) events[kept++] = events[i];
      to = kept;
      if (to == from) return;
    }
    if (params.glideMode < 1) {
      for (int i = from; i < to; ++i) startNote(events[i].note, events[i].velocity, false, events[i].id);
      return;
    }
    const int limit = voiceCount;
    // Which voices this set has claimed: marked on the voice rather than listed, so the set has
    // no most either.
    const unsigned mark = ++claimSerial;
    int later[64];
    int laterCount = 0;
    for (int i = from; i < to; ++i) {
      Voice* own = nullptr;
      // A note with an id never takes a voice for its pitch: it is dealt with the rest.
      for (int k = 0; k < limit && !own && events[i].id == 0; ++k) {
        Voice& v = voices[k];
        if (v.note == events[i].note && v.id == 0 && v.claimMark != mark) own = &v;  // held, releasing or just quiet
      }
      if (!own) { later[laterCount++] = i; continue; }
      own->claimMark = mark;
      play(own, events[i].note, events[i].velocity, -1, 0);
    }
    for (int j = 0; j < laterCount; ++j) {
      const Event& e = events[later[j]];
      Voice* source = nullptr;
      double best = 1e300;
      int sourceIndex = -1;
      for (int k = 0; k < voices.size(); ++k) {
        Voice& v = voices[k];
        if (v.note < 0 || v.claimMark == mark) continue;
        bool pitchInSet = false;
        for (int i = from; i < to; ++i) if (events[i].note == v.note) { pitchInSet = true; break; }
        if (pitchInSet) continue;
        const double d = std::fabs(v.note - e.note);
        if (d < best) { best = d; source = &v; sourceIndex = k; }
      }
      const bool reuse = source && sourceIndex < limit && !(source->active() && !source->releasing);
      Voice* voice = reuse ? source : allocate(e.note, e.id);
      const double glideFrom = source ? midiToHz(source->note)
                                      : (voice->active() && voice->note >= 0 ? midiToHz(voice->note) : -1);
      if (source) source->claimMark = mark;
      voice->claimMark = mark;
      play(voice, e.note, e.velocity, glideFrom, e.id);
    }
  }

  /** Ends `note`, or with an id the voice that note took and no other. */
  void stopNote(double note, double id = 0) {
    for (auto& v : voices) {
      if (!(v.active() && !v.releasing && (id != 0 ? v.id == id : v.note == note && v.id == 0))) continue;
      if (--v.holds > 0) continue;  // an earlier note on this pitch ending: a later one still holds it
      v.holds = 0;
      v.noteOff();
    }
  }

  void pd_process(int frames) {
    readParams();
    // A table swapped under a sounding voice reaches it at the block, which is soon enough and
    // clicks no more than a switch.
    const Table* t1 = tableFor(params.osc1Table);
    const Table* t2 = tableFor(params.osc2Table);
    for (auto& v : voices) {
      if (!v.active()) continue;
      if (v.osc1.table != t1) v.osc1.setTable(t1);
      if (v.osc2.table != t2) v.osc2.setTable(t2);
    }
    params.bendMoving = bendBuf != nullptr;
    if (bendBuf) bendBlock(frames);
    for (int i = 0; i < eventCount;) {
      if (events[i].kind == 2) { movePitch(events[i].id, events[i].note); ++i; continue; }
      if (events[i].kind != 1) { stopNote(events[i].note, events[i].id); ++i; continue; }
      // A run of note-ons in one block is one set (a chord), started together.
      int end = i + 1;
      while (end < eventCount && events[end].kind == 1) ++end;
      startNotes(i, end);
      i = end;
    }
    eventCount = 0;

    float* outl = outL();
    float* outr = outR();
    std::memset(outl, 0, sizeof(float) * static_cast<size_t>(frames));
    std::memset(outr, 0, sizeof(float) * static_cast<size_t>(frames));
    // Every ACTIVE voice renders, not only the first `voiceCount`: the count limits what a new
    // note may take, and a voice above it finishes its note rather than being left silent.
    for (auto& v : voices) if (v.active()) v.process(outl, outr, frames, params, *this);
  }
};

}  // namespace pd_Wavetable

extern "C" PdAny* pd_make_Wavetable() { return new PdAdapter<pd_Wavetable::Device>(); }
