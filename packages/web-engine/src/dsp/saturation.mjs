// Gain-compensated saturation: a soft curve that is mostly odd-order, with a trace of even order,
// whose distortion grows with level - quiet passages stay clean, peaks round off.
//
// The curve is tanh(k (x + e x^2)) / k: unity gain for small signals, k setting how soon it bends
// and e how lopsided it is. One `drive` (0..1) sets both. At drive 0.1, a sine at -18 dBFS RMS comes
// out with its third harmonic about 55 dB down and its second about 65 dB down.
//
// GAIN COMPENSATION. A curve that bends takes level off what it bends, so turning drive up would
// also turn the sound down. The stage's gain is computed once per setting, at the operating level
// (Gaussian noise at -18 dBFS RMS, which is what pink noise and most mixes look like to a
// memoryless curve), and divided out - so at that level the stage is level-neutral, louder
// material is compressed a little, and nothing ever follows the program.
//
// Run at twice the sample rate (oversample.mjs), so the harmonics it makes above the original
// Nyquist rate are filtered off rather than folded back. The even term's offset is taken off by a
// DC blocker at 1 Hz. Drive 0 is a bypass: no oversampling filter, no latency.
//
// Translated line for line into native/devices/own/dsp/saturation.h.

import { Oversampler } from './oversample.mjs';
import { DcBlocker } from './filters.mjs';

/** The RMS level the stage is level-neutral at: -18 dBFS. */
export const SATURATION_LEVEL = Math.pow(10, -18 / 20);
/** How hard the curve bends per unit of drive. */
export const SATURATION_K = 8.2;
/** How lopsided it is per unit of drive. */
export const SATURATION_E = 0.063;
const SATURATION_DC_HZ = 1;

/** The curve itself, for a bend `k` > 0 and a lopsidedness `e`. */
export function saturate(x, k, e) {
  return Math.tanh(k * (x + e * x * x)) / k;
}

/**
 * The curve's RMS gain on Gaussian noise at `level` RMS, its mean taken off (the DC blocker does
 * that to the sound): the standard deviation out over the one in. Integrated over +-8 sigma.
 */
export function saturationGain(k, e, level = SATURATION_LEVEL) {
  const steps = 1600;
  const dz = 16 / steps;
  let m1 = 0;
  let m2 = 0;
  let w = 0;
  for (let i = 0; i <= steps; i++) {
    const z = -8 + i * dz;
    const p = Math.exp(-0.5 * z * z);
    const y = saturate(z * level, k, e);
    m1 += p * y;
    m2 += p * y * y;
    w += p;
  }
  m1 /= w;
  m2 /= w;
  return Math.sqrt(Math.max(0, m2 - m1 * m1)) / level;
}

export class Saturation {
  constructor(sampleRate) {
    this.os = [new Oversampler(128), new Oversampler(128)];
    for (const o of this.os) o.setFactor(2);
    this.dc = [new DcBlocker(sampleRate, SATURATION_DC_HZ), new DcBlocker(sampleRate, SATURATION_DC_HZ)];
    this.drive = 0;
    this.k = 0;
    this.e = 0;
    this.comp = 1;
    this.curve = (x) => saturate(x, this.k, this.e) * this.comp;
  }

  reset() {
    for (const o of this.os) o.reset();
    for (const d of this.dc) d.reset();
  }

  setDrive(drive) {
    const d = Math.max(0, drive);
    if (d === this.drive) return;
    if (this.drive === 0) this.reset(); // coming on: nothing left over from the last time
    this.drive = d;
    if (d === 0) return;
    this.k = SATURATION_K * d;
    this.e = SATURATION_E * d;
    this.comp = 1 / saturationGain(this.k, this.e);
  }

  get active() {
    return this.drive > 0;
  }

  /** `ch` (0 or 1) in place, `count` samples of a Float64Array. */
  process(ch, buf, count) {
    if (this.drive === 0) return;
    this.os[ch].process(buf, buf, count, this.curve);
    const dc = this.dc[ch];
    for (let i = 0; i < count; i++) buf[i] = dc.next(buf[i]);
  }
}
