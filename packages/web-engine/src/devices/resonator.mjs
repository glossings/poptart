// The Resonator effect: narrow, ringing band-passes tuned to notes, their levels moved by the
// filter bank's picture (dsp/filterbank.mjs) - Shape scrolled across the notes, rippling, or on
// random lines of each band's own.
//
// WHAT IT IS TUNED TO. By default, the track's scale - `.scale()` on the pattern, or the buffer's
// `setscale()`, the key `chord()` reads - with a band on every note of it across the audible
// range. The scheduler hands the scale over as a list on the Scale control ([root, period,
// interval...], the root a MIDI note and the rest semitones, so a tuning off the
// 12-tone grid - 31 steps to the octave, ratios, a .scl file - is tuned exactly), into an option
// slot the way a list of levels goes in. With no scale anywhere, it is tuned to every semitone.
//
// `.fx("Resonator").midi("keys")` tunes it to notes instead: while a track's notes are routed in,
// there is a band on each note that track is holding. A released note's band stops being fed and
// rings out over Decay; its place is taken by the next new note. The scale still lays out the
// picture Shape and Levels are read from - a held note reads it at its own pitch.
//
// Shift transposes every band; Tilt slopes the levels from the lowest band to the highest; Spread
// pans the bands apart (each its own way, the same way every time) and detunes them, up to half
// the way to the next note of the scale (half a semitone for a held note); Decay is how long a
// band rings, which sets how narrow it is, and Ring tilt slopes it across the audible range: at
// 1 the top rings four times as long as the middle and the bottom a quarter as long, at -1 the
// other way round.
//
// DRIFT. Each band's pitch wanders around its note on two slow random lines of its own, one for
// each side, so the sides part as they wander. A line takes a new point every two seconds
// (DRIFT_RATE) and is drawn through them the way the bank's random mode draws its lines (a
// four-point Hermite, dsp/filterbank.mjs); its points are a hash of the band's note and the
// point's number, so the same note wanders the same way every time and on both engines. At 1 a
// band reaches as far as Spread's furthest detune: half the way to the next note of the scale
// (half a semitone for a held note). The tuning is worked out once a block, from where the lines
// are at the sample the block (or a note landing in it) starts on.
//
// THE FILTER. Cutoff, Resonance and Slope weigh each band by a filter's response at its own
// frequency (dsp/filterbank.mjs), worked out with the tuning: once a block, and again when a note
// lands. Filter mode is where the weight goes: sustain on what feeds a band, so a cutoff closing
// stops striking the bands it closes on and what they hold rings out over Decay; choke on what a
// band puts out, so they fall silent at once, tails and all.
//
// Translated line for line into native/devices/own/resonator.cc for the desktop, and held to it
// by native-device-parity.test.mjs.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';
import { AUDIBLE_HIGH, AUDIBLE_LOW, BandBank, ShapeField, bankHermite, linePoint, listLevel, pitchHz } from '../dsp/filterbank.mjs';
import { hash32 } from '../dsp/prng.mjs';
import { syncedHz } from '../dsp/sync.mjs';
import { fieldSettings, shapeParams } from './filterbank.mjs';

const LN1000 = Math.log(1000);
const PHI = (1 + Math.sqrt(5)) / 2;
/** How many new points a second a band's drift line takes. */
const DRIFT_RATE = 0.5;

/** Where a band sits across the audible range, 0..1 on a log scale - what Tilt slopes along. */
const audiblePos = (freq) => Math.log2(freq / AUDIBLE_LOW) / Math.log2(AUDIBLE_HIGH / AUDIBLE_LOW);

/** Each band's own direction for Spread, -1..1: the same for the same note every time. */
const spreadSign = (x) => {
  const v = x * PHI;
  return 2 * (v - Math.floor(v)) - 1;
};

/**
 * Where band `x`'s drift line on `side` (0 left, 1 right) is at `pos` points along, -1..1. `x` is
 * what Spread reads the band by: its step of the scale, or its note.
 */
const driftLine = (x, side, pos) => {
  const v = x * PHI;
  const u = v - Math.floor(v);
  const seed = hash32((((u * 4294967296) >>> 0) ^ (side === 0 ? 0 : 0x5851f42d)) >>> 0);
  const off = side === 0 ? u : u + 0.5 - Math.floor(u + 0.5);
  const at = pos + off;
  const j = Math.floor(at);
  const y = 2 * bankHermite(linePoint(seed, j - 1), linePoint(seed, j), linePoint(seed, j + 1), linePoint(seed, j + 2), at - j) - 1;
  return y < -1 ? -1 : (y > 1 ? 1 : y);
};

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const RESONATOR_PRESETS = Object.freeze({
  bell: { decay: 3, tilt: 6, mix: 0.4 },
  body: { decay: 0.15, mix: 0.6 },
  drone: { decay: 6, tilt: -6, mix: 0.6 },
  shimmer: { decay: 2, shift: 12, tilt: 12, spread: 0.5, mix: 0.4 },
  wide: { decay: 1.5, spread: 1 },
  subtle: { decay: 0.5, mix: 0.25 },
  dark: { decay: 2, tilt: -18 },
  glimmer: { mode: 2, rate: 3, depth: 0.9, stereo: 1, decay: 2.5, drift: 0.6, ringtilt: 0.5, mix: 0.5 },
  murmur: { mode: 2, sync: 10, depth: 0.7, stereo: 0.5, decay: 4, drift: 1, ringtilt: -0.6, tilt: -6, mix: 0.5 },
  sweep: { cutoff: 800, resonance: 0.6, decay: 3, mix: 0.6 },
});

/** Where the filter's weight goes, as Filter mode names it. */
export const RESONATOR_FILTER_MODES = Object.freeze(['sustain', 'choke']);

export const RESONATOR = defineDevice({
  id: 'Resonator',
  kind: 'fx',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-resonator',
  description: 'Narrow, ringing band-passes on every note of the track\'s scale - or on the notes another track is holding, with .midi() - their levels moved every sample by Shape and by a pattern of levels, their pitches wandering with Drift.',
  channels: { in: 2, out: 2 },
  notes: true,
  params: [
    ...shapeParams(),
    { id: 'scale', name: 'Scale', default: 0, options: ['chromatic'], takes: 'scale', saved: false, rate: 'k', group: 'Tuning',
      description: 'The scale the bands are on: the track\'s own (.scale(), or setscale() in the buffer) unless a scale name is given here. Chromatic with no scale anywhere.' },
    { id: 'shift', name: 'Shift', min: -24, max: 24, default: 0, unit: 'st', rate: 'k', group: 'Tuning',
      description: 'Transposes every band.' },
    { id: 'tilt', name: 'Tilt', min: -24, max: 24, default: 0, unit: 'dB', rate: 'k', group: 'Tuning',
      description: 'How much louder the top of the audible range is than the bottom, sloping between.' },
    { id: 'spread', name: 'Spread', min: 0, max: 1, default: 0, rate: 'k', group: 'Tuning',
      description: 'Pans the bands apart and detunes them, up to half the way to the next note.' },
    { id: 'drift', name: 'Drift', min: 0, max: 1, default: 0, rate: 'k', group: 'Tuning',
      description: 'How far each band\'s pitch wanders around its note, slowly and its own way on each side. At 1, as far as Spread detunes: half the way to the next note.' },
    { id: 'decay', name: 'Decay', min: 0.05, max: 10, default: 1, unit: 's', curve: 'pow', curveExp: 2, rate: 'k', group: 'Tuning',
      description: 'How long a band rings. Longer is narrower.' },
    { id: 'ringtilt', name: 'Ring tilt', min: -1, max: 1, default: 0, rate: 'k', group: 'Tuning',
      description: 'Slopes Decay across the audible range. At 1 the top rings four times as long as the middle and the bottom a quarter as long; at -1 the other way round.' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 0.5, group: 'Tuning' },
    { id: 'cutoff', name: 'Cutoff', min: 20, max: 20000, default: 20000, unit: 'Hz', curve: 'exp', rate: 'k', group: 'Filter',
      description: 'Where the filter over the bands turns. At 20000 a low-pass lets every band through.' },
    { id: 'resonance', name: 'Resonance', min: 0, max: 1, default: 0, rate: 'k', group: 'Filter',
      description: 'Weights up the bands around the cutoff, as a resonant filter peaks there.' },
    { id: 'slope', name: 'Slope', min: 0, max: 1, default: 0, rate: 'k', group: 'Filter',
      description: 'The filter\'s shape: low-pass, band-pass, high-pass from left to right.' },
    { id: 'filtermode', name: 'Filter mode', default: 0, options: [...RESONATOR_FILTER_MODES], rate: 'k', group: 'Filter',
      description: 'Sustain filters what feeds the bands, so what they hold rings out. Choke filters what they put out, tails and all.' },
  ],
  panel: { rows: [['Shape', 'Tuning'], ['Filter']] },
  figures: [
    {
      id: 'bands',
      kind: 'bands',
      group: 'Shape',
      description: 'Every band at its frequency, as loud as it is being fed right now: Shape as the mode moves it, times Levels, Tilt, the filter and each held note\'s velocity.',
      params: { levels: 'levels', shape: 'shape', scale: 'scale' },
      subsumes: ['levels', 'scale'],
    },
  ],
  presets: RESONATOR_PRESETS,
});

export class ResonatorProcessor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.field = new ShapeField();
    this.bank = new BandBank();
    this.tables = { levels: [], scale: [] };
    this.out = [0, 0];
    this.frames = 0;
    this.noteRouted = false;
    this.slots = 0;           // note slots in use, held or ringing out
    this.pending = [];        // [time, note, velocity] not yet reached, oldest first; velocity 0 is an off
    this.pitch = new Float64Array(0);   // the scale's notes this block, lowest first
    this.step = new Float64Array(0);    // and which step of the scale each is
    this.cellCount = 0;
    this.bpm = 120;
  }

  setTempo(bpm) { this.bpm = bpm; }

  loadShape(paramId, index, table) {
    if (paramId === 'levels' || paramId === 'scale') this.tables[paramId][index] = table;
  }

  setNoteRoute(on) {
    this.noteRouted = !!on;
    if (!this.noteRouted) {
      this.pending.length = 0;
      this.slots = 0;
    }
  }

  noteOn(note, velocity, time) {
    this.noteRouted = true;
    this.queue(Number.isFinite(time) ? time : 0, note, velocity > 0 ? velocity : 0);
  }

  noteOff(note, time) {
    this.queue(Number.isFinite(time) ? time : 0, note, 0);
  }

  queue(t, note, velocity) {
    let i = this.pending.length;
    while (i > 0 && this.pending[i - 1][0] > t) i -= 1;
    this.pending.splice(i, 0, [t, note, velocity]);
  }

  /** A note lands: a band on it, or its band let go. */
  play(note, velocity) {
    const b = this.bank.bands;
    if (velocity <= 0) {
      for (let i = 0; i < this.slots; i++) {
        if (b.note[i] === note && b.held[i] !== 0) b.held[i] = 0;
      }
      return;
    }
    let at = -1;
    for (let i = 0; i < this.slots && at < 0; i++) if (b.note[i] === note) at = i;
    for (let i = 0; i < this.slots && at < 0; i++) if (b.held[i] === 0) at = i;
    if (at < 0) {
      this.bank.ensure(this.slots + 1);
      at = this.slots;
      this.slots += 1;
    }
    const s = this.bank.bands;
    s.note[at] = note;
    s.vel[at] = velocity;
    s.held[at] = 1;
  }

  reset() {
    this.field.reset();
    this.bank.reset();
  }

  /** For the device window: every sounding band's frequency and level (see BandBank#report). */
  report() {
    return { bands: this.bank.report(this.field) };
  }

  /** The scale's notes across the audible range, shifted: the cells, lowest first. */
  layScale(table, shift) {
    let root = 0;
    let period = 12;
    let count = 12;
    if (table && table.length >= 3) {
      root = table[0];
      period = table[1];
      count = table.length - 2;
    }
    const interval = (i) => (table && table.length >= 3 ? table[2 + i] : i);
    const pLo = 69 + 12 * Math.log2(AUDIBLE_LOW / 440);
    const pHi = 69 + 12 * Math.log2(Math.min(AUDIBLE_HIGH, this.sampleRate * 0.5) / 440);
    let n = 0;
    if (period > 0 && count > 0) {
      let lowest = interval(0);
      for (let i = 1; i < count; i++) if (interval(i) < lowest) lowest = interval(i);
      const base = root + shift;
      // Every period of the scale that has a note in range, and each note of it that is.
      for (let o = Math.floor((pLo - base - lowest) / period) - 1; base + o * period + lowest < pHi; o++) {
        for (let i = 0; i < count; i++) {
          const p = base + o * period + interval(i);
          if (!(p >= pLo && p < pHi)) continue;
          if (n >= this.pitch.length) this.growScale(n + 1);
          // In order of pitch, a note sorted in as it comes.
          let j = n;
          while (j > 0 && this.pitch[j - 1] > p) {
            this.pitch[j] = this.pitch[j - 1];
            this.step[j] = this.step[j - 1];
            j -= 1;
          }
          this.pitch[j] = p;
          this.step[j] = o * count + i;
          n += 1;
        }
      }
    }
    this.cellCount = n;
    return { period, count };
  }

  growScale(n) {
    const pitch = new Float64Array(n);
    const step = new Float64Array(n);
    pitch.set(this.pitch);
    step.set(this.step);
    this.pitch = pitch;
    this.step = step;
  }

  /** Where a pitch falls among the cells, as a fractional cell. */
  cellOf(p) {
    const n = this.cellCount;
    if (n <= 1 || p <= this.pitch[0]) return 0;
    if (p >= this.pitch[n - 1]) return n - 1;
    let c = 0;
    while (this.pitch[c + 1] <= p) c += 1;
    return c + (p - this.pitch[c]) / (this.pitch[c + 1] - this.pitch[c]);
  }

  /**
   * The bands and the cells for this block, and again whenever a note lands: `from` is the sample
   * of the block it is worked out on, which is where the drift lines are read.
   */
  configure(params, from) {
    const sr = this.sampleRate;
    const shift = at(params.shift, 0);
    const tilt = at(params.tilt, 0);
    const spread = Math.min(1, Math.max(0, at(params.spread, 0)));
    const decay = at(params.decay, 0);
    const drift = Math.min(1, Math.max(0, at(params.drift, 0)));
    const ringtilt = Math.min(1, Math.max(-1, at(params.ringtilt, 0)));
    const along = ((this.frames + from) / sr) * DRIFT_RATE;
    const levelsSlot = Math.round(at(params.levels, 0));
    const levels = levelsSlot >= 1 ? (this.tables.levels[levelsSlot] ?? null) : null;
    const scaleSlot = Math.round(at(params.scale, 0));
    const scale = scaleSlot >= 1 ? (this.tables.scale[scaleSlot] ?? null) : null;
    const { period, count } = this.layScale(scale, shift);
    const n = this.cellCount;
    const set = fieldSettings(params);
    this.field.ensure(n);
    this.field.setup(n, sr, set.mode, set.scroll, set.where, set.speed, set.damping, set.stereo);
    const bank = this.bank;
    const b = bank.bands;
    if (this.noteRouted) {
      bank.count = this.slots;
      const dln = Math.LN2 / 12;
      for (let i = 0; i < this.slots; i++) {
        const p = b.note[i] + shift;
        const sign = spreadSign(b.note[i]);
        const freq = pitchHz(p + spread * sign * 0.5);
        const ring = decay * Math.pow(4, ringtilt * (2 * audiblePos(freq) - 1));
        let fl = freq;
        let fr = freq;
        if (drift > 0) {
          fl = pitchHz(p + spread * sign * 0.5 + drift * driftLine(b.note[i], 0, along) * 0.5);
          fr = pitchHz(p + spread * sign * 0.5 + drift * driftLine(b.note[i], 1, along) * 0.5);
        }
        bank.tune(i, fl, LN1000 / (Math.PI * fl * ring), dln, spread * sign, sr, fr, LN1000 / (Math.PI * fr * ring));
        b.x[i] = this.cellOf(p);
        const pos = n > 0 ? (b.x[i] + 0.5) / n : 0.5;
        b.amp[i] = b.held[i] !== 0
          ? listLevel(levels, pos) * Math.pow(10, (tilt * (audiblePos(freq) - 0.5)) / 20) * b.vel[i]
          : 0;
      }
      this.weigh(params);
      return;
    }
    bank.ensure(n);
    bank.count = n;
    const dln = ((period / count) * Math.LN2) / 12;
    for (let i = 0; i < n; i++) {
      const sign = spreadSign(this.step[i]);
      const up = i < n - 1 ? this.pitch[i + 1] - this.pitch[i] : (i > 0 ? this.pitch[i] - this.pitch[i - 1] : 0);
      const down = i > 0 ? this.pitch[i] - this.pitch[i - 1] : up;
      const half = (sign > 0 ? up : down) / 2;
      const freq = pitchHz(this.pitch[i] + spread * sign * half);
      const ring = decay * Math.pow(4, ringtilt * (2 * audiblePos(freq) - 1));
      let fl = freq;
      let fr = freq;
      if (drift > 0) {
        const dl = driftLine(this.step[i], 0, along);
        const dr = driftLine(this.step[i], 1, along);
        fl = pitchHz(this.pitch[i] + spread * sign * half + (drift * dl * (dl > 0 ? up : down)) / 2);
        fr = pitchHz(this.pitch[i] + spread * sign * half + (drift * dr * (dr > 0 ? up : down)) / 2);
      }
      bank.tune(i, fl, LN1000 / (Math.PI * fl * ring), dln, spread * sign, sr, fr, LN1000 / (Math.PI * fr * ring));
      b.x[i] = i;
      b.amp[i] = listLevel(levels, (i + 0.5) / n) * Math.pow(10, (tilt * (audiblePos(freq) - 0.5)) / 20);
    }
    this.weigh(params);
  }

  /** The filter's weights for the bands just tuned. */
  weigh(params) {
    const choke = Math.round(at(params.filtermode, 0)) === 1;
    this.bank.filter(at(params.cutoff, 0), at(params.resonance, 0), at(params.slope, 0), choke, this.sampleRate);
  }

  process(inputs, outputs, count, params, _sidechain = null, timeSec = null) {
    const inL = inputs[0];
    const inR = inputs[1] ?? inputs[0];
    const outL = outputs[0];
    const outR = outputs[1] ?? outputs[0];
    const sr = this.sampleRate;
    const start = timeSec ?? this.frames / sr;
    this.configure(params, 0);
    const sync = Math.round(at(params.sync, 0));
    const out = this.out;
    for (let i = 0; i < count; i++) {
      // A note lands on its own sample: the one its time rounds to inside this block.
      if (this.pending.length && Math.round((this.pending[0][0] - start) * sr) <= i) {
        while (this.pending.length && Math.round((this.pending[0][0] - start) * sr) <= i) {
          const [, note, velocity] = this.pending.shift();
          this.play(note, velocity);
        }
        this.configure(params, i);
      }
      this.field.tick(at(params.shape, i), syncedHz(sync, this.bpm, at(params.rate, i)), at(params.depth, i));
      const xl = inL ? inL[i] : 0;
      const xr = inR ? inR[i] : 0;
      this.bank.run(this.field, xl, xr, out);
      const mix = at(params.mix, i);
      outL[i] = xl + (out[0] - xl) * mix;
      if (outR !== outL) outR[i] = xr + (out[1] - xr) * mix;
    }
    this.frames += count;
    if (!this.field.playable() || !this.bank.playable()) this.reset();
  }
}
