// Bit depth and sample-rate reduction, the old sampler's half of the finish.
//
//   rate  a sample-and-hold at this many samples a second, from a phase accumulator, so any rate
//         is exact on average whatever the engine runs at. Nothing filters what it folds back:
//         that is the sound. At and above 48000 it is off.
//   bits  rounding to a step of 2^(1 - bits), full scale being 1. Fractional bits are allowed.
//         At and above 24 it is off.
//
// Translated line for line into native/devices/own/dsp/degrade.h.

export const BITS_OFF = 24;
export const RATE_OFF_HZ = 48000;

export class Degrade {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.bits = BITS_OFF;
    this.rate = RATE_OFF_HZ;
    this.step = 0;
    this.reset();
  }

  reset() {
    this.phase = 1;
    this.held = [0, 0];
  }

  set(bits, rateHz) {
    if (rateHz !== this.rate && this.rate >= RATE_OFF_HZ) this.reset();
    this.bits = bits;
    this.rate = rateHz;
    this.step = bits < BITS_OFF ? Math.pow(2, 1 - bits) : 0;
  }

  get active() {
    return this.bits < BITS_OFF || this.rate < RATE_OFF_HZ;
  }

  /** Both channels in place. */
  process(left, right, count) {
    if (this.rate < RATE_OFF_HZ) {
      const inc = this.rate / this.sampleRate;
      for (let i = 0; i < count; i++) {
        this.phase += inc;
        if (this.phase >= 1) {
          this.phase -= Math.floor(this.phase);
          this.held[0] = left[i];
          this.held[1] = right[i];
        }
        left[i] = this.held[0];
        right[i] = this.held[1];
      }
    }
    if (this.step > 0) {
      const s = this.step;
      for (let i = 0; i < count; i++) {
        left[i] = Math.floor(left[i] / s + 0.5) * s;
        right[i] = Math.floor(right[i] / s + 0.5) * s;
      }
    }
  }
}
