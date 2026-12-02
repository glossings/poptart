// The Looper: records what is playing into a loop, plays it back, and layers more on top.
//
// Everything happens a whole pass at a time, on the Length grid: lines every Length bars from
// beat zero (every loop length, once there is a loop). A press of Record asks for a pass; the
// next line starts it and the line after ends it, so a recording starts and stops on the grid
// however long the press was. Held through a line, the next pass records too. A press that
// arrives within LATE_SEC after a line counts as on that line (a press a little late, or a
// control that reached the device a block late). The first pass is the first take, and sets the
// loop; every pass after it is an overdub. The loop is LOCKED to the grid: its playhead is worked
// out from the transport's beat every sample, so it stays on the bar across a relocate and
// follows a tempo change like tape, pitch and all.
//
// The seam is a crossfade (SEAM_SEC): the take records on past its end, and what it hears there
// is blended into the loop's start while the first pass plays it.
//
// Speed and Reverse move the playhead like tape. They bend an offset that accumulates beside the
// transport's beat, so changing either never jumps the playhead, and at speed 1 forwards the loop
// is exactly where the bar says it is.
//
// Recording is always the input at full, as a looper pedal's is: a first take is the input as it
// is, and an overdub adds the input at full onto the loop, which keeps every layer at full. An
// overdub writes where the playhead is, through a short punch-in ramp. Mix is only what is heard:
// the input against the loop, 0 the input alone, 1 the loop alone. It never touches what is
// recorded.
//
// The loop lives in chunks that are added as a first take runs. It lives until Clear, or until
// the device leaves its slot: an evaluation that keeps the same device in the slot keeps the
// device, and with it the loop. Length sets the next first take; a loop keeps the length it was
// taken at until it is cleared.
//
// Undo takes the last overdub back out: everything one overdub wrote, from the press to the
// pass it ended on, however many passes it was held through. One level: a second undo with no
// overdub since does nothing. Each chunk keeps two copies of every block of 1 << UNDO_SHIFT
// frames, and which one plays. The first write an overdub makes into a block copies what plays into the other
// copy and turns the block over to it, so the copy it left is the block as it was; undo turns
// back every block that overdub touched, crossfading from the overdub to what it covered over
// UNDO_FADE_SEC so nothing clicks. Undo during an overdub ends it and takes it out.
//
// Slot picks one of LOOPER_SLOTS loops, each with its own memory and length; Record, Undo and
// Clear act on the slot that is current. A new slot is taken up on the next bar line (a change
// within LOOPER_LATE_SEC after a line counts as on it), and its loop starts from its top there.
// A slot change waits while a first take or an overdub is part-way through a pass: a pass
// records into the slot that is current when it starts. The loop going out fades over GATE_SEC
// just before the line, and the one coming in rises over it.
//
// Play stops the loop and starts it again, keeping it: off, the loop goes quiet at once (over
// GATE_SEC) and overdubs write nothing; on again, it starts from its top on the next bar line, as
// a slot change does. A first take can be recorded while stopped, and plays once Play is on.
//
// The loop follows its track: it sounds while the track's pattern plays (setRunning, from the
// scheduler). Stopped, it plays out the pass it is on and goes quiet, keeping the loop - a stop
// rings out, as a sample's does; started, it comes back in where the bar says. A take can still
// be recorded while stopped, and plays once the track does.
//
// Record, Undo and Clear are never part of a saved state (`saved: false`): they are gestures.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';

/** Frames per chunk of loop memory, each chunk one array per channel. */
export const LOOPER_CHUNK = 65536;
/** How late after a line a press may arrive and still count as on that line. */
export const LOOPER_LATE_SEC = 0.03;
/** Samples of the overdub's punch ramp. */
const FADE = 64;
/**
 * Seconds of crossfade at the loop's seam. A take goes on recording this long past its end, and
 * that is blended into the loop's start: playing round the seam is then the take running on into
 * what followed it, fading into the loop's own start - no step at the wrap, and no dip either.
 */
const SEAM_SEC = 0.01;
/** How close under a whole sample the playhead may be and still write to it (see the overdub). */
const SNAP = 1e-6;
/** Seconds the loop takes to go quiet at the end of a played-out pass, and to come back in. */
const GATE_SEC = 0.005;
/** Seconds undo crossfades from the overdub to the loop as it was, in the blocks it turns back. */
const UNDO_FADE_SEC = 0.005;
/** How many loops Slot picks between. */
export const LOOPER_SLOTS = 8;
/** Frames in each block that undo keeps a copy of, as a power of two. */
const UNDO_SHIFT = 8;
/** Beats in a bar: where a slot change and Play's start land. */
const BAR_BEATS = 4;

/** The choices on Length, in panel order: the index is what a saved state holds. */
export const LOOPER_LENGTHS = Object.freeze(['1 bar', '2 bars', '4 bars', '8 bars', '16 bars', '32 bars']);
/** Each Length in beats. */
const LENGTH_BEATS = Object.freeze([4, 8, 16, 32, 64, 128]);

/** A Length setting in beats. */
export function lengthBeats(index) {
  return LENGTH_BEATS[Math.round(index)] ?? LENGTH_BEATS[0];
}

/** What the looper is doing, as it reports it: the index is what the desktop's report carries. */
export const LOOPER_STATUS = Object.freeze(['empty', 'armed', 'recording', 'playing', 'overdub', 'stopped']);

export const LOOPER = defineDevice({
  id: 'Looper',
  kind: 'fx',
  version: 2,
  license: 'AGPL-3.0-only',
  processor: 'poptart-looper',
  description: 'A live looper: press Record for a pass on the Length grid, play it back, overdub onto it and undo, with eight slots and tape-style speed and reverse.',
  channels: { in: 2, out: 2 },
  params: [
    { id: 'record', name: 'Record', min: 0, max: 1, default: 0, ui: 'button', saved: false,
      description: 'Records the input at full for the next pass, from one Length line to the next. Held through a line, it records the pass after too. The first pass sets the loop; after that, it overdubs, keeping the loop at full.' },
    { id: 'length', name: 'Length', default: 0, options: [...LOOPER_LENGTHS], rate: 'k',
      description: 'How long a pass is: recording starts and stops every this many bars. A loop keeps the length it was taken at until it is cleared.' },
    { id: 'speed', name: 'Speed', min: 0.25, max: 4, default: 1, curve: 'exp', unit: 'x',
      description: 'Playback speed, like tape: pitch moves with it.' },
    { id: 'reverse', name: 'Reverse', min: 0, max: 1, default: 0, ui: 'toggle',
      description: 'Plays the loop backwards.' },
    { id: 'clear', name: 'Clear', min: 0, max: 1, default: 0, ui: 'button', saved: false,
      description: 'Empties the loop.' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 0.5,
      description: 'What is heard: the input against the loop, 0 the input alone, 1 the loop alone. Recording is always at full.' },
    { id: 'play', name: 'Play', min: 0, max: 1, default: 1, ui: 'toggle',
      description: 'Off stops the loop at once and keeps it; on starts it from its top on the next bar.' },
    { id: 'undo', name: 'Undo', min: 0, max: 1, default: 0, ui: 'button', saved: false,
      description: 'Takes the last overdub back out. One level.' },
    { id: 'slot', name: 'Slot', min: 1, max: LOOPER_SLOTS, default: 1, step: 1,
      description: 'Which of eight loops plays and records. A change lands on the next bar, the loop starting from its top.' },
  ],
  figures: [
    {
      id: 'loop',
      kind: 'loop',
      title: 'loop',
      description: 'The current slot\'s loop, a mark at every bar, and where it is playing. While a first take records, how far it has got.',
      params: { length: 'length' },
    },
  ],
});

/** A chunk of loop memory: two copies of each channel, and per undo block which plays and which overdub last turned it over. */
function newChunk() {
  const blocks = LOOPER_CHUNK >> UNDO_SHIFT;
  return {
    l: [new Float32Array(LOOPER_CHUNK), new Float32Array(LOOPER_CHUNK)],
    r: [new Float32Array(LOOPER_CHUNK), new Float32Array(LOOPER_CHUNK)],
    side: new Uint8Array(blocks),
    stamp: new Int32Array(blocks),
  };
}

/** One slot's loop: its memory, its length in samples (0 = none), where it starts and how long it is in beats, and the overdub undo would take out (0 = none). */
function newSlot() {
  return { chunks: [], length: 0, origin: 0, loopBeats: 0, undo: 0 };
}

export class LooperProcessor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.bpm = 120;
    this.anchorSec = 0;
    this.frames = 0;
    // The loops, and the one that is current.
    this.slots = Array.from({ length: LOOPER_SLOTS }, newSlot);
    this.slotIndex = 0;
    this.cur = this.slots[0];
    this.switchTo = -1;      // a slot waiting for the next bar line, or -1
    this.offset = 0;         // beats the playhead is ahead of the transport, from speed and reverse
    // Recording, a pass at a time.
    this.state = false;      // recording this pass (a take, or an overdub)
    this.pending = false;    // a press waiting for the next line
    this.lastRecord = false; // Record as the last sample read it
    this.lastClear = false;
    this.lastUndo = false;
    this.taking = false;     // the first take is running
    this.count = 0;          // samples the first take has written
    this.lastLine = null;    // the line the last sample was on, or null
    this.lastGrid = null;    // the grid that line was on
    this.lastBar = null;     // the bar the last sample was on, or null
    this.punch = 0;          // the overdub's gain, ramped
    this.lastWritten = -1;   // the index the overdub last wrote
    // Undo: the overdub being written (its number, once it has written), and the last number given.
    this.session = 0;
    this.sessions = 0;
    // The seam: the first take's own start (the silence of a late press is not the loop's start),
    // the stretch of the loop's start the run-on is still being blended into, and the slot it is in.
    this.headStart = 0;
    this.tailAt = 0;
    this.tailEnd = 0;
    this.tailSlot = this.cur;
    // For the report: where the playhead was and the beat the last sample was on.
    this.pos = 0;
    this.beat = 0;
    // Play: whether the loop plays, and whether it is waiting for a bar line to start.
    this.playing = true;
    this.starting = false;
    // Following the track: whether it plays, the changes still to come (each at a time on the
    // audio clock, or at once), a pass being played out after a stop, and the loop's level as it
    // goes quiet at the end of that pass or comes back in.
    this.running = true;
    this.runQueue = [];
    this.coasting = false;
    this.coastPos = 0;
    this.lastP = 0;
    this.lastS = 1;
    this.gate = 1;
    // Undo's crossfade: the samples of it still to go, and the mark it left on the blocks it
    // turned back (minus the overdub's number) in the slot it was in.
    this.undoLeft = 0;
    this.undoMark = 0;
    this.undoSlot = null;
  }

  // The current slot's loop.
  get length() { return this.cur.length; }
  set length(v) { this.cur.length = v; }
  get origin() { return this.cur.origin; }
  set origin(v) { this.cur.origin = v; }
  get loopBeats() { return this.cur.loopBeats; }
  set loopBeats(v) { this.cur.loopBeats = v; }

  setTempo(bpm, anchorSec = null) {
    this.bpm = bpm;
    if (anchorSec != null) this.anchorSec = anchorSec;
  }

  /** The track plays or stops, from `atSec` on the audio clock - null for now. */
  setRunning(on, atSec = null) {
    this.runQueue.push({ on: !!on, at: Number.isFinite(atSec) ? atSec : -Infinity });
  }

  _run(on) {
    if (on === this.running) return;
    this.running = on;
    if (!on) {
      // Plays out the pass it is on, from the sample after the last one played - snapped onto a
      // whole sample when it is a hair from one (see SNAP), since where the pass ends is a
      // comparison against the loop's length that a rounding in the beat would tip either way.
      const L = this.length;
      const raw = this.lastP + this.lastS;
      const next = Math.abs(raw - Math.round(raw)) < SNAP ? Math.round(raw) : raw;
      this.coasting = L > 0 && this.gate > 0 && next >= 0 && next < L;
      this.coastPos = L > 0 ? next - Math.floor(next / L) * L : 0;
    } else {
      this.coasting = false;
    }
  }

  /** Writes one frame of a first take, making room for it. */
  _writeTake(index, l, r) {
    const chunks = this.cur.chunks;
    const c = Math.floor(index / LOOPER_CHUNK);
    while (chunks.length <= c) chunks.push(newChunk());
    const k = index - c * LOOPER_CHUNK;
    const ch = chunks[c];
    const s = ch.side[k >> UNDO_SHIFT];
    ch.l[s][k] = l;
    ch.r[s][k] = r;
  }

  /** The frame at `index` of a slot's loop, as it plays: [left, right]. */
  _read(slot, index) {
    const c = Math.floor(index / LOOPER_CHUNK);
    if (c >= slot.chunks.length) return [0, 0];
    const k = index - c * LOOPER_CHUNK;
    const ch = slot.chunks[c];
    const b = k >> UNDO_SHIFT;
    const s = ch.side[b];
    if (this.undoLeft > 0 && slot === this.undoSlot && ch.stamp[b] === this.undoMark) {
      // Turned back by the undo still fading: the overdub, in the other copy, fading out.
      const t = 1 - this.undoLeft / Math.round(UNDO_FADE_SEC * this.sampleRate);
      const o = 1 - s;
      return [ch.l[s][k] * t + ch.l[o][k] * (1 - t), ch.r[s][k] * t + ch.r[o][k] * (1 - t)];
    }
    return [ch.l[s][k], ch.r[s][k]];
  }

  /** The overdub's write: the block turned over to a fresh copy first, the first time this overdub touches it. */
  _overdub(index, l, r) {
    const chunks = this.cur.chunks;
    const c = Math.floor(index / LOOPER_CHUNK);
    if (c >= chunks.length) return;
    if (this.session === 0) {
      this.sessions = this.sessions >= 0xffffff ? 1 : this.sessions + 1;
      this.session = this.sessions;
      this.cur.undo = this.session;
    }
    const k = index - c * LOOPER_CHUNK;
    const ch = chunks[c];
    const b = k >> UNDO_SHIFT;
    if (ch.stamp[b] !== this.session) {
      const from = ch.side[b];
      const to = 1 - from;
      const start = b << UNDO_SHIFT;
      const end = start + (1 << UNDO_SHIFT);
      ch.l[to].set(ch.l[from].subarray(start, end), start);
      ch.r[to].set(ch.r[from].subarray(start, end), start);
      ch.side[b] = to;
      ch.stamp[b] = this.session;
    }
    const s = ch.side[b];
    ch.l[s][k] += l;
    ch.r[s][k] += r;
  }

  /** Takes the current slot's last overdub back out. */
  _undo() {
    const slot = this.cur;
    if (this.state && !this.taking) {
      this.state = false;
      this.pending = false;
      this.punch = 0;
      this.lastWritten = -1;
    }
    this.session = 0;
    if (slot.undo === 0) return;
    for (const ch of slot.chunks) {
      for (let b = 0; b < ch.side.length; b++) {
        if (ch.stamp[b] === slot.undo) {
          ch.side[b] = 1 - ch.side[b];
          ch.stamp[b] = -slot.undo;
        }
      }
    }
    this.undoMark = -slot.undo;
    this.undoSlot = slot;
    this.undoLeft = Math.round(UNDO_FADE_SEC * this.sampleRate);
    slot.undo = 0;
  }

  /** Blends what followed the take into the loop's start at `k`, by where k is in the crossfade. */
  _blend(k, l, r) {
    const fade = Math.round(SEAM_SEC * this.sampleRate);
    // Equal power: the take and its run-on are two different stretches of sound, and a straight
    // line between them dips the level in the middle.
    const t = Math.min(1, Math.max(0, (k - this.headStart) / fade)) * Math.PI / 2;
    const g = Math.sin(t);
    const h = Math.cos(t);
    // Both copies: an overdub that has already turned this block over keeps the blend in the
    // copy undo would go back to.
    const chunks = this.tailSlot.chunks;
    const c = Math.floor(k / LOOPER_CHUNK);
    if (c >= chunks.length) return;
    const j = k - c * LOOPER_CHUNK;
    const ch = chunks[c];
    for (let s = 0; s < 2; s++) {
      ch.l[s][j] = ch.l[s][j] * g + l * h;
      ch.r[s][j] = ch.r[s][j] * g + r * h;
    }
  }

  /** A line: the pass that was recording ends. Whether the next pass should record. */
  _endPass(held) {
    const want = this.pending || (this.state && held);
    this.pending = false;
    if (this.taking) this._close();
    this.state = false;
    return want;
  }

  /** A pass starts recording on line `line` of `grid`, `late` seconds ago. */
  _startPass(line, grid, late) {
    this.state = true;
    if (this.length > 0) return;   // an overdub: the punch ramp does the rest
    this.taking = true;
    this.session = 0;
    this.cur.undo = 0;
    this.origin = line * grid;
    this.loopBeats = grid;
    this.count = Math.round(late * this.sampleRate);
    // The part of the pass that went by before the press is silence.
    for (let k = 0; k < this.count; k++) this._writeTake(k, 0, 0);
    this.headStart = this.count;
    this.tailEnd = 0;
  }

  /**
   * A line, `late` seconds ago: the pass that was recording ends, and the next one records if a
   * press asked for it or Record is still held.
   */
  _line(line, grid, late, held) {
    if (this._endPass(held)) this._startPass(line, grid, late);
  }

  /** The first take has run its pass, and the loop plays. */
  _close() {
    this.taking = false;
    if (this.count > 0) this.length = this.count;
    // The seam's crossfade, over the loop's start: the silence of a late press, then SEAM_SEC
    // into the take.
    this.tailAt = 0;
    this.tailEnd = this.length > 0 ? Math.min(this.length, this.headStart + Math.round(SEAM_SEC * this.sampleRate)) : 0;
    this.tailSlot = this.cur;
    this.offset = 0;
    this.punch = 0;
    this.lastWritten = -1;
  }

  /** Another slot becomes current on bar `bar`, its loop starting from its top there. */
  _switch(bar) {
    this.slotIndex = this.switchTo;
    this.cur = this.slots[this.switchTo];
    this.switchTo = -1;
    this.session = 0;
    this.punch = 0;
    this.lastWritten = -1;
    this.coasting = false;
    this._top(bar);
  }

  /** The current loop starts from its top on bar `bar`. */
  _top(bar) {
    this.offset = 0;
    if (this.length > 0) this.origin = bar * BAR_BEATS;
  }

  process(inputs, outputs, count, params, sidechain, timeSec = null) {
    const inL = inputs[0];
    const inR = inputs[1] ?? inputs[0];
    const outL = outputs[0];
    const outR = outputs[1] ?? outputs[0];
    const sr = this.sampleRate;
    const bpm = this.bpm;
    const fixed = lengthBeats(at(params.length, 0));
    const gateStep = 1 / (GATE_SEC * sr);
    const clock = timeSec ?? this.frames / sr;
    const transportSec = clock - this.anchorSec;
    for (let i = 0; i < count; i++) {
      const rawL = inL ? inL[i] : 0;
      const rawR = inR ? inR[i] : 0;
      const l = Number.isFinite(rawL) ? rawL : 0;
      const r = Number.isFinite(rawR) ? rawR : 0;
      const beat = (transportSec + i / sr) * bpm / 60;

      // The track starting or stopping, on the sample it was meant for.
      while (this.runQueue.length && clock + i / sr >= this.runQueue[0].at) this._run(this.runQueue.shift().on);

      // Clear: the current slot's loop goes, and a take in progress with it.
      const clear = at(params.clear, i) >= 0.5;
      if (clear && !this.lastClear) {
        this.length = 0;
        this.cur.undo = 0;
        this.session = 0;
        this.taking = false;
        this.state = false;
        this.pending = false;
        this.punch = 0;
        this.lastWritten = -1;
        if (this.tailSlot === this.cur) this.tailEnd = 0;
        this.coasting = false;
      }
      this.lastClear = clear;

      // Undo, on its press.
      const undo = at(params.undo, i) >= 0.5;
      if (undo && !this.lastUndo) this._undo();
      this.lastUndo = undo;

      // Record, a pass at a time on the grid: the loop's length once there is one, Length before.
      const held = at(params.record, i) >= 0.5;
      const press = held && !this.lastRecord;
      this.lastRecord = held;
      let grid = this.length > 0 || this.taking ? this.loopBeats : fixed;
      let line = Math.floor(beat / grid + 1e-9);
      let late = (beat - line * grid) * 60 / bpm;
      const bar = Math.floor(beat / BAR_BEATS + 1e-9);
      const barLate = (beat - bar * BAR_BEATS) * 60 / bpm;
      const barCrossed = this.lastBar !== null && bar !== this.lastBar;
      this.lastBar = bar;
      // A line crossed. A grid that changed is not a crossing: the index means another line.
      let carry = false;
      if (this.lastGrid === grid && this.lastLine !== null && line !== this.lastLine) carry = this._endPass(held || press);

      // Slot: a change waits for a bar line, or takes this one if it came just after it.
      const sv = at(params.slot, i);
      const target = Number.isFinite(sv) ? Math.min(LOOPER_SLOTS, Math.max(1, Math.round(sv))) - 1 : 0;
      let asked = false;
      if (target === this.slotIndex) this.switchTo = -1;
      else if (target !== this.switchTo) {
        this.switchTo = target;
        asked = true;
      }
      if (this.switchTo >= 0 && (barCrossed || (asked && barLate < LOOPER_LATE_SEC)) && !this.taking && !this.state) {
        this._switch(bar);
        grid = this.length > 0 ? this.loopBeats : fixed;
        line = Math.floor(beat / grid + 1e-9);
        late = (beat - line * grid) * 60 / bpm;
        if (carry && late >= LOOPER_LATE_SEC) {
          // Not on a line of the new slot's grid: the pass waits for its next one.
          this.pending = true;
          carry = false;
        }
      }
      if (carry) this._startPass(line, grid, late);
      this.lastLine = line;
      this.lastGrid = grid;
      if (press && !this.state) {
        // A press just after a line counts as on it; any other waits for the next.
        this.pending = true;
        if (late < LOOPER_LATE_SEC) this._line(line, grid, late, held);
      }

      // Play: off at once; on, from the loop's top on the next bar line (or this one, just after it).
      const playOn = at(params.play, i) >= 0.5;
      if (!playOn) {
        this.playing = false;
        this.starting = false;
      } else if (!this.playing && !this.starting) {
        this.starting = true;
        if (barLate < LOOPER_LATE_SEC) {
          this.playing = true;
          this.starting = false;
          this._top(bar);
        }
      } else if (this.starting && barCrossed) {
        this.playing = true;
        this.starting = false;
        this._top(bar);
      }

      // A slot change about to land: the loop going out fades over the last GATE_SEC before the line.
      const ducking = this.switchTo >= 0 && !this.taking && !this.state
        && ((bar + 1) * BAR_BEATS - beat) * 60 / bpm <= GATE_SEC;

      let wetL = 0;
      let wetR = 0;
      const mix = Math.min(1, Math.max(0, at(params.mix, i)));
      const speed = at(params.speed, i);
      const s = at(params.reverse, i) >= 0.5 ? -speed : speed;
      const live = (this.running || this.coasting) && this.playing;
      if (this.taking) {
        // The input at full.
        this._writeTake(this.count, l, r);
        this.count += 1;
      } else if (this.length > 0 && (live || this.gate > 0)) {
        const L = this.length;
        // The take's run-on, into the seam's crossfade, before the loop is read there. It goes
        // in as the take did, at full.
        if (this.tailAt < this.tailEnd) {
          this._blend(this.tailAt, l, r);
          this.tailAt += 1;
        }
        let p;
        if (!this.running) {
          p = this.coastPos;
        } else {
          const x = beat - this.origin + this.offset;
          const phase = x - Math.floor(x / this.loopBeats) * this.loopBeats;
          p = (phase / this.loopBeats) * L;
        }
        if (p >= L) p -= L;
        if (p < 0) p = 0;
        this.pos = p / L;
        this.lastP = p;
        this.lastS = s;
        const a = Math.floor(p);
        const frac = p - a;
        const b = a + 1 >= L ? 0 : a + 1;
        const [aL, aR] = this._read(this.cur, a);
        const [bL, bR] = this._read(this.cur, b);
        // Up at once to playing, and down at the end of a played-out pass, over GATE_SEC.
        this.gate = live && !ducking ? Math.min(1, this.gate + gateStep) : Math.max(0, this.gate - gateStep);
        wetL = (aL + (bL - aL) * frac) * this.gate;
        wetR = (aR + (bR - aR) * frac) * this.gate;

        // The overdub, read after the loop was: punched in and out over FADE samples, and each
        // index written once however slowly the playhead crosses it. A playhead a hair under a
        // whole sample is on it: the beat arithmetic rounds, and at speed 1 a sample read as
        // 128.9999999 would otherwise be written as 128 twice and leave 129 a hole.
        if (this.state) this.punch = Math.min(1, this.punch + 1 / FADE);
        else this.punch = Math.max(0, this.punch - 1 / FADE);
        let idx = Math.floor(p + SNAP);
        if (idx >= L) idx = 0;
        if (live && this.punch > 0 && idx !== this.lastWritten) {
          // The input at full on top of the loop, punched in.
          this._overdub(idx, l * this.punch, r * this.punch);
          this.lastWritten = idx;
        }

        if (!this.running) {
          // A played-out pass ends where it wraps; the level is then let down past the seam.
          let pos = this.coastPos + s;
          if (this.coasting && (pos >= L || pos < 0)) this.coasting = false;
          pos -= Math.floor(pos / L) * L;
          this.coastPos = pos;
        }
      } else if (!live) {
        this.gate = 0;
      }
      // An overdub is over once it has punched out: the next is a new one for undo.
      if (!this.state && this.punch === 0) this.session = 0;
      if (this.undoLeft > 0) this.undoLeft -= 1;
      this.offset += (s - 1) * bpm / (60 * sr);
      // Kept inside one loop length, where it means the same and keeps its precision.
      if (this.length > 0) this.offset -= Math.floor(this.offset / this.loopBeats) * this.loopBeats;

      outL[i] = rawL * (1 - mix) + wetL * mix;
      if (outR !== outL) outR[i] = rawR * (1 - mix) + wetR * mix;
      this.beat = beat;
    }
    this.frames += count;
  }

  /**
   * What the current slot's loop is doing, for the panel's picture: whether there is one and
   * whether it is recording (LOOPER_STATUS), how long it is in beats and seconds, where the
   * playhead is through it, and how far a first take has got.
   */
  report() {
    const sr = this.sampleRate;
    let status = 'empty';
    if (this.taking) status = 'recording';
    else if (this.length > 0) status = this.state ? 'overdub' : this.pending ? 'armed' : (this.running || this.coasting) && this.playing ? 'playing' : 'stopped';
    else if (this.pending) status = 'armed';
    return {
      loop: {
        status,
        beats: this.length > 0 ? this.loopBeats : null,
        seconds: this.length > 0 ? this.length / sr : 0,
        position: this.length > 0 ? this.pos : 0,
        takenSec: this.taking ? this.count / sr : 0,
        takenBeats: this.taking ? Math.max(0, this.beat - this.origin) : 0,
      },
    };
  }
}
