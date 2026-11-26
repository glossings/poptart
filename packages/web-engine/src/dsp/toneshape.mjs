// The finish's tone: a high rolloff and a low bump.
//
//   tone   the corner of a second-order Butterworth lowpass, in Hz - gentle at the top of the
//          range (18 kHz is about -0.8 dB at 12 kHz), a dull top lower down. 20000 or more is off.
//   bump   a lift at 50 Hz, in dB, with a dip of half as much around 22 Hz below it - the low end
//          a playback head gives a tape. 0 is off.
//
// Translated line for line into native/devices/own/dsp/toneshape.h.

import { Biquad, BIQUAD_TYPES } from './biquad.mjs';

const TONE_PEAK = BIQUAD_TYPES.indexOf('peak');
const TONE_LOWPASS = BIQUAD_TYPES.indexOf('lowpass');

/** At and above this the tone is off. */
export const TONE_OFF_HZ = 20000;
export const BUMP_HZ = 50;
export const BUMP_Q = 1;
export const DIP_HZ = 22;
export const DIP_Q = 1.4;
export const DIP_SHARE = 0.5;

export class ToneShape {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.lp = [new Biquad(), new Biquad()];
    this.bump = [new Biquad(), new Biquad()];
    this.dip = [new Biquad(), new Biquad()];
    this.tone = TONE_OFF_HZ;
    this.bumpDb = 0;
  }

  reset() {
    for (const f of [...this.lp, ...this.bump, ...this.dip]) f.reset();
  }

  set(toneHz, bumpDb) {
    if (toneHz !== this.tone) {
      if (this.tone >= TONE_OFF_HZ) for (const f of this.lp) f.reset();
      this.tone = toneHz;
      if (toneHz < TONE_OFF_HZ) for (const f of this.lp) f.set(TONE_LOWPASS, toneHz, 0, Math.SQRT1_2, this.sampleRate);
    }
    if (bumpDb !== this.bumpDb) {
      if (this.bumpDb === 0) for (const f of [...this.bump, ...this.dip]) f.reset();
      this.bumpDb = bumpDb;
      if (bumpDb !== 0) {
        for (const f of this.bump) f.set(TONE_PEAK, BUMP_HZ, bumpDb, BUMP_Q, this.sampleRate);
        for (const f of this.dip) f.set(TONE_PEAK, DIP_HZ, -bumpDb * DIP_SHARE, DIP_Q, this.sampleRate);
      }
    }
  }

  get active() {
    return this.tone < TONE_OFF_HZ || this.bumpDb !== 0;
  }

  process(ch, buf, count) {
    if (this.bumpDb !== 0) {
      const b = this.bump[ch];
      const d = this.dip[ch];
      for (let i = 0; i < count; i++) buf[i] = d.next(b.next(buf[i]));
    }
    if (this.tone < TONE_OFF_HZ) {
      const f = this.lp[ch];
      for (let i = 0; i < count; i++) buf[i] = f.next(buf[i]);
    }
  }
}
