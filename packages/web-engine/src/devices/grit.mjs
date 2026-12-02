// The Grit effect: noise that follows the signal, a smear around every partial, then drive, crush
// and compression, in that order.
//
// Every stage is one that already exists elsewhere in the catalog, put in a fixed order behind one
// knob each:
//
//   noise     ADDED noise whose level is an envelope follower's on the input (fast attack, Noise
//             Decay's release), so silence in is silence out. White, pink (Hiss's pinking filter) or
//             dust - sparse clicks whose density and level both follow the envelope - through a
//             band-pass at Noise Tone, normalized so the knob means the same at every tone.
//   smear     the input MULTIPLIED by a random line, Drone's noise band applied to any signal: four
//             points through a Hermite curve, new points arriving at Smear Width Hz, so every partial
//             becomes a band of noise around its own pitch. Left and right have lines of their own.
//   tilt      the noisy signal split at Crossover by a one-pole lowpass and its complement (which sum
//             back to the signal exactly), the two bands pushed apart by Tilt and the pair held at the
//             same power, so the dirt below lands on one band more than the other.
//   drive     Distort's soft curve, 2x oversampled, with Overdrive's kind of makeup: a sine at a
//             track's usual level is put through the curve and what it took is given back.
//   crush     Crush's bit depth and sample-and-hold behind one knob (see GRIT_CRUSH_*), between the
//             curve and its makeup, so the drive is what pushes the signal up into the steps.
//   compress  the Compressor's detector and gain computer behind one knob (see GRIT_COMP_*).
//
// The dry signal goes through an oversampler of its own with nothing in the middle, so it carries
// the same delay as the driven one and Mix crossfades two aligned signals rather than combing.
//
// Translated line for line into native/devices/own/grit.cc.

import { defineDevice } from '../descriptor.mjs';
import { at, dbToGain, isMoving } from '../dsp/control.mjs';
import { BIQUAD_TYPES, Biquad } from '../dsp/biquad.mjs';
import { DcBlocker, OnePole } from '../dsp/filters.mjs';
import { HissPink, PINK_RMS } from '../dsp/hiss.mjs';
import { Oversampler } from '../dsp/oversample.mjs';
import { Prng } from '../dsp/prng.mjs';
import { SHAPER_INDEX, autoGainFor, shape } from '../dsp/shapers.mjs';
import { Detector, dbOf, gainComputer } from './compressor.mjs';

export const GRIT_NOISE_TYPES = Object.freeze(['white', 'pink', 'dust']);
export const GRIT_CRUSH_MODES = Object.freeze(['bits', 'rate', 'both']);

/** The noise's level against the follower at Noise 1: its RMS is half the envelope's. */
const GRIT_NOISE_GAIN = 0.5;
/** The follower's attack, in milliseconds. Its release is Noise Decay. */
const GRIT_FOLLOW_ATTACK_MS = 1;
/** The band-pass on the noise: about two octaves wide. */
const GRIT_NOISE_Q = 0.7;
/** Pink noise of unit RMS through that band-pass comes out at about 0.415 wherever it sits. */
const GRIT_PINK_GAIN = 2.4 / PINK_RMS;
/** How many clicks a second dust makes with the follower at full scale. */
const GRIT_DUST_HZ = 1000;
/** Smear at one: the band is this much of the signal (Drone's Noise at one). */
const GRIT_SMEAR_GAIN = 1.5;
/** Tilt at either end: each band this many decibels from the other's side of level. */
const GRIT_TILT_DB = 12;
/** Crush at one: two bits, and a hold at 1 kHz. At zero nothing is crushed. */
const GRIT_CRUSH_BITS_TOP = 16;
const GRIT_CRUSH_BITS_BOTTOM = 2;
const GRIT_CRUSH_RATE_TOP = 24000;
const GRIT_CRUSH_RATE_BOTTOM = 1000;
/** How far the hold rate wobbles, as Crush's Jitter. */
const GRIT_CRUSH_JITTER = 0.3;
/** Compress at one: a threshold of -30 dB at 8:1. At zero, 0 dB at 1:1, which is off. */
const GRIT_COMP_THRESHOLD_DB = -30;
const GRIT_COMP_RATIO = 8;
const GRIT_COMP_KNEE_DB = 6;
// Nearly instant: with the makeup up, a slower attack let every hit through at the full makeup
// first, 6 dB over full scale at the top of the knob.
const GRIT_COMP_ATTACK_MS = 0.1;
const GRIT_COMP_RELEASE_MS = 150;
/** The level the makeup gives back the reduction at: a peak of -12 dBFS comes out where it went in. */
const GRIT_COMP_REFERENCE_DB = -12;
/** The output coupling, in Hz: the compressor's gain moving within a cycle makes DC. */
const GRIT_DC_HZ = 8;
/** The random streams: noise, pink, the smear's line and the hold's jitter, one each a channel. */
const GRIT_SEED = 0x67726974;

const GRIT_BANDPASS = BIQUAD_TYPES.indexOf('bandpass');
const GRIT_SOFT = SHAPER_INDEX.soft;

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const GRIT_PRESETS = Object.freeze({
  tape: { noise: 0.15, noisetype: 1, noisedecay: 0.4, noisetone: 2000, smear: 0.15, smearwidth: 6, drive: 9, compress: 0.4, tilt: -0.2 },
  dusty: { noise: 0.6, noisetype: 2, noisedecay: 0.8, noisetone: 4000, drive: 4, crush: 0.25, crushmode: 0 },
  cloud: { noise: 0.7, noisetype: 1, noisedecay: 1.5, noisetone: 1200, smear: 0.4, smearwidth: 300, drive: 3, compress: 0 },
  radio: { noise: 0.3, noisetone: 2500, drive: 15, crush: 0.4, crushmode: 1, compress: 0.6, tilt: 0.6, crossover: 1200 },
  grind: { noise: 0.2, noisetype: 2, drive: 24, crush: 0.2, crushmode: 0, compress: 0.7, tilt: -0.5, crossover: 300 },
  broken: { noise: 0.4, smear: 0.5, smearwidth: 800, drive: 18, crush: 0.7, crushmode: 2, compress: 0.5 },
});

export const GRIT = defineDevice({
  id: 'Grit',
  kind: 'fx',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-grit',
  description: 'Dirt for any signal: noise that follows it and a smear around every partial, then drive, crush and compression, in that order.',
  channels: { in: 2, out: 2 },
  params: [
    { id: 'noise', name: 'Noise', min: 0, max: 1, default: 0.3, group: 'Noise',
      description: 'Noise added to the signal, as loud as the signal is. Silence stays silent.' },
    { id: 'noisetype', name: 'Noise type', default: 0, options: [...GRIT_NOISE_TYPES], rate: 'k', group: 'Noise',
      description: 'White, pink, or dust: sparse clicks, denser as the signal gets louder.' },
    { id: 'noisedecay', name: 'Noise decay', min: 0.005, max: 2, default: 0.15, unit: 's', curve: 'pow', curveExp: 3, group: 'Noise',
      description: 'How long the noise hangs on after the signal falls. Short, it is only on the attacks; long, it is a cloud after the sound.' },
    { id: 'noisetone', name: 'Noise tone', min: 100, max: 12000, default: 3000, unit: 'Hz', curve: 'exp', group: 'Noise',
      description: 'The center of a band-pass on the noise.' },
    { id: 'smear', name: 'Smear', min: 0, max: 1, default: 0, group: 'Smear',
      description: 'Every partial of the signal spread into a band of noise around its own pitch.' },
    { id: 'smearwidth', name: 'Smear width', min: 3, max: 3000, default: 200, unit: 'Hz', curve: 'exp', group: 'Smear',
      description: 'How wide each band is. Narrow, the signal flutters; wide, it is air at the signal\'s pitch.' },
    { id: 'drive', name: 'Drive', min: 0, max: 36, default: 6, unit: 'dB', curve: 'pow', curveExp: 2, group: 'Dirt',
      description: 'Soft saturation, oversampled, with the level brought back to where it went in.' },
    { id: 'crush', name: 'Crush', min: 0, max: 1, default: 0, group: 'Dirt',
      description: 'Bit depth and sample rate thrown away: sixteen bits down to two, a hold at 24 kHz down to 1 kHz. At zero, off.' },
    { id: 'crushmode', name: 'Crush mode', default: 2, options: [...GRIT_CRUSH_MODES], rate: 'k', group: 'Dirt',
      description: 'What Crush reduces: the bit depth, the sample rate with a little jitter, or both.' },
    { id: 'compress', name: 'Compress', min: 0, max: 1, default: 0.3, group: 'Dirt',
      description: 'A lower threshold and a higher ratio together, down to -30 dB at 8:1, with the level made back up. At zero, off.' },
    { id: 'tilt', name: 'Tilt', min: -1, max: 1, default: 0, group: 'Tilt',
      description: 'Which band is pushed harder into the dirt: up for the high band, down for the low. At zero, both the same.' },
    { id: 'crossover', name: 'Crossover', min: 80, max: 4000, default: 650, unit: 'Hz', curve: 'exp', group: 'Tilt',
      description: 'Where the two bands meet.' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 1, group: 'Out' },
    { id: 'output', name: 'Output', min: -24, max: 24, default: 0, unit: 'dB', group: 'Out' },
  ],
  presets: GRIT_PRESETS,
});

/** Four-point Hermite between b and c, at `t` in 0..1 (Drone's). */
function gritHermite(a, b, c, d, t) {
  const c1 = 0.5 * (c - a);
  const c2 = a - 2.5 * b + 2 * c - 0.5 * d;
  const c3 = 0.5 * (d - a) + 1.5 * (b - c);
  return ((c3 * t + c2) * t + c1) * t + b;
}

/** The smear's random line: four points through a Hermite curve, a new point every 1/step samples. */
class GritLine {
  constructor(seed) {
    this.prng = new Prng(seed);
    this.points = new Float64Array(4);
    this.reset();
  }

  reset() {
    this.prng.reset();
    this.at = 0;
    for (let q = 0; q < 4; q++) this.points[q] = this.prng.bipolar();
  }

  next(step) {
    const pts = this.points;
    let t = this.at + step;
    while (t >= 1) {
      t -= 1;
      pts[0] = pts[1]; pts[1] = pts[2]; pts[2] = pts[3];
      pts[3] = this.prng.bipolar();
    }
    this.at = t;
    return gritHermite(pts[0], pts[1], pts[2], pts[3], t);
  }
}

/** One channel: its follower, noise, smear, band split, oversamplers, hold and coupling. */
class GritChannel {
  constructor(sampleRate, ch) {
    this.follower = new Detector(sampleRate);
    this.noise = new Prng((GRIT_SEED + ch) >>> 0);
    this.pink = new HissPink(((GRIT_SEED ^ 0x70696e6b) + ch) >>> 0);
    this.band = new Biquad();
    this.line = new GritLine(((GRIT_SEED ^ 0x736d6561) + ch) >>> 0);
    this.split = new OnePole(sampleRate);
    this.over = new Oversampler();
    this.dryOver = new Oversampler();
    this.over.setFactor(2);
    this.dryOver.setFactor(2);
    this.jitter = new Prng(((GRIT_SEED ^ 0x686f6c64) + ch) >>> 0);
    this.hold = 0;
    this.phase = 0;
    this.dc = new DcBlocker(sampleRate, GRIT_DC_HZ);
    this.dry = new Float64Array(128);
    this.pre = new Float64Array(128);
    this.wet = new Float64Array(128);
    this.aligned = new Float64Array(128);
  }

  ensure(count) {
    if (this.dry.length >= count) return;
    this.dry = new Float64Array(count);
    this.pre = new Float64Array(count);
    this.wet = new Float64Array(count);
    this.aligned = new Float64Array(count);
  }

  reset() {
    this.follower.reset();
    this.noise.reset();
    this.pink.reset();
    this.band.reset();
    this.line.reset();
    this.split.reset();
    this.over.reset();
    this.dryOver.reset();
    this.jitter.reset();
    this.hold = 0;
    this.phase = 0;
    this.dc.reset();
  }
}

/** The noise's gain for a type and a band-pass center: unit RMS out of the band-pass at the follower's full scale. */
function gritNoiseGain(type, toneHz, sampleRate) {
  if (type === 1) return GRIT_PINK_GAIN;
  const nyquist = sampleRate / 2;
  const width = (Math.PI / 2) * Math.max(1, toneHz) / GRIT_NOISE_Q;
  const white = Math.sqrt(3) * Math.sqrt(nyquist / Math.min(nyquist, width));
  return type === 2 ? white * Math.sqrt(sampleRate / GRIT_DUST_HZ) : white;
}

export class GritProcessor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.channels = [new GritChannel(sampleRate, 0), new GritChannel(sampleRate, 1)];
    this.detector = new Detector(sampleRate);
    this.detector.setTimes(GRIT_COMP_ATTACK_MS, GRIT_COMP_RELEASE_MS);
    this.lastDecay = -1;
    this.lastTone = -1;
    this.lastCrossover = -1;
    this.lastType = -1;
    this.noiseGain = -1;    // where the noise's normalization stands, ramped to where it is going
    this.makeup = -1;       // and the drive's makeup, the same way
    this.lastDrive = -1;
    this.makeupTo = 1;
    this.driveGain = new Float64Array(128);
    this.tiltLow = new Float64Array(128);
    this.tiltHigh = new Float64Array(128);
  }

  reset() {
    for (const c of this.channels) c.reset();
    this.detector.reset();
  }

  process(inputs, outputs, count, params) {
    const sr = this.sampleRate;
    const type = Math.min(2, Math.max(0, Math.round(at(params.noisetype, 0))));
    const crushMode = Math.min(2, Math.max(0, Math.round(at(params.crushmode, 0))));
    const decay = at(params.noisedecay, 0);
    if (decay !== this.lastDecay) {
      for (const c of this.channels) c.follower.setTimes(GRIT_FOLLOW_ATTACK_MS, decay * 1000);
      this.lastDecay = decay;
    }
    const toneHz = at(params.noisetone, 0);
    if (toneHz !== this.lastTone) {
      for (const c of this.channels) c.band.glideTo(GRIT_BANDPASS, toneHz, 0, GRIT_NOISE_Q, sr, count);
      this.lastTone = toneHz;
    }
    const crossover = at(params.crossover, 0);
    if (crossover !== this.lastCrossover) {
      for (const c of this.channels) c.split.glideTo(crossover, count);
      this.lastCrossover = crossover;
    }
    // A change of type is a different noise, so its gain is set outright; a change of tone is
    // ramped across the block along with the band-pass's glide.
    const noiseTo = gritNoiseGain(type, toneHz, sr);
    if (this.noiseGain < 0 || type !== this.lastType) this.noiseGain = noiseTo;
    this.lastType = type;
    const noiseFrom = this.noiseGain;
    const noiseStep = (noiseTo - noiseFrom) / Math.max(1, count);

    // The drive and the tilt in linear gains, once a block when still and once a sample when moving.
    if (this.driveGain.length < count) {
      this.driveGain = new Float64Array(count);
      this.tiltLow = new Float64Array(count);
      this.tiltHigh = new Float64Array(count);
    }
    const driveGain = this.driveGain;
    const tiltLow = this.tiltLow;
    const tiltHigh = this.tiltHigh;
    const driveMoving = isMoving(params.drive);
    const tiltMoving = isMoving(params.tilt);
    let lastTilt = 0;
    let low = 1;
    let high = 1;
    for (let i = 0; i < count; i++) {
      driveGain[i] = driveMoving || i === 0 ? dbToGain(at(params.drive, i)) : driveGain[0];
      const t = tiltMoving || i === 0 ? at(params.tilt, i) : lastTilt;
      if (i === 0 || t !== lastTilt) {
        const tilt = Math.min(1, Math.max(-1, t));
        const up = dbToGain(GRIT_TILT_DB * tilt);
        const down = 1 / up;
        const norm = 1 / Math.sqrt((up * up + down * down) / 2);
        high = up * norm;
        low = down * norm;
        lastTilt = t;
      }
      tiltLow[i] = low;
      tiltHigh[i] = high;
    }
    // The makeup is measured where the drive ends the block and reached along a ramp.
    const driveEnd = driveGain[count - 1];
    if (driveEnd !== this.lastDrive) {
      this.makeupTo = autoGainFor(GRIT_SOFT, driveEnd, 0, 0.5);
      this.lastDrive = driveEnd;
    }
    const makeupTo = this.makeupTo;
    if (this.makeup < 0) this.makeup = makeupTo;
    const makeupFrom = this.makeup;
    const makeupStep = (makeupTo - makeupFrom) / Math.max(1, count);
    const curve = (v, i) => shape(v, GRIT_SOFT, driveGain[i], 0, 0.5);
    const identity = (v) => v;

    for (let ch = 0; ch < 2; ch++) {
      const c = this.channels[ch];
      const input = inputs[Math.min(ch, inputs.length - 1)];
      c.ensure(count);
      for (let i = 0; i < count; i++) {
        const x = input ? input[i] : 0;
        c.dry[i] = x;
        // The smear: the signal times its random line, added to it.
        const step = Math.min(1, Math.max(0, at(params.smearwidth, i)) / sr);
        const line = c.line.next(step);
        const smear = Math.min(1, Math.max(0, at(params.smear, i)));
        let y = x + smear * GRIT_SMEAR_GAIN * (x * line);
        // The noise, as loud as the follower says.
        const env = c.follower.next(Math.abs(x));
        let source;
        if (type === 2) {
          const density = GRIT_DUST_HZ * Math.min(1, env) / sr;
          source = c.noise.next() < density ? c.noise.bipolar() : 0;
        } else if (type === 1) {
          source = c.pink.next();
        } else {
          source = c.noise.bipolar();
        }
        const noise = c.band.next(source) * (noiseFrom + noiseStep * i);
        const amount = Math.min(1, Math.max(0, at(params.noise, i)));
        y += amount * GRIT_NOISE_GAIN * env * noise;
        // The tilt: a band and its complement, one pushed and the other eased.
        const lo = c.split.next(y);
        c.pre[i] = lo * tiltLow[i] + (y - lo) * tiltHigh[i];
      }
      c.over.process(c.pre, c.wet, count, curve);
      c.dryOver.process(c.dry, c.aligned, count, identity);

      // The crush: Crush's hold and rounding, both or either, on the curve's output before the
      // makeup - the drive is what pushes the signal up into the steps, where after the makeup a
      // hard-driven signal sat under the first of them and two bits rounded it all to silence.
      const useRate = crushMode !== 0;
      const useBits = crushMode !== 1;
      for (let i = 0; i < count; i++) {
        const makeup = makeupFrom + makeupStep * i;
        const amount = Math.min(1, Math.max(0, at(params.crush, i)));
        if (!(amount > 0)) { c.wet[i] *= makeup; continue; }
        const v = c.wet[i];
        let take = true;
        if (useRate) {
          const target = GRIT_CRUSH_RATE_TOP * Math.pow(GRIT_CRUSH_RATE_BOTTOM / GRIT_CRUSH_RATE_TOP, amount);
          if (target < sr) {
            c.phase += (target * (1 - GRIT_CRUSH_JITTER * 0.5 * c.jitter.next())) / sr;
            take = c.phase >= 1;
            if (take) c.phase -= Math.floor(c.phase);
          }
        }
        if (take) {
          if (useBits) {
            const bits = GRIT_CRUSH_BITS_TOP - (GRIT_CRUSH_BITS_TOP - GRIT_CRUSH_BITS_BOTTOM) * amount;
            const levels = Math.pow(2, bits - 1);
            const clamped = v < -1 ? -1 : v > 1 ? 1 : v;
            c.hold = Math.round(clamped * levels) / levels;
          } else {
            c.hold = v;
          }
        }
        c.wet[i] = c.hold * makeup;
      }
    }

    // The compression, on both channels at once from the louder of the two.
    const [left, right] = this.channels;
    let lastAmount = -1;
    let threshold = 0;
    let ratio = 1;
    let makeupDb = 0;
    for (let i = 0; i < count; i++) {
      const l = left.wet[i];
      const r = right.wet[i];
      const env = this.detector.next(Math.max(Math.abs(l), Math.abs(r)));
      const amount = Math.min(1, Math.max(0, at(params.compress, i)));
      let g = 1;
      if (amount > 0) {
        if (amount !== lastAmount) {
          threshold = GRIT_COMP_THRESHOLD_DB * amount;
          ratio = 1 + (GRIT_COMP_RATIO - 1) * amount;
          makeupDb = -gainComputer(GRIT_COMP_REFERENCE_DB, threshold, ratio, GRIT_COMP_KNEE_DB);
          lastAmount = amount;
        }
        g = dbToGain(gainComputer(dbOf(env), threshold, ratio, GRIT_COMP_KNEE_DB) + makeupDb);
      }
      const mix = Math.min(1, Math.max(0, at(params.mix, i)));
      const gain = dbToGain(at(params.output, i));
      const wetL = left.dc.next(l * g);
      const wetR = right.dc.next(r * g);
      outputs[0][i] = (left.aligned[i] * (1 - mix) + wetL * mix) * gain;
      if (outputs[1]) outputs[1][i] = (right.aligned[i] * (1 - mix) + wetR * mix) * gain;
    }
    this.noiseGain = noiseTo;
    this.makeup = makeupTo;
    // A NaN in a filter, a follower or the detector would stay there: start again from silence.
    if (!Number.isFinite(this.detector.env)) this.detector.reset();
    for (let ch = 0; ch < 2; ch++) {
      const out = outputs[Math.min(ch, outputs.length - 1)];
      if (!Number.isFinite(out[count - 1]) || !Number.isFinite(this.channels[ch].follower.env)) this.channels[ch].reset();
    }
  }
}
