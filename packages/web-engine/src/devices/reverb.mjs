// The Reverb device: the descriptor, and the block processor that drives the FDN.
//
// Decay is in SECONDS - an RT60, the time the tail takes to fall by sixty decibels - rather than
// a 0..1 "amount". It is the one control people already have a feel for, it survives the size
// control changing the network's delay lengths underneath it, and it is a physical unit like
// every other time in poptart.
//
// Freeze holds the tail where it is: the network's loop gain goes to one, its damping opens and
// the input stops coming in, so what is ringing rings on unchanged until it is let go, and then
// decays as it would have. Both ways it crosses over in a few tens of milliseconds.

import { defineDevice } from '../descriptor.mjs';
import { at, dbToGain } from '../dsp/control.mjs';
import { OnePole } from '../dsp/filters.mjs';
import { Reverb } from '../dsp/reverb.mjs';

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const REVERB_PRESETS = Object.freeze({
  room: { decay: 0.6, size: 0.3, predelay: 0.005, damping: 8000, mix: 0.25 },
  chamber: { decay: 1.2, size: 0.5, predelay: 0.015, damping: 7000, mix: 0.28 },
  plate: { decay: 1.8, size: 0.45, predelay: 0.02, modulation: 0.4, damping: 12000, lowcut: 200 },
  hall: { decay: 3.5, size: 0.9, predelay: 0.03, damping: 5000 },
  ambience: { decay: 0.9, size: 0.12, predelay: 0, modulation: 0.1, damping: 10000, mix: 0.2 },
  burst: { decay: 0.3, size: 1, predelay: 0, damping: 9000, lowcut: 200, mix: 0.4 },
  cavern: { decay: 9, size: 1, predelay: 0.08, modulation: 0.5, damping: 2500, lowcut: 60, mix: 0.35 },
  endless: { decay: 25, size: 1, predelay: 0.04, modulation: 0.7, damping: 4000, mix: 0.45, output: -5 },
});

export const REVERB = defineDevice({
  id: 'Reverb',
  kind: 'fx',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-reverb',
  description: 'An algorithmic reverb: diffusing allpasses into a damped feedback delay network.',
  channels: { in: 2, out: 2 },
  params: [
    { id: 'decay', name: 'Decay', min: 0.05, max: 30, default: 2, unit: 's', curve: 'exp', group: 'Room',
      description: 'How long the tail takes to fall sixty decibels, below the damping frequency. Above it the tail is shorter.' },
    { id: 'size', name: 'Size', min: 0.05, max: 1, default: 0.7, group: 'Room',
      description: 'Scales the delay network, so a small room and a hall differ in more than their decay time.' },
    { id: 'predelay', name: 'Predelay', min: 0, max: 0.25, default: 0.01, unit: 's', group: 'Room' },
    { id: 'modulation', name: 'Modulation', min: 0, max: 1, default: 0.2, group: 'Room',
      description: 'Moves the delay lengths slowly, which breaks up the ringing a still network develops. Turned up, the tail takes on a slow chorus.' },
    { id: 'freeze', name: 'Freeze', min: 0, max: 1, default: 0, ui: 'toggle', rate: 'k', group: 'Room',
      description: 'Holds the tail as it is, for as long as it is on, and lets nothing new in. Let go, it decays.' },
    { id: 'damping', name: 'Damping', min: 200, max: 20000, default: 6000, unit: 'Hz', curve: 'exp', group: 'Tone',
      description: 'Where the tail starts losing its top as it decays. Lower is a softer room.' },
    { id: 'lowcut', name: 'Low Cut', min: 10, max: 2000, default: 120, unit: 'Hz', curve: 'exp', group: 'Tone' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 0.3, group: 'Tone' },
    { id: 'output', name: 'Output', min: -24, max: 24, default: 0, unit: 'dB', group: 'Tone' },
  ],
  figures: [
    {
      id: 'tail',
      kind: 'tailmap',
      group: 'Room',
      title: 'tail',
      description: 'The tail of one hit, time across and frequency up: nothing for the predelay, the first reflections as lines, then the wash dying away - the top first, as the damping takes it. Drag across for the decay, up for the damping.',
      params: { decay: 'decay', size: 'size', predelay: 'predelay', damping: 'damping', lowcut: 'lowcut' },
      drag: { x: 'decay', y: 'damping' },
    },
  ],
  presets: REVERB_PRESETS,
});

export class ReverbProcessor {
  constructor(sampleRate, maxBlock = 256) {
    this.reverb = new Reverb(sampleRate);
    this.wetL = new Float32Array(maxBlock);
    this.wetR = new Float32Array(maxBlock);
    this.silence = new Float32Array(maxBlock);
    this.toneL = new OnePole(sampleRate);
    this.toneR = new OnePole(sampleRate);
    this.last = {};
  }

  reset() {
    this.reverb.reset();
  }

  ensure(count) {
    if (this.wetL.length < count) {
      this.wetL = new Float32Array(count);
      this.wetR = new Float32Array(count);
      this.silence = new Float32Array(count);
    }
  }

  process(inputs, outputs, count, params) {
    this.ensure(count);
    // The network's geometry is set per block. These are room controls, not modulation targets:
    // moving a delay length per sample is a pitch shift, not a change of room.
    const want = {
      decay: at(params.decay, 0),
      size: at(params.size, 0),
      damping: at(params.damping, 0),
      preDelay: at(params.predelay, 0),
      lowCut: at(params.lowcut, 0),
      modulation: at(params.modulation, 0),
    };
    let changed = false;
    for (const k of Object.keys(want)) if (this.last[k] !== want[k]) { changed = true; break; }
    if (changed) {
      this.reverb.set(want);
      this.last = want;
    }
    this.reverb.setFreeze(at(params.freeze, 0) >= 0.5);

    const inL = inputs[0] ?? this.silence;
    const inR = inputs[1] ?? inL;
    this.reverb.process(inL, inR, this.wetL, this.wetR, count);

    const outL = outputs[0];
    const outR = outputs[1] ?? outputs[0];
    for (let i = 0; i < count; i++) {
      const mix = Math.min(1, Math.max(0, at(params.mix, i)));
      const gain = dbToGain(at(params.output, i));
      const l = (inL[i] * (1 - mix) + this.wetL[i] * mix) * gain;
      const r = (inR[i] * (1 - mix) + this.wetR[i] * mix) * gain;
      outL[i] = l;
      if (outR !== outL) outR[i] = r; else outL[i] = (l + r) * 0.5;
    }
  }
}
