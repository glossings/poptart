// The Filter effect: the state-variable filters and the circuit models, on the chain.
//
// One filter for every instrument rather than one inside each: a synth's own filter is a
// worse copy of this, and an `env()` on this cutoff is the filter envelope any of them wants.
// The cutoff and resonance are read PER SAMPLE when a signal moves them, which is what makes an
// envelope on the cutoff a sweep rather than a staircase - the one thing a stock biquad node
// cannot do, since it retunes at the block rate and was the reason to write this.
//
// Below zero the resonance is anti-resonance: the response at the cutoff dips into a notch,
// deeper toward -1 (dsp/filters.mjs's DIP_RESONANCE says how each mode does it).
//
// The formant mode is a vowel: five peaks at a voice's resonances, placed on the vowel chart by
// two controls - Morph from back to front, Open from closed to open - with Cutoff the size of
// the mouth and Drive the level into peaks that saturate (dsp/filters.mjs's VOWEL_GRID).
//
// The notches mode is six notches in series: Cutoff the lowest, Morph the ratio between them,
// Resonance their width and depth, Drive the level into them and how hard a loud one tightens
// (dsp/filters.mjs's NOTCH_COUNT).

import { defineDevice } from '../descriptor.mjs';
import { at, dbToGain, isMoving } from '../dsp/control.mjs';
import { DRIVEN_MODES, FILTER_MODES, MORPHING_MODES, MultiFilter, OPENING_MODES } from '../dsp/filters.mjs';

const NOTCHES = FILTER_MODES.indexOf('notches');

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const FILTER_PRESETS = Object.freeze({
  acidsquelch: { mode: 10, cutoff: 500, resonance: 0.85, drive: 3 },
  warmladder: { mode: 10, cutoff: 1500, resonance: 0.25, drive: 2 },
  sweep: { cutoff: 400, resonance: 0.7 },
  mellow: { mode: 2, cutoff: 600, resonance: 0.1 },
  telephone: { mode: 7, cutoff: 1200, resonance: 0.4, output: 9 },
  thinhigh: { mode: 5, cutoff: 500, resonance: 0.15, output: 8 },
  combring: { mode: 11, cutoff: 220, resonance: 0.85, mix: 0.6 },
  vowel: { mode: 13, cutoff: 2000, resonance: 0.4, morph: 0, open: 1 },
  talk: { mode: 13, cutoff: 2000, resonance: 0.6, morph: 0.5, open: 0.5 },
  growl: { mode: 13, cutoff: 1400, resonance: 0.7, drive: 6, morph: 0, open: 0.6 },
  whistle: { mode: 13, cutoff: 2600, resonance: 0.97, morph: 1, open: 0 },
  giant: { mode: 13, cutoff: 250, resonance: 0.55, drive: 2, morph: 0.2, open: 0.8 },
  phasey: { mode: 12, cutoff: 800, resonance: 0.6, mix: 0.5 },
  hollow: { cutoff: 1200, resonance: -0.85 },
  // The notch bank: octaves from the bottom of a bass up, the 1.61 spacing that takes a harmonic at
  // a time, a close cluster for fast motion, and a driven one that grabs.
  octaves: { mode: NOTCHES, cutoff: 56, resonance: 0.35, morph: 1 },
  staggered: { mode: NOTCHES, cutoff: 110, resonance: 0.5, morph: 0.5 },
  rip: { mode: NOTCHES, cutoff: 300, resonance: 0.7, morph: 0.2 },
  snarl: { mode: NOTCHES, cutoff: 90, resonance: 0.5, morph: 0.5, drive: 6 },
});

export const FILTER = defineDevice({
  id: 'Filter',
  kind: 'fx',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-filter',
  description: 'A resonant filter: the classical shapes at three slopes, a comb, an allpass cascade, a vowel filter, a bank of moving notches, and eight analog circuits modeled with their saturation and their resonance. The cutoff follows a signal at the sample rate, so an envelope on it sweeps.',
  channels: { in: 2, out: 2 },
  params: [
    { id: 'mode', name: 'Mode', default: FILTER_MODES.indexOf('lowpass'), options: [...FILTER_MODES], rate: 'k',
      description: 'The numbered modes are slopes in decibels per octave. Comb tunes an echo to the cutoff, allpass is a fixed phaser, formant is a vowel, moved round the vowel chart with Morph and Open, notches is six notches spaced by Morph that talk as they move. The rest are analog circuits. Ladder: the transistor four-pole, losing bass as the resonance rises and singing at the top. Diode: the diode four-pole of the classic bass line, rubbery, about 18 dB an octave, its peak moving with the resonance. Sallen: a two-pole whose clipped feedback screams. Statevar: a smooth two-pole that never quite sings, morphing through a notch. Cmos: a gritty, lopsided two-pole. Ota: a creamy four-pole that keeps its bass. Polar: a harsh two-pole whose integrators run out of slew. DiodePair: a two-pole of diode pairs with a squelchy peak.' },
    { id: 'cutoff', name: 'Cutoff', min: 20, max: 20000, default: 2000, unit: 'Hz', curve: 'exp' },
    { id: 'resonance', name: 'Resonance', min: 0, max: 1, beyond: { min: -1 }, default: 0.2,
      description: 'How hard the filter rings at the cutoff. Below zero, down to -1, it dips there instead, into a notch at -1; the notch, formant and notches modes go no lower than zero. On formant the peaks narrow until they whistle. On notches, how wide the notches are: wide at zero, narrow at one, every one of them deep.' },
    { id: 'drive', name: 'Drive', min: 1, max: 8, default: 1, unit: 'x',
      active: { param: 'mode', is: [...DRIVEN_MODES] },
      description: 'Level into the circuit. Higher saturates its stages, and the resonance with them. On formant it saturates the vowel\'s peaks, which growl. On notches a loud notch tightens and saturates, which growls.' },
    { id: 'morph', name: 'Morph', min: 0, max: 1, default: 0,
      active: { param: 'mode', is: [...MORPHING_MODES] },
      description: 'The response of the two-pole circuits: lowpass, bandpass, highpass from left to right. On statevar the middle is a notch. On formant, the vowel from back (oo, oh) to front (ee, eh). On notches, the ratio between neighboring notches: 1.2 at zero, 1.61 in the middle, an octave at one.' },
    { id: 'open', name: 'Open', min: 0, max: 1, default: 0.5,
      active: { param: 'mode', is: [...OPENING_MODES] },
      description: 'The vowel from closed (oo, ee) to open (ah, ae).' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 1 },
    { id: 'output', name: 'Output', min: -24, max: 24, default: 0, unit: 'dB' },
  ],
  figures: [
    {
      id: 'response',
      kind: 'response',
      title: 'response',
      description: 'The filter\'s magnitude response at the cutoff and resonance it is set to. Drag across for the cutoff, up for the resonance.',
      params: { mode: 'mode', cutoff: 'cutoff', resonance: 'resonance', drive: 'drive', morph: 'morph', open: 'open' },
      drag: { x: 'cutoff', y: 'resonance' },
    },
  ],
  // Wide enough for every control in one row, so a mode that shows Drive and Morph does not
  // push Output onto a second one.
  panel: { width: 640 },
  presets: FILTER_PRESETS,
});

export class FilterProcessor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.filters = [new MultiFilter(sampleRate), new MultiFilter(sampleRate)];
    this.lastMode = -1;
    this.lastCutoff = -1;
    this.lastRes = -1;
    this.lastDrive = -1;
    this.lastMorph = -1;
    this.lastOpen = -1;
  }

  reset() {
    for (const f of this.filters) f.reset();
  }

  _tune(mode, hz, q, drive, morph, open) {
    this.filters[0].drive = drive;
    this.filters[0].morph = morph;
    this.filters[0].open = open;
    this.filters[0].setCutoff(hz, q, mode);
    this.filters[1].follow(this.filters[0]);
  }

  process(inputs, outputs, count, params) {
    const mode = Math.round(at(params.mode, 0)) | 0;
    // A mode change is a different filter, so its state goes with it: carrying the old one's
    // integrators into a new shape is a click at best and a blow-up at worst. The tuning goes
    // with it too - each mode reads the cutoff into a structure of its own, so a mode picked
    // while the cutoff sits still would otherwise run at whatever its constructor left there
    // (a comb at its default length, a formant bank at 1 kHz) until the cutoff next moved.
    // Invalidating the cutoff rather than tuning here is what the moving branch already does.
    if (mode !== this.lastMode) { this.reset(); this.lastMode = mode; this.lastCutoff = -1; }
    const moving = isMoving(params.cutoff) || isMoving(params.resonance) || isMoving(params.drive) || isMoving(params.morph) || isMoving(params.open);
    if (!moving) {
      const hz = at(params.cutoff, 0);
      const q = at(params.resonance, 0);
      const drive = at(params.drive, 0);
      const morph = at(params.morph, 0);
      const open = at(params.open, 0);
      // Drive, morph and open are in the comparison because the circuit models and the vowel read
      // them at tuning time: a stepped change of any over a still cutoff has to be heard.
      if (hz !== this.lastCutoff || q !== this.lastRes || drive !== this.lastDrive || morph !== this.lastMorph || open !== this.lastOpen) this._tune(mode, hz, q, drive, morph, open);
      this.lastCutoff = hz;
      this.lastRes = q;
      this.lastDrive = drive;
      this.lastMorph = morph;
      this.lastOpen = open;
    } else {
      this.lastCutoff = -1;
    }
    // BOTH CHANNELS IN ONE LOOP, which is not a tidiness choice.
    //
    // A channel at a time meant the tuning was recomputed while the left channel ran and the
    // right one then used whatever the last sample of that loop had left behind - one tuning
    // for its entire block. So a swept cutoff was smooth on the left and a staircase on the
    // right, which is the zipper you hear on a stereo track and not on a mono one. Tuned once
    // per SAMPLE here, with both channels reading the same tuning, which is also the cheaper
    // of the two: one tangent a sample rather than one per channel.
    const outL = outputs[0];
    const outR = outputs[1] ?? null;
    const inL = inputs[0] ?? null;
    const inR = inputs[Math.min(1, inputs.length - 1)] ?? inL;
    if (!inL) {
      for (const out of outputs) out.fill(0, 0, count);
      return;
    }
    for (let i = 0; i < count; i++) {
      if (moving) this._tune(mode, at(params.cutoff, i), at(params.resonance, i), at(params.drive, i), at(params.morph, i), at(params.open, i));
      const mix = at(params.mix, i);
      const gain = dbToGain(at(params.output, i));
      const l = inL[i];
      const wetL = this.filters[0].next(l, mode);
      outL[i] = (l + (wetL - l) * mix) * gain;
      if (outR) {
        const r = inR ? inR[i] : 0;
        const wetR = this.filters[1].next(r, mode);
        outR[i] = (r + (wetR - r) * mix) * gain;
      }
    }
    if (!Number.isFinite(outL[count - 1]) || (outR && !Number.isFinite(outR[count - 1]))) this.reset();
  }
}
