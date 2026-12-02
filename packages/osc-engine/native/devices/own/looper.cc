// The Looper: records what is playing into a loop, plays it back, and layers more on top.
//
// Translated from web-engine/src/devices/looper.mjs, line for line; read that file for what the
// device does. What is this file's own is where the loop's memory comes from. The browser adds a
// chunk on the audio thread when a take reaches the end of what it has; here a chunk is never
// allocated on the audio thread, so the take asks for more through the work round (pd-device.h)
// while it still has CHUNKS_AHEAD chunks in hand - and a slot that is current, or waiting to be,
// asks for its first CHUNKS_AHEAD + 1 the same way, so only the slots that are used take memory.
// Each slot has its own table. A round builds a bigger table of chunk pointers
// and the new zeroed chunks off the audio thread, the audio thread swaps the table pointer in,
// and the old table is freed off it again. A write that lands where no chunk is yet is dropped -
// the take never waits - and a read there is silence, as a chunk that arrives later starts out.

#include <algorithm>
#include <cstring>

#include "own/pd-own.h"
#include "pd-own-ids.h"

namespace pd_Looper {

namespace ids = pd_ids::Looper;
using namespace pd_own;

/** Frames per chunk of loop memory: the browser's LOOPER_CHUNK. */
constexpr int kChunk = 65536;
/** Frames in each block undo keeps a copy of, as a power of two: the browser's UNDO_SHIFT. */
constexpr int kUndoShift = 8;
constexpr int kBlocks = kChunk >> kUndoShift;
/**
 * A chunk's floats: two copies of left then right (copy 0 left, copy 0 right, copy 1 left, copy 1
 * right), then per undo block which copy plays, then which overdub last turned it over.
 */
constexpr size_t kChunkFloats = 4 * static_cast<size_t>(kChunk) + 2 * static_cast<size_t>(kBlocks);
constexpr size_t kSideAt = 4 * static_cast<size_t>(kChunk);
constexpr size_t kStampAt = kSideAt + kBlocks;
/** How late after a line a press may arrive and still count as on that line. */
constexpr double kLateSec = 0.03;
/** Samples of the overdub's punch ramp. */
constexpr double kFade = 64;
/** Seconds of crossfade at the loop's seam (see the browser's SEAM_SEC). */
constexpr double kSeamSec = 0.01;
/** How close under a whole sample the playhead may be and still write to it. */
constexpr double kSnap = 1e-6;
/** Seconds the loop takes to go quiet at the end of a played-out pass, and to come back in. */
constexpr double kGateSec = 0.005;
/** Seconds undo crossfades from the overdub to the loop as it was: the browser's UNDO_FADE_SEC. */
constexpr double kUndoFadeSec = 0.005;
/** How many loops Slot picks between: the browser's LOOPER_SLOTS. */
constexpr int kSlots = 8;
/** Beats in a bar: where a slot change and Play's start land. */
constexpr double kBarBeats = 4;
/** Each Length in beats: the browser's LENGTH_BEATS. */
constexpr double kLengthBeats[] = { 4, 8, 16, 32, 64, 128 };
constexpr int kLengths = sizeof(kLengthBeats) / sizeof(kLengthBeats[0]);
/** Chunks kept ready past the one a take is writing into, so a round has time to land. */
constexpr int kChunksAhead = 2;

/** One slot's loop (the browser's newSlot): its memory, its length, where it starts, and the overdub undo would take out. */
struct Slot {
  float** table = nullptr;
  int chunkCount = 0;
  long long length = 0;
  double origin = 0;
  double loopBeats = 0;
  int undo = 0;
};

struct Device : pd_own::Device<ids::kCount> {
  Slot slots[kSlots];
  int cur = 0;
  int switchTo = -1;
  // A round of the work: the slot it is for, how many chunks it was asked for, what it built,
  // and what it swapped out.
  int wantSlot = 0;
  int wantChunks = 0;
  int freshSlot = 0;
  float** freshTable = nullptr;
  int freshCount = 0;
  float** oldTable = nullptr;

  double bpm = 120;
  double transportSec = 0;
  double offset = 0;
  bool state = false;
  bool pending = false;
  bool lastRecord = false;
  bool lastClear = false;
  bool lastUndo = false;
  bool taking = false;
  long long count = 0;
  bool haveLine = false;
  long long lastLine = 0;
  double lastGrid = 0;
  bool haveBar = false;
  long long lastBar = 0;
  double punch = 0;
  long long lastWritten = -1;
  int session = 0;
  int sessions = 0;
  long long headStart = 0;
  long long tailAt = 0;
  long long tailEnd = 0;
  int tailSlot = 0;
  double playhead = 0;  // through the loop, 0 to 1, for the report
  double lastBeat = 0;
  bool playing = true;
  bool starting = false;
  // Following the track (the browser's setRunning): whether it plays, a pass being played out
  // after a stop, and the loop's level as it goes quiet or comes back in.
  bool running = true;
  bool coasting = false;
  double coastPos = 0;
  double lastP = 0;
  double lastS = 1;
  double gate = 1;
  // Undo's crossfade (the browser's undoLeft, undoMark, undoSlot); -1 for no slot.
  long long undoLeft = 0;
  int undoMark = 0;
  int undoSlot = -1;

  Slot& S() { return slots[cur]; }

  ~Device() {
    for (Slot& s : slots) {
      for (int c = 0; c < s.chunkCount; ++c) delete[] s.table[c];
      delete[] s.table;
    }
    // A round built and never installed (the device replaced mid-round): its own chunks are the
    // ones past what its slot's installed table holds.
    if (freshTable) {
      for (int c = slots[freshSlot].chunkCount; c < freshCount; ++c) delete[] freshTable[c];
      delete[] freshTable;
    }
    delete[] oldTable;
  }

  /** A new table of `want` chunks for slot `k`: the ones there are, and new zeroed ones. Not the audio thread. */
  void build(int k, int want) {
    const Slot& s = slots[k];
    float** next = new float*[static_cast<size_t>(want)];
    for (int c = 0; c < s.chunkCount; ++c) next[c] = s.table[c];
    for (int c = s.chunkCount; c < want; ++c) next[c] = new float[kChunkFloats]();
    freshSlot = k;
    freshTable = next;
    freshCount = want;
  }

  void install() {
    Slot& s = slots[freshSlot];
    oldTable = s.table;
    s.table = freshTable;
    s.chunkCount = freshCount;
    freshTable = nullptr;
    freshCount = 0;
  }

  void pd_init(double sr) {
    sampleRate = sr;
    // The first chunks before the device plays: pd_init runs off the audio thread.
    if (!slots[0].table) {
      build(0, kChunksAhead + 1);
      install();
      delete[] oldTable;
      oldTable = nullptr;
    }
    for (Slot& s : slots) {
      s.length = 0;
      s.origin = 0;
      s.loopBeats = 0;
      s.undo = 0;
    }
    cur = 0;
    switchTo = -1;
    bpm = 120;
    transportSec = 0;
    offset = 0;
    state = false;
    pending = false;
    lastRecord = false;
    lastClear = false;
    lastUndo = false;
    taking = false;
    count = 0;
    haveLine = false;
    lastLine = 0;
    lastGrid = 0;
    haveBar = false;
    lastBar = 0;
    punch = 0;
    lastWritten = -1;
    session = 0;
    sessions = 0;
    headStart = 0;
    tailAt = 0;
    tailEnd = 0;
    tailSlot = 0;
    playhead = 0;
    lastBeat = 0;
    playing = true;
    starting = false;
    running = true;
    coasting = false;
    coastPos = 0;
    lastP = 0;
    lastS = 1;
    gate = 1;
    undoLeft = 0;
    undoMark = 0;
    undoSlot = -1;
  }

  /** The track plays or stops: told every block, acted on when it changes (the browser's _run). */
  void pd_running(bool on) {
    if (on == running) return;
    running = on;
    if (!on) {
      const long long length = S().length;
      const double L = static_cast<double>(length);
      const double raw = lastP + lastS;
      const double next = std::fabs(raw - jsRound(raw)) < kSnap ? jsRound(raw) : raw;
      coasting = length > 0 && gate > 0 && next >= 0 && next < L;
      coastPos = length > 0 ? next - std::floor(next / L) * L : 0;
    } else {
      coasting = false;
    }
  }

  /**
   * What the current slot's loop is doing, as the browser's report() says it: the status
   * (LOOPER_STATUS's index: empty, armed, recording, playing, overdub, stopped), its beats (-1
   * with no loop), its seconds, the playhead through it, and a first take's seconds and beats so
   * far. Read by native-devices.js.
   */
  int pd_report(float* out, int capacity) {
    if (capacity < 6) return 0;
    const Slot& s = S();
    int status = 0;
    if (taking) status = 2;
    else if (s.length > 0) status = state ? 4 : pending ? 1 : ((running || coasting) && playing) ? 3 : 5;
    else if (pending) status = 1;
    out[0] = static_cast<float>(status);
    out[1] = s.length > 0 ? static_cast<float>(s.loopBeats) : -1.0f;
    out[2] = s.length > 0 ? static_cast<float>(static_cast<double>(s.length) / sampleRate) : 0.0f;
    out[3] = s.length > 0 ? static_cast<float>(playhead) : 0.0f;
    out[4] = taking ? static_cast<float>(static_cast<double>(count) / sampleRate) : 0.0f;
    out[5] = taking ? static_cast<float>(std::fmax(0.0, lastBeat - s.origin)) : 0.0f;
    return 6;
  }

  void pd_transport(double tempo, double seconds) { bpm = tempo; transportSec = seconds; }

  // ---- the work round: more chunks while a take runs, and a slot's first ones ------------------

  bool pd_work_wanted() {
    const long long need = taking ? count / kChunk + kChunksAhead + 1 : kChunksAhead + 1;
    if (need > slots[cur].chunkCount) {
      wantSlot = cur;
      wantChunks = static_cast<int>(need);
      return true;
    }
    if (switchTo >= 0 && kChunksAhead + 1 > slots[switchTo].chunkCount) {
      wantSlot = switchTo;
      wantChunks = kChunksAhead + 1;
      return true;
    }
    return false;
  }
  void pd_work() { if (wantChunks > slots[wantSlot].chunkCount) build(wantSlot, wantChunks); }
  void pd_work_done() { if (freshTable) install(); }
  void pd_work_release() {
    delete[] oldTable;
    oldTable = nullptr;
  }

  // ---- the loop's memory -----------------------------------------------------------------------

  float* chunkOf(const Slot& s, long long index, long long& k) {
    const long long c = index / kChunk;
    if (index < 0 || c >= s.chunkCount) return nullptr;
    k = index - c * kChunk;
    return s.table[c];
  }
  static int sideOf(const float* chunk, long long k) {
    return static_cast<int>(chunk[kSideAt + static_cast<size_t>(k >> kUndoShift)]);
  }
  static float& sample(float* chunk, int side, int channel, long long k) {
    return chunk[static_cast<size_t>(side * 2 + channel) * kChunk + static_cast<size_t>(k)];
  }

  /** The frame at `index` of a slot's loop, as it plays (the browser's _read). */
  double read(const Slot& s, long long index, int channel) {
    long long k = 0;
    float* chunk = chunkOf(s, index, k);
    if (!chunk) return 0.0;
    const int side = sideOf(chunk, k);
    const size_t b = static_cast<size_t>(k >> kUndoShift);
    if (undoLeft > 0 && undoSlot >= 0 && &s == &slots[undoSlot] && static_cast<int>(chunk[kStampAt + b]) == undoMark) {
      // Turned back by the undo still fading: the overdub, in the other copy, fading out.
      const double t = 1 - static_cast<double>(undoLeft) / static_cast<double>(jsRoundInt(kUndoFadeSec * sampleRate));
      return static_cast<double>(sample(chunk, side, channel, k)) * t + static_cast<double>(sample(chunk, 1 - side, channel, k)) * (1 - t);
    }
    return static_cast<double>(sample(chunk, side, channel, k));
  }

  /** One frame of a first take, into the current slot (dropped where no chunk is yet). */
  void writeTake(long long index, double l, double r) {
    long long k = 0;
    float* chunk = chunkOf(S(), index, k);
    if (!chunk) return;
    const int side = sideOf(chunk, k);
    sample(chunk, side, 0, k) = static_cast<float>(l);
    sample(chunk, side, 1, k) = static_cast<float>(r);
  }

  /** The overdub's write (the browser's _overdub). */
  void overdub(long long index, double l, double r) {
    Slot& s = S();
    long long k = 0;
    float* chunk = chunkOf(s, index, k);
    if (!chunk) return;
    if (session == 0) {
      sessions = sessions >= 0xffffff ? 1 : sessions + 1;
      session = sessions;
      s.undo = session;
    }
    const size_t b = static_cast<size_t>(k >> kUndoShift);
    if (static_cast<int>(chunk[kStampAt + b]) != session) {
      const int from = static_cast<int>(chunk[kSideAt + b]);
      const int to = 1 - from;
      const size_t start = b << kUndoShift;
      for (int ch = 0; ch < 2; ++ch) {
        std::memcpy(chunk + static_cast<size_t>(to * 2 + ch) * kChunk + start,
                    chunk + static_cast<size_t>(from * 2 + ch) * kChunk + start,
                    sizeof(float) * (static_cast<size_t>(1) << kUndoShift));
      }
      chunk[kSideAt + b] = static_cast<float>(to);
      chunk[kStampAt + b] = static_cast<float>(session);
    }
    const int side = static_cast<int>(chunk[kSideAt + b]);
    float& xl = sample(chunk, side, 0, k);
    float& xr = sample(chunk, side, 1, k);
    xl = static_cast<float>(static_cast<double>(xl) + l);
    xr = static_cast<float>(static_cast<double>(xr) + r);
  }

  /** Takes the current slot's last overdub back out (the browser's _undo). */
  void undo() {
    Slot& s = S();
    if (state && !taking) {
      state = false;
      pending = false;
      punch = 0;
      lastWritten = -1;
    }
    session = 0;
    if (s.undo == 0) return;
    for (int c = 0; c < s.chunkCount; ++c) {
      float* chunk = s.table[c];
      for (size_t b = 0; b < kBlocks; ++b) {
        if (static_cast<int>(chunk[kStampAt + b]) == s.undo) {
          chunk[kSideAt + b] = 1.0f - chunk[kSideAt + b];
          chunk[kStampAt + b] = static_cast<float>(-s.undo);
        }
      }
    }
    undoMark = -s.undo;
    undoSlot = cur;
    undoLeft = jsRoundInt(kUndoFadeSec * sampleRate);
    s.undo = 0;
  }

  /** Blends what followed the take into the loop's start at `k` (the browser's _blend). */
  void blend(long long index, double l, double r) {
    const double fade = static_cast<double>(jsRoundInt(kSeamSec * sampleRate));
    const double t = std::fmin(1.0, std::fmax(0.0, static_cast<double>(index - headStart) / fade)) * M_PI / 2;
    const double g = std::sin(t);
    const double h = std::cos(t);
    long long k = 0;
    float* chunk = chunkOf(slots[tailSlot], index, k);
    if (!chunk) return;
    for (int side = 0; side < 2; ++side) {
      float& xl = sample(chunk, side, 0, k);
      float& xr = sample(chunk, side, 1, k);
      xl = static_cast<float>(static_cast<double>(xl) * g + l * h);
      xr = static_cast<float>(static_cast<double>(xr) * g + r * h);
    }
  }

  /** A line: the pass that was recording ends (the browser's _endPass). */
  bool endPass(bool held) {
    const bool want = pending || (state && held);
    pending = false;
    if (taking) close();
    state = false;
    return want;
  }

  /** A pass starts recording (the browser's _startPass). */
  void startPass(long long n, double grid, double late) {
    state = true;
    Slot& s = S();
    if (s.length > 0) return;   // an overdub: the punch ramp does the rest
    taking = true;
    session = 0;
    s.undo = 0;
    s.origin = static_cast<double>(n) * grid;
    s.loopBeats = grid;
    count = static_cast<long long>(jsRound(late * sampleRate));
    // The part of the pass that went by before the press is silence.
    for (long long k = 0; k < count; ++k) writeTake(k, 0, 0);
    headStart = count;
    tailEnd = 0;
  }

  /** A line, `late` seconds ago (the browser's _line). */
  void line(long long n, double grid, double late, bool held) {
    if (endPass(held)) startPass(n, grid, late);
  }

  /** The first take has run its pass, and the loop plays (the browser's _close). */
  void close() {
    taking = false;
    Slot& s = S();
    if (count > 0) s.length = count;
    tailAt = 0;
    tailEnd = s.length > 0 ? std::min(s.length, headStart + static_cast<long long>(jsRoundInt(kSeamSec * sampleRate))) : 0;
    tailSlot = cur;
    offset = 0;
    punch = 0;
    lastWritten = -1;
  }

  /** The current loop starts from its top on bar `bar` (the browser's _top). */
  void top(long long bar) {
    offset = 0;
    if (S().length > 0) S().origin = static_cast<double>(bar) * kBarBeats;
  }

  /** Another slot becomes current (the browser's _switch). */
  void switchSlot(long long bar) {
    cur = switchTo;
    switchTo = -1;
    session = 0;
    punch = 0;
    lastWritten = -1;
    coasting = false;
    top(bar);
  }

  void pd_process(int frames) {
    const double sr = sampleRate;
    const int lengthIx = jsRoundInt(p[ids::length]);
    const double fixed = lengthIx >= 0 && lengthIx < kLengths ? kLengthBeats[lengthIx] : kLengthBeats[0];
    const double gateStep = 1 / (kGateSec * sr);
    const float* inl = inL();
    const float* inr = inR();
    float* outl = outL();
    float* outr = outR();

    for (int i = 0; i < frames; ++i) {
      const double rawL = inl[i];
      const double rawR = inr[i];
      const double l = isPlayable(rawL) ? rawL : 0.0;
      const double r = isPlayable(rawR) ? rawR : 0.0;
      const double beat = (transportSec + i / sr) * bpm / 60;

      // Clear: the current slot's loop goes, and a take in progress with it.
      const bool clear = ctl(ids::clear, i) >= 0.5;
      if (clear && !lastClear) {
        S().length = 0;
        S().undo = 0;
        session = 0;
        taking = false;
        state = false;
        pending = false;
        punch = 0;
        lastWritten = -1;
        if (tailSlot == cur) tailEnd = 0;
        coasting = false;
      }
      lastClear = clear;

      // Undo, on its press.
      const bool undoHeld = ctl(ids::undo, i) >= 0.5;
      if (undoHeld && !lastUndo) undo();
      lastUndo = undoHeld;

      // Record, a pass at a time on the grid: the loop's length once there is one, Length before.
      const bool held = ctl(ids::record, i) >= 0.5;
      const bool press = held && !lastRecord;
      lastRecord = held;
      double grid = (S().length > 0 || taking) ? S().loopBeats : fixed;
      long long n = static_cast<long long>(std::floor(beat / grid + 1e-9));
      double late = (beat - static_cast<double>(n) * grid) * 60 / bpm;
      const long long bar = static_cast<long long>(std::floor(beat / kBarBeats + 1e-9));
      const double barLate = (beat - static_cast<double>(bar) * kBarBeats) * 60 / bpm;
      const bool barCrossed = haveBar && bar != lastBar;
      haveBar = true;
      lastBar = bar;
      // A line crossed. A grid that changed is not a crossing: the index means another line.
      bool carry = false;
      if (haveLine && lastGrid == grid && n != lastLine) carry = endPass(held || press);

      // Slot: a change waits for a bar line, or takes this one if it came just after it.
      const double sv = ctl(ids::slot, i);
      const int target = std::isfinite(sv) ? static_cast<int>(std::fmin(kSlots, std::fmax(1.0, jsRound(sv)))) - 1 : 0;
      bool asked = false;
      if (target == cur) switchTo = -1;
      else if (target != switchTo) {
        switchTo = target;
        asked = true;
      }
      if (switchTo >= 0 && (barCrossed || (asked && barLate < kLateSec)) && !taking && !state) {
        switchSlot(bar);
        grid = S().length > 0 ? S().loopBeats : fixed;
        n = static_cast<long long>(std::floor(beat / grid + 1e-9));
        late = (beat - static_cast<double>(n) * grid) * 60 / bpm;
        if (carry && late >= kLateSec) {
          pending = true;
          carry = false;
        }
      }
      if (carry) startPass(n, grid, late);
      haveLine = true;
      lastLine = n;
      lastGrid = grid;
      if (press && !state) {
        pending = true;
        if (late < kLateSec) line(n, grid, late, held);
      }

      // Play: off at once; on, from the loop's top on the next bar line (or this one, just after it).
      const bool playOn = ctl(ids::play, i) >= 0.5;
      if (!playOn) {
        playing = false;
        starting = false;
      } else if (!playing && !starting) {
        starting = true;
        if (barLate < kLateSec) {
          playing = true;
          starting = false;
          top(bar);
        }
      } else if (starting && barCrossed) {
        playing = true;
        starting = false;
        top(bar);
      }

      const bool ducking = switchTo >= 0 && !taking && !state
        && (static_cast<double>(bar + 1) * kBarBeats - beat) * 60 / bpm <= kGateSec;

      double wetL = 0;
      double wetR = 0;
      const double mix = std::fmin(1.0, std::fmax(0.0, static_cast<double>(ctl(ids::mix, i))));
      const double speed = ctl(ids::speed, i);
      const double s = ctl(ids::reverse, i) >= 0.5 ? -speed : speed;
      const bool live = (running || coasting) && playing;
      Slot& slot = S();
      const long long length = slot.length;
      if (taking) {
        // The input at full.
        writeTake(count, l, r);
        count += 1;
      } else if (length > 0 && (live || gate > 0)) {
        const double L = static_cast<double>(length);
        // The take's run-on, into the seam's crossfade, at full.
        if (tailAt < tailEnd) {
          blend(tailAt, l, r);
          tailAt += 1;
        }
        double pos;
        if (!running) {
          pos = coastPos;
        } else {
          const double x = beat - slot.origin + offset;
          const double phase = x - std::floor(x / slot.loopBeats) * slot.loopBeats;
          pos = (phase / slot.loopBeats) * L;
        }
        if (pos >= L) pos -= L;
        if (pos < 0) pos = 0;
        playhead = pos / L;
        lastP = pos;
        lastS = s;
        const long long a = static_cast<long long>(std::floor(pos));
        const double frac = pos - static_cast<double>(a);
        const long long b = a + 1 >= length ? 0 : a + 1;
        const double aL = read(slot, a, 0);
        const double aR = read(slot, a, 1);
        gate = (live && !ducking) ? std::fmin(1.0, gate + gateStep) : std::fmax(0.0, gate - gateStep);
        wetL = (aL + (read(slot, b, 0) - aL) * frac) * gate;
        wetR = (aR + (read(slot, b, 1) - aR) * frac) * gate;

        // The overdub, read after the loop was (see the browser's for the snap).
        if (state) punch = std::fmin(1.0, punch + 1 / kFade);
        else punch = std::fmax(0.0, punch - 1 / kFade);
        long long idx = static_cast<long long>(std::floor(pos + kSnap));
        if (idx >= length) idx = 0;
        if (live && punch > 0 && idx != lastWritten) {
          // The input at full on top of the loop, punched in.
          overdub(idx, l * punch, r * punch);
          lastWritten = idx;
        }

        if (!running) {
          // A played-out pass ends where it wraps; the level is then let down past the seam.
          double next = coastPos + s;
          if (coasting && (next >= L || next < 0)) coasting = false;
          next -= std::floor(next / L) * L;
          coastPos = next;
        }
      } else if (!live) {
        gate = 0;
      }
      // An overdub is over once it has punched out: the next is a new one for undo.
      if (!state && punch == 0) session = 0;
      if (undoLeft > 0) undoLeft -= 1;
      offset += (s - 1) * bpm / (60 * sr);
      // Kept inside one loop length, where it means the same and keeps its precision.
      if (S().length > 0) offset -= std::floor(offset / S().loopBeats) * S().loopBeats;

      outl[i] = static_cast<float>(rawL * (1 - mix) + wetL * mix);
      outr[i] = static_cast<float>(rawR * (1 - mix) + wetR * mix);
      lastBeat = beat;
    }
  }
};

}  // namespace pd_Looper

extern "C" PdAny* pd_make_Looper() { return new PdAdapter<pd_Looper::Device>(); }
