// The Grain Echo effect: a delay whose repeats are grains.
//
// The input goes into a buffer, and grains are read out of it from around the delay time back:
// each one a short windowed piece, repitched, scattered in time by the spray, and fed back into
// the buffer so the next generation of grains reads the last. At a low density and no pitch it
// is a delay with a texture; pushed, it is a cloud.
//
// The grains are summed and divided by how many overlap (Size times Density, past two), so a
// denser cloud is not a louder one and the feedback can never gain on itself. The sum then goes
// through a DC blocker before it is heard or fed back: windowed, repitched grains leave an
// offset, and round the loop it would build up.
// Repitched or sprayed, the grains read places drifting apart and partly cancel, so what is heard
// is lifted by as much as they canceled, and the echo is as loud at any pitch.
//
// Freeze stops the writing: no input and no feedback go into the buffer, and its write head
// stands still, so the grains go on reading what it caught, around the same place, for as long as
// it is held. The write crosses over to what is already there in GRAINECHO_FREEZE_SEC either way.
//
// SCALE. With a scale - the track's own (`.scale()` on the pattern, or the buffer's `setscale()`),
// or one named on the control - each grain's transposition, Pitch plus its own Random Pitch draw,
// is moved to the nearest step of the scale counted from its root: the incoming sound is taken to
// be ON the root, so Random Pitch 12 in C minor scatters the grains over the intervals of C minor
// (0, 2, 3, 5, 7, 8, 10 and the octaves) whatever key the track is in, and the cloud is a chord
// rather than a smear. Halfway between two steps, the lower one. The scheduler hands the scale
// over as the Resonator's is ([root, period, interval...], intervals in semitones from the root,
// into an option slot of the Scale control), so a tuning off the 12-tone grid is snapped to its own steps and repeats at its own period.
// Every grain snaps, the ones reading what was fed back too: a sound that has gone round twice is
// moved by two steps of the scale. With no scale anywhere, the transposition is left as drawn.
//
// FOLLOW PITCH. Snapping intervals keeps a cloud in key only while what it reads is on the root.
// With Follow Pitch on, each grain snaps the NOTE it will land on instead: the pitch of the audio
// where it starts reading, times its transposition, moved to the nearest note of the scale - the
// scale's own notes now, from its root's MIDI note - so input off the root, and what has gone
// round the feedback any number of times, lands in key. The pitch is YIN's (dsp/yin.mjs, which
// VocalShift uses too), run on what is written into the buffer: a mono copy averaged
// FOLLOW_DECIMATE samples at a time, measured every FOLLOW_HOP_SEC over FOLLOW_LOW_HZ to
// FOLLOW_HIGH_HZ, and kept by where in the buffer the window it measured is centered - so a grain
// reads the estimate where it is centered (or the nearest one within half its length, so a grain on
// the edge of a note still hears it), and Freeze keeps the estimates with the audio. Where
// there is no confident pitch - YIN's dip over FOLLOW_VOICED, as on a drum, noise or silence - the
// grain snaps its interval as above.
// Tracking runs only while Follow Pitch is on and there is a scale; off, nothing changes.
//
// RANDOM SIZE. Each grain's length is Size times (1 + 3 Random Size) to a power drawn evenly from
// -1 to 1: even on a log scale, from Size / (1 + 3r) to Size * (1 + 3r), so at 1 a grain is
// anywhere from a quarter of Size to four times it. It is one more draw on the grains' sequence,
// made only when Random Size is above 0. Varied, the grains overlap as deep as their mean length
// makes them, Size * m with m = (a - 1/a) / (2 ln a) and a = 1 + 3r, and they are divided by as
// much more than even ones are as that deeper overlap is louder (overlapPower): by m where they
// overlap a lot, by the root of m where they hardly do. So a cloud of varied grains is as loud
// as one of even ones, within about a decibel.

import { defineDevice } from '../descriptor.mjs';
import { at } from '../dsp/control.mjs';
import { SYNC_OPTIONS, syncedSeconds, migrateSyncLists } from '../dsp/sync.mjs';
import { yinLag } from '../dsp/yin.mjs';

const GRAIN_MAX_SEC = 4;
const MAX_GRAINS = 48;
/** Where the DC blocker on the grains starts to let through, in Hz. */
const GRAINECHO_DC_HZ = 20;
/** How fast the level match follows the grains, in seconds. */
const GRAINECHO_MATCH_SEC = 0.03;
/** The most the level match lifts the grains: 30 dB. */
const GRAINECHO_MATCH_MAX = 32;
/** How long Freeze takes to stop the writing, and to start it again. */
const GRAINECHO_FREEZE_SEC = 0.01;
/** How far Random Size reaches: at 1, a grain is from a quarter of Size to four times it. */
const GRAINECHO_SIZE_REACH = 3;
/** Follow Pitch's tracker: samples averaged into one, how often it measures, and its range. */
const FOLLOW_DECIMATE = 4;
const FOLLOW_HOP_SEC = 0.01;
const FOLLOW_LOW_HZ = 50;
const FOLLOW_HIGH_HZ = 1500;
/** A pitch is only trusted under this aperiodicity (YIN's dip): stricter than VocalShift, so a drum or noise is not given one. */
const FOLLOW_VOICED = 0.2;

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const GRAINECHO_PRESETS = Object.freeze({
  smear: { time: 0.4, size: 250, density: 8, spray: 0.6, feedback: 0.45 },
  glitch: { sync: 4, size: 15, density: 80, spray: 0.05, feedback: 0.6 },
  shimmer: { pitch: 12, size: 120, density: 15, spray: 0.3, feedback: 0.5, mix: 0.4 },
  descend: { pitch: -12, size: 150, density: 25, feedback: 0.5, mix: 0.45 },
  sinking: { sync: 7, pitch: -3, size: 150, density: 15, spray: 0.05, feedback: 0.7 },
  cloud: { size: 60, density: 30, random: 12, spray: 1, feedback: 0.35, spread: 1, mix: 0.45 },
  rhythmic: { sync: 9, size: 200, density: 8, spray: 0, feedback: 0.5 },
  wash: { time: 1, size: 500, density: 4, spray: 1, feedback: 0.7, spread: 1, mix: 0.6 },
  // Long grains overlapping and varied, scattered an octave either way: on a scale, a held chord.
  chorale: { time: 0.5, size: 400, randomsize: 0.5, density: 12, random: 12, spray: 0.6, feedback: 0.5, spread: 1, mix: 0.6 },
  // An octave up and scattered an octave from there, so the grains reach two octaves over the sound.
  hymn: { time: 0.7, size: 300, randomsize: 0.7, density: 16, pitch: 12, random: 12, spray: 0.8, feedback: 0.45, spread: 1, mix: 0.5 },
  // Grains read from across a long stretch, fed back hard: what Freeze holds goes on as a pad.
  glacier: { time: 2, size: 500, randomsize: 0.4, density: 20, random: 7, spray: 1, feedback: 0.7, spread: 1, mix: 0.7 },
});

export const GRAINECHO = defineDevice({
  id: 'GrainEcho',
  kind: 'fx',
  version: 2,
  // Version 2 inserted 1/32T and 1/32. into the sync list (see dsp/sync.mjs).
  migrate: migrateSyncLists(['sync']),
  license: 'AGPL-3.0-only',
  processor: 'poptart-grainecho',
  description: 'A delay whose repeats are grains: short repitched windows read from around the delay time and scattered, feeding back into themselves.',
  channels: { in: 2, out: 2 },
  params: [
    { id: 'sync', name: 'Sync', default: 0, options: [...SYNC_OPTIONS], rate: 'k',
      description: 'A division of the beat overrides the time and follows the tempo.' },
    { id: 'time', name: 'Time', min: 0.01, max: 2, default: 0.25, unit: 's', curve: 'exp',
      active: { param: 'sync', is: 'free' }, beats: true,
      description: 'The delay in seconds, or a division of the beat written like the sync options ("3/16"), which follows the tempo. Read when the sync is free.' },
    { id: 'size', name: 'Size', min: 5, max: 500, default: 80, unit: 'ms', curve: 'exp',
      description: 'How long each grain is.' },
    { id: 'randomsize', name: 'Random Size', min: 0, max: 1, default: 0,
      description: 'How far each grain\'s length strays from Size, either way: at 1, from a quarter of it to four times it.' },
    { id: 'density', name: 'Density', min: 1, max: 200, default: 20, unit: 'Hz', curve: 'exp',
      description: 'How many grains start each second.' },
    { id: 'pitch', name: 'Pitch', min: -24, max: 24, default: 0, unit: 'st',
      description: 'Every grain is transposed by this.' },
    { id: 'random', name: 'Random Pitch', min: 0, max: 12, default: 0, unit: 'st',
      description: 'Each grain is transposed by up to this much more, either way.' },
    { id: 'scale', name: 'Scale', default: 0, options: ['none'], takes: 'scale', saved: false, rate: 'k',
      description: 'The scale every grain\'s transposition is moved onto, counted from its root: the track\'s own (.scale(), or setscale() in the buffer) unless a scale name is given here. Left as drawn with no scale anywhere.' },
    { id: 'followpitch', name: 'Follow Pitch', min: 0, max: 1, default: 0, ui: 'toggle', rate: 'k',
      description: 'Each grain finds the pitch of what it reads and lands on the nearest note of the scale, so sound off the root and every pass of the feedback stay in key. Unpitched sound snaps by interval.' },
    { id: 'spray', name: 'Spray', min: 0, max: 1, default: 0.2,
      description: 'How far a grain may start from the delay time, as a share of it.' },
    { id: 'feedback', name: 'Feedback', min: 0, max: 0.95, default: 0.3 },
    { id: 'freeze', name: 'Freeze', min: 0, max: 1, default: 0, ui: 'toggle', rate: 'k',
      description: 'Stops writing into the buffer, so the grains go on reading what it holds until it is let go.' },
    { id: 'spread', name: 'Spread', min: 0, max: 1, default: 0.5,
      description: 'How far grains are panned either way.' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 0.5 },
  ],
  figures: [
    {
      id: 'cloud',
      kind: 'cloud',
      title: 'cloud',
      description: 'The grains one hit sets off, time across and pitch up: each repeat a scatter of grains Size long (varied by Random Size), as many as Density catches, spread by Spray and Random Pitch and moved onto the Scale, a step of Pitch from the last and quieter by Feedback. Left and right grains are drawn in two shades. Drag across for the time, up for the pitch.',
      params: { time: 'time', sync: 'sync', size: 'size', randomsize: 'randomsize', density: 'density', pitch: 'pitch', random: 'random', scale: 'scale', spray: 'spray', feedback: 'feedback', spread: 'spread' },
      drag: { x: 'time', y: 'pitch' },
    },
  ],
  presets: GRAINECHO_PRESETS,
});

/** The grains' random sequence: xorshift32 on a 32-bit seed, the next seed. */
function nextSeed(seed) {
  let x = seed;
  x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
  return x;
}

/** Where the grains' random sequence starts. */
const GRAINECHO_SEED = 0x2545f491;

/**
 * A transposition in semitones moved to the nearest step of a scale handed over as
 * [root, period, interval...], counted from the root: each interval's nearest copy a whole number
 * of periods away, and the nearest of those - the lower one when two are as near. Anything that
 * is not a scale leaves it as it is.
 */
export function snapToScale(st, table) {
  if (!table || table.length < 3) return st;
  const period = table[1];
  if (!(period > 0)) return st;
  let best = st;
  let dist = Infinity;
  for (let i = 2; i < table.length; i++) {
    const step = table[i];
    const p = step + Math.floor((st - step) / period + 0.5) * period;
    const d = Math.abs(p - st);
    if (d < dist || (d === dist && p < best)) { best = p; dist = d; }
  }
  return best;
}

/**
 * How loud Hann grains overlapping `o` deep are, as power: the mean of the windows' sum squared,
 * its square (o/2)^2 plus its spread, 3/8 of o for grains starting at random.
 */
export function overlapPower(o) {
  return 0.375 * o + 0.25 * o * o;
}

/** How far a grain's length may stray either way at Random Size `r`, as a ratio (see the header). */
export function sizeReach(r) {
  return 1 + GRAINECHO_SIZE_REACH * r;
}

/**
 * The mean length of grains drawn at Random Size `r`, as a share of Size: the mean of a^u for u
 * even over -1..1, which is (a - 1/a) / (2 ln a). Exactly 1 at 0.
 */
export function sizeMean(r) {
  if (!(r > 0)) return 1;
  const a = sizeReach(r);
  return (a - 1 / a) / (2 * Math.log(a));
}

/** The most repeats, and grains a repeat, the picture draws. */
const CLOUD_REPEATS = 16;
const CLOUD_GRAINS = 24;
/** The quietest repeat drawn, in decibels under the first. */
const CLOUD_FLOOR_DB = -60;
/** The longest the picture runs, in seconds. */
const CLOUD_SPAN_MAX = 8;

/**
 * The cloud one hit makes, for the device's picture: every grain of every repeat, where it is
 * heard, at what pitch, how loud, and which way it is panned.
 *
 * Built the way the processor builds it. A hit is caught by the grains whose window covers it
 * when they read it back - about Density times Size of them - and each is heard Time back, give
 * or take Spray of it, plus half a grain, since a grain starts reading half its length before the
 * point it is centered on. Each of those grains is caught again by the next repeat, Feedback
 * quieter, transposed by Pitch again and by its own Random Pitch, so a repeat's grains sit around
 * its parents'. The random draws are the processor's own sequence from its own seed, so the
 * picture is a sample of the same spread the sound draws from, and the same sample each time.
 */
export function grainEchoCloud({ time, size, randomsize = 0, density, pitch, random, scale = null, spray, feedback, spread }) {
  let seed = GRAINECHO_SEED;
  const rnd = () => {
    seed = nextSeed(seed);
    return seed / 4294967296;
  };
  const len = Math.max(0.001, size * 0.001);
  const rs = Math.min(1, Math.max(0, randomsize));
  const reach = sizeReach(rs);
  // A grain long or short catches the hit in proportion to its length: as many as the mean catches.
  const caught = Math.max(1, Math.min(CLOUD_GRAINS, Math.round(density * len * sizeMean(rs))));
  const fbDb = feedback > 0 ? 20 * Math.log10(feedback) : -Infinity;
  const grains = [];
  let parents = [{ t: 0, st: 0 }];
  for (let n = 1; n <= CLOUD_REPEATS; n++) {
    const db = (n - 1) * fbDb;
    if (!(db > CLOUD_FLOOR_DB)) break;
    const next = [];
    for (let g = 0; g < caught; g++) {
      const parent = parents[Math.floor(rnd() * parents.length)];
      const back = Math.max(0.001, time + spray * time * (rnd() * 2 - 1));
      const offset = pitch + random * (rnd() * 2 - 1);
      const st = parent.st + (scale ? snapToScale(offset, scale) : offset);
      const pan = (rnd() * 2 - 1) * spread;
      const glen = rs > 0 ? len * Math.pow(reach, rnd() * 2 - 1) : len;
      const t = parent.t + back + glen / 2;
      if (t - glen / 2 > CLOUD_SPAN_MAX) continue;
      next.push({ t, st });
      grains.push({ t, length: glen, st, db, pan, repeat: n });
    }
    if (!next.length) break;
    parents = next;
  }
  const last = grains.reduce((m, g) => Math.max(m, g.t + g.length / 2), 0);
  return { grains, span: Math.min(CLOUD_SPAN_MAX, Math.max(0.3, last * 1.08)), floorDb: CLOUD_FLOOR_DB };
}

/** One grain: where it reads, how far through it is, its rate and pan. */
class DelayGrain {
  constructor() { this.on = false; this.pos = 0; this.len = 1; this.at = 0; this.rate = 1; this.l = 1; this.r = 1; }
}

export class GrainEchoProcessor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.size = Math.ceil(sampleRate * GRAIN_MAX_SEC);
    this.bufL = new Float32Array(this.size);
    this.bufR = new Float32Array(this.size);
    this.write = 0;
    this.grains = Array.from({ length: MAX_GRAINS }, () => new DelayGrain());
    this.until = 0;        // samples until the next grain starts
    this.seed = GRAINECHO_SEED;
    this.bpm = 120;
    this.dcK = 1 - (2 * Math.PI * GRAINECHO_DC_HZ) / sampleRate;
    this.dcInL = 0; this.dcInR = 0; this.dcOutL = 0; this.dcOutR = 0;
    this.matchK = Math.exp(-1 / (GRAINECHO_MATCH_SEC * sampleRate));
    this.heard = 0; this.whole = 0;
    this.hold = 0;         // how far the writing is stopped (Freeze), 0..1
    this.holdStep = 1 / (GRAINECHO_FREEZE_SEC * sampleRate);
    this.tables = { scale: [] };
    // Follow Pitch: the tracker's mono ring and scratch, and a pitch period (0 for none) for each
    // stretch of FOLLOW_HOP_SEC of the buffer.
    this.fLags = Math.floor(sampleRate / FOLLOW_LOW_HZ / FOLLOW_DECIMATE);
    this.fLo = Math.max(2, Math.floor(Math.ceil(sampleRate / FOLLOW_HIGH_HZ) / FOLLOW_DECIMATE));
    let ring = 256;
    while (ring < 4 * this.fLags) ring *= 2;
    this.fRing = new Float64Array(ring);
    this.fMask = ring - 1;
    this.fCm = new Float64Array(this.fLags + 1);
    this.fWin = new Float64Array(2 * this.fLags);
    this.fM = 0;           // decimated samples written
    this.fSum = 0;
    this.fPhase = 0;       // samples into the one being averaged
    this.hop = Math.max(1, Math.round(FOLLOW_HOP_SEC * sampleRate));
    this.hopPhase = 0;
    this.pitchAt = new Float64Array(Math.ceil(this.size / this.hop));
    this.lastPitch = 0;    // the latest measured, for audio newer than its window's center
  }

  /** One written frame into the tracker, and a measurement every hop. */
  follow(l, r) {
    this.fSum += (l + r) * 0.5;
    if (++this.fPhase === FOLLOW_DECIMATE) {
      this.fRing[this.fM & this.fMask] = this.fSum / FOLLOW_DECIMATE;
      this.fM += 1;
      this.fSum = 0;
      this.fPhase = 0;
    }
    if (++this.hopPhase === this.hop) {
      this.hopPhase = 0;
      const exact = yinLag(this.fRing, this.fMask, this.fM, this.fLags, this.fLo, this.fCm, this.fWin, FOLLOW_VOICED);
      const period = exact < 0 ? 0 : exact * FOLLOW_DECIMATE;
      // Kept where the window it measured is centered: half of it behind the head.
      const center = (this.write - this.fLags * FOLLOW_DECIMATE + this.size * 4) % this.size;
      this.pitchAt[Math.floor(center / this.hop)] = period;
      this.lastPitch = period;
    }
  }

  /** The pitch period measured `back` samples behind the write head, or 0 for none. */
  pitchBack(back) {
    if (back < this.fLags * FOLLOW_DECIMATE) return this.lastPitch;
    const d = Math.min(this.size - 1, Math.floor(back));
    return this.pitchAt[Math.floor(((this.write - d + this.size) % this.size) / this.hop)];
  }

  /**
   * The pitch period nearest the point `back` samples behind the head that has one, looking no
   * further than `reach` either way - the grain's own half length - or 0 for none: a grain
   * centered on an edge of a note still reads the note.
   */
  pitchNear(back, reach) {
    const steps = Math.floor(reach / this.hop);
    for (let k = 0; k <= steps; k++) {
      const later = this.pitchBack(Math.max(0, back - k * this.hop));
      if (later > 0) return later;
      const earlier = this.pitchBack(back + k * this.hop);
      if (earlier > 0) return earlier;
    }
    return 0;
  }

  /** A scale for the Scale control's option slot `index`: [root, period, interval...]. */
  loadShape(paramId, index, table) {
    if (paramId === 'scale') this.tables.scale[index] = table;
  }

  /** The scale the grains snap to this block - the one the Scale control points at - or null. */
  scaleInForce(params) {
    const slot = Math.round(at(params.scale, 0));
    const table = slot >= 1 ? (this.tables.scale[slot] ?? null) : null;
    return table && table.length >= 3 ? table : null;
  }

  setTempo(bpm) { this.bpm = bpm; }

  /** A deterministic 0..1, so the cloud is the same cloud every play. */
  random() {
    this.seed = nextSeed(this.seed);
    return this.seed / 4294967296;
  }

  process(inputs, outputs, count, params) {
    const inL = inputs[0];
    const inR = inputs[1] ?? inputs[0];
    const outL = outputs[0];
    const outR = outputs[1] ?? outputs[0];
    const sr = this.sampleRate;
    const sync = Math.round(at(params.sync, 0));
    const holdTo = at(params.freeze, 0) >= 0.5 ? 1 : 0;
    const scale = this.scaleInForce(params);
    const following = scale !== null && at(params.followpitch, 0) >= 0.5;
    for (let i = 0; i < count; i++) {
      const l = inL ? inL[i] : 0;
      const r = inR ? inR[i] : 0;
      if (this.hold !== holdTo) this.hold = holdTo > this.hold ? Math.min(1, this.hold + this.holdStep) : Math.max(0, this.hold - this.holdStep);
      // Held all the way, the write head stands still, and a grain gains on it by its whole rate.
      const still = this.hold === 1;
      // Start a grain when one is due.
      if (--this.until <= 0) {
        const density = at(params.density, i);
        this.until = Math.max(1, Math.round(sr / density * (0.7 + 0.6 * this.random())));
        const g = this.grains.find((x) => !x.on);
        if (g) {
          const time = Math.min(GRAIN_MAX_SEC * 0.9, syncedSeconds(sync, this.bpm, at(params.time, i)));
          const spray = at(params.spray, i) * time * (this.random() * 2 - 1);
          const back = Math.max(0.001, time + spray) * sr;
          // Varied only when asked, so at 0 the grains draw exactly what they always have.
          const rs = Math.min(1, Math.max(0, at(params.randomsize, i)));
          const vary = rs > 0 ? Math.pow(sizeReach(rs), this.random() * 2 - 1) : 1;
          let len = Math.max(32, Math.round(at(params.size, i) * vary * 0.001 * sr));
          const offset = at(params.pitch, i) + at(params.random, i) * (this.random() * 2 - 1);
          let st = offset;
          if (scale) {
            // Following, the note it lands on is snapped, from the pitch where it is centered.
            const period = following ? this.pitchNear(back, len * 0.5) : 0;
            if (period > 0) {
              const heard = 69 + 12 * Math.log2(sr / (period * 440));
              st = snapToScale(heard + offset - scale[0], scale) + scale[0] - heard;
            } else {
              st = snapToScale(offset, scale);
            }
          }
          const rate = Math.pow(2, st / 12);
          // A grain read faster than time passes gains on the write head by (rate - 1) samples
          // a sample, and one read slower falls behind by (1 - rate). It has to stay inside the
          // recorded audio for its whole life: start it far enough back that it never reaches
          // the head, where it would read what was written a whole buffer ago, and not so far
          // that it runs off the far end. A grain too long to fit either way is shortened.
          const ahead = still ? rate : rate - 1;
          if (ahead > 0 && ahead * len > this.size - 8) len = Math.max(32, Math.floor((this.size - 8) / ahead));
          const gains = ahead > 0 ? ahead * len : 0;
          const loses = rate < 1 ? (1 - rate) * len : 0;
          const start = Math.min(this.size - 2 - loses, Math.max(2 + gains, back + len * 0.5));
          g.len = len;
          g.rate = rate;
          g.pos = (this.write - start + this.size * 4) % this.size;
          g.at = 0;
          const pan = (this.random() * 2 - 1) * at(params.spread, i);
          g.l = Math.cos(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
          g.r = Math.sin(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
          g.on = true;
        }
      }
      let wetL = 0;
      let wetR = 0;
      let wetMono = 0; // the grains summed, before panning
      let wSum = 0;    // their windows summed
      let wPow = 0;    // each grain's power, weighted by its window
      for (const g of this.grains) {
        if (!g.on) continue;
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * g.at) / g.len);
        const p = g.pos;
        const whole = Math.floor(p);
        const frac = p - whole;
        const a = whole % this.size;
        const b = (a + 1) % this.size;
        const sl = this.bufL[a] + (this.bufL[b] - this.bufL[a]) * frac;
        const sr2 = this.bufR[a] + (this.bufR[b] - this.bufR[a]) * frac;
        const read = (sl + sr2) * 0.5;
        const mono = read * w;
        wetL += mono * g.l;
        wetR += mono * g.r;
        wetMono += mono;
        wSum += w;
        wPow += w * read * read;
        g.pos += g.rate;
        if (g.pos >= this.size) g.pos -= this.size;
        if (++g.at >= g.len) g.on = false;
      }
      // Two Hann windows overlapping half way sum to one; more than that is brought back to it.
      // Grains of varied length overlap as the mean length's would.
      const even = Math.min(MAX_GRAINS, at(params.size, i) * 0.001 * at(params.density, i));
      const mean = sizeMean(Math.min(1, Math.max(0, at(params.randomsize, i))));
      const overlap = Math.min(MAX_GRAINS, even * mean);
      // That holds while the grains read the same place, as at no pitch and no spray. Read from
      // places drifting apart - any pitch does that - they partly cancel, and the more overlap,
      // the more is lost. So what is heard is lifted back to the level the grains would have
      // together in step: by Cauchy-Schwarz never below it, so the lift is never under one. What
      // is fed back is not lifted: there the canceling is what keeps a dense cloud from ringing.
      const k = this.matchK;
      this.heard = k * this.heard + (1 - k) * wetMono * wetMono;
      this.whole = k * this.whole + (1 - k) * wSum * wPow;
      const lift = Math.min(GRAINECHO_MATCH_MAX, Math.max(1, Math.sqrt((this.whole + 1e-12) / (this.heard + 1e-12))));
      // Varied grains overlap deeper, by their mean length, and are brought down by as much as
      // that is louder: exactly 1 at a Random Size of 0.
      const deeper = overlap > even ? Math.sqrt(overlapPower(overlap) / overlapPower(even)) : 1;
      const norm = 1 / (Math.max(1, even * 0.5) * deeper);
      const rawL = wetL * norm;
      const rawR = wetR * norm;
      wetL = rawL - this.dcInL + this.dcK * this.dcOutL;
      wetR = rawR - this.dcInR + this.dcK * this.dcOutR;
      this.dcInL = rawL; this.dcInR = rawR;
      this.dcOutL = wetL; this.dcOutR = wetR;
      const fb = at(params.feedback, i);
      // A number that cannot be played is stored as silence: kept, it would come back round
      // the feedback for as long as the device lives.
      const keepL = l + Math.tanh(wetL * fb);
      const keepR = r + Math.tanh(wetR * fb);
      // Freezing, what is written crosses over to what the buffer already holds there; frozen,
      // nothing is written and the head stands still.
      if (!still) {
        let wl = Number.isFinite(keepL) ? keepL : 0;
        let wr = Number.isFinite(keepR) ? keepR : 0;
        if (this.hold > 0) {
          wl = wl * (1 - this.hold) + this.bufL[this.write] * this.hold;
          wr = wr * (1 - this.hold) + this.bufR[this.write] * this.hold;
        }
        this.bufL[this.write] = wl;
        this.bufR[this.write] = wr;
        this.write = (this.write + 1) % this.size;
        if (following) this.follow(wl, wr);
      }
      const mix = at(params.mix, i);
      outL[i] = l + (wetL * lift - l) * mix;
      if (outR !== outL) outR[i] = r + (wetR * lift - r) * mix;
    }
  }
}
