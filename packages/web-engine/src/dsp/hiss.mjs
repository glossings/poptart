// Hiss: pinkish noise at a level in dBFS RMS, one independent stream per channel.
//
// White noise from the counter-based PRNG (prng.mjs) through a three-pole pinking filter (a fall
// of about 3 dB an octave across the audio band), scaled so its RMS is the level asked for. It
// runs whether anything is playing or not - which is what hiss does - and belongs on the final
// output only: noise added per track would sum, and grow with the track count.
//
// At and below -120 dBFS it is off.
//
// Translated line for line into native/devices/own/dsp/hiss.h.

import { Prng } from './prng.mjs';

export const HISS_SEED = 0x68697373;
export const HISS_OFF_DB = -120;
/** The RMS of the pinking filter's output on this PRNG's white noise (measured over ten minutes). */
export const PINK_RMS = 1.719676;

export class HissPink {
  constructor(seed) {
    this.prng = new Prng(seed);
    this.reset();
  }

  reset() {
    this.prng.reset();
    this.b0 = 0;
    this.b1 = 0;
    this.b2 = 0;
  }

  next() {
    const x = this.prng.bipolar();
    this.b0 = 0.99765 * this.b0 + x * 0.0990460;
    this.b1 = 0.96300 * this.b1 + x * 0.2965164;
    this.b2 = 0.57000 * this.b2 + x * 1.0526913;
    return this.b0 + this.b1 + this.b2 + x * 0.1848;
  }
}

export class Hiss {
  constructor() {
    this.pink = [new HissPink(HISS_SEED), new HissPink((HISS_SEED + 1) >>> 0)];
    this.db = HISS_OFF_DB;
    this.gain = 0;
  }

  reset() {
    for (const p of this.pink) p.reset();
  }

  set(db) {
    if (db === this.db) return;
    if (this.db <= HISS_OFF_DB) this.reset();
    this.db = db;
    this.gain = db <= HISS_OFF_DB ? 0 : Math.pow(10, db / 20) / PINK_RMS;
  }

  get active() {
    return this.db > HISS_OFF_DB;
  }

  /** Added to `ch` in place. */
  process(ch, buf, count) {
    if (!this.active) return;
    const p = this.pink[ch];
    const g = this.gain;
    for (let i = 0; i < count; i++) buf[i] += p.next() * g;
  }
}
