// A held voice's pitch, moved while it sounds.
//
// The scheduler reads a note's pitch once, at its onset - except for a note whose pitch comes
// from something that keeps moving (pattern-core's Sig#intone with a knob on its amount): that
// one is sent with an id, and while it is held the scheduler sends the voice its pitch again
// whenever it changes (a synth's queueNotePitch). The voice keeps the note it started on and
// carries the difference here, in semitones, reached by a straight line over LIVE_PITCH_SEC - the
// scheduler's own poll interval, so the next update lands as the last one arrives and a knob
// turned slowly is a smooth glide rather than a staircase. Nothing is retriggered.
//
// Translated into native/devices/own/dsp/livepitch.h, the same arithmetic in the same order.

/** How long a voice takes to reach a pitch it is sent: the scheduler's poll interval. */
export const LIVE_PITCH_SEC = 0.03;

export class LivePitch {
  constructor(sampleRate) {
    this.steps = Math.max(1, Math.round(LIVE_PITCH_SEC * sampleRate));
    this.value = 0;
    this.to = 0;
    this.step = 0;
    this.left = 0;
  }

  /** Back on the note itself: a new note starts there. */
  reset() {
    this.value = 0;
    this.to = 0;
    this.step = 0;
    this.left = 0;
  }

  /** Heads for `offset` semitones from the note, from wherever the line has got to. */
  aim(offset) {
    if (!Number.isFinite(offset)) return;
    this.to = offset;
    this.left = this.steps;
    this.step = (offset - this.value) / this.steps;
  }

  /** One sample along: the offset for this sample. */
  next() {
    if (this.left > 0) {
      this.value += this.step;
      if (--this.left === 0) this.value = this.to;
    }
    return this.value;
  }

  /** `count` samples along at once, for a voice that reads its pitch once a block. */
  skip(count) {
    if (this.left <= 0) return;
    if (count >= this.left) {
      this.left = 0;
      this.value = this.to;
    } else {
      this.left -= count;
      this.value = this.to - this.step * this.left;
    }
  }
}

// SWEEP. A note on the Analog, Wavetable or FM synth can start Sweep semitones off its pitch
// (below it for a negative Sweep) and glide exponentially to it over Sweep time, every voice on
// its own - a chord's notes and overlapping notes each sweep from their own start, as a drum
// voice's pitch falls on every hit. The offset is multiplied down a sample at a time, so that
// at the end of Sweep time a thousandth of it is left, and it is over once it is under
// SWEEP_LAND. Kick's own sweep is its fixed curve, not this one.

/** What is left of a sweep at the end of Sweep time. */
export const SWEEP_LEFT = 0.001;
/** Below this, in semitones, a sweep is over and the voice is on its note. */
export const SWEEP_LAND = 1e-6;

/** The factor a sweep is multiplied by each sample, for a Sweep time of `seconds`. */
export function sweepFactor(seconds, sampleRate) {
  return Math.exp(Math.log(SWEEP_LEFT) / (Math.max(1e-4, seconds) * sampleRate));
}

/** The next sample's sweep: `sweep` taken down by `factor`, and 0 once it has landed. */
export function sweepNext(sweep, factor) {
  const next = sweep * factor;
  return Math.abs(next) < SWEEP_LAND ? 0 : next;
}
