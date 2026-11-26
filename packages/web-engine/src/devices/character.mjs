// The finish: what character() does to poptart's final output. drive, tone, bump, wow, flutter,
// hiss, bits and rate, in that order:
//
//   saturation (2x oversampled, gain-matched at -18 dBFS) -> bump and rolloff -> wow and flutter
//   -> hiss -> sample-rate reduction -> bit depth
//
// - the shape of a tape into an old sampler: what the tape does to the sound, then what sampling
// does to the tape, hiss and all. Each stage is its own module under dsp/ (saturation.mjs,
// toneshape.mjs, wobble.mjs, hiss.mjs, degrade.mjs), and each one at its off value is skipped, so
// a stage nobody turned on costs nothing and touches nothing.
//
// It is the ENGINES' device, as the Crossover is: in no catalog, no chain and no device list. The
// engine puts one on the main output pair while any of its controls is on, and takes it away when
// none is - so a song without character() is not played through it at all. The controls are in
// real units, the same as character()'s knobs (pattern-core's character.mjs), and their ranges
// are those knobs' ranges.
//
// Translated line for line into native/devices/own/character.cc for the desktop, and held to it
// by native-device-parity.test.mjs.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';
import { Saturation } from '../dsp/saturation.mjs';
import { ToneShape } from '../dsp/toneshape.mjs';
import { Wobble } from '../dsp/wobble.mjs';
import { Hiss } from '../dsp/hiss.mjs';
import { Degrade } from '../dsp/degrade.mjs';

export const CHARACTER_DEVICE = defineDevice({
  id: 'Character',
  kind: 'fx',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-character',
  description: 'The output finish character() puts on the main output.',
  channels: { in: 2, out: 2 },
  params: [
    { id: 'drive', name: 'Drive', min: 0, max: 1, default: 0,
      description: 'Gain-matched saturation, mostly odd-order, stronger on louder material.' },
    { id: 'tone', name: 'Tone', min: 1000, max: 20000, default: 20000, unit: 'Hz', curve: 'exp',
      description: 'The corner of the high rolloff. At the top, off.' },
    { id: 'bump', name: 'Bump', min: 0, max: 12, default: 0, unit: 'dB',
      description: 'A lift at 50 Hz with a smaller dip below it.' },
    { id: 'wow', name: 'Wow', min: 0, max: 2, default: 0, unit: '%',
      description: 'Slow random pitch wander, as the RMS deviation.' },
    { id: 'flutter', name: 'Flutter', min: 0, max: 1, default: 0, unit: '%',
      description: 'A 4 Hz pitch wobble, as the RMS deviation.' },
    { id: 'hiss', name: 'Hiss', min: -120, max: -30, default: -120, unit: 'dB',
      description: 'Pinkish noise, as its RMS level. At the bottom, off.' },
    { id: 'bits', name: 'Bits', min: 2, max: 24, default: 24, unit: 'bit',
      description: 'Bit depth. At the top, off.' },
    { id: 'rate', name: 'Rate', min: 2000, max: 48000, default: 48000, unit: 'Hz', curve: 'exp',
      description: 'The rate the signal is held at. At the top, off.' },
  ],
});

export class CharacterProcessor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.saturation = new Saturation(sampleRate);
    this.toneShape = new ToneShape(sampleRate);
    this.wobble = new Wobble(sampleRate);
    this.hiss = new Hiss();
    this.degrade = new Degrade(sampleRate);
    this.left = new Float64Array(128);
    this.right = new Float64Array(128);
  }

  process(inputs, outputs, count, params) {
    // The settings change when a song is evaluated, never within a block: read once a block.
    this.saturation.setDrive(at(params.drive, 0));
    this.toneShape.set(at(params.tone, 0), at(params.bump, 0));
    this.wobble.set(at(params.wow, 0), at(params.flutter, 0));
    this.hiss.set(at(params.hiss, 0));
    this.degrade.set(at(params.bits, 0), at(params.rate, 0));
    if (this.left.length < count) {
      this.left = new Float64Array(count);
      this.right = new Float64Array(count);
    }
    const L = this.left;
    const R = this.right;
    const inL = inputs[0];
    const inR = inputs[1] ?? inputs[0];
    for (let i = 0; i < count; i++) {
      L[i] = inL ? inL[i] : 0;
      R[i] = inR ? inR[i] : 0;
    }
    this.saturation.process(0, L, count);
    this.saturation.process(1, R, count);
    this.toneShape.process(0, L, count);
    this.toneShape.process(1, R, count);
    this.wobble.process(L, R, count);
    this.hiss.process(0, L, count);
    this.hiss.process(1, R, count);
    this.degrade.process(L, R, count);
    const outL = outputs[0];
    const outR = outputs[1];
    for (let i = 0; i < count; i++) {
      if (outL) outL[i] = L[i];
      if (outR) outR[i] = R[i];
    }
  }
}
