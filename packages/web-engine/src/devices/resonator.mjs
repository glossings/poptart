// The Resonator effect: narrow, ringing band-passes tuned to notes, their levels moved by the
// filter bank's picture (dsp/filterbank.mjs) - Shape scrolled across the notes, rippling, or on
// random lines of each band's own.
//
// WHAT IT IS TUNED TO. By default, the track's scale - `.scale()` on the pattern, or the buffer's
// `setscale()`, the key `chord()` reads - with a band on every note of it in a window Octaves
// wide about middle C, by default four, from C2 up to (not including) C6: 48 bands on every
// semitone, 20 on a pentatonic scale, 8 on fifths. Shift moves the whole window, so +24 reaches C4
// to C8, but never past 20 Hz or 20 kHz: a window that would is slid back inside. Octaves runs from
// 1 to 10, and from about 9.97 up the window is the whole audible range, 20 Hz to 20 kHz - about
// 120 bands on every semitone, as the whole bank used to be. The scheduler hands the scale
// over as a list on the Scale control ([root, period, interval...], the root a MIDI note and the
// rest semitones, so a tuning off the 12-tone grid - 31 steps to the octave, ratios, a .scl file -
// is tuned exactly), into an option slot the way a list of levels goes in. With no scale anywhere,
// it is tuned to every semitone.
//
// `.fx("Resonator").midi("keys")` tunes it to notes instead: while a track's notes are routed in,
// there is a band on each note that track is holding. A released note's band stops being fed and
// rings out over Decay; its place is taken by the next new note. The scale still lays out the
// picture Shape and Levels are read from - a held note reads it at its own pitch.
//
// A held note keeps its own pitch: the window is only for the scale's bands.
//
// Shift transposes every band; Tilt slopes the levels across the window, from its lowest note to
// its highest, about its middle (middle C, moved by Shift); Spread pans the bands apart (each its
// own way, the same way every time) and detunes them, up to half the way to the next note of the
// scale (half a semitone for a held note). A held note is placed along the same window - C2 to C6
// at the defaults - and one outside it is tilted as the window's end it is past: a held note's
// window is not the span of the notes held, which would tilt every band anew with each note played.
//
// DECAY. Every band has the same Q, so a band rings for a time in proportion to its period: the
// higher it is, the sooner it dies, as a struck string or a bell does. Decay is how long the band
// on middle C (MIDI 60, 261.6 Hz) rings - 60 dB down - so one two octaves under it rings four times
// as long and one two octaves over it a quarter as long. At the shortest Decay (0.05 s) the Q is 1
// and the bands overlap into a plain filter, shaped by the scale; from there Q rises by as much as
// makes middle C ring Decay seconds longer, so it rings for Decay less the 40 ms a Q of 1 lacks.
// Ring tilt slopes the Q across the window on top of that: at 1 the top of the window rings four
// times as long as it would and the bottom a quarter as long, at -1 the other way round; the
// middle, and so middle C at Shift 0, rings as Decay says.
//
// LEVEL. Each band is scaled as the filter bank scales it (dsp/filterbank.mjs: pink noise in comes
// out at about its level), and the scale's bands are lifted by the octaves of hearing the window
// leaves out, so the bank is about as loud as one that spanned them all. Bands wide enough to
// overlap are turned down until a tone between them passes at about its own level. A held note's
// band is scaled for its semitone and not lifted: it does not sit beside the others.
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
// lands. Filter mode is where the levels go - the weight, and Shape's picture, Levels and Tilt
// with it (dsp/filterbank.mjs, SUSTAIN AND CHOKE): sustain on what feeds a band, so a band turned
// up is struck and rings out over Decay, and a cutoff closing stops striking the bands it closes
// on while what they hold rings out; choke on what a band puts out, after its ring, so every
// change is heard at once and a band turned down falls silent, tail and all.
//
// EVEN pulls every band towards the bank's mean band power (dsp/filterbank.mjs, EVEN), so a loop
// rings a chord across the scale instead of the few notes its tempo happens to favor.
//
// OUTPUT. What the bands put out is soft-clipped before Mix: untouched up to CLIP_FROM, and from
// there bent smoothly (a tanh) towards full scale, which it never passes. Below it, nothing changes.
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
/**
 * The window a scale's bands are laid in: Octaves wide about middle C (MIDI 60) moved by Shift,
 * so 4 octaves at Shift 0 is C2 up to (not including) C6. It is held inside the audible range:
 * one that would reach past an end is slid back inside, and one wider than the range (Octaves
 * past about 9.97, up to 10) is the range, 20 Hz to 20 kHz.
 */
const WINDOW_MIDDLE = 60;
/** The audible range as MIDI notes: 20 Hz and 20 kHz. */
const AUDIBLE_LOW_NOTE = 69 + 12 * Math.log2(AUDIBLE_LOW / 440);
const AUDIBLE_HIGH_NOTE = 69 + 12 * Math.log2(AUDIBLE_HIGH / 440);
/** Octaves' range, and where it starts. */
const OCTAVES_LEAST = 1;
const OCTAVES_MOST = 10;
/** The note whose band rings for Decay: middle C. */
const RING_NOTE = 60;
/** The shortest Decay, where every band's Q is 1. */
const DECAY_LEAST = 0.05;
/** Where the soft clip on what the bands put out starts to bend. */
const CLIP_FROM = 0.7;

/**
 * The Q every band has at a Decay: 1 at the shortest, and from there up by as much as makes
 * middle C's band ring Decay seconds longer - so it rings for Decay, less the 40 ms a Q of 1 lacks.
 */
const decayQ = (decay) => 1 + (Math.PI * pitchHz(RING_NOTE) * Math.max(0, decay - DECAY_LEAST)) / LN1000;

/** A band's damping (1/Q): the Decay's Q, Ring tilt sloping it across the window (`pos` 0..1). */
const bandDamping = (q, ringtilt, pos) => 1 / (q * Math.pow(4, ringtilt * (2 * pos - 1)));

/**
 * The window at a Shift and an Octaves, as MIDI notes [lo, hi) and its width in semitones:
 * Octaves wide about middle C plus Shift, slid back inside the audible range where it would reach
 * past an end, and the range itself where it is wider.
 */
export function bandWindow(shift, octaves) {
  const half = 6 * Math.min(OCTAVES_MOST, Math.max(OCTAVES_LEAST, octaves));
  let lo = (WINDOW_MIDDLE - half) + shift;
  let hi = (WINDOW_MIDDLE + half) + shift;
  if (2 * half >= AUDIBLE_HIGH_NOTE - AUDIBLE_LOW_NOTE) return [AUDIBLE_LOW_NOTE, AUDIBLE_HIGH_NOTE, AUDIBLE_HIGH_NOTE - AUDIBLE_LOW_NOTE];
  if (lo < AUDIBLE_LOW_NOTE) {
    hi += AUDIBLE_LOW_NOTE - lo;
    lo = AUDIBLE_LOW_NOTE;
  } else if (hi > AUDIBLE_HIGH_NOTE) {
    lo -= hi - AUDIBLE_HIGH_NOTE;
    hi = AUDIBLE_HIGH_NOTE;
  }
  return [lo, hi, 2 * half];
}

/**
 * How much more of the spectrum a scale's band is given than its own: the window is `width`
 * semitones of the ten octaves of hearing, and the bands are lifted by the rest, so the bank is
 * about as loud as it was when it spanned them all, at any Octaves.
 */
const windowLift = (width) => Math.log(AUDIBLE_HIGH / AUDIBLE_LOW) / ((width * Math.LN2) / 12);

/**
 * The share of the spectrum a scale's band is given (BandBank#tune's `dln`), from its own `dln`,
 * damping `k` and the window's lift. Narrow bands, side by side but apart, keep their share, so
 * the bank passes pink noise at about its level. Wide ones overlap and would add up louder than
 * that, so theirs is cut until a tone between them passes at about its own level: the bank is a
 * plain filter.
 */
const bandShare = (lift, dln, k) => lift * dln * Math.min(1, (2 * dln) / (Math.PI * k));

/**
 * Where a band at `freq` sits in the window from `lo`, `width` semitones wide: 0 at its lowest
 * note and 1 at its top, held to those ends - what Tilt and Ring tilt slope along.
 */
const windowPos = (freq, lo, width) => {
  const v = (69 + 12 * Math.log2(freq / 440) - lo) / width;
  return v < 0 ? 0 : (v > 1 ? 1 : v);
};

/** Tilt's gain at `pos` in the window: `tilt` dB from its bottom to its top, 0 dB at its middle. */
const tiltGain = (tilt, pos) => Math.pow(10, (tilt * (pos - 0.5)) / 20);

/** What the bands put out, bent towards full scale from CLIP_FROM up and never past it. */
export function resonatorSoftClip(x) {
  const a = x < 0 ? -x : x;
  if (a <= CLIP_FROM) return x;
  const y = CLIP_FROM + (1 - CLIP_FROM) * Math.tanh((a - CLIP_FROM) / (1 - CLIP_FROM));
  return x < 0 ? -y : y;
}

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

/** The step preset's name, kept in one place. */
const CHIMES = 'chimes';

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const RESONATOR_PRESETS = Object.freeze({
  bell: { decay: 4, shift: 12, tilt: 4, ringtilt: 0.2, mix: 0.4 },
  body: { decay: 0.15, mix: 0.6 },
  drone: { decay: 8, shift: -12, tilt: -2, ringtilt: -0.2, even: 0.4, mix: 0.6 },
  shimmer: { decay: 3, shift: 12, tilt: 3, spread: 0.5, ringtilt: 0.2, even: 0.7, mix: 0.5 },
  wide: { decay: 1.5, spread: 1 },
  subtle: { decay: 0.5, mix: 0.25 },
  dark: { decay: 3, shift: -12, tilt: -7 },
  glimmer: { mode: 2, rate: 3, depth: 0.7, stereo: 1, decay: 2.5, shift: 7, drift: 0.6, ringtilt: 0.2, even: 0.5, filtermode: 1, mix: 0.5 },
  murmur: { mode: 2, sync: 10, depth: 0.7, stereo: 0.5, decay: 5, drift: 1, ringtilt: -0.25, tilt: -3, even: 0.5, mix: 0.5 },
  sweep: { cutoff: 500, resonance: 0.6, decay: 3, mix: 0.6 },
  aura: { mode: 2, rate: 0.5, depth: 0.85, stereo: 1, decay: 6, ringtilt: -0.25, spread: 0.6, drift: 0.5, tilt: -3, even: 0.6, filtermode: 1, mix: 0.6 },
  veil: { mode: 2, rate: 0.25, depth: 1, stereo: 0.6, decay: 9, shift: -5, ringtilt: -0.3, spread: 0.8, drift: 0.8, tilt: -4, even: 0.8, filtermode: 1, mix: 0.7 },
  haze: { mode: 2, rate: 1.5, depth: 0.75, stereo: 1, decay: 4, shift: 2, ringtilt: -0.2, spread: 1, drift: 1, tilt: -1, even: 0.5, filtermode: 1, mix: 0.55 },
  // The one preset on step: each hit strikes the few bands that are up just then, and they ring.
  [CHIMES]: { mode: 3, depth: 0.6, stereo: 1, decay: 5, spread: 0.4, drift: 0.3, ringtilt: 0.2, even: 0.7, mix: 0.45 },
});

/** Where the filter's weight goes, as Filter mode names it. */
export const RESONATOR_FILTER_MODES = Object.freeze(['sustain', 'choke']);

export const RESONATOR = defineDevice({
  id: 'Resonator',
  kind: 'fx',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-resonator',
  description: 'Ringing band-passes on every note of the track\'s scale across a few octaves - or on the notes another track is holding, with .midi() - their levels moved every sample by Shape and by a pattern of levels, their pitches wandering with Drift.',
  channels: { in: 2, out: 2 },
  notes: true,
  params: [
    ...shapeParams(),
    { id: 'scale', name: 'Scale', default: 0, options: ['chromatic'], takes: 'scale', saved: false, rate: 'k', group: 'Tuning',
      description: 'The scale the bands are on: the track\'s own (.scale(), or setscale() in the buffer) unless a scale name is given here. Chromatic with no scale anywhere.' },
    { id: 'shift', name: 'Shift', min: -24, max: 24, default: 0, unit: 'st', rate: 'k', group: 'Tuning',
      description: 'Transposes every band, and moves the octaves the scale\'s bands are on (C2 to C6 at 0), keeping them between 20 Hz and 20 kHz.' },
    { id: 'octaves', name: 'Octaves', min: OCTAVES_LEAST, max: OCTAVES_MOST, default: 4, rate: 'k', group: 'Tuning',
      description: 'How many octaves the scale\'s bands are spread over, about middle C moved by Shift: 4 is C2 to C6, 10 the whole audible range from 20 Hz to 20 kHz.' },
    { id: 'tilt', name: 'Tilt', min: -24, max: 24, default: 0, unit: 'dB', rate: 'k', group: 'Tuning',
      description: 'How much louder the top band is than the bottom one, sloping between about the middle of the octaves they are on.' },
    { id: 'spread', name: 'Spread', min: 0, max: 1, default: 0, rate: 'k', group: 'Tuning',
      description: 'Pans the bands apart and detunes them, up to half the way to the next note.' },
    { id: 'drift', name: 'Drift', min: 0, max: 1, default: 0, rate: 'k', group: 'Tuning',
      description: 'How far each band\'s pitch wanders around its note, slowly and its own way on each side. At 1, as far as Spread detunes: half the way to the next note.' },
    { id: 'decay', name: 'Decay', min: 0.05, max: 10, default: 1, unit: 's', curve: 'pow', curveExp: 2, rate: 'k', group: 'Tuning',
      description: 'How long the band on middle C rings. Every band is as narrow for its pitch, so higher ones die sooner and lower ones ring on. At the shortest the bands are a plain filter.' },
    { id: 'even', name: 'Even', min: 0, max: 1, default: 0, rate: 'k', group: 'Tuning',
      description: 'Evens out the bands, so a loop rings a chord across the scale instead of the few notes its tempo happens to favor. Quiet bands are lifted, by up to 24 dB, and loud ones turned down.' },
    { id: 'ringtilt', name: 'Ring tilt', min: -1, max: 1, default: 0, rate: 'k', group: 'Tuning',
      description: 'Slopes how long the bands ring across the octaves they are on. At 1 the top band rings four times as long as Decay makes it and the bottom one a quarter as long; at -1 the other way round.' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 0.5, group: 'Tuning' },
    { id: 'cutoff', name: 'Cutoff', min: 20, max: 20000, default: 20000, unit: 'Hz', curve: 'exp', rate: 'k', group: 'Filter',
      description: 'Where the filter over the bands turns. At 20000 a low-pass lets every band through.' },
    { id: 'resonance', name: 'Resonance', min: 0, max: 1, default: 0, rate: 'k', group: 'Filter',
      description: 'Weights up the bands around the cutoff, as a resonant filter peaks there.' },
    { id: 'slope', name: 'Slope', min: 0, max: 1, default: 0, rate: 'k', group: 'Filter',
      description: 'The filter\'s shape: low-pass, band-pass, high-pass from left to right.' },
    { id: 'filtermode', name: 'Filter mode', default: 0, options: [...RESONATOR_FILTER_MODES], rate: 'k', group: 'Filter',
      description: 'Where Shape, Levels, Tilt and the filter act. Sustain sets what feeds each band: a band turned up is struck and rings out over Decay, one turned down rings on. Choke sets what each band puts out, after it rings: every change is heard at once, and a band turned down falls silent, tail and all.' },
  ],
  panel: { rows: [['Shape', 'Tuning'], ['Filter']] },
  figures: [
    {
      id: 'bands',
      kind: 'bands',
      group: 'Shape',
      description: 'Every band at its frequency, at the level it is heard at right now: Shape as the mode moves it, times Levels, Tilt, the filter and each held note\'s velocity - what feeds it in sustain, what it puts out in choke.',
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

  /** The scale's notes in the window [pLo, pHi), shifted: the cells, lowest first. */
  layScale(table, shift, pLo, pHi) {
    let root = 0;
    let period = 12;
    let count = 12;
    if (table && table.length >= 3) {
      root = table[0];
      period = table[1];
      count = table.length - 2;
    }
    const interval = (i) => (table && table.length >= 3 ? table[2 + i] : i);
    let n = 0;
    if (period > 0 && count > 0) {
      let lowest = interval(0);
      for (let i = 1; i < count; i++) if (interval(i) < lowest) lowest = interval(i);
      const base = root + shift;
      // Every period of the scale that has a note in the window, and each note of it that is.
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
    const q = decayQ(at(params.decay, 0));
    const drift = Math.min(1, Math.max(0, at(params.drift, 0)));
    const ringtilt = Math.min(1, Math.max(-1, at(params.ringtilt, 0)));
    const along = ((this.frames + from) / sr) * DRIFT_RATE;
    const levelsSlot = Math.round(at(params.levels, 0));
    const levels = levelsSlot >= 1 ? (this.tables.levels[levelsSlot] ?? null) : null;
    const scaleSlot = Math.round(at(params.scale, 0));
    const scale = scaleSlot >= 1 ? (this.tables.scale[scaleSlot] ?? null) : null;
    const [lo, hi, width] = bandWindow(shift, at(params.octaves, 0));
    const { period, count } = this.layScale(scale, shift, lo, hi);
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
        const wpos = windowPos(freq, lo, width);
        const k = bandDamping(q, ringtilt, wpos);
        let fl = freq;
        let fr = freq;
        if (drift > 0) {
          fl = pitchHz(p + spread * sign * 0.5 + drift * driftLine(b.note[i], 0, along) * 0.5);
          fr = pitchHz(p + spread * sign * 0.5 + drift * driftLine(b.note[i], 1, along) * 0.5);
        }
        bank.tune(i, fl, k, dln, spread * sign, sr, fr, k);
        b.x[i] = this.cellOf(p);
        const pos = n > 0 ? (b.x[i] + 0.5) / n : 0.5;
        b.amp[i] = listLevel(levels, pos) * tiltGain(tilt, wpos);
        b.feed[i] = b.held[i] !== 0 ? b.vel[i] : 0;
      }
      this.weigh(params);
      return;
    }
    bank.ensure(n);
    bank.count = n;
    const dln = ((period / count) * Math.LN2) / 12;
    const lift = windowLift(width);
    for (let i = 0; i < n; i++) {
      const sign = spreadSign(this.step[i]);
      const up = i < n - 1 ? this.pitch[i + 1] - this.pitch[i] : (i > 0 ? this.pitch[i] - this.pitch[i - 1] : 0);
      const down = i > 0 ? this.pitch[i] - this.pitch[i - 1] : up;
      const half = (sign > 0 ? up : down) / 2;
      const freq = pitchHz(this.pitch[i] + spread * sign * half);
      const wpos = windowPos(freq, lo, width);
      const k = bandDamping(q, ringtilt, wpos);
      let fl = freq;
      let fr = freq;
      if (drift > 0) {
        const dl = driftLine(this.step[i], 0, along);
        const dr = driftLine(this.step[i], 1, along);
        fl = pitchHz(this.pitch[i] + spread * sign * half + (drift * dl * (dl > 0 ? up : down)) / 2);
        fr = pitchHz(this.pitch[i] + spread * sign * half + (drift * dr * (dr > 0 ? up : down)) / 2);
      }
      bank.tune(i, fl, k, bandShare(lift, dln, k), spread * sign, sr, fr, k);
      b.x[i] = i;
      b.amp[i] = listLevel(levels, (i + 0.5) / n) * tiltGain(tilt, wpos);
      b.feed[i] = 1;
    }
    this.weigh(params);
  }

  /** The filter's weights for the bands just tuned, and Even. */
  weigh(params) {
    const choke = Math.round(at(params.filtermode, 0)) === 1;
    this.bank.filter(at(params.cutoff, 0), at(params.resonance, 0), at(params.slope, 0), choke, this.sampleRate);
    this.bank.evenOut(at(params.even, 0), this.sampleRate);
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
      outL[i] = xl + (resonatorSoftClip(out[0]) - xl) * mix;
      if (outR !== outL) outR[i] = xr + (resonatorSoftClip(out[1]) - xr) * mix;
    }
    this.frames += count;
    if (!this.field.playable() || !this.bank.playable()) this.reset();
  }
}
