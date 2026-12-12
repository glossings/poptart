// Measures the Choir synth's singers from recordings of real ones, and writes what it measured as
// tables both engines read.
//
//   node build/choir/measure-singers.mjs <folder of VocalSet long tones>
//
// The folder holds VocalSet's held notes, as the dataset names them: <singer>_long_straight_<vowel>.wav
// and <singer>_long_pp_<vowel>.wav, for every singer the Choir uses and the vowels a e i o u.
// VocalSet (https://zenodo.org/records/1442513) is under CC BY 4.0; the recordings are not in this
// repository, only the measurements below, which are credited in THIRD-PARTY-NOTICES.md.
//
// WHAT IS MEASURED, per singer, per vowel, for a normal and a soft dynamic:
//
//   - the spectral envelope of the voice: the level of every harmonic of every steady stretch of
//     every held note, binned by frequency into sixths of an octave from 60 Hz to 12 kHz. Each
//     harmonic is read over eight periods of the note, so a singer's vibrato barely moves it
//     while it is read: over a longer window a high harmonic slides back and forth and reads low,
//     which makes a vibrato take sound darker than it is.
//   - the breath: the level between the harmonics, read over a 4096-point window, which is fine
//     enough to fall between them. The breath a harmonic's shorter window picks up along with it
//     is taken back out of the harmonic's level, so breath is not counted twice.
//
// and per singer, from the normal takes, the small movements of pitch and level that a held
// note has: cents and decibels away from a half-second running median. Readings more than 30
// cents out are the pitch tracker slipping, not the singer, and are dropped.
//
// Writes src/devices/choir-data.mjs and ../osc-engine/native/devices/own/dsp/choir-data.h. Both
// are committed, so a build needs neither the recordings nor this script.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webEngine = path.join(here, '..', '..');
const OUT_JS = path.join(webEngine, 'src', 'devices', 'choir-data.mjs');
const OUT_H = path.join(webEngine, '..', 'osc-engine', 'native', 'devices', 'own', 'dsp', 'choir-data.h');

/** The singers, by section from the lowest, in the order a section hands them to a note. */
const SECTIONS = [
  ['bass', ['m8', 'm4', 'm10', 'm1', 'm5', 'm6']],
  ['tenor', ['m2', 'm3', 'm11', 'm7', 'm9']],
  ['alto', ['f5', 'f8', 'f7', 'f6']],
  ['soprano', ['f1', 'f2', 'f3', 'f4', 'f9']],
];
const VOWELS = ['a', 'e', 'i', 'o', 'u'];
const DYNAMICS = ['straight', 'pp'];

/** The envelope's bins: sixths of an octave from 60 Hz, up to 12 kHz. */
const BIN_BASE = 60;
const BINS_PER_OCTAVE = 6;
const BINS = Math.floor(BINS_PER_OCTAVE * Math.log2(12000 / BIN_BASE)) + 1;

/** The analysis hop, and the wobble curves' hop: every second analysis frame. */
const HOP = 256;
const MOTION_DECIMATE = 2;
/** The most of a wobble curve kept, in its own frames: about twelve seconds. */
const MOTION_FRAMES = 1024;
/** Readings further out than this are the tracker, not the singer. */
const MOTION_CENTS_LIMIT = 30;

function readWav(file) {
  const b = fs.readFileSync(file);
  let p = 12;
  let fmt = null;
  let data = null;
  while (p < b.length - 8) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (id === 'fmt ') fmt = { format: b.readUInt16LE(p + 8), channels: b.readUInt16LE(p + 10), rate: b.readUInt32LE(p + 12), bits: b.readUInt16LE(p + 22) };
    if (id === 'data') data = b.subarray(p + 8, p + 8 + size);
    p += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error(`${file}: not a WAV file this reads`);
  const width = fmt.bits / 8;
  const frames = Math.floor(data.length / width / fmt.channels);
  const x = new Float64Array(frames);
  for (let i = 0; i < frames; i++) {
    let s = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const o = (i * fmt.channels + c) * width;
      if (fmt.format === 3) s += data.readFloatLE(o);
      else if (fmt.bits === 16) s += data.readInt16LE(o) / 32768;
      else if (fmt.bits === 24) s += data.readIntLE(o, 3) / 8388608;
      else s += data.readInt32LE(o) / 2147483648;
    }
    x[i] = s / fmt.channels;
  }
  return { x, rate: fmt.rate };
}

/** YIN over one frame: the pitch, and how aperiodic the frame is (0 is a perfect period). */
function yin(x, start, width, rate) {
  const tauMax = Math.floor(rate / 70);
  const tauMin = Math.floor(rate / 1100);
  if (start + width + tauMax >= x.length) return [0, 1];
  const d = new Float64Array(tauMax + 1);
  for (let t = 1; t <= tauMax; t++) {
    let s = 0;
    for (let i = 0; i < width; i++) { const v = x[start + i] - x[start + i + t]; s += v * v; }
    d[t] = s;
  }
  const c = new Float64Array(tauMax + 1);
  c[0] = 1;
  let run = 0;
  for (let t = 1; t <= tauMax; t++) { run += d[t]; c[t] = run > 0 ? (d[t] * t) / run : 1; }
  let tau = -1;
  for (let t = tauMin; t < tauMax; t++) {
    if (c[t] < 0.12) { while (t + 1 < tauMax && c[t + 1] < c[t]) t++; tau = t; break; }
  }
  if (tau < 0) return [0, 1];
  const a = c[tau - 1];
  const b = c[tau];
  const g = c[tau + 1];
  const shift = (a - g) / (2 * (a - 2 * b + g)) || 0;
  return [rate / (tau + shift), b];
}

const windows = new Map();
/** A Blackman-Harris window of `n` points, and its sum. */
function blackmanHarris(n) {
  if (!windows.has(n)) {
    const w = new Float64Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      w[i] = 0.35875 - 0.48829 * Math.cos(2 * Math.PI * t) + 0.14128 * Math.cos(4 * Math.PI * t) - 0.01168 * Math.cos(6 * Math.PI * t);
      sum += w[i];
    }
    windows.set(n, { w, sum });
  }
  return windows.get(n);
}

/** The amplitude of a sine at `hz` in `n` samples from `start`: a full-scale sine reads 1. */
function amplitudeAt(x, start, n, hz, rate) {
  const { w, sum } = blackmanHarris(n);
  const step = (2 * Math.PI * hz) / rate;
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const v = x[start + i] * w[i];
    re += v * Math.cos(step * i);
    im -= v * Math.sin(step * i);
  }
  return (2 * Math.hypot(re, im)) / sum;
}

/** Every analysis frame's level and pitch, and which of them are steady. */
function track(x, rate) {
  const width = Math.round(rate * 0.025);
  const frames = [];
  let loudest = 0;
  for (let s = 0; s + width * 3 < x.length; s += HOP) {
    let e = 0;
    for (let i = 0; i < width; i++) e += x[s + i] * x[s + i];
    const rms = Math.sqrt(e / width);
    loudest = Math.max(loudest, rms);
    const [f0, aperiodic] = rms > 1e-4 ? yin(x, s, width, rate) : [0, 1];
    frames.push({ s, rms, f0, aperiodic });
  }
  // Steady: pitched, loud enough, and within 40 cents of the median of the 0.3 s around it.
  const half = Math.round((0.15 * rate) / HOP);
  const steady = [];
  for (let i = half; i < frames.length - half; i++) {
    const f = frames[i];
    if (!f.f0 || f.rms < loudest * 0.18 || f.aperiodic > 0.2) continue;
    const near = frames.slice(i - half, i + half).map((q) => q.f0).filter(Boolean).sort((a, b) => a - b);
    if (near.length < half * 1.6) continue;
    const median = near[near.length >> 1];
    if (Math.abs(1200 * Math.log2(f.f0 / median)) > 40) continue;
    steady.push(f);
  }
  return { frames, steady };
}

const NOISE_WINDOW = 4096;

/** One take's harmonic and breath readings, as [frequency, dB] pairs. */
function spectrum(x, rate, steady) {
  const harmonics = [];
  const breath = [];
  // Every eighth steady frame is plenty.
  for (let k = 0; k < steady.length; k += 8) {
    const f = steady[k];
    const start = f.s - NOISE_WINDOW / 2 + 300;
    if (start < 0 || start + NOISE_WINDOW >= x.length) continue;
    const f0 = f.f0;
    const short = Math.min(NOISE_WINDOW, 2 * Math.round((4 * rate) / f0));
    for (let h = 1; h * f0 < 11000; h++) {
      let a = amplitudeAt(x, start + (NOISE_WINDOW - short) / 2, short, h * f0, rate);
      if (h * f0 > 1500) {
        const n = amplitudeAt(x, start, NOISE_WINDOW, (h + 0.5) * f0, rate);
        breath.push([(h + 0.5) * f0, 20 * Math.log10(n + 1e-9)]);
        // Noise reads as 1/N of the window, so the short window holds more of it than the long.
        a = Math.sqrt(Math.max(a * a * 0.05, a * a - n * n * (NOISE_WINDOW / short)));
      }
      harmonics.push([h * f0, 20 * Math.log10(a + 1e-9)]);
    }
  }
  return { harmonics, breath };
}

/** Readings into the envelope's bins: the 60th percentile of each, gaps filled, lightly smoothed. */
function envelope(readings) {
  const bins = Array.from({ length: BINS }, () => []);
  for (const [hz, db] of readings) {
    const i = Math.round(BINS_PER_OCTAVE * Math.log2(hz / BIN_BASE));
    if (i >= 0 && i < BINS) bins[i].push(db);
  }
  const env = bins.map((b) => (b.length >= 3 ? b.sort((p, q) => p - q)[Math.floor(b.length * 0.6)] : null));
  const known = env.map((v, i) => (v === null ? -1 : i)).filter((i) => i >= 0);
  if (known.length === 0) throw new Error('no readings to make an envelope from');
  for (let i = 0; i < BINS; i++) {
    if (env[i] !== null) continue;
    const lo = known.filter((k) => k < i).pop();
    const hi = known.find((k) => k > i);
    if (lo === undefined) env[i] = env[hi] - 6 * (hi - i);
    else if (hi === undefined) env[i] = env[lo] - 3 * (i - lo);
    else env[i] = env[lo] + ((env[hi] - env[lo]) * (i - lo)) / (hi - lo);
  }
  return env.map((v, i) => (env[Math.max(0, i - 1)] + 2 * v + env[Math.min(BINS - 1, i + 1)]) / 4);
}

/** A take's wobble: cents and decibels from a half-second running median, where it is steady. */
function wobble(frames, rate) {
  const cents = [];
  const db = [];
  const m = Math.round((0.25 * rate) / HOP);
  for (let i = m; i < frames.length - m; i++) {
    let ok = true;
    for (let j = i - m; j <= i + m; j += 4) if (!frames[j].f0 || frames[j].aperiodic > 0.25) { ok = false; break; }
    if (!ok) continue;
    const around = frames.slice(i - m, i + m + 1);
    const f = around.map((q) => Math.log2(q.f0)).sort((a, b) => a - b)[m];
    const l = around.map((q) => Math.log10(q.rms)).sort((a, b) => a - b)[m];
    const c = 1200 * (Math.log2(frames[i].f0) - f);
    if (Math.abs(c) >= MOTION_CENTS_LIMIT) continue;
    cents.push(c);
    db.push(Math.max(-6, Math.min(6, 20 * (Math.log10(frames[i].rms) - l))));
  }
  const smooth = (a) => a.map((v, i) => (a[Math.max(0, i - 1)] + 2 * v + a[Math.min(a.length - 1, i + 1)]) / 4);
  const down = (a) => {
    const out = [];
    for (let i = 0; i + MOTION_DECIMATE <= a.length && out.length < MOTION_FRAMES; i += MOTION_DECIMATE) {
      let s = 0;
      for (let k = 0; k < MOTION_DECIMATE; k++) s += a[i + k];
      out.push(s / MOTION_DECIMATE);
    }
    return out;
  };
  return { cents: down(smooth(cents)), db: down(smooth(db)) };
}

function main() {
  const folder = process.argv[2];
  if (!folder) {
    console.error('usage: node build/choir/measure-singers.mjs <folder of VocalSet long tones>');
    process.exit(1);
  }
  const singers = SECTIONS.flatMap(([section, ids]) => ids.map((id) => ({ id, section })));
  const env = [];     // [singer][dynamic][vowel][harmonics | breath][bin], in tenths of a dB
  const motion = [];  // [singer] { cents (quarter cents), db (twentieths of a dB) }
  let rate = 0;
  for (const { id } of singers) {
    let longest = null;
    for (const dynamic of DYNAMICS) {
      for (const vowel of VOWELS) {
        const file = path.join(folder, `${id}_long_${dynamic}_${vowel}.wav`);
        const { x, rate: r } = readWav(file);
        if (rate && r !== rate) throw new Error(`${file}: ${r} Hz, the others are ${rate} Hz`);
        rate = r;
        const { frames, steady } = track(x, r);
        const { harmonics, breath } = spectrum(x, r, steady);
        const h = envelope(harmonics);
        const b = envelope(breath);
        // Each envelope is kept relative to its own loudest bin; the breath keeps its distance.
        const top = Math.max(...h);
        env.push(h.map((v) => Math.round((v - top) * 10)), b.map((v) => Math.round((v - top) * 10)));
        if (dynamic === 'straight') {
          const w = wobble(frames, r);
          if (!longest || w.cents.length > longest.cents.length) longest = w;
        }
        console.log(`${id} ${dynamic} ${vowel}: ${harmonics.length} harmonic readings, ${breath.length} breath`);
      }
    }
    motion.push({
      cents: longest.cents.map((c) => Math.max(-127, Math.min(127, Math.round(c * 4)))),
      db: longest.db.map((d) => Math.max(-127, Math.min(127, Math.round(d * 20)))),
    });
  }
  const motionHop = (HOP * MOTION_DECIMATE) / rate;
  write(singers, env, motion, motionHop);
}

const rows = (values, per = 24) => {
  const out = [];
  for (let i = 0; i < values.length; i += per) out.push(values.slice(i, i + per).join(', '));
  return out;
};

function write(singers, env, motion, motionHop) {
  const flat = env.flat();
  const offsets = [];
  let at = 0;
  for (const m of motion) { offsets.push(at); at += m.cents.length; }
  const cents = motion.flatMap((m) => m.cents);
  const db = motion.flatMap((m) => m.db);
  const sections = SECTIONS.map(([name, ids]) => `'${name}'`).join(', ');
  const header = `// GENERATED by build/choir/measure-singers.mjs - do not edit.
//
// The Choir synth's singers, measured from VocalSet (CC BY 4.0, see THIRD-PARTY-NOTICES.md):
// each singer's spectral envelope and breath for five vowels at two dynamics, and the small
// movements of pitch and level in their held notes.`;
  const js = `${header}

/** The singers, lowest section first: each one's VocalSet id and section. */
export const CHOIR_SINGERS = Object.freeze([
${singers.map((s) => `  Object.freeze({ id: '${s.id}', section: '${s.section}' }),`).join('\n')}
]);
/** The sections, lowest first. */
export const CHOIR_SECTIONS = Object.freeze([${sections}]);
/** The envelopes' bins: the first one's frequency in Hz, and how many to an octave. */
export const CHOIR_BIN_BASE = ${BIN_BASE};
export const CHOIR_BINS_PER_OCTAVE = ${BINS_PER_OCTAVE};
export const CHOIR_BINS = ${BINS};
/** The vowels, in the order the tables hold them; the dynamics likewise. */
export const CHOIR_VOWELS = Object.freeze([${VOWELS.map((v) => `'${v}'`).join(', ')}]);
export const CHOIR_DYNAMICS = ${DYNAMICS.length};
/**
 * The envelopes in tenths of a decibel, each relative to its own loudest bin: singer, then
 * dynamic (normal, soft), then vowel, then the harmonics' envelope followed by the breath's.
 */
export const CHOIR_ENV = Int16Array.from([
${rows(flat).map((r) => `  ${r},`).join('\n')}
]);
/** The wobble curves' hop in seconds, and where each singer's curve starts and how long it is. */
export const CHOIR_MOTION_HOP = ${motionHop};
export const CHOIR_MOTION_START = Int32Array.from([${offsets.join(', ')}]);
export const CHOIR_MOTION_LENGTH = Int32Array.from([${motion.map((m) => m.cents.length).join(', ')}]);
/** Pitch in quarter cents. */
export const CHOIR_MOTION_CENTS = Int8Array.from([
${rows(cents, 32).map((r) => `  ${r},`).join('\n')}
]);
/** Level in twentieths of a decibel. */
export const CHOIR_MOTION_DB = Int8Array.from([
${rows(db, 32).map((r) => `  ${r},`).join('\n')}
]);
`;
  const h = `${header}

#pragma once
#include <cstdint>

namespace pd_own {
namespace choir_data {

constexpr int kSingers = ${singers.length};
/** Each singer's section, 0 the lowest (${SECTIONS.map(([n]) => n).join(', ')}). */
constexpr int kSection[kSingers] = { ${singers.map((s) => SECTIONS.findIndex(([n]) => n === s.section)).join(', ')} };
constexpr int kSections = ${SECTIONS.length};
constexpr double kBinBase = ${BIN_BASE};
constexpr double kBinsPerOctave = ${BINS_PER_OCTAVE};
constexpr int kBins = ${BINS};
constexpr int kVowels = ${VOWELS.length};
constexpr int kDynamics = ${DYNAMICS.length};

constexpr int16_t kEnv[] = {
${rows(flat).map((r) => `  ${r},`).join('\n')}
};

constexpr double kMotionHop = ${motionHop};
constexpr int kMotionStart[kSingers] = { ${offsets.join(', ')} };
constexpr int kMotionLength[kSingers] = { ${motion.map((m) => m.cents.length).join(', ')} };
constexpr int8_t kMotionCents[] = {
${rows(cents, 32).map((r) => `  ${r},`).join('\n')}
};
constexpr int8_t kMotionDb[] = {
${rows(db, 32).map((r) => `  ${r},`).join('\n')}
};

}  // namespace choir_data
}  // namespace pd_own
`;
  fs.writeFileSync(OUT_JS, js);
  fs.writeFileSync(OUT_H, h);
  console.log(`wrote ${path.relative(process.cwd(), OUT_JS)} and ${path.relative(process.cwd(), OUT_H)}`);
}

main();
