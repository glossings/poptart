// The Granular synth: a sample played as a cloud of grains, one cloud per note.
//
// Name a sample and every note starts a stream of grains read from around a position in it,
// each grain a short windowed piece, transposed to the note and scattered as far as the spray
// allows. Hold the position and a sound freezes; sweep it and the sample is scrubbed through.
// The desktop's sampler has a grain mode of its own; this is the browser's, with a window to
// play it from.
//
// CHARACTER (dsp/character.mjs) reaches the pitch and nothing else: each voice's transposition, as
// one oscillator with its own wander, tolerance and tracking, read as each grain starts - so a
// held cloud drifts as its new grains come in, and every voice slot plays a little out of tune
// with the others. The grains' own pitches, the envelope and the reads have no tolerance, and
// there is no cycle to run free.

import { defineDevice } from '../descriptor.mjs';
import { Adsr } from '../dsp/adsr.mjs';
import { Character, CharacterVoice } from '../dsp/character.mjs';

/** How far the Voices knob reaches, which is no most (see the Wavetable's VOICES_KNOB). It stopped at 8 before. */
export const GRAIN_VOICES_KNOB = 128;
const MAX_GRAINS = 24;          // per voice


// Grain windows. The order is the parameter's option list, so entries are only ever APPENDED:
// an index is what a saved song holds, and reordering these would change what one plays.
const WINDOWS = Object.freeze(['hann', 'triangle', 'gate', 'pluck', 'ramp up', 'blackman']);

/** The last hundredth of a grain, faded, so a window that ends loud does not click. */
const grainTail = (t) => Math.min(1, (1 - t) * 100);

/** A drawn window, read at `t` - linear between the points the engine sampled. */
export function drawnWindow(table, t) {
  const n = table.length;
  const x = Math.min(1, Math.max(0, t)) * (n - 1);
  const i = Math.floor(x);
  const a = table[i];
  const b = table[Math.min(n - 1, i + 1)];
  return (a + (b - a) * (x - i)) * grainTail(t);
}

/** How many grains the panel is told about at once - enough to read as a cloud, not a list. */
export const REPORTED_GRAINS = 48;

/**
 * One grain's amplitude at `t` through its length, by window shape. Shared by the voice and by
 * the picture the panel draws, so the shape somebody is looking at is the one being applied.
 *
 * A mode past the shipped list is a DRAWN window, which is not a formula and is not here: it is
 * a table the engine sampled and handed over, and `drawnWindow` reads it.
 */
export function grainWindow(mode, t) {
  if (mode === 5) return 0.42 - 0.5 * Math.cos(2 * Math.PI * t) + 0.08 * Math.cos(4 * Math.PI * t);
  // A grain with a transient of its own: struck at the front, decaying away. This is what makes
  // a cloud read as notes rather than as a pad, and it is the one shape the three symmetrical
  // windows cannot make.
  if (mode === 4) return grainWindow(3, 1 - t);
  if (mode === 3) return (t < 0.01 ? t * 100 : Math.exp(-6 * (t - 0.01))) * grainTail(t);
  if (mode === 2) return t < 0.05 ? t * 20 : t > 0.95 ? (1 - t) * 20 : 1;
  if (mode === 1) return 1 - Math.abs(t * 2 - 1);
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * t);
}

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const GRANULAR_PRESETS = Object.freeze({
  frozen: { spray: 0.01, size: 200, density: 40, attack: 0.8, release: 2 },
  shimmer: { pitch: 12, spray: 0.1, size: 180, density: 40, spread: 1, random: 0.15, attack: 0.4, release: 2.5 },
  stutter: { spray: 0, size: 45, density: 12, window: 2, spread: 0.2, attack: 0.002, release: 0.1 },
  smear: { spray: 0.3, size: 500, density: 16, random: 0.5, reverse: 0.5, spread: 0.9, attack: 0.3, release: 1.5 },
  scrub: { spray: 0.01, size: 80, density: 40, scan: 1, attack: 0.01, release: 0.2 },
  sparse: { spray: 0.6, size: 160, density: 8, window: 1, random: 7, spread: 1, attack: 0.005, release: 1 },
  backward: { reverse: 1, window: 4, size: 300, density: 16, spray: 0.03, attack: 0.05, release: 0.6 },
  deep: { pitch: -12, size: 300, density: 25, spray: 0.04, window: 5, attack: 0.2, release: 1.2 },
});

export const GRANULAR = defineDevice({
  id: 'Granular',
  kind: 'synth',
  version: 1,
  license: 'AGPL-3.0-only',
  processor: 'poptart-granular',
  description: 'A granular sampler: name a sample, and every note plays it as a cloud of grains from around a position, transposed to the note.',
  channels: { in: 0, out: 2 },
  params: [
    { id: 'sample', name: 'Sample', default: 0, options: ['none'], takes: 'sample', rate: 'k', group: 'Source',
      description: 'The sample the grains are read from. With none named the synth is silent.' },
    { id: 'position', name: 'Position', min: 0, max: 1, default: 0.2, group: 'Source',
      description: 'Where in the sample the grains are read from.' },
    { id: 'spray', name: 'Spray', min: 0, max: 1, default: 0.05, group: 'Source',
      description: 'How far from the position a grain may start, as a share of the sample.' },
    { id: 'scan', name: 'Scan', min: -2, max: 2, default: 0, unit: 'x', group: 'Source',
      description: 'Moves the position through the sample while a note is held, at this multiple of real time.' },
    { id: 'size', name: 'Size', min: 5, max: 1000, default: 120, unit: 'ms', curve: 'exp', group: 'Grains' },
    { id: 'density', name: 'Density', min: 1, max: 200, default: 30, unit: 'Hz', curve: 'exp', group: 'Grains',
      description: 'How many grains start each second.' },
    { id: 'pitch', name: 'Pitch', min: -24, max: 24, default: 0, unit: 'st', group: 'Grains',
      description: 'On top of the note: a note of 60 plays the sample at its own pitch.' },
    { id: 'random', name: 'Random Pitch', min: 0, max: 12, default: 0, unit: 'st', group: 'Grains' },
    { id: 'window', name: 'Window', default: 0, options: [...WINDOWS],
      takes: 'shape', rate: 'k', group: 'Grains',
      description: 'The amplitude a grain is played through: one of these shapes, or one you draw.' },
    { id: 'spread', name: 'Spread', min: 0, max: 1, default: 0.5, group: 'Grains',
      description: 'How far grains are panned either way.' },
    { id: 'reverse', name: 'Reverse', min: 0, max: 1, default: 0, group: 'Grains',
      description: 'The share of grains that play backwards.' },
    { id: 'attack', name: 'Attack', min: 0, max: 10, default: 0.02, unit: 's', curve: 'pow', curveExp: 3, group: 'Amp', amp: 'attack' },
    { id: 'decay', name: 'Decay', min: 0, max: 10, default: 0.1, unit: 's', curve: 'pow', curveExp: 3, group: 'Amp', amp: 'decay' },
    { id: 'sustain', name: 'Sustain', min: 0, max: 1, default: 1, group: 'Amp', amp: 'sustain' },
    { id: 'release', name: 'Release', min: 0, max: 10, default: 0.3, unit: 's', curve: 'pow', curveExp: 3, group: 'Amp', amp: 'release' },
    { id: 'level', name: 'Level', min: 0, max: 1, default: 0.7, group: 'Amp' },
    { id: 'voices', name: 'Voices', min: 1, open: true, uiMax: GRAIN_VOICES_KNOB, legacyMax: 8, default: 4, step: 1, rate: 'k', ui: 'number', group: 'Amp' },
  ],
  figures: [
    {
      id: 'cloud',
      kind: 'sample',
      group: 'Source',
      description: 'The file, with the grains being read out of it: each as wide as the stretch it plays, in the shape of its window - drag across for the position, up and down for the spray.',
      params: { sample: 'sample', position: 'position', spray: 'spray', size: 'size', scan: 'scan', window: 'window' },
      drag: { x: 'position', y: 'spray' },
      // The sample is what the whole synth is made of, so its name heads the picture of it, in
      // the control that picks it - as a table heads the Wavetable's.
      subsumes: ['sample'],
    },
    {
      id: 'shape',
      kind: 'grain',
      group: 'Grains',
      description: 'One grain\'s amplitude across its own length.',
      params: { shape: 'window', size: 'size' },
      // The window control is drawn ON the picture of the window - the picture is what the
      // control means, and a name for it in a row of knobs underneath says the same thing worse.
      subsumes: ['shape'],
    },
    {
      id: 'env',
      kind: 'adsr',
      group: 'Amp',
      title: 'envelope',
      description: 'The note\'s envelope over the cloud.',
      params: { attack: 'attack', decay: 'decay', sustain: 'sustain', release: 'release' },
    },
  ],
  panel: { width: 760, rows: [['Source', 'Grains'], ['Amp']] },
  presets: GRANULAR_PRESETS,
});

class VoiceGrain {
  constructor() { this.on = false; this.pos = 0; this.from = 0; this.pan = 0; this.len = 1; this.at = 0; this.rate = 1; this.l = 1; this.r = 1; }
}

class GrainVoice {
  constructor(sampleRate, character, slot) {
    this.sampleRate = sampleRate;
    this.character = character;
    this.cv = new CharacterVoice(character, slot, 1);
    this.env = new Adsr(sampleRate);
    this.grains = Array.from({ length: MAX_GRAINS }, () => new VoiceGrain());
    this.note = -1;
    this.velocity = 1;
    this.age = 0;
    this.releasing = false;
    this.until = 0;
    this.scanned = 0;      // how far the scan has moved the position, in samples
    this.seed = 1;
  }

  get active() { return this.env.active; }

  random() {
    let x = this.seed; x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; this.seed = x;
    return x / 4294967296;
  }

  noteOn(note, velocity, seed) {
    this.note = note;
    this.velocity = velocity;
    this.releasing = false;
    this.seed = seed || 1;
    this.until = 0;
    this.scanned = 0;
    for (const g of this.grains) g.on = false;
    this.env.gateOn(true);
  }

  noteOff() { this.releasing = true; this.env.gateOff(); }

  process(outL, outR, count, offset, p, sample, drawn) {
    if (!this.env.active) return;
    this.env.setStages(p.attack, p.decay, p.sustain, p.release, -4, -4, -4);
    const sr = this.sampleRate;
    const data = sample?.data;
    const len = data ? data.length : 0;
    // The file's own rate against the context's: a sample read at one step a sample plays at its
    // recorded speed only when the two agree.
    const fileRate = sample ? sample.sampleRate / sr : 1;
    // The track's bend: the block's while it holds still, per sample while it moves (setBend).
    const bendA = p.bendA ?? null;
    let ratioBase = Math.pow(2, (this.note - 60 + p.pitch + (p.bend ?? 0)) / 12) * fileRate;
    // Character: the transposition's offset, moved per sample and read as a grain starts.
    const on = this.character.on;
    const cv = this.cv;
    let played = this.note + p.pitch + (p.bend ?? 0);
    const window = p.window;
    // A drawn window is a table rather than a formula (see drawnWindow).
    const table = drawn ?? null;
    for (let i = 0; i < count; i++) {
      if (bendA !== null) {
        const bend = bendA[offset + i];
        ratioBase = Math.pow(2, (this.note - 60 + p.pitch + bend) / 12) * fileRate;
        played = this.note + p.pitch + bend;
      }
      const env = this.env.next() * this.velocity;
      if (on) cv.tick(played);
      if (len > 0 && --this.until <= 0) {
        this.until = Math.max(1, Math.round((sr / p.density) * (0.8 + 0.4 * this.random())));
        const g = this.grains.find((x) => !x.on);
        if (g) {
          const spray = (this.random() * 2 - 1) * p.spray * len;
          const center = (p.position * len + this.scanned + spray + len * 4) % len;
          g.len = Math.max(32, Math.round(p.size * 0.001 * sr));
          const tune = on ? Math.pow(2, cv.cents[0] / 1200) : 1;
          g.rate = ratioBase * tune * Math.pow(2, (p.random * (this.random() * 2 - 1)) / 12);
          if (this.random() < p.reverse) g.rate = -g.rate;
          g.pos = center;
          g.from = center;
          g.at = 0;
          const pan = (this.random() * 2 - 1) * p.spread;
          g.pan = pan;
          g.l = Math.cos(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
          g.r = Math.sin(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
          g.on = true;
        }
      }
      // The scan moves through the file at the same speed whatever note is playing: the note
      // repitches the grains, not the journey through the sample.
      this.scanned += p.scan * fileRate;
      let l = 0;
      let r = 0;
      if (len > 0) {
        for (const g of this.grains) {
          if (!g.on) continue;
          const t = g.at / g.len;
          const w = table ? drawnWindow(table, t) : grainWindow(window, t);
          const pos = ((g.pos % len) + len) % len;
          const whole = Math.floor(pos);
          const frac = pos - whole;
          const b = (whole + 1) % len;
          const v = (data[whole] + (data[b] - data[whole]) * frac) * w;
          l += v * g.l;
          r += v * g.r;
          g.pos += g.rate;
          if (++g.at >= g.len) g.on = false;
        }
      }
      const g = env * (p.levelA ? p.levelA[offset + i] : p.level) * 0.5;
      outL[i] += l * g;
      outR[i] += r * g;
    }
  }
}

export class GranularSynth {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.samples = [];        // option index -> { data, sampleRate }
    this.shapes = [];         // option index -> a drawn window, sampled by the engine
    this.p = {
      sample: 0, position: 0.2, spray: 0.05, scan: 0, size: 120, density: 30, pitch: 0, random: 0,
      window: 0, spread: 0.5, reverse: 0, attack: 0.02, decay: 0.1, sustain: 1, release: 0.3, level: 0.7, levelA: null,
    };
    this.character = new Character(sampleRate);
    this.voices = Array.from({ length: 8 }, (_, i) => new GrainVoice(sampleRate, this.character, i)); // as the Wavetable's
    this.voiceCount = 4;
    this.clock = 0;
    this.seed = 7;
    this.events = [];
  }

  setParams(values) {
    const p = this.p;
    for (const key of Object.keys(p)) {
      if (key === 'levelA') continue;
      const v = values[key];
      if (v === undefined) continue;
      if (typeof v === 'number') { p[key] = v; if (key === 'level') p.levelA = null; }
      else if (v.length > 1) { p[key] = v[0]; if (key === 'level') p.levelA = v; }
      else if (v.length === 1) { p[key] = v[0]; if (key === 'level') p.levelA = null; }
    }
    p.window = Math.round(p.window);
    const voices = values.voices;
    const count = typeof voices === 'number' ? voices : voices?.[0];
    if (Number.isFinite(count)) this.voiceCount = Math.max(1, Math.round(count));
    // The voices are made as the count asks for them - there is no most - so a count past what is made
    // grows the list, once, at the new high mark.
    while (this.voices.length < this.voiceCount) this.voices.push(new GrainVoice(this.sampleRate, this.character, this.voices.length));
  }

  /** character()'s voice half: the engine's seed for this device, and the three amounts. */
  setCharacter(seed, drift, spread, tracking) { this.character.set(seed, drift, spread, tracking); }

  /** Keeps a drawn window in a window slot, for the grains to be played through. */
  loadShape(paramId, index, table) {
    if (paramId !== 'window' || !table?.length) return false;
    this.shapes[Math.max(0, Math.round(index))] = table;
    return true;
  }

  /** Keeps a loaded file, summed to one channel at its own rate, in a sample slot. */
  loadSample(paramId, index, payload) {
    if (paramId !== 'sample' || !payload?.channels?.length) return false;
    const chans = payload.channels;
    let data = chans[0];
    if (chans.length > 1) {
      data = new Float32Array(chans[0].length);
      for (const c of chans) for (let i = 0; i < data.length; i++) data[i] += c[i] / chans.length;
    }
    this.samples[Math.max(0, Math.round(index))] = { data, sampleRate: payload.sampleRate ?? this.sampleRate };
    return true;
  }

  /**
   * Where every sounding grain is in the sample and how loud it is, as shares of the whole - what
   * the panel draws over the waveform while a note is held.
   *
   * Reported rather than inferred, because there is nothing to infer it from: a grain's start is
   * a random draw inside the spray, and a picture that redrew the spray band would be a picture
   * of the settings rather than of the cloud they are making.
   */
  report() {
    const sample = this.samples[Math.round(this.p.sample)] ?? null;
    const len = sample?.data?.length ?? 0;
    if (!len) return null;
    const unit = (x) => (((x % len) + len) % len) / len;
    const grains = [];
    for (const v of this.voices) {
      if (!v.active) continue;
      for (const g of v.grains) {
        if (!g.on) continue;
        // Where it started, how far through its life it is, where it is panned, and the stretch
        // of the file it plays as a fraction of the file - backwards for a reversed grain. A
        // picture draws the grain as that stretch, so its Size and Spread are visible on it.
        grains.push([unit(g.from), g.at / g.len, g.pan, (g.len * g.rate) / len]);
        if (grains.length >= REPORTED_GRAINS) return { grains };
      }
    }
    return { grains };
  }

  queueNoteOn(note, velocity, offset = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 1, note, velocity }); }
  queueNoteOff(note, offset = 0) { this.events.push({ at: Math.max(0, offset | 0), kind: 0, note }); }

  /**
   * The track's .bend(), in semitones: read as each grain starts, so a block of values (a bend
   * something is moving) is read per sample, at each grain's own start.
   */
  setBend(bend) {
    const semitones = typeof bend === 'number' ? bend : bend?.[0];
    this.p.bend = Number.isFinite(semitones) ? semitones : 0;
    this.p.bendA = typeof bend === 'number' || !bend?.length ? null : bend;
  }

  allNotesOff() {
    this.events.length = 0;
    for (const v of this.voices) if (v.active) v.noteOff();
  }

  get activeVoices() { return this.voices.filter((v) => v.active).length; }

  allocate(note) {
    let free = null; let oldestReleasing = null; let oldest = null;
    for (let i = 0; i < this.voiceCount; i++) {
      const v = this.voices[i];
      if (v.active && v.note === note && !v.releasing) return v;
      if (!v.active) { if (!free) free = v; continue; }
      if (v.releasing && (!oldestReleasing || v.age < oldestReleasing.age)) oldestReleasing = v;
      if (!oldest || v.age < oldest.age) oldest = v;
    }
    return free ?? oldestReleasing ?? oldest ?? this.voices[0];
  }

  process(outL, outR, count) {
    const events = this.events;
    if (events.length > 1) events.sort((a, b) => a.at - b.at);
    const sample = this.samples[Math.round(this.p.sample)] ?? null;
    const drawn = this.shapes[Math.round(this.p.window)] ?? null;
    let at = 0;
    let next = 0;
    while (at < count) {
      while (next < events.length && events[next].at <= at) {
        const e = events[next++];
        if (e.kind === 1) {
          const voice = this.allocate(e.note);
          voice.age = this.clock++;
          voice.noteOn(e.note, e.velocity, (this.seed = (this.seed * 1664525 + 1013904223) >>> 0));
          if (this.character.on) voice.cv.noteOn(e.note + this.p.pitch + (this.p.bendA ? this.p.bendA[at] : (this.p.bend ?? 0)));
        } else {
          for (const v of this.voices) if (v.active && v.note === e.note && !v.releasing) v.noteOff();
        }
      }
      const until = next < events.length ? Math.min(count, events[next].at) : count;
      const n = until - at;
      if (n > 0) {
        const l = at === 0 && n === outL.length ? outL : outL.subarray(at, at + n);
        const r = at === 0 && n === outR.length ? outR : outR.subarray(at, at + n);
        for (const v of this.voices) if (v.active) v.process(l, r, n, at, this.p, sample, drawn);
      }
      at = until;
    }
    if (next >= events.length) events.length = 0;
    else this.events = events.slice(next).map((e) => ({ ...e, at: Math.max(0, e.at - count) }));
  }
}
