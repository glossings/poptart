// poptart's own devices, on both engines, over the same audio.
//
// THIS IS THE GUARANTEE FOR THE HALF OF THE PORT THAT IS WRITTEN TWICE. The ported modules
// (Plaits, Clouds, Galactic, ...) are one C++ source compiled for WebAssembly and for scsynth, so
// they cannot drift. poptart's own devices could not be done that way - their DSP was written in
// JavaScript, for an AudioWorklet, and a server cannot run a worklet - so there are two
// implementations of each, and what holds them together is this: the browser's processor and the
// compiled device are played the same input with the same controls, and the output is compared
// sample by sample.
//
// A change to one side that is not a change to the other fails here, which is the whole point.
// When it does fail, the two to look at are named in the message: the device's .mjs under
// web-engine/src/devices and its .cc under osc-engine/native/devices/own.
//
// Needs a compiler and nothing else: the harness links the devices, the ABI and a generated
// registry, none of which includes a SuperCollider header. Where there is no clang++ the test
// skips rather than fails, as the sclang tests do.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import { ownDevices, ownIdsSource, registrySource } from '../web-engine/build/devices/native.mjs';
import { DSP_FLAGS, compiler as cxx, exeName, linkFlags, targetFlags } from '../web-engine/build/devices/toolchain.mjs';
import { denormalize } from '../web-engine/src/descriptor.mjs';
import { FilterProcessor } from '../web-engine/src/devices/filter.mjs';
import { DRIVEN_MODES, FILTER_MODES } from '../web-engine/src/dsp/filters.mjs';
import { EqProcessor } from '../web-engine/src/devices/eq.mjs';
import { CrushProcessor } from '../web-engine/src/devices/crush.mjs';
import { GritProcessor } from '../web-engine/src/devices/grit.mjs';
import { OverdriveProcessor } from '../web-engine/src/devices/overdrive.mjs';
import { CompressorProcessor } from '../web-engine/src/devices/compressor.mjs';
import { DistortProcessor } from '../web-engine/src/devices/distort.mjs';
import { LimiterProcessor } from '../web-engine/src/devices/limiter.mjs';
import { MultibandProcessor } from '../web-engine/src/devices/multiband.mjs';
import { ReverbProcessor } from '../web-engine/src/devices/reverb.mjs';
import { FreqShiftProcessor } from '../web-engine/src/devices/freqshift.mjs';
import { VocalShiftProcessor } from '../web-engine/src/devices/vocalshift.mjs';
import { ChorusProcessor } from '../web-engine/src/devices/chorus.mjs';
import { FlangerProcessor } from '../web-engine/src/devices/flanger.mjs';
import { PhaserProcessor } from '../web-engine/src/devices/phaser.mjs';
import { DelayProcessor } from '../web-engine/src/devices/delay.mjs';
import { GrainEchoProcessor } from '../web-engine/src/devices/grainecho.mjs';
import { StutterProcessor } from '../web-engine/src/devices/stutter.mjs';
import { LooperProcessor } from '../web-engine/src/devices/looper.mjs';
import { DuckerProcessor } from '../web-engine/src/devices/ducker.mjs';
import { FmSynth } from '../web-engine/src/devices/fmsynth.mjs';
import { WavetableSynth } from '../web-engine/src/devices/wavetable.mjs';
import { GranularSynth } from '../web-engine/src/devices/granular.mjs';
import { NoiseSynth } from '../web-engine/src/devices/noise.mjs';
import { FormantSynth } from '../web-engine/src/devices/formant.mjs';
import { AdditiveSynth } from '../web-engine/src/devices/additive.mjs';
import { ANALOG, ANALOG_FILTER_TYPES, AnalogSynth } from '../web-engine/src/devices/analog.mjs';
import { KickSynth } from '../web-engine/src/devices/kick.mjs';
import { parseShapePoints, sampleShapeTable } from '../pattern-core/src/shape.mjs';
import { HatSynth } from '../web-engine/src/devices/hat.mjs';
import { DrumSynth } from '../web-engine/src/devices/drum.mjs';
import { KIT_FIELDS, KitSynth } from '../web-engine/src/devices/kit.mjs';
import { PluckSynth } from '../web-engine/src/devices/pluck.mjs';
import { AcidSynth } from '../web-engine/src/devices/acid.mjs';
import { DRONE_CHORDS, DRONE_DELAY_MODES, DroneSynth } from '../web-engine/src/devices/drone.mjs';
import { LpgProcessor } from '../web-engine/src/devices/lpg.mjs';
import { CrossoverProcessor } from '../web-engine/src/devices/crossover.mjs';
import { CharacterProcessor } from '../web-engine/src/devices/character.mjs';
import { FilterbankProcessor } from '../web-engine/src/devices/filterbank.mjs';
import { ResonatorProcessor } from '../web-engine/src/devices/resonator.mjs';
import { SpringProcessor } from '../web-engine/src/devices/spring.mjs';
import { parseScaleName } from '../pattern-core/src/notes.mjs';
import { IR_NAMES, bufferFromChannels, synthesizeImpulse } from '../web-engine/src/devices/builtins.mjs';
import { Biquad, BIQUAD_TYPES } from '../web-engine/src/dsp/biquad.mjs';
import { KeylockPlayer, KeylockVoice } from '../web-engine/src/dsp/keylock.mjs';
import { SPECTRUM_BAND_FREQS } from '../web-engine/src/engine/analysis.mjs';
import { readReport } from './native-devices.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_DIR = path.join(here, 'native', 'devices');
// POPTART_PARITY_WORK moves the build somewhere else, for two runs at once in one checkout.
const WORK = process.env.POPTART_PARITY_WORK || path.join(here, '..', 'web-engine', '.pack-cache', 'devices', 'native', 'parity');

const SAMPLE_RATE = 48000;
const BLOCK = 128;

/** The browser-side processor for each device the harness can be asked for. */
const PROCESSORS = {
  Filter: FilterProcessor,
  EQ: EqProcessor,
  Crush: CrushProcessor,
  Grit: GritProcessor,
  Overdrive: OverdriveProcessor,
  Compressor: CompressorProcessor,
  Distort: DistortProcessor,
  Limiter: LimiterProcessor,
  Multiband: MultibandProcessor,
  Reverb: ReverbProcessor,
  FreqShift: FreqShiftProcessor,
  VocalShift: VocalShiftProcessor,
  Chorus: ChorusProcessor,
  Flanger: FlangerProcessor,
  Phaser: PhaserProcessor,
  Delay: DelayProcessor,
  GrainEcho: GrainEchoProcessor,
  Stutter: StutterProcessor,
  Looper: LooperProcessor,
  Ducker: DuckerProcessor,
  FM: FmSynth,
  Wavetable: WavetableSynth,
  Granular: GranularSynth,
  Noise: NoiseSynth,
  Formant: FormantSynth,
  Additive: AdditiveSynth,
  Analog: AnalogSynth,
  Kick: KickSynth,
  Hat: HatSynth,
  Drum: DrumSynth,
  Kit: KitSynth,
  Pluck: PluckSynth,
  Acid: AcidSynth,
  Drone: DroneSynth,
  LPG: LpgProcessor,
  Crossover: CrossoverProcessor,
  Character: CharacterProcessor,
  Filterbank: FilterbankProcessor,
  Resonator: ResonatorProcessor,
  Spring: SpringProcessor,
  // Convolver is deliberately not here: there is no JavaScript processor for it to be compared
  // against, because in the browser it IS a ConvolverNode. It has a test of its own at the end
  // of this file, against Chromium's documented behavior.
};

/** The devices whose browser side is a stock Web Audio node rather than a processor of ours. */
const STOCK_NODES = new Set(['Convolver']);

/** How many channels a device takes in (its own pair, and a key's) and puts out (every pair). */
const inChannelsOf = (descriptor) => (descriptor.sidechain || descriptor.channels.key ? 4 : 2);
const outChannelsOf = (descriptor) => 2 * (descriptor.channels.outputs ?? 1);

// ---- the harness ------------------------------------------------------------------------------

function haveCompiler() {
  return spawnSync(cxx(), ['--version'], { stdio: 'ignore' }).status === 0;
}

/**
 * Builds the harness, with the same flags the shipped extension is built with.
 *
 * The flags matter: -O3 -ffast-math is what the devices are compiled with for real, so testing
 * them compiled any other way would be testing something nobody runs.
 *
 * Built once per run, before the tests: each source is its own object, compiled in parallel and
 * kept until it or a header changes, so a run after a one-device edit compiles one file.
 */
async function compileHarness(devices) {
  const objDir = path.join(WORK, 'obj');
  fs.mkdirSync(objDir, { recursive: true });
  const ids = path.join(WORK, 'pd-own-ids.h');
  const registry = path.join(WORK, 'pd-own-registry.cc');
  writeIfChanged(ids, ownIdsSource(devices));
  writeIfChanged(registry, registrySource(devices.map((d) => d.device)));
  const binary = path.join(WORK, exeName('harness'));
  const sources = [
    ...devices.map((d) => d.file),
    path.join(NATIVE_DIR, 'pd-device.cc'),
    path.join(NATIVE_DIR, 'own', 'harness.cc'),
    registry,
  ];
  // The platform's own flags as well (toolchain.mjs): on Windows those are what make the MSVC
  // headers spell M_PI and the runtime the shipped DLL links. No -arch: the machine's own.
  const target = targetFlags().filter((f) => f !== '-fPIC');
  const headers = Math.max(fs.statSync(ids).mtimeMs, newestHeader(NATIVE_DIR));
  const objectOf = (src) => path.join(objDir, `${path.relative(NATIVE_DIR, src).startsWith('..') ? path.basename(src) : path.relative(NATIVE_DIR, src).replace(/[\\/]/g, '_')}.o`);
  const stale = sources.filter((src) => {
    const obj = objectOf(src);
    return !fs.existsSync(obj) || fs.statSync(obj).mtimeMs <= Math.max(fs.statSync(src).mtimeMs, headers);
  });
  const queue = [...stale];
  const worker = async () => {
    for (let src = queue.shift(); src; src = queue.shift()) {
      await execFileAsync(cxx(), [...DSP_FLAGS, ...target, '-I', NATIVE_DIR, '-I', WORK, '-c', src, '-o', objectOf(src)]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(os.availableParallelism(), queue.length) }, worker));
  const objects = sources.map(objectOf);
  const newest = Math.max(...objects.map((f) => fs.statSync(f).mtimeMs));
  if (fs.existsSync(binary) && fs.statSync(binary).mtimeMs > newest) return binary;
  const link = process.platform === 'win32' ? linkFlags({ out: binary }).filter((f) => !['-shared', '-Wl,/noimplib'].includes(f)) : ['-o', binary];
  await execFileAsync(cxx(), [...DSP_FLAGS, ...target, ...objects, ...link]);
  return binary;
}

/** Writes `text` only when it differs, so an unchanged file keeps its time and its objects stay. */
function writeIfChanged(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
  fs.writeFileSync(file, text, 'utf8');
}

/** The latest change to any header under `dir`: a header edit makes every object stale. */
function newestHeader(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && /\.(h|hpp)$/.test(entry.name)) newest = Math.max(newest, fs.statSync(path.join(entry.parentPath, entry.name)).mtimeMs);
  }
  return newest;
}

let harness = null;
/** The harness built before the tests ran (see compileHarness). */
function buildHarness() {
  return harness;
}

/** One device's output: the values in real units, the input, and what comes back. */
function runNative(binary, { id, values, input, frames, notes = [], bpm = 120, keyed = null, samples = [], moving = [], shapes = [], report = null, outs = 2, loop = null, extra = [], character = null }) {
  const stdin = Buffer.alloc(values.length * 4 + input.length * 4);
  for (let i = 0; i < values.length; i++) stdin.writeFloatLE(Math.fround(values[i]), i * 4);
  for (let i = 0; i < input.length; i++) stdin.writeFloatLE(input[i], values.length * 4 + i * 4);
  const args = [id, String(SAMPLE_RATE), String(frames), String(BLOCK), String(bpm)];
  if (keyed !== null) args.push('-k', keyed ? '1' : '0');
  if (loop !== null) args.push('-L', String(loop));
  for (const one of samples) args.push('-S', `${one.param}:${one.slot}:${one.rate}:${one.channels ?? 1}:${one.frameLength ?? 0}:${one.file}`);
  for (const one of shapes) args.push('-H', `${one.param}:${one.slot}:${one.file}`);
  if (report) args.push('-R', report);
  // A note marked to slide is `:1` on the end, as /noteOn's third number says it.
  for (const n of notes) args.push('-n', `${n.frame}:${n.note}:${n.velocity}${n.slide ? ':1' : ''}`);
  for (const one of moving) args.push('-A', `${one.param}:${one.file}`);
  if (character) args.push('-C', `${character.seed >>> 0}:${character.drift}:${character.spread}:${character.tracking}`);
  args.push(...extra);
  const run = spawnSync(binary, args, { input: stdin, maxBuffer: 1 << 28 });
  assert.equal(run.status, 0, `${id}: the harness failed - ${run.stderr?.toString()}`);
  const out = new Float32Array(frames * outs);
  for (let i = 0; i < out.length; i++) out[i] = run.stdout.readFloatLE(i * 4);
  return out;
}

/** A device's outputs for one block, as the effects worklet hands them over: the first pair, then the rest. */
function blockOutputs(descriptor) {
  return Array.from({ length: descriptor.channels.outputs ?? 1 }, () => [new Float32Array(BLOCK), new Float32Array(BLOCK)]);
}

/** Runs one block of an effect and writes every output pair, interleaved, into `out` at `at`. */
function processBlock(fx, descriptor, inputs, n, params, key, at, out) {
  const outputs = blockOutputs(descriptor);
  fx.process(inputs, outputs[0], n, params, key, at / SAMPLE_RATE, outputs.length > 1 ? outputs.slice(1) : null);
  const width = outputs.length * 2;
  for (let i = 0; i < n; i++) {
    outputs.forEach((pair, k) => {
      out[(at + i) * width + 2 * k] = pair[0][i];
      out[(at + i) * width + 2 * k + 1] = pair[1][i];
    });
  }
}

/**
 * The same run through the browser's own processor, block by block as a worklet would.
 *
 * An instrument has a different surface from an effect - setParams, queueNoteOn, setBend and a
 * process that is handed its two output channels - exactly as the two worklets that host them do
 * (web-engine/src/worklets), so this stands in for both.
 */
function runBrowser(descriptor, { values, input, frames, notes = [], bpm = 120, channels = 2, keyed = true, load = null, shapes = [], onDone = null, loop = null, character = null }) {
  if (descriptor.kind === 'synth') return runBrowserSynth(descriptor, { values, frames, notes, bpm, load, shapes, onDone, character });
  const Processor = PROCESSORS[descriptor.id];
  const fx = new Processor(SAMPLE_RATE);
  if (load) fx.loadSample(load.param, load.slot, { channels: load.channels ?? [load.data], sampleRate: load.rate, frameLength: load.frameLength || null });
  for (const one of shapes) fx.loadShape(one.param, one.slot, one.table);
  if (typeof fx.setTempo === 'function') fx.setTempo(bpm, 0);
  if (loop !== null) fx.setLoop(loop);
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * outChannelsOf(descriptor));
  const inputs = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  // A sidechained device is handed its key as a second input, exactly as the browser's host
  // hands it one: `inputs[1]` of the worklet node, which is a pair of its own.
  const key = channels >= 4 && keyed ? [new Float32Array(BLOCK), new Float32Array(BLOCK)] : null;
  let nextNote = 0;
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    while (nextNote < notes.length && notes[nextNote].frame < at + n) {
      const one = notes[nextNote++];
      // At the note's own time: the processor places it inside the block itself.
      if (one.velocity > 0) fx.noteOn?.(one.note, one.velocity, one.frame / SAMPLE_RATE);
      else fx.noteOff?.(one.note, one.frame / SAMPLE_RATE);
    }
    for (let i = 0; i < n; i++) {
      inputs[0][i] = input[(at + i) * channels];
      inputs[1][i] = input[(at + i) * channels + 1];
      if (key) {
        key[0][i] = input[(at + i) * channels + 2];
        key[1][i] = input[(at + i) * channels + 3];
      }
    }
    for (let i = n; i < BLOCK; i++) {
      inputs[0][i] = 0;
      inputs[1][i] = 0;
      if (key) { key[0][i] = 0; key[1][i] = 0; }
    }
    processBlock(fx, descriptor, inputs, n, params, key, at, out);
  }
  onDone?.(fx);
  return out;
}

/** An instrument, played the way the synth worklet plays one. */
function runBrowserSynth(descriptor, { values, frames, notes, bpm, load = null, shapes = [], onDone = null, character = null }) {
  const Synth = PROCESSORS[descriptor.id];
  const synth = new Synth(SAMPLE_RATE);
  // character()'s voice half, as the worklet hands it over (a float on the desktop's wire).
  if (character) synth.setCharacter?.(character.seed >>> 0, character.drift, character.spread, character.tracking);
  // A file the device plays, handed over as the engine hands one over: plain channels of
  // samples at the file's own rate (web-audio-engine.mjs's _loadSampleParam).
  if (load) synth.loadSample(load.param, load.slot, { channels: load.channels ?? [load.data], sampleRate: load.rate, frameLength: load.frameLength || null });
  for (const one of shapes) synth.loadShape(one.param, one.slot, one.table);
  if (typeof synth.setTempo === 'function') synth.setTempo(bpm, 0);
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * 2);
  const left = new Float32Array(BLOCK);
  const right = new Float32Array(BLOCK);
  let nextNote = 0;
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    synth.setParams(params);
    synth.setBend(0);
    // Notes land on their own sample, as they do on the desktop: the UGen cuts its render at a
    // note's offset into the block (World's mSampleOffset), and the synth here splits its block
    // at the offset it is queued with.
    while (nextNote < notes.length && notes[nextNote].frame < at + n) {
      const one = notes[nextNote++];
      if (one.velocity > 0) synth.queueNoteOn(one.note, one.velocity, one.frame - at, one.slide === true);
      else synth.queueNoteOff(one.note, one.frame - at);
    }
    left.fill(0);
    right.fill(0);
    synth.process(left, right, n);
    for (let i = 0; i < n; i++) {
      out[(at + i) * 2] = left[i];
      out[(at + i) * 2 + 1] = right[i];
    }
  }
  onDone?.(synth);
  return out;
}

// ---- what is played through them --------------------------------------------------------------

/** A deterministic pseudo-random generator, so a failure is a failure again next run. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Something with content at every frequency and a shape in time: noise, two tones and a gap.
 *
 * The gap is there on purpose - a compressor's release, a delay's tail and a filter's ring are
 * all things that only happen when the input stops.
 */
function testSignal(frames, channels = 2, seed = 7, keyed = true) {
  const next = rng(seed);
  const sig = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) {
    const t = i / SAMPLE_RATE;
    const env = i < frames * 0.6 ? 1 : 0;
    const noise = (next() * 2 - 1) * 0.25;
    const l = (Math.sin(2 * Math.PI * 220 * t) * 0.4 + noise) * env;
    const r = (Math.sin(2 * Math.PI * 330 * t + 0.7) * 0.4 + noise * 0.8) * env;
    sig[i * channels] = Math.fround(l);
    sig[i * channels + 1] = Math.fround(r);
    // The key, for a device that takes one: a hit every 16 ms, which is what a compressor is
    // asked to duck under and a ducker to open for.
    if (channels >= 4) {
      // With nothing routed in, the key is this track's own signal: that is what the UGen puts
      // there (PoptartDevice's fillInput) and what the browser's processor falls back to when
      // its host hands it no sidechain, so the two are being fed the same thing either way.
      const phase = (i % Math.round(SAMPLE_RATE * 0.016)) / (SAMPLE_RATE * 0.016);
      const hit = Math.exp(-phase * 12) * Math.sin(2 * Math.PI * 60 * t);
      sig[i * channels + 2] = keyed ? Math.fround(hit) : sig[i * channels];
      sig[i * channels + 3] = keyed ? Math.fround(hit * 0.9) : sig[i * channels + 1];
    }
  }
  return sig;
}

/**
 * The devices that play a FILE, and the control that takes one.
 *
 * `slot` is the entry on that control's option list the file is loaded into, which is the first
 * one past the options the descriptor ships with - the browser's own rule (its _spareOption),
 * mirrored on the desktop by osc-engine's sample path.
 */
/**
 * The devices that are compared over a longer run than the rest: one that is late by design says
 * nothing for its first 50 ms, and has to have tracked a pitch and laid down grains before the two
 * engines can be said to agree about it.
 */
// The Spring's first echo arrives after its Length, so a short run would compare silence.
// A Pluck string rings past its release, and its voice is freed only once it is silent.
// GrainEcho's shortest echo is 10 ms, its default 250 ms: long enough for that, and the grains fed back.
// Grit's noise hangs on after the input's gap for as long as Noise Decay says: long enough to hear that.
const LONG_RUN = { Grit: BLOCK * 96, Character: BLOCK * 240, VocalShift: BLOCK * 240, Stutter: BLOCK * 240, Spring: BLOCK * 240, Pluck: BLOCK * 240, GrainEcho: BLOCK * 1200 };

// Settings a device is always ALSO played at, on top of its defaults and the seeded draws: a
// mode the draws may never land on, with whatever it depends on turned up. Each is the defaults
// with these controls changed.
const PINNED = {
  // A dense cloud repitched: the grains cancel, and what is heard is lifted back.
  // And Random Size: dense and sparse, at the top of its reach, fed back and repitched.
  GrainEcho: [
    { time: 0.02, size: 300, density: 97, spray: 0, feedback: 0.78, pitch: 0.5 },
    { time: 0.05, size: 200, density: 40, randomsize: 1, random: 7, feedback: 0.6 },
    { time: 0.1, size: 30, density: 8, randomsize: 0.5, pitch: -5, spray: 0.8 },
    { time: 0.03, size: 500, density: 20, randomsize: 0.8, pitch: 12, random: 12, feedback: 0.7, spread: 1, mix: 1 },
  ],
  // The two presets character() ships (pattern-core's character.mjs), then each stage on its own.
  Character: [
    { drive: 0.1, tone: 18000, wow: 0.015, flutter: 0.01, hiss: -88 },
    { drive: 0.3, tone: 5000, bump: 2, wow: 0.25, flutter: 0.12, hiss: -62, bits: 12, rate: 22050 },
    { drive: 1 }, { tone: 1000 }, { bump: 12 }, { wow: 2 }, { flutter: 1 }, { hiss: -30 }, { bits: 2 }, { rate: 2000 },
  ],
  // Trigger pressed from the first sample: a dip, on top of whatever notes play.
  Ducker: [{ trigger: 1, length: 0.2 }],
  // Each noise type on its own, short and long, at both ends of the tone; the smear narrow and
  // wide; every crush mode, and all of it at the top; the compressor at the top with and without
  // drive; and the tilt both ways at both ends of the crossover, and under a dry blend.
  Grit: [
    ...[0, 1, 2].map((noisetype) => ({ noise: 1, noisetype, noisedecay: 0.01, noisetone: 1500, compress: 0 })),
    ...[0, 1, 2].map((noisetype) => ({ noise: 1, noisetype, noisedecay: 2, noisetone: 100, drive: 0 })),
    { noise: 0.8, noisetype: 2, noisetone: 12000, noisedecay: 0.3 },
    { noise: 0, smear: 1, smearwidth: 3 },
    { noise: 0, smear: 1, smearwidth: 3000, drive: 0, compress: 0 },
    ...[0, 1, 2].map((crushmode) => ({ crush: 0.6, crushmode, drive: 12 })),
    { crush: 1, crushmode: 2, drive: 36, compress: 1 },
    { compress: 1, drive: 0, noise: 0 },
    { compress: 0.5, drive: 18 },
    { tilt: 1, crossover: 80, drive: 24 },
    { tilt: -1, crossover: 4000, drive: 24 },
    { tilt: 0.4, mix: 0.5, output: -6 },
  ],
  // Dry, a blend over a shift, and a blend over a shift and a formant move.
  VocalShift: [{ mix: 0 }, { mix: 0.5, pitch: 7 }, { mix: 0.3, pitch: -5, formant: 3 }],
  // Every circuit model and the vowel at the ends of its controls: singing and driven hard low
  // down, wide open and nearly singing, and shut at the bottom with a morph all the way over; and
  // the vowel at the corners of its plane.
  Filter: [
    ...DRIVEN_MODES.flatMap((name) => [
      { mode: FILTER_MODES.indexOf(name), cutoff: 300, resonance: 1, drive: 8, morph: 0.7, open: 0.9 },
      { mode: FILTER_MODES.indexOf(name), cutoff: 18000, resonance: 0.95, drive: 1, morph: 0.25, open: 0.1 },
      { mode: FILTER_MODES.indexOf(name), cutoff: 20, resonance: 0, drive: 4, morph: 1, open: 0 },
    ]),
    ...[[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]].map(([morph, open]) => ({ mode: FILTER_MODES.indexOf('formant'), cutoff: 2000, resonance: 0.8, drive: 3, morph, open })),
    // The notch bank static: every spacing, wide and narrow, clean and grabbing, and at the top
    // where its notches fade out.
    ...[0, 0.5, 1].flatMap((morph) => [0, 1].flatMap((resonance) => [1, 6].map((drive) => ({ mode: FILTER_MODES.indexOf('notches'), cutoff: 110, resonance, drive, morph })))),
    { mode: FILTER_MODES.indexOf('notches'), cutoff: 9000, resonance: 0.9, drive: 2, morph: 1 },
  ],
  // Always-glide, with a glide long enough to still be moving when the chords change.
  Wavetable: [{ 'glide': 0.05, 'glide.mode': 1 }, { 'glide': 0.05, 'glide.mode': 0 }],
  // Every color, filtered and narrowed so the tone and width paths run too, and the digital
  // color's long sequence as well as its short one. The chaotic map is in the list on purpose:
  // it is the color one bit of rounding would send somewhere else.
  Noise: [
    ...Array.from({ length: 11 }, (_, color) => ({ color, character: 0.7, tone: 3000, width: 0.4 })),
    // The band color, from a fluttering sine to wide noise, mono and wide, and with Pitch moving
    // its center (the track's bend is added to the same pitch in the same place).
    ...[0, 0.2, 0.5, 1].map((character) => ({ color: 10, character, width: 1 })),
    { color: 10, character: 0.4, width: 0, pitch: 7 },
    { color: 10, character: 0.6, tone: 2000, pitch: -12 },
    { color: 7, character: 0.2, pitch: 12 },
    { color: 8, character: 0 },
    { color: 9, character: 1, pitch: -12 },
  ],
  // A body high enough that its upper modes are band-limited away.
  // Then the FM: every Algorithm with both operators, snapped and not, with feedback and noise on
  // operator 1, the pair's tone, a deep Drop on its own time, and a high note fading the links.
  Drum: [
    { pitch: 48, material: 0.5, drop: 12 }, { click: 1, clickhp: 2000, clicklp: 3000 },
    { fm: 0.7, fmratio: 2.3, fm2: 0.5, fm2ratio: 3.7, algorithm: 0, fmfeedback: 0.6, fmdecay: 0.4, material: 0.3 },
    { fm: 0.5, fmratio: 1.41, fmsnap: 0, fm2: 0.6, fm2ratio: 2.76, algorithm: 1, fmdecay: 0.8, ring: 1 },
    { fm: 0.4, fmratio: 2, fm2: 0.8, fm2ratio: 1.48, fmsnap: 0, algorithm: 2, fmdecay: 1.5, decay: 0.1 },
    { fm: 0.8, fmratio: 4.7, fmsnap: 0, fmnoise: 0.7, fmfeedback: 1, drop: 40, droptime: 0.2, fmdecay: 0.3 },
    { pitch: 36, fm: 1, fmratio: 7, fm2: 1, fm2ratio: 8, algorithm: 0, fmnoise: 0.4, fmdecay: 2 },
  ],
  // A catch on every 1/32 that happens half the time, or never: which beats fire is the hash's
  // say, and both engines have to draw the same ones.
  Stutter: [
    { interval: 1, grid: 1, repeats: 2, chance: 0.5 },
    { interval: 1, grid: 1, repeats: 2, chance: 0.5, seed: 7 },
    { interval: 1, grid: 1, repeats: 2, chance: 0.2, seed: 42 },
    { interval: 1, grid: 1, repeats: 2, chance: 0 },
  ],
  LPG: [{ mode: 1 }, { mode: 2, resonance: 0.8 }, { level: 0.4, decay: 0.05, resonance: 0.5 }, { trigger: 1, decay: 0.1 }],
  // Every source, at the ends of every part: the dense twelve held coarse with noise and the full
  // body, the bell, the thin six long and bright, and pure noise at the shortest and darkest.
  Hat: [
    { source: 2, lofi: 1, noise: 0.5, body: 1, hold: 1, decay: 0.5 },
    { source: 3, tone: 0.2, decay: 0.3, lofi: 0.3 },
    { source: 1, tone: 1, decay: 4, body: 0.5, hold: 0 },
    { tone: 0, decay: 0.01, noise: 1 },
    // Folded, ringing and swept: up from below on the dense twelve, down from above on the analog six.
    { source: 2, warp: 1, ring: 1, filtersweep: -48, decay: 0.3 },
    { warp: 0.5, ring: 0.7, filtersweep: 48, body: 0.5, decay: 0.2 },
    // A slow rise into both bands, then the fall from the top.
    { attack: 0.03, noise: 0.8, body: 0.6, hold: 0.4, decay: 0.15 },
  ],
  // Every slope on a cut and a shelf: highpass, lowpass, low shelf boosted, high shelf cut.
  EQ: Array.from({ length: 6 }, (_, slope) => ({
    'band1.type': 4, 'band1.slope': slope, 'band1.freq': 300, 'band1.q': 1.5,
    'band2.type': 3, 'band2.slope': slope, 'band2.freq': 4000,
    'band3.type': 1, 'band3.slope': slope, 'band3.freq': 800, 'band3.gain': 9,
    'band4.type': 2, 'band4.slope': slope, 'band4.freq': 2000, 'band4.gain': -9,
  })),
  // Both modes, with a formant below the pitch (undertones), a train cut short by a high note, the
  // impulse at both ends of its shape and fully driven, the formant following the note, and a glide.
  Formant: [
    { mode: 1 },
    { mode: 1, shape: 0, air: 1, formant: 6000 },
    { mode: 1, shape: 1, air: 0.6, formant: 150 },
    { mode: 1, shape: 0.3, formant: 120, track: 0.5 },
    { mode: 0, count: 12, decay: 1, formant: 400 },
    { mode: 0, formant: 90, decay: 0.5 },
    { mode: 0, track: 1, formant: 2000 },
    { mode: 0, glide: 0.05, voices: 1 },
    { mode: 1, glide: 0.05, voices: 1, air: 0.8 },
  ],
  // Every partial at one level; stretched and damped, as a struck string; squeezed, damped hard
  // and mostly odd; only the even ones; and a glide still moving when the notes change.
  Additive: [
    { partials: 64, tilt: 0 },
    { partials: 64, stretch: 0.02, damp: 0.3 },
    { partials: 48, stretch: -0.3, damp: 1, odd: 0.6, tilt: -3 },
    { partials: 40, odd: -1, tilt: -9 },
    { glide: 0.05 },
    // Peak between partials and on them, Focus from a wide hill to a single partial, with the
    // levels still shaped by Tilt, Odd and Damp.
    { partials: 40, peak: 7.5, focus: 0.15 },
    { partials: 24, peak: 5, focus: 1, tilt: 0 },
    { partials: 24, peak: 5.4, focus: 1, damp: 0.5, odd: 0.5 },
    { partials: 12, peak: 30, focus: 0.6, stretch: 0.03 },
  ],
  // Every preset it ships; every shape on both oscillators with sync, sub and noise; each filter
  // type at the top of Resonance and Drive; the ends of Key Track and Env Amount; and one voice
  // gliding, which slides between the overlapping chords' notes without starting the envelopes.
  Analog: [
    ...Object.values(ANALOG.presets),
    ...[0, 1, 2, 3].map((shape) => ({ 'osc1.shape': shape, 'osc2.shape': 3 - shape, 'osc1.width': 0.2, 'osc2.width': 0.9, sync: 1, 'osc2.semi': 7, sub: 0.5, noise: 0.2 })),
    ...ANALOG_FILTER_TYPES.map((_, type) => ({ 'filter.type': type, resonance: 1, drive: 8, cutoff: 300, envamount: 60, morph: 0.7 })),
    ...ANALOG_FILTER_TYPES.map((_, type) => ({ 'filter.type': type, resonance: 0.5, morph: 0.4, cutoff: 2000 })),
    // The vowel at the corners of its plane, under the filter envelope.
    ...[[0, 0], [1, 0], [0, 1], [1, 1]].map(([morph, open]) => ({ 'filter.type': ANALOG_FILTER_TYPES.indexOf('formant'), resonance: 0.85, drive: 4, morph, open })),
    // The notch bank at three spacings, under the filter envelope, clean and driven.
    ...[[0, 1], [0.5, 5], [1, 1]].map(([morph, drive]) => ({ 'filter.type': ANALOG_FILTER_TYPES.indexOf('notches'), resonance: 0.8, drive, morph, cutoff: 200 })),
    { keytrack: 1, envamount: -96, velocity: 1, cutoff: 20000 },
    { keytrack: 0, envamount: 96, velocity: 0, cutoff: 20, 'fenv.attack': 0.01, 'fenv.decay': 0.02 },
    { voices: 1, glide: 0.03, drift: 1 },
    { voices: 1, glide: 0 },
    { voices: 2, glide: 0.05 },
  ],
  // Resonance at its top with every accent level, the square and a blend at both ends of its
  // shape, the sweep's capacitor at both ends, the cutoff knob at both ends, and Drive.
  Acid: [
    { resonance: 1, accent: 1, envmod: 1, cutoff: 2394, sweep: 4 },
    { resonance: 1, accent: 0, envmod: 0, cutoff: 314, decay: 2 },
    { resonance: 0, accent: 1, sweep: 0.25, decay: 0.2 },
    { waveform: 1, shape: -1, resonance: 0.8 },
    { waveform: 1, shape: 1, tuning: 12 },
    { waveform: 0.5, shape: 0.4, tuning: -12, drive: 1 },
    { drive: 0.3, volume: 1, slide: 0.5 },
    // Character: halfway, and all the way with the resonance at both ends and the accent stacking.
    { character: 0.5, resonance: 0.7 },
    { character: 1, resonance: 0, cutoff: 314 },
    { character: 1, resonance: 1, accent: 1, envmod: 1, cutoff: 2394, sweep: 4 },
    { character: 0.8, waveform: 1, resonance: 0.9, drive: 0.6 },
  ],
  // Short attacks, so a 64 ms run is loud: every chord on a full stack, the shapes between and at
  // the ends, Ring, the noise band at both widths, every delay mode short enough to come round
  // inside the run with its feedback and Delay Mod up, the wash at both sizes with Shimmer, every
  // filter type at the top of Resonance, and a release that ends inside the run.
  Drone: [
    ...DRONE_CHORDS.map((_, chord) => ({ attack: 0.01, stack: 5, chord, detune: 30, drift: 1 })),
    ...[0, 0.5, 1.5, 2.5, 3].map((shape) => ({ attack: 0.005, shape, cross: 0, feedback: 0 })),
    { attack: 0.01, stack: 5, ring: 1, cross: 0.4, envfm: 0 },
    { attack: 0.01, stack: 4, ring: 0, cross: 0.4, motion: 1, 'motion.rate': 2 },
    { attack: 0.01, noise: 1, 'noise.width': 0 },
    { attack: 0.01, noise: 1, 'noise.width': 1, sub: 1 },
    ...DRONE_DELAY_MODES.map((_, mode) => ({ attack: 0.005, 'delay.mode': mode, 'delay.time': 0.011, 'delay.feedback': 0.9, 'delay.mix': 0.7, 'delay.mod': 1, 'delay.tone': 0.2, feedback: 0 })),
    { attack: 0.005, wash: 1, shimmer: 1, size: 0, feedback: 0 },
    { attack: 0.005, wash: 0.7, shimmer: 0.5, size: 1, width: 1, feedback: 0 },
    ...ANALOG_FILTER_TYPES.map((_, type) => ({ attack: 0.005, 'filter.type': type, resonance: 1, drive: 8, cutoff: 600 })),
    // Morph on a two-pole circuit, and the vowel at the corners of its plane.
    { attack: 0.005, 'filter.type': ANALOG_FILTER_TYPES.indexOf('sallen'), resonance: 0.7, morph: 0.8 },
    ...[[0, 0], [1, 0], [0, 1], [1, 1]].map(([morph, open]) => ({ attack: 0.005, 'filter.type': ANALOG_FILTER_TYPES.indexOf('formant'), resonance: 0.85, drive: 4, cutoff: 2000, morph, open })),
    // The notch bank at three spacings, clean and driven.
    ...[[0, 1], [0.5, 5], [1, 1]].map(([morph, drive]) => ({ attack: 0.005, 'filter.type': ANALOG_FILTER_TYPES.indexOf('notches'), resonance: 0.8, drive, morph, cutoff: 200 })),
    { attack: 0.005, release: 0.01, voices: 2, level: 1 },
  ],
  // The ends of every part: the most sweep on the longest pulse, all-noise click, the most drive,
  // the softest tone with the thinnest tail, the shortest hit, a pure tick low and high, and a
  // pulse dulled by Click Pitch.
  Kick: [
    { sweep: 48, clicklength: 15, drive: 1, clicktone: 1, click: 1 },
    { sweep: 0, clicklength: 0.1, dcurve: 0, tone: 0, decay: 0.05 },
    { clicktone: 0.5, click: 1, tone: 1, dcurve: 1, drive: 0 },
    { clicktone: 0, click: 1, clickpitch: 375, clicklength: 15, tone: 1, clickhp: 600 },
    { clicktone: 0.25, click: 1, clickpitch: 6000, clicklength: 6, drive: 0.8, clicklp: 2000 },
    { clicktone: 0.75, click: 1, clickpitch: 900, clickhp: 8000, clicklp: 300 },
  ],
};

const SAMPLED = {
  Granular: { param: 'sample' },
  Convolver: { param: 'ir' },
};

/**
 * Something to play: a short sound with transients, tone and noise in it, at a rate that is NOT
 * the engine's.
 *
 * The rate is deliberate. A granulator steps through a file at the ratio between the file's rate
 * and the engine's, and a bug in that ratio is invisible while the two agree.
 */
function testFile(seconds = 0.4, rate = 44100) {
  const next = rng(31);
  const frames = Math.round(seconds * rate);
  const data = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const t = i / rate;
    const hit = Math.exp(-(t % 0.1) * 30);
    data[i] = Math.fround((Math.sin(2 * Math.PI * 180 * t) * 0.6 + (next() * 2 - 1) * 0.3) * hit);
  }
  return { data, rate, frames };
}

/** The file as the harness takes one: raw floats on disk, which the host would own in memory. */
function writeFile(file, data) {
  const bytes = Buffer.alloc(data.length * 4);
  for (let i = 0; i < data.length; i++) bytes.writeFloatLE(data[i], i * 4);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

/** Every control at its default, in real units - what a device plays before a pattern moves it. */
function defaultValues(descriptor) {
  return descriptor.params.map((p) => p.default);
}

/**
 * A setting somewhere else in the range: each control at a position the seed picks, with enums
 * and toggles landing on whole options.
 */
function randomValues(descriptor, seed) {
  const next = rng(seed);
  return descriptor.params.map((p) => {
    if (p.options) return Math.min(p.max, Math.max(p.min, Math.round(next() * (p.options.length - 1))));
    return denormalize(p, next());
  });
}

/**
 * The devices whose sound is CHAOTIC, and the control that makes them so.
 *
 * Two implementations of the same arithmetic in two languages differ by one unit in the last
 * place wherever they call exp, sin or pow, because V8 and the system's libm round those
 * differently - and in a feedback loop that difference is not small for long. The FM synth's
 * modulation matrix is exactly that loop: with its sixty-four cells opened up at a random
 * setting, one bit becomes a different waveform inside a few milliseconds, on either engine,
 * and comparing samples would only be measuring the weather.
 *
 * So a chaotic device is compared both ways: sample for sample at a patch with no loop in it,
 * where a difference in the last bit stays one, and by its ENVELOPE with every cell open - which
 * still catches a wrong operator, a wrong envelope or a dropped level.
 */
// The Drone's Cross and Feedback are the same kind of loop: its oscillators modulating each other,
// and its own output modulating all of them.
const CHAOTIC = { FM: /^mod\./, Drone: /^(cross|feedback)$/ };

/**
 * The same draw with every modulation LOOP taken out: two cells are left open, both of them
 * feed-forward (an operator modulating a lower-numbered one), and the diagonal - which is an
 * operator's own feedback - is closed. What is left is a patch somebody would actually play, and
 * it is stable, because nothing a difference lands in comes back round to where it started.
 */
function thinned(device, values, seed) {
  const pattern = CHAOTIC[device.id];
  if (!pattern) return values;
  const next = rng(seed * 31 + 7);
  const feedForward = device.params
    .map((p, i) => {
      const parts = /^mod\.(\d+)\.(\d+)$/.exec(p.id);
      return parts && Number(parts[1]) > Number(parts[2]) ? i : -1;
    })
    .filter((i) => i >= 0);
  const open = new Set();
  while (open.size < 2 && feedForward.length) open.add(feedForward[Math.floor(next() * feedForward.length)]);
  return values.map((v, i) => (pattern.test(device.params[i].id) && !open.has(i) ? 0 : v));
}

/**
 * How far apart two runs are in LEVEL rather than in waveform: the loudness of each block, and
 * the loudness of the whole run.
 */
function compareEnvelope(id, what, mine, theirs) {
  const blocks = Math.floor(mine.length / 2 / BLOCK);
  let worst = 0;
  let worstAt = -1;
  let totalA = 0;
  let totalB = 0;
  for (let b = 0; b < blocks; b++) {
    let a = 0;
    let c = 0;
    for (let i = 0; i < BLOCK * 2; i++) {
      const x = mine[b * BLOCK * 2 + i];
      const y = theirs[b * BLOCK * 2 + i];
      a += x * x;
      c += y * y;
    }
    totalA += a;
    totalB += c;
    const rmsA = Math.sqrt(a / (BLOCK * 2));
    const rmsB = Math.sqrt(c / (BLOCK * 2));
    // Only where there is something to compare: a block of near-silence has no level to be
    // wrong about, and a relative difference on one would be all noise.
    if (Math.max(rmsA, rmsB) < 1e-3) continue;
    const off = Math.abs(rmsA - rmsB) / Math.max(rmsA, rmsB);
    if (off > worst) { worst = off; worstAt = b; }
  }
  const overall = Math.abs(Math.sqrt(totalA) - Math.sqrt(totalB)) / Math.max(1e-12, Math.sqrt(Math.max(totalA, totalB)));
  assert.ok(worst < 0.35, `${id} ${what}: block ${worstAt} is ${(worst * 100).toFixed(1)}% louder on one engine than the other`);
  // The same for the whole run: a run that is near-silence throughout (a Drone still swelling in
  // over a long attack) has no level to be wrong about either.
  const loudest = Math.sqrt(Math.max(totalA, totalB) / Math.max(1, blocks * BLOCK * 2));
  if (loudest >= 1e-3) assert.ok(overall < 0.1, `${id} ${what}: the whole run is ${(overall * 100).toFixed(1)}% louder on one engine than the other`);
}

/** How far apart the two runs are: the worst single sample, and the level each one came out at. */
function compare(id, what, mine, theirs) {
  let worst = 0;
  let worstAt = -1;
  let energyA = 0;
  let energyB = 0;
  for (let i = 0; i < mine.length; i++) {
    const a = mine[i];
    const b = theirs[i];
    assert.ok(Number.isFinite(a), `${id} ${what}: the compiled device put out ${a} at ${i}`);
    assert.ok(Number.isFinite(b), `${id} ${what}: the browser's device put out ${b} at ${i}`);
    const diff = Math.abs(a - b);
    if (diff > worst) { worst = diff; worstAt = i; }
    energyA += a * a;
    energyB += b * b;
  }
  const rmsA = Math.sqrt(energyA / mine.length);
  const rmsB = Math.sqrt(energyB / theirs.length);
  // Absolute, not relative: these are signals around unity, and a tolerance per sample is what
  // "the same sound" means. 1e-4 is about -80 dB, which is a hundred times under the noise floor
  // of anything that will play it, and is still tight enough to catch a wrong coefficient, a
  // dropped stage or a channel swap.
  assert.ok(
    worst < 1e-4,
    `${id} ${what}: the two engines disagree by ${worst.toExponential(2)} at sample ${worstAt} `
    + `(compiled rms ${rmsA.toExponential(2)}, browser rms ${rmsB.toExponential(2)}) - `
    + `compare src/devices/${id.toLowerCase()}.mjs with native/devices/own/${id.toLowerCase()}.cc`,
  );
  return { worst, rmsA, rmsB };
}

// ---- the test ---------------------------------------------------------------------------------

const compiler = haveCompiler();
const devices = ownDevices();
harness = compiler ? await compileHarness(devices) : null;

test('every device poptart ships natively has a browser processor to be compared against', () => {
  for (const { id } of devices) {
    if (STOCK_NODES.has(id)) continue;
    assert.ok(PROCESSORS[id], `${id} is built for the desktop but not listed in PROCESSORS here`);
  }
});

/**
 * Every way a device can be driven, which is not one way for all of them: an effect with a
 * sidechain behaves differently with a key routed in and with nothing routed in, the ducker
 * dips on the clock, on a key or on a routed track's notes, and an instrument does nothing at
 * all until it is played.
 */
function waysToPlay(device) {
  const ways = [];
  if (device.kind === 'synth') {
    ways.push({ what: 'playing two notes', keyed: null, notes: [
      { frame: 0, note: 48, velocity: 0.9 },
      { frame: BLOCK * 4, note: 55, velocity: 0.5 },
      { frame: BLOCK * 14, note: 48, velocity: 0 },
    ] });
    // Two chords that share notes, the first held over the start of the second - the shape that
    // exercises a voice holding the same pitch twice, and a glide dealt across a chord change.
    const chord = (frame, notes, velocity) => notes.map((note) => ({ frame, note, velocity }));
    ways.push({ what: 'playing overlapping chords', keyed: null, notes: [
      ...chord(0, [48, 52, 55, 59], 0.8),
      ...chord(BLOCK * 4, [45, 48, 52, 55], 0.7),
      ...chord(BLOCK * 6, [48, 52, 55, 59], 0),
      ...chord(BLOCK * 12, [45, 48, 52, 55], 0),
    ] });
    // Notes between block edges, which is where nearly every note falls: each has to start on its
    // own sample, not on the edge before it.
    ways.push({ what: 'playing notes off the block edges', keyed: null, notes: [
      { frame: 37, note: 50, velocity: 0.9 },
      { frame: BLOCK * 4 + 91, note: 57, velocity: 0.6 },
      { frame: BLOCK * 9 + 5, note: 50, velocity: 0 },
      { frame: BLOCK * 14 + 127, note: 57, velocity: 0 },
    ] });
    return ways;
  }
  if (device.sidechain) {
    ways.push({ what: 'with a key routed in', keyed: true });
    ways.push({ what: 'with nothing routed in', keyed: false });
  } else {
    ways.push({ what: 'on the chain', keyed: null });
  }
  if (device.notes) {
    ways.push({ what: "on a routed track's notes", keyed: false, notes: [
      { frame: 0, note: 36, velocity: 1 },
      { frame: BLOCK * 8, note: 36, velocity: 1 },
      { frame: BLOCK * 16, note: 36, velocity: 1 },
    ] });
    ways.push({ what: "on a routed track's notes off the block edges", keyed: false, notes: [
      { frame: 61, note: 36, velocity: 1 },
      { frame: BLOCK * 8 + 77, note: 36, velocity: 1 },
    ] });
  }
  return ways;
}

for (const one of devices.filter((d) => !STOCK_NODES.has(d.id))) {
  test(`${one.id} sounds the same compiled as it does in the browser`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const frames = LONG_RUN[one.id] ?? BLOCK * 24;   // about 64 ms, long enough for a tail
    const { device } = one;
    // A device that plays a file is handed one, on both engines, in the first spare slot of the
    // control that takes it - and that control is then POINTED at it, since a draw across the
    // range would otherwise leave a granulator pointed at "none" and silent.
    const sampled = SAMPLED[one.id];
    const file = sampled ? testFile() : null;
    const slot = sampled ? device.params.find((p) => p.id === sampled.param).options.length : 0;
    const samples = sampled
      ? [{ param: device.params.findIndex((p) => p.id === sampled.param), slot, rate: file.rate,
           file: writeFile(path.join(WORK, `${one.id}.f32`), file.data) }]
      : [];
    const load = sampled ? { param: sampled.param, slot, data: file.data, rate: file.rate } : null;
    const pointAtFile = (values) => (sampled
      ? values.map((v, i) => (device.params[i].id === sampled.param ? slot : v))
      : values);
    // Four channels for a device that takes a key, two for the rest.
    const channels = inChannelsOf(device);
    const outs = outChannelsOf(device);
    const synth = device.kind === 'synth';
    let loudest = 0;

    for (const way of waysToPlay(device)) {
      const keyed = way.keyed;
      const notes = way.notes ?? [];
      // An instrument has no input: what it plays is the notes.
      const input = synth
        ? new Float32Array(frames * channels)
        : testSignal(frames, channels, 7, keyed !== false);
      const runs = [['at its defaults', defaultValues(device)]];
      // And across the range: four settings from the same seeds every run.
      for (const seed of [11, 29, 97, 1234]) runs.push([`at setting ${seed}`, randomValues(device, seed)]);
      // Every preset the device ships, and the settings pinned for it.
      for (const pin of [...Object.values(device.presets ?? {}), ...(PINNED[one.id] ?? [])]) {
        runs.push([`at ${JSON.stringify(pin)}`, device.params.map((p) => (p.id in pin ? pin[p.id] : p.default))]);
      }

      for (const [when, values] of runs) {
        // A chaotic device is compared sample for sample at a patch that is stable, and by its
        // level at the one that is not (see CHAOTIC).
        const stable = pointAtFile(thinned(device, values, runs.indexOf(runs.find(([w]) => w === when)) + 1));
        const { rmsA } = compare(one.id, `${way.what} ${when}`.trim(),
          runNative(binary, { id: one.id, values: stable, input, frames, notes, keyed, samples, outs }),
          runBrowser(device, { values: stable, input, frames, notes, channels, keyed: keyed !== false, load }));
        if (rmsA > loudest) loudest = rmsA;
        if (CHAOTIC[device.id] && stable !== values) {
          compareEnvelope(one.id, `${way.what} ${when}, every path open`.trim(),
            runNative(binary, { id: one.id, values, input, frames, notes, keyed, samples, outs }),
            runBrowser(device, { values, input, frames, notes, channels, keyed: keyed !== false, load }));
        }
      }
    }
    // Two silences are identical, which would make this test pass for a device that does nothing
    // at all - so somewhere in all of that the device has to have made a sound.
    assert.ok(loudest > 1e-3, `${one.id}: the compiled device never put out anything (rms ${loudest})`);
  });
}

// ---- character(): the voices made analog ------------------------------------------------------
//
// The same runs as above with the engine's character() on (dsp/character.mjs, own/dsp/character.h):
// a voice's drift, its slot's tolerances, the keyboard tracking and the free-running phases are
// hashed from the same integers on both engines, so they agree to the same tolerance as
// everything else. Several settings: everything at the preset, drift alone pushed to the top,
// spread alone, tracking alone, and all three between.

/** The synths character() reaches, and what it reaches in them (see each synth's header). */
const CHARACTERFUL = ['Analog', 'FM', 'Wavetable', 'Additive', 'Acid', 'Formant', 'Pluck', 'Granular', 'Noise', 'Kick', 'Drum', 'Kit', 'Hat', 'Drone'];

const CHARACTER_SETTINGS = [
  { seed: 12345, drift: 1, spread: 1, tracking: 1 },
  { seed: 0xdeadbeef, drift: 4, spread: 0, tracking: 0 },
  { seed: 7, drift: 0, spread: 2.5, tracking: 0 },
  { seed: 99, drift: 0, spread: 0, tracking: 4 },
  { seed: 2024, drift: 0.5, spread: 0.25, tracking: 0.75 },
];

/** Settings the runs below also play, where a synth's character lives in one mode: the Noise's clocked colors. */
const CHARACTER_PINNED = {
  Noise: [{ color: 7, width: 1 }, { color: 8, pitch: 12, width: 0.5 }],
};

/** Some of a synth's runs: its defaults, two draws across the range and its first presets. */
function characterRuns(device) {
  const runs = [['at its defaults', defaultValues(device)]];
  for (const seed of [11, 29]) runs.push([`at setting ${seed}`, randomValues(device, seed)]);
  for (const pin of [...Object.values(device.presets ?? {}).slice(0, 3), ...(PINNED[device.id] ?? []).slice(0, 2), ...(CHARACTER_PINNED[device.id] ?? [])]) {
    runs.push([`at ${JSON.stringify(pin)}`, device.params.map((p) => (p.id in pin ? pin[p.id] : p.default))]);
  }
  return runs;
}

for (const id of CHARACTERFUL) {
  test(`${id} with character() on sounds the same compiled as it does in the browser`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const one = devices.find((d) => d.id === id);
    const { device } = one;
    // Long enough for a few control steps of drift to have gone by after every note.
    const frames = Math.max(LONG_RUN[id] ?? 0, BLOCK * 48);
    const sampled = SAMPLED[id];
    const file = sampled ? testFile() : null;
    const slot = sampled ? device.params.find((p) => p.id === sampled.param).options.length : 0;
    const samples = sampled
      ? [{ param: device.params.findIndex((p) => p.id === sampled.param), slot, rate: file.rate,
           file: writeFile(path.join(WORK, `${id}-character.f32`), file.data) }]
      : [];
    const load = sampled ? { param: sampled.param, slot, data: file.data, rate: file.rate } : null;
    const pointAtFile = (values) => (sampled ? values.map((v, i) => (device.params[i].id === sampled.param ? slot : v)) : values);
    const input = new Float32Array(frames * 2);
    let loudest = 0;
    for (const way of waysToPlay(device)) {
      for (const [when, values] of characterRuns(device)) {
        const stable = pointAtFile(thinned(device, values, 1));
        for (const character of CHARACTER_SETTINGS) {
          const what = `${way.what} ${when} with character ${JSON.stringify(character)}`;
          const { rmsA } = compare(id, what,
            runNative(binary, { id, values: stable, input, frames, notes: way.notes, samples, character }),
            runBrowser(device, { values: stable, input, frames, notes: way.notes, load, character }));
          if (rmsA > loudest) loudest = rmsA;
        }
      }
    }
    assert.ok(loudest > 1e-3, `${id}: never put out anything with character on (rms ${loudest})`);
  });

  test(`${id} with character() at zero is the synth as it was, to the bit, on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 32;
    const sampled = SAMPLED[id];
    const file = sampled ? testFile() : null;
    const slot = sampled ? device.params.find((p) => p.id === sampled.param).options.length : 0;
    const samples = sampled
      ? [{ param: device.params.findIndex((p) => p.id === sampled.param), slot, rate: file.rate,
           file: writeFile(path.join(WORK, `${id}-character-off.f32`), file.data) }]
      : [];
    const load = sampled ? { param: sampled.param, slot, data: file.data, rate: file.rate } : null;
    const values = sampled ? defaultValues(device).map((v, i) => (device.params[i].id === sampled.param ? slot : v)) : defaultValues(device);
    const input = new Float32Array(frames * 2);
    const off = { seed: 4242, drift: 0, spread: 0, tracking: 0 };
    for (const way of waysToPlay(device)) {
      const plainNative = runNative(binary, { id, values, input, frames, notes: way.notes, samples });
      const zeroNative = runNative(binary, { id, values, input, frames, notes: way.notes, samples, character: off });
      const plainBrowser = runBrowser(device, { values, input, frames, notes: way.notes, load });
      const zeroBrowser = runBrowser(device, { values, input, frames, notes: way.notes, load, character: off });
      assert.deepEqual(Buffer.from(zeroNative.buffer), Buffer.from(plainNative.buffer), `${id} ${way.what}: the compiled device changed with character() at zero`);
      assert.deepEqual(Buffer.from(zeroBrowser.buffer), Buffer.from(plainBrowser.buffer), `${id} ${way.what}: the browser's device changed with character() at zero`);
    }
  });
}

// ---- the Drone's loop, open -----------------------------------------------------------------------
//
// The main comparison closes the Drone's Cross and Feedback (see CHAOTIC) and compares their level
// open. These open them at full, sample for sample, over a run short enough that the loop's own
// amplification of a last-bit difference has not grown yet: the output fed back as modulation
// through a delay short enough to come round many times, with the delay's feedback at its top and
// the wash and Shimmer up, in every delay mode; and Cross at a depth that beats, in pairs and round
// the ring.

test("the Drone's loop at full Feedback sounds the same on both engines", { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Drone');
  const frames = BLOCK * 24;
  const input = new Float32Array(frames * 2);
  const notes = [
    { frame: 0, note: 36, velocity: 1 },
    { frame: BLOCK * 3 + 17, note: 43, velocity: 0.8 },
    { frame: BLOCK * 20, note: 36, velocity: 0 },
  ];
  const at = (pin) => device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
  const loop = { attack: 0.005, release: 0.05, feedback: 1, 'delay.time': 0.01, 'delay.feedback': 1, 'delay.mix': 0.8, 'delay.mod': 1, wash: 0.8, shimmer: 1, size: 0, cross: 0 };
  const settings = [
    ...DRONE_DELAY_MODES.map((name, mode) => [`${name}, everything fed back`, at({ ...loop, 'delay.mode': mode })]),
    ['Cross in pairs', at({ attack: 0.005, stack: 5, cross: 0.2, ring: 0, feedback: 0 })],
    ['Cross round the ring', at({ attack: 0.005, stack: 5, cross: 0.2, ring: 1, feedback: 0 })],
    ['Cross and Feedback', at({ ...loop, stack: 3, cross: 0.15, ring: 1, feedback: 0.6 })],
  ];
  for (const [what, values] of settings) {
    const { rmsA } = compare('Drone', what,
      runNative(binary, { id: 'Drone', values, input, frames, notes }),
      runBrowser(device, { values, input, frames, notes, channels: 2 }));
    assert.ok(rmsA > 1e-3, `Drone ${what}: nothing came out`);
  }
});

// ---- a chain in the Delay's feedback loop ---------------------------------------------------------
//
// `.fx("Delay", (x) => x.fx("Filter"))`: the repeats leave on the second output pair and come back
// on the key, and the engine says how late (setLoop in the browser, pd_loop here). The key of the
// test signal stands in for what comes back. Both engines must agree at any way round: a block,
// a block and a late device, and one longer than the time, which holds the time at it.

test('a looped Delay sends and takes back its repeats the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Delay');
  const frames = BLOCK * 48;
  const input = testSignal(frames, 4, 7, true);
  const at = (pin) => device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
  const settings = [
    ['short', at({ time: 0.02, feedback: 0.7 })],
    ['ping-pong, spread', at({ time: 0.03, feedback: 0.9, pingpong: 1, spread: 0.6, tone: 1500 })],
    ['run away', at({ time: 0.015, feedback: 1.1, mix: 1 })],
    ['synced', at({ sync: 3, feedback: 0.5 })],
    ...[11, 29, 97].map((seed) => [`at setting ${seed}`, randomValues(device, seed)]),
  ];
  let loudest = 0;
  for (const loop of [BLOCK / SAMPLE_RATE, BLOCK / SAMPLE_RATE + 0.0123, 0.05]) {
    for (const [what, values] of settings) {
      const native = runNative(binary, { id: 'Delay', values, input, frames, outs: 4, loop });
      const browser = runBrowser(device, { values, input, frames, channels: 4, keyed: true, loop });
      compare('Delay', `looped, ${loop.toFixed(5)} s round, ${what}`, native, browser);
      for (let i = 0; i < frames; i++) loudest = Math.max(loudest, Math.abs(browser[i * 4 + 2]), Math.abs(browser[i * 4 + 3]));
    }
  }
  assert.ok(loudest > 1e-3, 'the looped Delay never sent anything round its loop');
});

// ---- the Delay's modes, and its Time at audio rate ------------------------------------------------
//
// The bucket-brigade and lo-fi lines (dsp/clockeddelay) at times short enough for many repeats in
// the run, at Feedback one and past it, at a long time whose clock is slow, and with the Time
// moving per sample: a 90 Hz sine a few milliseconds deep, which smears the repeats, and a sweep
// that steps, whose jumps glide. Each in the plain delay and with a chain in the loop.

/** A Time moving per sample: a sine `depth` seconds either side of `base`, with a step halfway. */
function movingTime(frames, { base, depth, hz, step = 0 }) {
  return Float32Array.from({ length: frames }, (_, i) =>
    Math.fround(base + (i >= frames / 2 ? step : 0) + depth * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE)));
}

test('the Delay modes and an audio-rate Time sound the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Delay');
  const at = (pin) => device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
  const timeIndex = device.params.findIndex((p) => p.id === 'time');
  const frames = BLOCK * 400;
  const input = testSignal(frames, 4, 7, true);
  const settings = [];
  for (const mode of [0, 1, 2]) {
    settings.push([`mode ${mode}, short, feedback one`, at({ mode, time: 0.011, feedback: 1, mix: 1 })]);
    settings.push([`mode ${mode}, past one, ping-pong, spread`, at({ mode, time: 0.023, feedback: 1.1, pingpong: 1, spread: 0.7, tone: 2500, mix: 0.8 })]);
  }
  const sweeps = [
    ['smeared', { base: 0.02, depth: 0.003, hz: 90 }],
    ['frequency-modulated, with a jump', { base: 0.05, depth: 0.0004, hz: 700, step: 0.03 }],
  ];
  let loudest = 0;
  for (const loop of [null, BLOCK / SAMPLE_RATE + 0.0021]) {
    const where = loop === null ? 'plain' : 'looped';
    const outs = loop === null ? 2 : 4;
    for (const [what, values] of settings) {
      const native = runNative(binary, { id: 'Delay', values, input, frames, outs: 4, loop });
      const browser = runBrowser(device, { values, input, frames, channels: 4, keyed: true, loop });
      compare('Delay', `${where}, ${what}`, native, browser);
      for (let i = 0; i < frames * outs; i++) loudest = Math.max(loudest, Math.abs(browser[i]));
    }
    for (const mode of [0, 1, 2]) {
      for (const [what, shape] of sweeps) {
        const swept = movingTime(frames, shape);
        const file = writeFile(path.join(WORK, `Delay-time-${mode}-${what.length}.f32`), swept);
        const values = at({ mode, time: shape.base, feedback: 0.95, mix: 1 });
        const native = runNative(binary, { id: 'Delay', values, input, frames, outs: 4, loop, moving: [{ param: timeIndex, file }] });
        const browser = runBrowserMovingFx(device, { values, input, frames, loop, sweptId: 'time', swept });
        compare('Delay', `${where}, mode ${mode}, Time ${what}`, native, browser);
      }
    }
  }
  // And a long time, whose clock is slowest: the bucket-brigade line at its darkest, the chip
  // whining and losing bits. Long enough to hear the first repeat and a little of the second.
  const long = BLOCK * 1700;
  const longInput = testSignal(long, 4, 7, true);
  for (const mode of [1, 2]) {
    for (const time of [1.1, 3.9]) {
      const values = at({ mode, time, feedback: 1, mix: 1 });
      const native = runNative(binary, { id: 'Delay', values, input: longInput, frames: long, outs: 4 });
      const browser = runBrowser(device, { values, input: longInput, frames: long, channels: 4, keyed: true });
      const { rmsA } = compare('Delay', `mode ${mode}, ${time} s`, native, browser);
      assert.ok(rmsA > 1e-2, `mode ${mode} at ${time} s was silent`);
    }
  }
  // A short line fed a burst and then silence, through to the end of its tail: the hiss, the
  // whine and the last steps of a word fade with what the line carries, then stop on both.
  const quiet = BLOCK * 4000;
  const burst = testSignal(quiet, 4, 7, true).map((v, i) => (i < SAMPLE_RATE * 0.3 * 4 ? v : 0));
  for (const [mode, time, feedback] of [[1, 0.05, 0.8], [2, 0.6, 0.6]]) {
    const values = at({ mode, time, feedback, mix: 1 });
    const native = runNative(binary, { id: 'Delay', values, input: burst, frames: quiet, outs: 4 });
    const browser = runBrowser(device, { values, input: burst, frames: quiet, channels: 4, keyed: true });
    compare('Delay', `mode ${mode}, ${time} s, into silence`, native, browser);
    for (let i = (quiet - SAMPLE_RATE * 0.5) * 4; i < quiet * 4; i++) {
      assert.ok(browser[i] === 0, `mode ${mode} at ${time} s is still sounding at the end`);
      assert.ok(native[i] === 0, `mode ${mode} at ${time} s is still sounding at the end, compiled`);
    }
  }
  // And Feedback one: lofi past its retention, where its rounding is random and its lost charge is
  // heard but not fed back, and bbd, whose saturation is made up - the repeats held, the same on both.
  {
    for (const [mode, time] of [[2, 3.2], [1, 0.3], [1, 2.5]]) {
      const values = at({ mode, time, feedback: 1, mix: 1 });
      const native = runNative(binary, { id: 'Delay', values, input: burst, frames: quiet, outs: 4 });
      const browser = runBrowser(device, { values, input: burst, frames: quiet, channels: 4, keyed: true });
      const { rmsA } = compare('Delay', `mode ${mode}, ${time} s, Feedback one`, native, browser);
      assert.ok(rmsA > 1e-3, `mode ${mode} at Feedback one went silent`);
    }
  }
  assert.ok(loudest > 1e-2, 'the Delay modes never made a sound');
});

/** The Delay with its Time handed over per block as a worklet would, and the loop's key as the test signal's. */
function runBrowserMovingFx(descriptor, { values, input, frames, loop, sweptId, swept }) {
  const fx = new PROCESSORS[descriptor.id](SAMPLE_RATE);
  fx.setTempo(120, 0);
  if (loop !== null) fx.setLoop(loop);
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * outChannelsOf(descriptor));
  const inputs = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  const key = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    params[sweptId] = swept.subarray(at, at + n);
    for (let i = 0; i < n; i++) {
      inputs[0][i] = input[(at + i) * 4];
      inputs[1][i] = input[(at + i) * 4 + 1];
      key[0][i] = input[(at + i) * 4 + 2];
      key[1][i] = input[(at + i) * 4 + 3];
    }
    processBlock(fx, descriptor, inputs, n, params, key, at, out);
  }
  return out;
}

// ---- a control with audio patched onto it ------------------------------------------------------
//
// `.param("Cutoff", audio("mod"))` moves a control every sample. The browser's processor is
// handed a block-long array for it and reads it per sample; the UGen, while anything is patched,
// renders the device one sample at a time with the control set from the bus at that sample
// (kPatchPiece in PoptartDevice.cpp). The harness does the same with `-A`, so these say the two
// still agree when a control is being swept at audio rate - a 300 Hz sine across most of its
// range, which no per-block reading could follow.

/** The control's position swept by a sine, as real values per frame. */
function sweptValues(param, frames, hz = 300) {
  return Float32Array.from({ length: frames }, (_, i) =>
    Math.fround(denormalize(param, 0.5 + 0.3 * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE))));
}

/** The browser's processor with one control swept, handed it as the worklet would: per block. */
function runBrowserSwept(descriptor, { values, input, frames, notes, channels, sweptId, swept, also = {} }) {
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * outChannelsOf(descriptor));
  let nextNote = 0;
  const synth = descriptor.kind === 'synth';
  const dev = new PROCESSORS[descriptor.id](SAMPLE_RATE);
  if (typeof dev.setTempo === 'function') dev.setTempo(120, 0);
  const left = new Float32Array(BLOCK);
  const right = new Float32Array(BLOCK);
  const inputs = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  const key = channels >= 4 ? [new Float32Array(BLOCK), new Float32Array(BLOCK)] : null;
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    params[sweptId] = swept.subarray(at, at + n);
    for (const [id, one] of Object.entries(also)) params[id] = one.subarray(at, at + n);
    left.fill(0);
    right.fill(0);
    if (synth) {
      dev.setParams(params);
      dev.setBend(0);
      while (nextNote < notes.length && notes[nextNote].frame < at + n) {
        const one = notes[nextNote++];
        if (one.velocity > 0) dev.queueNoteOn(one.note, one.velocity, one.frame - at);
        else dev.queueNoteOff(one.note, one.frame - at);
      }
      dev.process(left, right, n);
    } else {
      for (let i = 0; i < n; i++) {
        inputs[0][i] = input[(at + i) * channels];
        inputs[1][i] = input[(at + i) * channels + 1];
        if (key) {
          key[0][i] = input[(at + i) * channels + 2];
          key[1][i] = input[(at + i) * channels + 3];
        }
      }
      processBlock(dev, descriptor, inputs, n, params, key, at, out);
      continue;
    }
    for (let i = 0; i < n; i++) {
      out[(at + i) * 2] = left[i];
      out[(at + i) * 2 + 1] = right[i];
    }
  }
  return out;
}

const PATCHED = [
  { id: 'Filter', param: 'cutoff' },
  { id: 'LPG', param: 'level' },
  { id: 'Noise', param: 'tone' },
  { id: 'Formant', param: 'formant' },
  { id: 'Wavetable', param: 'osc1.phase' },
  { id: 'Crossover', param: 'frequency' },
  { id: 'Distort', param: 'drive' },
  { id: 'Distort', param: 'character' },
  { id: 'Distort', param: 'bias' },
  { id: 'Distort', param: 'feedback', pin: { drive: 12 } },
  // Every Grit control a signal moves per sample, each with the stage it feeds turned up.
  { id: 'Grit', param: 'noise', pin: { noise: 1, noisetype: 1 } },
  { id: 'Grit', param: 'smear', pin: { smearwidth: 40 } },
  { id: 'Grit', param: 'smearwidth', pin: { smear: 1 } },
  { id: 'Grit', param: 'drive' },
  { id: 'Grit', param: 'crush', pin: { drive: 12 } },
  { id: 'Grit', param: 'compress', pin: { drive: 12 } },
  { id: 'Grit', param: 'tilt', pin: { drive: 24 } },
  { id: 'Grit', param: 'mix', pin: { drive: 24 } },
  { id: 'Grit', param: 'output' },
  { id: 'FM', param: 'level' },
  { id: 'Wavetable', param: 'osc1.semi' },
  { id: 'Additive', param: 'level' },
  { id: 'Kick', param: 'sweep' },
  { id: 'Hat', param: 'tone' },
  { id: 'Hat', param: 'warp' },
  { id: 'Hat', param: 'attack' },
  { id: 'Drum', param: 'level' },
  { id: 'Analog', param: 'cutoff' },
  { id: 'Analog', param: 'mix' },
  { id: 'Analog', param: 'morph', pin: { 'filter.type': 13, resonance: 0.8, cutoff: 3000 } },
  { id: 'Analog', param: 'open', pin: { 'filter.type': 13, resonance: 0.8, cutoff: 3000 } },
  { id: 'Spring', param: 'drive' },
  { id: 'Spring', param: 'shake' },
  { id: 'Pluck', param: 'level' },
  { id: 'Acid', param: 'cutoff' },
  { id: 'Acid', param: 'resonance' },
  { id: 'Acid', param: 'character' },
  // A Drone swells in over seconds at its defaults: these play it with a short attack.
  { id: 'Drone', param: 'cutoff', pin: { attack: 0.005 } },
  { id: 'Drone', param: 'level', pin: { attack: 0.005 } },
  { id: 'Drone', param: 'shape', pin: { attack: 0.005 } },
  { id: 'Drone', param: 'morph', pin: { attack: 0.005, 'filter.type': 13, resonance: 0.8 } },
  { id: 'Drone', param: 'open', pin: { attack: 0.005, 'filter.type': 13, resonance: 0.8 } },
];

for (const { id, param, pin = {} } of PATCHED) {
  test(`${id} follows audio patched onto ${param} the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 24;
    const index = device.params.findIndex((p) => p.id === param);
    const swept = sweptValues(device.params[index], frames);
    const file = writeFile(path.join(WORK, `${id}-swept.f32`), swept);
    const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
    const synth = device.kind === 'synth';
    const notes = synth ? [{ frame: 0, note: 48, velocity: 0.9 }, { frame: BLOCK * 12, note: 48, velocity: 0 }] : [];
    const channels = inChannelsOf(device);
    const input = synth ? new Float32Array(frames * channels) : testSignal(frames, channels);
    const native = runNative(binary, { id, values, input, frames, notes, samples: [], keyed: null, moving: [{ param: index, file }], outs: outChannelsOf(device) });
    const browser = runBrowserSwept(device, { values, input, frames, notes, channels, sweptId: param, swept });
    const { rmsA } = compare(id, `with ${param} swept at audio rate`, native, browser);
    assert.ok(rmsA > 1e-3, `${id}: nothing came out`);
    // And it has to be moving per sample, not per block: the same run with the control held at
    // each block's first value comes out different.
    const blocky = Float32Array.from(swept, (_, i) => swept[i - (i % BLOCK)]);
    const held = runBrowserSwept(device, { values, input, frames, notes, channels, sweptId: param, swept: blocky });
    let differs = 0;
    for (let i = 0; i < held.length; i++) differs = Math.max(differs, Math.abs(held[i] - browser[i]));
    assert.ok(differs > 1e-3, `${id}: sweeping ${param} per sample sounded no different from per block`);
  });
}

// The Spring's transition frequency is read once a block and glides from there, bending what is
// already in the springs: swept slowly across its range, the glide and the fractional stretch
// have to follow the same path on both engines.
test('Spring glides its transition frequency the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Spring');
  const frames = BLOCK * 240;
  const index = device.params.findIndex((p) => p.id === 'transition');
  const swept = sweptValues(device.params[index], frames, 3);
  const file = writeFile(path.join(WORK, 'Spring-transition.f32'), swept);
  const values = defaultValues(device);
  const input = testSignal(frames, 2);
  for (const [what, over] of [['rising', { chirp: 0.8 }], ['falling, fed back past one', { chirp: -0.8, feedback: 1.2 }]]) {
    const set = values.map((v, i) => (device.params[i].id in over ? over[device.params[i].id] : v));
    const native = runNative(binary, { id: 'Spring', values: set, input, frames, notes: [], samples: [], keyed: null, moving: [{ param: index, file }], outs: 2 });
    const browser = runBrowserSwept(device, { values: set, input, frames, notes: [], channels: 2, sweptId: 'transition', swept });
    const { rmsA } = compare('Spring', `${what}, with the transition swept`, native, browser);
    assert.ok(rmsA > 1e-3, 'nothing came out');
  }
});

test('Spring is tuned and pinged by routed notes the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Spring');
  const frames = BLOCK * 240;
  const values = defaultValues(device);
  const input = testSignal(frames, 2);
  // Off the block edges, at different pitches and velocities, two inside one block, and one
  // under the lowest transition frequency.
  const notes = [
    { frame: 61, note: 72, velocity: 1 },
    { frame: BLOCK * 30 + 5, note: 84, velocity: 0.4 },
    { frame: BLOCK * 30 + 90, note: 60, velocity: 0.8 },
    { frame: BLOCK * 80 + 127, note: 72, velocity: 0 },
    { frame: BLOCK * 120 + 64, note: 30, velocity: 1 },
    { frame: BLOCK * 170 + 1, note: 96, velocity: 0.7 },
  ];
  const native = runNative(binary, { id: 'Spring', values, input, frames, notes, keyed: false, samples: [], outs: 2 });
  const browser = runBrowser(device, { values, input, frames, notes, channels: 2, keyed: false });
  const { rmsA } = compare('Spring', 'with notes routed in', native, browser);
  assert.ok(rmsA > 1e-3, 'nothing came out');
});

// The circuit models under a cutoff swept at audio rate: each one's own tuning path, resonant and
// driven, per sample on both engines.
for (const name of DRIVEN_MODES) {
  test(`Filter's ${name} follows a cutoff swept at audio rate the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === 'Filter');
    const frames = BLOCK * 24;
    const index = device.params.findIndex((p) => p.id === 'cutoff');
    const swept = sweptValues(device.params[index], frames);
    const file = writeFile(path.join(WORK, `Filter-${name}-swept.f32`), swept);
    const pin = { mode: FILTER_MODES.indexOf(name), resonance: 0.9, drive: 4, morph: 0.4 };
    const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
    const input = testSignal(frames, 2);
    const native = runNative(binary, { id: 'Filter', values, input, frames, moving: [{ param: index, file }] });
    const browser = runBrowserSwept(device, { values, input, frames, notes: [], channels: 2, sweptId: 'cutoff', swept });
    const { rmsA } = compare('Filter', `${name} with its cutoff swept at audio rate`, native, browser);
    assert.ok(rmsA > 1e-3, `Filter ${name}: nothing came out`);
  });
}

// The notch bank with its spacing and its width moved at audio rate, clean and driven - the
// ripping sound: six notches, the depths, the fade, the makeup and the grab recomputed per sample
// on both engines. (Its cutoff swept is in the driven-modes loop above.)
for (const id of ['morph', 'resonance']) {
  for (const drive of [1, 6]) {
    test(`Filter's notches follows its ${id} swept at audio rate the same on both engines, at drive ${drive}`, { skip: compiler ? false : 'no clang++' }, () => {
      const binary = buildHarness(devices);
      const { device } = devices.find((d) => d.id === 'Filter');
      const frames = BLOCK * 24;
      const index = device.params.findIndex((p) => p.id === id);
      const swept = sweptValues(device.params[index], frames);
      const file = writeFile(path.join(WORK, `Filter-notches-${id}-${drive}-swept.f32`), swept);
      const pin = { mode: FILTER_MODES.indexOf('notches'), cutoff: 120, resonance: 0.85, drive, morph: 0.5 };
      const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
      const input = testSignal(frames, 2);
      const native = runNative(binary, { id: 'Filter', values, input, frames, moving: [{ param: index, file }] });
      const browser = runBrowserSwept(device, { values, input, frames, notes: [], channels: 2, sweptId: id, swept });
      const { rmsA } = compare('Filter', `notches with its ${id} swept at audio rate, drive ${drive}`, native, browser);
      assert.ok(rmsA > 1e-3, `Filter notches ${id}: nothing came out`);
    });
  }
}

// The vowel moved at audio rate along both of its axes, ringing and driven: the bilinear blend,
// the trim and the saturation limits recomputed per sample on both engines.
for (const id of ['morph', 'open']) {
  test(`Filter's formant follows its ${id} swept at audio rate the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === 'Filter');
    const frames = BLOCK * 24;
    const index = device.params.findIndex((p) => p.id === id);
    const swept = sweptValues(device.params[index], frames);
    const file = writeFile(path.join(WORK, `Filter-formant-${id}-swept.f32`), swept);
    const pin = { mode: FILTER_MODES.indexOf('formant'), cutoff: 900, resonance: 0.9, drive: 5, morph: 0.3, open: 0.6 };
    const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
    const input = testSignal(frames, 2);
    const native = runNative(binary, { id: 'Filter', values, input, frames, moving: [{ param: index, file }] });
    const browser = runBrowserSwept(device, { values, input, frames, notes: [], channels: 2, sweptId: id, swept });
    const { rmsA } = compare('Filter', `formant with its ${id} swept at audio rate`, native, browser);
    assert.ok(rmsA > 1e-3, `Filter formant ${id}: nothing came out`);
  });
}

// ---- Analog voices across a change of Voices ----------------------------------------------------
//
// Voices going from many to one and back with notes held (a preset switched mid-note does it): every
// note has to end on its off, on both engines, and both have to be silent once the releases are over.

test('Analog ends every note when Voices changes with notes held, the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Analog');
  const frames = BLOCK * 64;
  const index = device.params.findIndex((p) => p.id === 'voices');
  // 8, then 1 with the chord still held, then 8 again, each from a block's start.
  const swept = Float32Array.from({ length: frames }, (_, i) => (i < BLOCK * 6 ? 8 : i < BLOCK * 14 ? 1 : 8));
  const file = writeFile(path.join(WORK, 'Analog-voices.f32'), swept);
  const values = device.params.map((p) => (p.id === 'ampenv.release' ? 0.05 : p.default));
  const chord = (frame, ns, velocity) => ns.map((note) => ({ frame, note, velocity }));
  const notes = [
    ...chord(0, [36, 43, 48, 55], 0.9),
    ...chord(BLOCK * 8 + 17, [40], 0.7),
    ...chord(BLOCK * 10 + 3, [36, 43, 48, 55], 0),
    ...chord(BLOCK * 16 + 40, [40], 0),
  ];
  const input = new Float32Array(frames * 2);
  const native = runNative(binary, { id: 'Analog', values, input, frames, notes, moving: [{ param: index, file }] });
  const browser = runBrowserSwept(device, { values, input, frames, notes, channels: 2, sweptId: 'voices', swept });
  const { rmsA } = compare('Analog', 'with Voices changed under held notes', native, browser);
  assert.ok(rmsA > 1e-3, 'Analog: nothing came out');
  let tail = 0;
  for (let i = BLOCK * 40 * 2; i < native.length; i++) tail = Math.max(tail, Math.abs(native[i]));
  assert.ok(tail < 1e-5, `Analog: still sounding (${tail}) after every note ended`);
});

// ---- a slide ------------------------------------------------------------------------------------
//
// A note marked to slide (pattern-core's Sig#slide) glides from the note that sounded last over the
// synth's Glide and carries its envelopes on, overlapping or not, on every synth with a Glide. The
// browser's side is spec'd in web-engine/slide.test.mjs; this holds the desktop's to it.

const SLIDERS = ['FM', 'Wavetable', 'Formant', 'Additive', 'Analog', 'Acid'];
const SLIDES = [
  { what: 'sliding legato', notes: [
    { frame: 0, note: 48, velocity: 0.9 },
    { frame: BLOCK * 6 + 19, note: 55, velocity: 0.6, slide: true },
    { frame: BLOCK * 8, note: 48, velocity: 0 },
    { frame: BLOCK * 14 + 3, note: 55, velocity: 0 },
  ] },
  // The acid case: the note before has ended and is letting go, and the slide takes it back up.
  { what: 'sliding into a note letting go', notes: [
    { frame: 0, note: 48, velocity: 0.9 },
    { frame: BLOCK * 6, note: 48, velocity: 0 },
    { frame: BLOCK * 9 + 50, note: 53, velocity: 0.7, slide: true },
    { frame: BLOCK * 16, note: 53, velocity: 0 },
    { frame: BLOCK * 18 + 7, note: 60, velocity: 0.8, slide: true },
    { frame: BLOCK * 22 + 90, note: 60, velocity: 0 },
  ] },
  { what: 'sliding with nothing sounding', notes: [
    { frame: 77, note: 50, velocity: 0.9, slide: true },
    { frame: BLOCK * 8, note: 50, velocity: 0 },
  ] },
  // The last note of the chord is the one carried on; a plain note beside a slide takes its own.
  { what: 'sliding out of a chord', notes: [
    { frame: 0, note: 48, velocity: 0.8 },
    { frame: 0, note: 52, velocity: 0.8 },
    { frame: 0, note: 55, velocity: 0.8 },
    { frame: BLOCK * 5 + 33, note: 57, velocity: 0.7, slide: true },
    { frame: BLOCK * 8, note: 60, velocity: 0.6 },
    { frame: BLOCK * 8, note: 62, velocity: 0.6, slide: true },
    { frame: BLOCK * 12, note: 48, velocity: 0 },
    { frame: BLOCK * 12, note: 52, velocity: 0 },
    { frame: BLOCK * 12, note: 55, velocity: 0 },
    { frame: BLOCK * 12, note: 57, velocity: 0 },
    { frame: BLOCK * 14, note: 60, velocity: 0 },
    { frame: BLOCK * 14, note: 62, velocity: 0 },
  ] },
];

for (const id of SLIDERS) {
  test(`${id} slides a note the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 40;
    const input = new Float32Array(frames * 2);
    const at = (pin) => device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
    const settings = [{ glide: 0.05 }, { glide: 0 }, { glide: 0.05, voices: 1 }, { glide: 0.02, voices: 2 }];
    if (id === 'Wavetable') settings.push({ glide: 0.05, 'glide.mode': 1 }, { glide: 0, 'glide.mode': 1, voices: 1 });
    for (const pin of settings) {
      const values = at(pin);
      for (const way of SLIDES) {
        const what = `${way.what} at ${JSON.stringify(pin)}`;
        const { rmsA } = compare(id, what,
          runNative(binary, { id, values, input, frames, notes: way.notes }),
          runBrowser(device, { values, input, frames, notes: way.notes, channels: 2 }));
        assert.ok(rmsA > 1e-3, `${id} ${what}: nothing came out`);
      }
    }
    // And the slide is heard: the same notes played plainly come out otherwise, but for a slide
    // with nothing sounding, which is a plain note.
    const values = at({ glide: 0.05 });
    const plain = (notes) => notes.map(({ slide, ...n }) => n);
    const differs = (a, b) => a.some((x, i) => Math.abs(x - b[i]) > 1e-3);
    for (const way of SLIDES) {
      const slid = runNative(binary, { id, values, input, frames, notes: way.notes });
      const played = runNative(binary, { id, values, input, frames, notes: plain(way.notes) });
      if (way.what === 'sliding with nothing sounding') assert.ok(!differs(slid, played), `${id}: a slide with nothing sounding is not a plain note`);
      else assert.ok(differs(slid, played), `${id} ${way.what}: the slide made no difference`);
    }
  });
}

// ---- the Additive's partials, moved ------------------------------------------------------------
//
// The controls that shape the partials are read where each block ends and every partial's level
// and step ramped there across the block, on both engines - so a signal on any of them has to come
// out the same, and has to be heard moving.

for (const param of ['partials', 'tilt', 'odd', 'stretch', 'damp', 'peak', 'focus']) {
  test(`Additive follows a signal on ${param} the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === 'Additive');
    const frames = BLOCK * 24;
    const index = device.params.findIndex((p) => p.id === param);
    const swept = sweptValues(device.params[index], frames, 20);
    const file = writeFile(path.join(WORK, `Additive-${param}.f32`), swept);
    const values = device.params.map((p) => (p.id === 'partials' && param !== 'partials' ? 48 : p.id === 'focus' && param === 'peak' ? 0.7 : p.id === 'peak' && param === 'focus' ? 9.5 : p.default));
    const notes = [{ frame: 0, note: 45, velocity: 0.9 }, { frame: BLOCK * 3, note: 52, velocity: 0.7 }, { frame: BLOCK * 16, note: 45, velocity: 0 }];
    const input = new Float32Array(frames * 2);
    const native = runNative(binary, { id: 'Additive', values, input, frames, notes, moving: [{ param: index, file }] });
    const browser = runBrowserSwept(device, { values, input, frames, notes, channels: 2, sweptId: param, swept });
    const { rmsA } = compare('Additive', `with ${param} moving`, native, browser);
    assert.ok(rmsA > 1e-3, 'nothing came out');
    const still = runBrowser(device, { values, input, frames, notes });
    let differs = 0;
    for (let i = 0; i < still.length; i++) differs = Math.max(differs, Math.abs(still[i] - browser[i]));
    assert.ok(differs > 1e-3, `moving ${param} sounded no different from leaving it`);
  });
}

// Lock and Clear are triggers read on a rising edge, sample by sample, with Peak moving between
// them: a chord sounding, a note started after two locks, a Clear, and a lock again.
test('Additive latches and clears partials the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Additive');
  const index = (id) => device.params.findIndex((p) => p.id === id);
  const frames = BLOCK * 40;
  const pulse = (...spans) => Float32Array.from({ length: frames }, (_, i) => (spans.some(([a, b]) => i >= a && i < b) ? 1 : 0));
  const peak = Float32Array.from({ length: frames }, (_, i) => Math.fround(2.2 + 14 * (i / frames) + 3 * Math.sin((2 * Math.PI * 5 * i) / SAMPLE_RATE)));
  const lock = pulse([BLOCK * 6 + 17, BLOCK * 6 + 90], [BLOCK * 12, BLOCK * 14], [BLOCK * 24 + 5, BLOCK * 24 + 6], [BLOCK * 30 + 40, BLOCK * 31]);
  const clear = pulse([BLOCK * 20 + 64, BLOCK * 20 + 70]);
  const sweeps = { peak, lock, clear };
  const files = Object.fromEntries(Object.entries(sweeps).map(([id, v]) => [id, writeFile(path.join(WORK, `Additive-${id}.f32`), v)]));
  const values = device.params.map((p) => ({ partials: 32, focus: 0.8, tilt: -3, damp: 0.2 })[p.id] ?? p.default);
  const notes = [
    { frame: 0, note: 45, velocity: 0.9 }, { frame: BLOCK * 3, note: 52, velocity: 0.7 },
    { frame: BLOCK * 16 + 9, note: 57, velocity: 0.8 }, { frame: BLOCK * 34, note: 45, velocity: 0 },
  ];
  const input = new Float32Array(frames * 2);
  const native = runNative(binary, { id: 'Additive', values, input, frames, notes, moving: Object.keys(sweeps).map((id) => ({ param: index(id), file: files[id] })) });
  const browser = runBrowserSwept(device, { values, input, frames, notes, channels: 2, sweptId: 'peak', swept: peak, also: { lock, clear } });
  const { rmsA } = compare('Additive', 'latching and clearing partials', native, browser);
  assert.ok(rmsA > 1e-3, 'nothing came out');
  // And the latches are heard: with no Lock at all the same run comes out otherwise.
  const none = runBrowserSwept(device, { values, input, frames, notes, channels: 2, sweptId: 'peak', swept: peak, also: { lock: pulse(), clear } });
  let differs = 0;
  for (let i = 0; i < none.length; i++) differs = Math.max(differs, Math.abs(none[i] - browser[i]));
  assert.ok(differs > 1e-3, 'Lock made no difference');
});

test('a drawn Additive spectrum plays the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Additive');
  const spectrum = device.params.findIndex((p) => p.id === 'spectrum');
  const slot = device.params[spectrum].options.length;
  const table = drawnTable();
  const file = writeFile(path.join(WORK, 'Additive-spectrum.f32'), table);
  const frames = BLOCK * 24;
  const notes = [{ frame: 0, note: 40, velocity: 0.9 }, { frame: BLOCK * 5 + 3, note: 59, velocity: 0.6 }, { frame: BLOCK * 15, note: 40, velocity: 0 }];
  const input = new Float32Array(frames * 2);
  for (const [when, change] of [['at its defaults', {}], ['with every partial, stretched and damped', { partials: 64, tilt: 0, stretch: 0.05, damp: 0.4 }]]) {
    const values = device.params.map((p, i) => (i === spectrum ? slot : (p.id in change ? change[p.id] : p.default)));
    const native = runNative(binary, { id: 'Additive', values, input, frames, notes, shapes: [{ param: spectrum, slot, file }] });
    const browser = runBrowser(device, { values, input, frames, notes, shapes: [{ param: 'spectrum', slot, table }] });
    const { rmsA } = compare('Additive', `through a drawn spectrum ${when}`, native, browser);
    assert.ok(rmsA > 1e-3, 'nothing came out');
    // Not the flat spectrum a slot with nothing drawn in it plays.
    const flat = runNative(binary, { id: 'Additive', values, input, frames, notes });
    let differs = 0;
    for (let i = 0; i < native.length; i++) differs = Math.max(differs, Math.abs(native[i] - flat[i]));
    assert.ok(differs > 1e-3, `Additive ${when}: the drawn spectrum sounded like a flat one`);
  }
});

// The Drum reads its sound controls once, a sample into each hit: with them patched to audio and
// hits all over the blocks - on an edge, off them, two a sample apart, one on a block's last
// sample - every hit has to be struck with the same values on both engines.
test('Drum strikes each hit with its controls where it lands, the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Drum');
  const frames = BLOCK * 24;
  const notes = [0, 37, 38, BLOCK * 3 + 127, BLOCK * 6, BLOCK * 9 + 64, BLOCK * 15 + 1]
    .map((frame, k) => ({ frame, note: 45 + 3 * k, velocity: 0.6 + 0.05 * k }));
  const input = new Float32Array(frames * 2);
  let loudest = 0;
  // With both operators up (and a Drop to time), so every FM control is heard where it is swept.
  const fmOn = { noise: 0.3, fm: 0.5, fm2: 0.4, fmfeedback: 0.3, fmnoise: 0.3, drop: 12 };
  for (const param of ['material', 'pitch', 'noisetone', 'decay', 'stutter', 'edge', 'ring', 'noisetail', 'drive', 'noiselength', 'fm', 'fmratio', 'cutoff', 'resonance', 'filtersweep', 'filterdecay',
    'droptime', 'fmdecay', 'fmsnap', 'fmfeedback', 'fmnoise', 'fm2', 'fm2ratio', 'algorithm']) {
    const index = device.params.findIndex((p) => p.id === param);
    const swept = sweptValues(device.params[index], frames, 40);
    const file = writeFile(path.join(WORK, `Drum-latch-${param}.f32`), swept);
    const values = defaultValues(device).map((v, i) => (device.params[i].id in fmOn ? fmOn[device.params[i].id] : v));
    const native = runNative(binary, { id: 'Drum', values, input, frames, notes, samples: [], keyed: null, moving: [{ param: index, file }], outs: 2 });
    const browser = runBrowserSwept(device, { values, input, frames, notes, channels: 2, sweptId: param, swept });
    const { rmsA } = compare('Drum', `with ${param} patched, struck at every hit`, native, browser);
    loudest = Math.max(loudest, rmsA);
  }
  assert.ok(loudest > 1e-3, 'nothing came out');
});

// The band color's width and center moved per sample: both are read in the sample loop, and the
// sine's phase and the random level's glide have to follow them the same way on both engines.
for (const param of ['character', 'pitch']) {
  test(`Noise's band color follows audio patched onto ${param} the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === 'Noise');
    const frames = BLOCK * 24;
    const index = device.params.findIndex((p) => p.id === param);
    const swept = sweptValues(device.params[index], frames);
    const file = writeFile(path.join(WORK, `Noise-band-${param}-swept.f32`), swept);
    const colorIndex = device.params.findIndex((p) => p.id === 'color');
    const values = defaultValues(device).map((v, i) => (i === colorIndex ? 10 : v));
    const notes = [{ frame: 0, note: 57, velocity: 0.9 }, { frame: BLOCK * 12, note: 57, velocity: 0 }];
    const input = new Float32Array(frames * inChannelsOf(device));
    const native = runNative(binary, { id: 'Noise', values, input, frames, notes, samples: [], keyed: null, moving: [{ param: index, file }], outs: 2 });
    const browser = runBrowserSwept(device, { values, input, frames, notes, channels: inChannelsOf(device), sweptId: param, swept });
    const { rmsA } = compare('Noise', `band with ${param} swept at audio rate`, native, browser);
    assert.ok(rmsA > 1e-3, 'nothing came out');
  });
}

// Every Noise color over a minute: the chaotic map turns one bit of rounding into a different
// sequence within a few hundred steps, and the shift register and the random streams never repeat
// themselves, so the short runs above cannot see a divergence that begins later. One held note.
test('Noise plays every color the same on both engines for a minute', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Noise');
  const frames = SAMPLE_RATE * 60;
  const notes = [{ frame: 0, note: 57, velocity: 0.9 }, { frame: frames - BLOCK * 8, note: 57, velocity: 0 }];
  const input = new Float32Array(frames * inChannelsOf(device));
  const settings = [];
  for (let color = 0; color < 11; color++) for (const character of [0, 0.5, 1]) settings.push({ color, character });
  // And a pitch that is not a whole number of semitones, which is the clock rounding the grid is for.
  for (const color of [7, 8, 9, 10]) settings.push({ color, character: 0.35, pitch: 5.3 });
  for (const one of settings) {
    const values = device.params.map((p) => (p.id in one ? one[p.id] : p.id === 'ampenv.sustain' ? 1 : p.default));
    const native = runNative(binary, { id: 'Noise', values, input, frames, notes, samples: [], keyed: null, outs: 2 });
    const browser = runBrowser(device, { values, input, frames, notes, channels: inChannelsOf(device), keyed: false, load: null });
    const { rmsA } = compare('Noise', `a minute of color ${one.color} at Character ${one.character}${one.pitch ? ` and Pitch ${one.pitch}` : ''}`, native, browser);
    assert.ok(rmsA > 1e-3, `color ${one.color} at ${one.character}: nothing came out`);
  }
});

// ---- the looper, played through passes ---------------------------------------------------------
//
// A looper does nothing worth comparing until somebody records, so it is driven the way a person
// plays it: Record pressed and Clear moved per sample (as a patched control, `-A` on the harness)
// - a short press mid-bar, a press 4 ms after a line and one 50 ms after, a hold through a line,
// releases between lines, a stretch reversed, a clear and a new take - at the default tempo and
// another, with speed, Mix and Length moved, and the track stopped mid-pass and started again.

/** Noise and two tones, all the way through: a take of silence would compare two silences. */
function loopInput(frames) {
  const next = rng(41);
  const sig = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const t = i / SAMPLE_RATE;
    const noise = (next() * 2 - 1) * 0.2;
    sig[i * 2] = Math.fround(Math.sin(2 * Math.PI * 196 * t) * 0.4 + noise);
    sig[i * 2 + 1] = Math.fround(Math.sin(2 * Math.PI * 293 * t + 0.4) * 0.4 + noise * 0.7);
  }
  return sig;
}

/** The browser's processor with several controls moving per sample, handed them per block. */
function runBrowserMoving(descriptor, { values, input, frames, bpm, moving, runs = [] }) {
  const fx = new PROCESSORS[descriptor.id](SAMPLE_RATE);
  fx.setTempo(bpm, 0);
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * 2);
  const inputs = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    for (const [id, data] of Object.entries(moving)) params[id] = data.subarray(at, at + n);
    // The track stopping or playing, told at the block it lands in (the harness's -r).
    for (const [frame, on] of runs) if (frame >= at && frame < at + n) fx.setRunning(on);
    for (let i = 0; i < n; i++) {
      inputs[0][i] = input[(at + i) * 2];
      inputs[1][i] = input[(at + i) * 2 + 1];
    }
    processBlock(fx, descriptor, inputs, n, params, null, at, out);
  }
  return out;
}

test('Looper records, plays, overdubs, clears and records again the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Looper');
  const index = (id) => device.params.findIndex((p) => p.id === id);
  for (const bpm of [120, 137]) {
    const bar = (4 * 60 / bpm) * SAMPLE_RATE;
    const f = (bars, sec = 0) => Math.round(bars * bar + sec * SAMPLE_RATE);
    const frames = Math.ceil(f(10) / BLOCK) * BLOCK;
    const input = loopInput(frames);
    const span = (pairs) => Float32Array.from({ length: frames }, (_, i) => (pairs.some(([a, b]) => i >= a && i < b) ? 1 : 0));
    const moving = {
      // A short press mid-bar (the take); one 4 ms after a line (an overdub on that line) held
      // through the next and let go between lines; one 50 ms after a line (waits a line); after
      // the clear, a short press for a new take.
      record: span([[f(0.4), f(0.4, 0.03)], [f(2, 0.004), f(3.3)], [f(4, 0.05), f(4, 0.08)], [f(6.6), f(6.6, 0.02)]]),
      reverse: span([[f(5.3), f(5.6)]]),
      clear: span([[f(5.8), f(5.8) + 100]]),
    };
    const files = Object.fromEntries(Object.entries(moving).map(([id, data]) => [id, writeFile(path.join(WORK, `Looper-${id}-${bpm}.f32`), data)]));
    const at = (n) => Math.round(f(n) / BLOCK) * BLOCK;
    const settings = [
      ['at the defaults', {}],
      ['faster, mostly input', { speed: 1.5, mix: 0.2 }],
      ['slower, mostly loop', { speed: 0.7, mix: 0.8 }],
      ['two-bar passes', { mix: 0.3, length: 1 }],
      // Mix 1 hears the loop alone and still records the input at full.
      ['the loop alone', { mix: 1 }],
      // Stopped mid-pass after the overdubs, so the pass plays out, and started again a bar on.
      ['stopped and started', {}, [[at(4.7), false], [at(5.9), true]]],
    ];
    for (const [what, pin, runs = []] of settings) {
      const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
      const native = runNative(binary, {
        id: 'Looper', values, input, frames, bpm,
        moving: Object.keys(moving).map((id) => ({ param: index(id), file: files[id] })),
        extra: runs.flatMap(([frame, on]) => ['-r', `${frame}:${on ? 1 : 0}`]),
      });
      const browser = runBrowserMoving(device, { values, input, frames, bpm, moving, runs });
      compare('Looper', `at ${bpm} bpm, ${what}`, native, browser);
      if (pin.mix === 0.8) {
        // And the loop played: the bar after the take is not silence.
        let energy = 0;
        for (let i = f(2, 0.05) * 2; i < f(2.9) * 2; i++) energy += browser[i] * browser[i];
        assert.ok(Math.sqrt(energy / (f(2.9) - f(2, 0.05)) / 2) > 0.02, `Looper at ${bpm} bpm: the loop was silent`);
      }
    }
  }
});

test('Looper stops and starts, undoes, and switches slots the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Looper');
  const index = (id) => device.params.findIndex((p) => p.id === id);
  for (const bpm of [120, 137]) {
    const bar = (4 * 60 / bpm) * SAMPLE_RATE;
    const f = (bars, sec = 0) => Math.round(bars * bar + sec * SAMPLE_RATE);
    const frames = Math.ceil(f(14) / BLOCK) * BLOCK;
    const input = loopInput(frames);
    const span = (pairs) => Float32Array.from({ length: frames }, (_, i) => (pairs.some(([a, b]) => i >= a && i < b) ? 1 : 0));
    const moving = {
      // A take in bar 1; overdubs in bar 3 and (a press 4 ms after its line) bar 5; an undo in
      // bar 6 (its crossfade landing mid-bar, where the loop is heard) and one in the middle of
      // an overdub in bar 8; slot 2 asked for in bar 9 with a take there in bar 11; slot 1 again
      // just after bar 13's line.
      record: span([[f(0.4), f(0.4, 0.03)], [f(2.6), f(2.6, 0.03)], [f(5, 0.004), f(5, 0.03)], [f(7.6), f(7.6, 0.03)], [f(10.2), f(10.2, 0.03)]]),
      undo: span([[f(6.5) + 37, f(6.5, 0.02)], [f(8.5), f(8.5, 0.02)]]),
      // Stopped from 3.6 bars to 4.3, so it comes back from its top on bar 5.
      play: Float32Array.from({ length: frames }, (_, i) => (i >= f(3.6) && i < f(4.3) ? 0 : 1)),
      slot: Float32Array.from({ length: frames }, (_, i) => (i >= f(9.3) && i < f(13, 0.01) ? 2 : 1)),
    };
    const files = Object.fromEntries(Object.entries(moving).map(([id, data]) => [id, writeFile(path.join(WORK, `Looper-perform-${id}-${bpm}.f32`), data)]));
    const settings = [
      ['at the defaults', {}],
      ['two-bar loops, mostly loop', { mix: 0.7, length: 1 }],
      ['faster', { speed: 1.5, mix: 0.4 }],
      ['the loop alone', { mix: 1 }],
    ];
    for (const [what, pin] of settings) {
      const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
      const native = runNative(binary, {
        id: 'Looper', values, input, frames, bpm,
        moving: Object.keys(moving).map((id) => ({ param: index(id), file: files[id] })),
      });
      const browser = runBrowserMoving(device, { values, input, frames, bpm, moving });
      compare('Looper', `performing at ${bpm} bpm, ${what}`, native, browser);
      // And the second slot's loop played: bar 12 is not silence.
      let energy = 0;
      for (let i = f(12, 0.05) * 2; i < f(12.9) * 2; i++) energy += browser[i] * browser[i];
      assert.ok(Math.sqrt(energy / (f(12.9) - f(12, 0.05)) / 2) > 0.02, `Looper at ${bpm} bpm, ${what}: slot 2 was silent`);
    }
  }
});

// ---- the convolver, which has no processor of ours to be compared against ----------------------
//
// Every device above is two implementations of one piece of JavaScript. The convolver is not: in
// the browser it is a graph of stock Web Audio nodes, so the thing the compiled device has to
// agree with is CHROMIUM. That cannot be imported, so it is written out here instead - from
// Blink's own source, cited in own/convolver.cc and own/dsp/convolve.h - and the compiled device
// is held to it:
//
//   - a delay that writes the sample and then reads back `delayTime * sampleRate` frames with
//     linear interpolation, so a predelay of nothing passes the signal through;
//   - a convolution, written here as the plain sum over the taps that it is by definition, which
//     is also what checks that the compiled device's partitioned transform is ALIGNED - an
//     overlap-save stage a sample out would pass every other test in this file;
//   - the gain a normalized response is given, which is the one number in all of this that could
//     only be read off Chromium: the response's RMS power inverted, a -58 dB calibration, and
//     44100 over the sample rate;
//   - the two filter sections, with Q in DECIBELS because that is what Web Audio means by Q on a
//     lowpass and a highpass.
//
// The five SPACES are poptart's own JavaScript, and they are the browser's own function here -
// so the responses themselves are compared, not a second opinion about them.

/** A context with just enough of one for synthesizeImpulse, which only asks for these two. */
function fakeContext(sampleRate) {
  return {
    sampleRate,
    createBuffer: (channels, length, rate) => {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return { length, sampleRate: rate, numberOfChannels: channels, getChannelData: (i) => data[i] };
    },
  };
}

/** Blink's CalculateNormalizationScale, in the language the reference is written in. */
function normalizationScale(channels, frames, sampleRate) {
  let power = 0;
  for (const data of channels) for (let i = 0; i < frames; i++) power += data[i] * data[i];
  power = Math.sqrt(power / (channels.length * frames));
  if (!Number.isFinite(power) || power < 0.000125) power = 0.000125;
  return (1 / power) * (10 ** (0.05 * -58)) * (44100 / sampleRate);
}

/** A response, normalized as Chromium normalizes one: in place, and rounded to float. */
function normalized(left, right, sampleRate) {
  const scale = normalizationScale([left, right], left.length, sampleRate);
  const l = new Float32Array(left.length);
  const r = new Float32Array(right.length);
  for (let i = 0; i < left.length; i++) { l[i] = Math.fround(left[i] * scale); r[i] = Math.fround(right[i] * scale); }
  return { left: l, right: r, scale };
}

/** One of the five spaces, through the browser's own function. */
function spaceResponse(which, seconds) {
  const buffer = synthesizeImpulse(fakeContext(SAMPLE_RATE), IR_NAMES[which] ?? 'hall', seconds);
  return normalized(buffer.getChannelData(0), buffer.getChannelData(1), SAMPLE_RATE);
}

/** Blink's Delay, one channel. */
function delayLine(sampleRate) {
  const length = Math.max(2, Math.round(0.3 * sampleRate)) + 2;
  const buf = new Float64Array(length);
  let at = 0;
  return (x, frames) => {
    const want = Math.min(Math.max(frames, 0), length - 1);
    buf[at] = x;
    let read = at + length - want;
    while (read >= length) read -= length;
    const i1 = Math.floor(read);
    const frac = read - i1;
    const i2 = (i1 + 1) % length;
    at = (at + 1) % length;
    return buf[i1] + frac * (buf[i2] - buf[i1]);
  };
}

/** The whole device, as the browser's graph computes it. */
function convolverReference(descriptor, { values, input, frames, response }) {
  const v = {};
  descriptor.params.forEach((p, i) => { v[p.id] = Math.fround(values[i]); });
  const q = 10 ** (1 / 20);                       // a BiquadFilterNode's default Q, in dB
  const lowpass = BIQUAD_TYPES.indexOf('lowpass');
  const highpass = BIQUAD_TYPES.indexOf('highpass');
  const cut = [new Biquad(), new Biquad()];
  const damp = [new Biquad(), new Biquad()];
  for (const b of cut) b.set(highpass, v.lowcut, 0, q, SAMPLE_RATE);
  for (const b of damp) b.set(lowpass, v.damping, 0, q, SAMPLE_RATE);
  const pre = [delayLine(SAMPLE_RATE), delayLine(SAMPLE_RATE)];
  const taps = [response.left, response.right];
  const history = [new Float64Array(frames), new Float64Array(frames)];
  const out = new Float32Array(frames * 2);
  const gain = 10 ** (v.output / 20);
  const predelayFrames = Math.min(Math.max(v.predelay, 0), 0.3) * SAMPLE_RATE;
  for (let ch = 0; ch < 2; ch++) {
    for (let i = 0; i < frames; i++) history[ch][i] = pre[ch](input[i * 2 + ch], predelayFrames);
  }
  for (let ch = 0; ch < 2; ch++) {
    const ir = taps[ch];
    const n = Math.min(ir.length, frames);
    for (let i = 0; i < frames; i++) {
      let wet = 0;
      const until = Math.min(n - 1, i);
      for (let k = 0; k <= until; k++) wet += history[ch][i - k] * ir[k];
      wet = damp[ch].next(cut[ch].next(wet));
      out[i * 2 + ch] = Math.fround((input[i * 2 + ch] + wet * v.mix) * gain);
    }
  }
  return out;
}

const CONVOLVER = devices.find((d) => d.id === 'Convolver')?.device;

test('the gain a normalized response gets is the one Chromium gives it', () => {
  // A unit impulse has RMS power 1/sqrt(2 * frames) across two channels, so the scale is a
  // closed form and the formula can be checked rather than only mirrored.
  const left = new Float32Array(16);
  const right = new Float32Array(16);
  left[0] = 1;
  right[0] = 1;
  const scale = normalizationScale([left, right], 16, 44100);
  const want = Math.sqrt(16) * (10 ** (-58 / 20));
  assert.ok(Math.abs(scale - want) / want < 1e-12, `${scale} should be ${want}`);
  // And the sample rate divides it out: the same response read twice as fast is half the gain.
  assert.ok(Math.abs(normalizationScale([left, right], 16, 88200) - scale / 2) < 1e-12);
  // Silence is not amplified without limit.
  assert.ok(normalizationScale([new Float32Array(16), new Float32Array(16)], 16, 44100) <= 1 / 0.000125);
});

test('the Convolver convolves what Chromium would convolve', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const frames = BLOCK * 16;
  const input = testSignal(frames, 2, 7);
  const irParam = CONVOLVER.params.findIndex((p) => p.id === 'ir');
  let loudest = 0;

  // Each of the five spaces, at the shortest length - which is the one whose every partition is
  // laid out on the block the space changes (see Convolver::prepare), so the comparison is of
  // the whole response rather than of a tail still arriving.
  for (let which = 0; which < IR_NAMES.length; which++) {
    const values = defaultValues(CONVOLVER).map((v, i) => (i === irParam ? which : v));
    values[CONVOLVER.params.findIndex((p) => p.id === 'size')] = 0.3;
    const response = spaceResponse(which, 0.3);
    const mine = runNative(binary, { id: 'Convolver', values, input, frames });
    const theirs = convolverReference(CONVOLVER, { values, input, frames, response });
    const { rmsA } = compare('Convolver', `the ${IR_NAMES[which]}`, mine, theirs);
    if (rmsA > loudest) loudest = rmsA;
  }

  // And across the range: predelay, the two filters, the mix and the output level, at four
  // settings from the same seeds every run.
  for (const seed of [11, 29, 97, 1234]) {
    const values = randomValues(CONVOLVER, seed);
    values[irParam] = 1;
    values[CONVOLVER.params.findIndex((p) => p.id === 'size')] = 0.3;
    const response = spaceResponse(1, 0.3);
    compare('Convolver', `at setting ${seed}`,
      runNative(binary, { id: 'Convolver', values, input, frames }),
      convolverReference(CONVOLVER, { values, input, frames, response }));
  }
  assert.ok(loudest > 1e-3, `the compiled convolver never put out anything (rms ${loudest})`);
});

test('a file loaded as the impulse response is convolved with, aligned', { skip: compiler ? false : 'no clang++' }, () => {
  // The sample path, end to end: a response read out of a file by the host, handed to the device
  // through pd_sample, and convolved with - compared against the plain sum over its taps. A
  // partitioned convolution a single sample out of alignment fails here and nowhere else.
  const binary = buildHarness(devices);
  const frames = BLOCK * 16;
  const input = testSignal(frames, 2, 13);
  const next = rng(5);
  // Longer than the directly-convolved head and than the first stage, so that more than one
  // partition size is in play.
  const taps = new Float32Array(2000);
  for (let i = 0; i < taps.length; i++) taps[i] = Math.fround((next() * 2 - 1) * Math.exp(-4 * i / taps.length));
  const file = writeFile(path.join(WORK, 'Convolver.f32'), taps);
  const slot = CONVOLVER.params.find((p) => p.id === 'ir').options.length;
  const irParam = CONVOLVER.params.findIndex((p) => p.id === 'ir');
  const values = defaultValues(CONVOLVER).map((v, i) => (i === irParam ? slot : v));
  // Nothing in the way of the convolution itself: no predelay, the filters out of the band, the
  // wet signal alone.
  values[CONVOLVER.params.findIndex((p) => p.id === 'predelay')] = 0;
  values[CONVOLVER.params.findIndex((p) => p.id === 'lowcut')] = 10;
  values[CONVOLVER.params.findIndex((p) => p.id === 'damping')] = 20000;
  values[CONVOLVER.params.findIndex((p) => p.id === 'mix')] = 1;
  const response = normalized(taps, taps, SAMPLE_RATE);
  const mine = runNative(binary, {
    id: 'Convolver', values, input, frames,
    samples: [{ param: irParam, slot, rate: SAMPLE_RATE, file }],
  });
  const theirs = convolverReference(CONVOLVER, { values, input, frames, response });
  const { rmsA } = compare('Convolver', 'with a file as its response', mine, theirs);
  assert.ok(rmsA > 1e-3, 'the loaded response made no sound');
});

// ---- what a device can be handed besides its controls ------------------------------------------
//
// A wavetable cut from a file, a drawn curve, a stereo response, and what a device reports back.
// Each reaches the compiled device the way the host hands it over (PdSample, /shape, the work
// calls, pd_report) and the browser's processor the way its engine posts it.

/** A file as interleaved frames, at a rate and in channels of its own. */
function interleave(channels) {
  const frames = channels[0].length;
  const out = new Float32Array(frames * channels.length);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels.length; c++) out[i * channels.length + c] = channels[c][i];
  return out;
}

/** A stack of waveforms, one per frame, each `length` long and brighter than the last. */
function tableFile(frames, length, { stereo = false, seed = 3 } = {}) {
  const next = rng(seed);
  const left = new Float32Array(frames * length);
  const right = new Float32Array(frames * length);
  for (let f = 0; f < frames; f++) {
    const harmonics = 1 + f * 3;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      let v = 0;
      for (let k = 1; k <= harmonics; k++) v += Math.sin(2 * Math.PI * k * t) / k;
      left[f * length + i] = Math.fround(v * 0.4 + (next() - 0.5) * 0.01);
      right[f * length + i] = Math.fround(v * 0.3);
    }
  }
  return stereo ? [left, right] : [left];
}

const WAVETABLE = devices.find((d) => d.id === 'Wavetable')?.device;

for (const [what, make] of [
  ['frames 256 long, as the file declares', () => ({ channels: tableFile(8, 256), rate: 44100, frameLength: 256 })],
  ['frames of the usual length, in stereo', () => ({ channels: tableFile(3, 2048, { stereo: true }), rate: 48000, frameLength: 0 })],
  ['a single cycle shorter than a frame', () => ({ channels: tableFile(1, 600), rate: 48000, frameLength: 0 })],
  ['frames that are not a power of two long', () => ({ channels: tableFile(5, 1000), rate: 48000, frameLength: 1000 })],
]) {
  test(`a Wavetable table cut from a file plays the same on both engines: ${what}`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { channels, rate, frameLength } = make();
    const device = WAVETABLE;
    const tableParam = device.params.findIndex((p) => p.id === 'osc1.table');
    const slot = device.params[tableParam].options.length;
    const file = writeFile(path.join(WORK, 'Wavetable-table.f32'), interleave(channels));
    const values = defaultValues(device).map((v, i) => (i === tableParam ? slot : v));
    // Between two frames, so the position blend reads the table the file became.
    values[device.params.findIndex((p) => p.id === 'osc1.position')] = 0.4;
    const frames = BLOCK * 24;
    const notes = [{ frame: 0, note: 48, velocity: 0.9 }, { frame: BLOCK * 6 + 17, note: 79, velocity: 0.7 }];
    const native = runNative(binary, {
      id: 'Wavetable', values, input: new Float32Array(frames * 2), frames, notes,
      samples: [{ param: tableParam, slot, rate, channels: channels.length, frameLength, file }],
    });
    const browser = runBrowser(device, {
      values, input: new Float32Array(frames * 2), frames, notes,
      load: { param: 'osc1.table', slot, channels, rate, frameLength },
    });
    const { rmsA } = compare('Wavetable', `with a table cut from ${what}`, native, browser);
    assert.ok(rmsA > 1e-3, 'the loaded table made no sound');
    // And it is the FILE playing, not the first shipped table an empty slot falls back to.
    const shipped = runNative(binary, { id: 'Wavetable', values: values.map((v, i) => (i === tableParam ? 0 : v)), input: new Float32Array(frames * 2), frames, notes });
    let differs = 0;
    for (let i = 0; i < native.length; i++) differs = Math.max(differs, Math.abs(native[i] - shipped[i]));
    assert.ok(differs > 1e-3, 'the loaded table sounded exactly like the shipped one');
  });
}

/** A drawn curve, sampled at the engine's SHAPE_POINTS: lopsided, so it is nobody's named curve. */
function drawnTable(points = 256) {
  return Float32Array.from({ length: points }, (_, i) => {
    const x = i / (points - 1);
    return Math.fround(x < 0.5 ? 0.5 * Math.pow(x * 2, 0.4) : 0.5 + 0.45 * Math.pow((x - 0.5) * 2, 1.8));
  });
}

test('a drawn Distort curve shapes the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Distort');
  const mode = device.params.findIndex((p) => p.id === 'mode');
  const slot = device.params[mode].options.length;
  const table = drawnTable();
  const file = writeFile(path.join(WORK, 'Distort-shape.f32'), table);
  const frames = BLOCK * 24;
  const input = testSignal(frames);
  for (const [when, change] of [['at its defaults', {}], ['driven, with auto gain', { drive: 12, autogain: 1 }], ['oversampled', { oversample: 2, drive: 6 }]]) {
    const values = device.params.map((p, i) => (i === mode ? slot : (p.id in change ? change[p.id] : p.default)));
    const native = runNative(binary, { id: 'Distort', values, input, frames, shapes: [{ param: mode, slot, file }] });
    const browser = runBrowser(device, { values, input, frames, shapes: [{ param: 'mode', slot, table }] });
    compare('Distort', `on a drawn curve ${when}`, native, browser);
    // Not the straight clip a drawn mode with no curve plays.
    const empty = runNative(binary, { id: 'Distort', values, input, frames });
    let differs = 0;
    for (let i = 0; i < native.length; i++) differs = Math.max(differs, Math.abs(native[i] - empty[i]));
    assert.ok(differs > 1e-3, `Distort ${when}: the drawn curve sounded like no curve at all`);
  }
});

// Distort's Feedback loop, closed round every curve at both ends of the knob and at every rate the
// curve runs at, over a run that ends in silence. The loop's gain is under one, so a difference in
// the last place dies away round it rather than growing: every curve is compared sample for sample,
// tail and all.
test("Distort's Feedback loop sounds the same on both engines at every curve", { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Distort');
  const modes = device.params.find((p) => p.id === 'mode').options;
  const frames = BLOCK * 24;
  const input = testSignal(frames);
  for (const [mode, name] of modes.entries()) {
    for (const feedback of [-1, 1]) {
      for (const oversample of [0, 2]) {
        const pin = { mode, feedback, oversample, drive: 18, bias: 0.1 };
        const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
        const what = `${name} at Feedback ${feedback}, oversample ${oversample}`;
        const native = runNative(binary, { id: 'Distort', values, input, frames });
        const browser = runBrowser(device, { values, input, frames, channels: 2 });
        compare('Distort', what, native, browser);
        let energy = 0;
        for (const v of native) energy += v * v;
        assert.ok(Math.sqrt(energy / native.length) > 1e-3, `Distort ${what}: nothing came out`);
      }
    }
  }
});

// Distort changing curve while it plays, with the Feedback loop open and closed: once on a block's
// edge and once half way through a block - which, the mode being read once a block, both engines
// take at the next edge - through steep curves into flat ones and back, so the fade, the auto gain
// ramp and the loop's scaling and state all move at once.
test('Distort changes curve the same on both engines, with the loop open and closed', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Distort');
  const modes = device.params.find((p) => p.id === 'mode').options;
  const modeIndex = device.params.findIndex((p) => p.id === 'mode');
  const frames = BLOCK * 24;
  const input = testSignal(frames);
  const runs = [['harmonics', 'fold', 'cheby'], ['sine', 'hard', 'wrap'], ['chaos', 'stairs', 'soft'], ['bitflip', 'tube', 'westcoast'], ['diode', 'rectify', 'asym']];
  for (const names of runs) {
    const [a, b, c] = names.map((name) => modes.indexOf(name));
    const swept = Float32Array.from({ length: frames }, (_, i) => (i < BLOCK * 8 ? a : i < BLOCK * 15 + 64 ? b : c));
    const file = writeFile(path.join(WORK, 'Distort-modes.f32'), swept);
    for (const feedback of [-1, 0, 1]) {
      for (const oversample of [0, 2]) {
        const pin = { feedback, oversample, drive: 12, autogain: 1 };
        const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
        const what = `${names.join(' to ')} at Feedback ${feedback}, oversample ${oversample}`;
        const native = runNative(binary, { id: 'Distort', values, input, frames, samples: [], keyed: null, moving: [{ param: modeIndex, file }], outs: 2 });
        const browser = runBrowserSwept(device, { values, input, frames, channels: 2, sweptId: 'mode', swept });
        const { rmsA } = compare('Distort', what, native, browser);
        assert.ok(rmsA > 1e-3, `Distort ${what}: nothing came out`);
      }
    }
  }
});

test('the Kick plays a drawn pitch curve the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Kick');
  const pitchParam = device.params.findIndex((p) => p.id === 'pitchenv');
  const slot = device.params[pitchParam].options.length;
  // A pitch that drops, bumps back up and settles on the note: the table the engine sends, the
  // curve then each sample's share of the note (pattern-core's sampleShapeTable).
  const sweep = Float32Array.from(sampleShapeTable(parseShapePoints('0,0.6 0.05,0.4,-2 0.12,0.45 0.3,n 1,n'), 256, true));
  const sweepFile = writeFile(path.join(WORK, 'Kick-sweep.f32'), sweep);
  const frames = BLOCK * 40;
  const notes = [{ frame: 9, note: 36, velocity: 1 }, { frame: BLOCK * 20 + 33, note: 41, velocity: 0.7 }];
  for (const [what, change] of [['at the defaults', {}], ['short and driven', { decay: 0.06, drive: 1, dcurve: 0.2 }], ['stretched', { length: 1500 }]]) {
    const values = device.params.map((p, i) => (i === pitchParam ? slot : (p.id in change ? change[p.id] : p.default)));
    const native = runNative(binary, {
      id: 'Kick', values, input: new Float32Array(frames * 2), frames, notes,
      shapes: [{ param: pitchParam, slot, file: sweepFile }],
    });
    const browser = runBrowser(device, {
      values, input: new Float32Array(frames * 2), frames, notes,
      shapes: [{ param: 'pitchenv', slot, table: sweep }],
    });
    const { rmsA } = compare('Kick', `through a drawn pitch curve ${what}`, native, browser);
    assert.ok(rmsA > 1e-3, `Kick ${what}: nothing came out`);
    // Not the fixed curve a slot with nothing drawn in it falls back to.
    const fixed = runBrowser(device, { values, input: new Float32Array(frames * 2), frames, notes });
    let differs = 0;
    for (let i = 0; i < browser.length; i++) differs = Math.max(differs, Math.abs(browser[i] - fixed[i]));
    assert.ok(differs > 1e-3, `Kick ${what}: the drawn curve sounded like the fixed one`);
  }
});

test('the Kick plays a drawn amp curve the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Kick');
  const ampParam = device.params.findIndex((p) => p.id === 'ampenv');
  const slot = device.params[ampParam].options.length;
  // A level that dips, swells back and falls away.
  const level = Float32Array.from({ length: 256 }, (_, i) => Math.fround(Math.max(0, 1 - i / 255) * (0.6 + 0.4 * Math.cos((Math.PI * i) / 64))));
  const levelFile = writeFile(path.join(WORK, 'Kick-level.f32'), level);
  const frames = BLOCK * 40;
  const notes = [{ frame: 9, note: 36, velocity: 1 }, { frame: BLOCK * 20 + 33, note: 41, velocity: 0.7 }];
  for (const [what, change] of [['at the defaults', {}], ['short and driven', { decay: 0.06, drive: 1 }]]) {
    const values = device.params.map((p, i) => (i === ampParam ? slot : (p.id in change ? change[p.id] : p.default)));
    const native = runNative(binary, {
      id: 'Kick', values, input: new Float32Array(frames * 2), frames, notes,
      shapes: [{ param: ampParam, slot, file: levelFile }],
    });
    const browser = runBrowser(device, {
      values, input: new Float32Array(frames * 2), frames, notes,
      shapes: [{ param: 'ampenv', slot, table: level }],
    });
    const { rmsA } = compare('Kick', `through a drawn amp curve ${what}`, native, browser);
    assert.ok(rmsA > 1e-3, `Kick ${what}: nothing came out`);
    const fixed = runBrowser(device, { values, input: new Float32Array(frames * 2), frames, notes });
    let differs = 0;
    for (let i = 0; i < browser.length; i++) differs = Math.max(differs, Math.abs(browser[i] - fixed[i]));
    assert.ok(differs > 1e-3, `Kick ${what}: the drawn level sounded like the fixed one`);
  }
});

test('the Drum plays a click sample the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Drum');
  const param = device.params.findIndex((p) => p.id === 'clicksample');
  const slot = device.params[param].options.length;
  const file = testFile(0.05);
  const samples = [{ param, slot, rate: file.rate, file: writeFile(path.join(WORK, 'Drum-click.f32'), file.data) }];
  const load = { param: 'clicksample', slot, data: file.data, rate: file.rate };
  const frames = BLOCK * 40;
  const notes = [{ frame: 9, note: 48, velocity: 1 }, { frame: BLOCK * 20 + 33, note: 55, velocity: 0.7 }];
  for (const [what, change] of [['at the defaults', { click: 1 }], ['transposed and filtered', { click: 1, clickpitch: -7, clickhp: 3000, clicklp: 5000, drop: 12 }]]) {
    const values = device.params.map((p, i) => (i === param ? slot : (p.id in change ? change[p.id] : p.default)));
    const native = runNative(binary, { id: 'Drum', values, input: new Float32Array(frames * 2), frames, notes, samples });
    const browser = runBrowser(device, { values, input: new Float32Array(frames * 2), frames, notes, load });
    const { rmsA } = compare('Drum', `with a click sample ${what}`, native, browser);
    assert.ok(rmsA > 1e-3, `Drum ${what}: nothing came out`);
    const none = runBrowser(device, { values, input: new Float32Array(frames * 2), frames, notes });
    let differs = 0;
    for (let i = 0; i < browser.length; i++) differs = Math.max(differs, Math.abs(browser[i] - none[i]));
    assert.ok(differs > 1e-3, `Drum ${what}: the click sample sounded like the stick`);
  }
});

test('the Kick plays a click sample the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Kick');
  const param = device.params.findIndex((p) => p.id === 'clicksample');
  const slot = device.params[param].options.length;
  const file = testFile(0.05);
  const samples = [{ param, slot, rate: file.rate, file: writeFile(path.join(WORK, 'Kick-click.f32'), file.data) }];
  const load = { param: 'clicksample', slot, data: file.data, rate: file.rate };
  const frames = BLOCK * 40;
  const notes = [{ frame: 9, note: 36, velocity: 1 }, { frame: BLOCK * 20 + 33, note: 29, velocity: 0.7 }];
  for (const [what, change] of [['at the defaults', {}], ['loud and driven', { click: 1, drive: 1, sweep: 12 }],
    ['transposed and filtered', { click: 1, clickpitch: 2300, clickhp: 3000, clicklp: 5000 }]]) {
    const values = device.params.map((p, i) => (i === param ? slot : (p.id in change ? change[p.id] : p.default)));
    const native = runNative(binary, { id: 'Kick', values, input: new Float32Array(frames * 2), frames, notes, samples });
    const browser = runBrowser(device, { values, input: new Float32Array(frames * 2), frames, notes, load });
    const { rmsA } = compare('Kick', `with a click sample ${what}`, native, browser);
    assert.ok(rmsA > 1e-3, `Kick ${what}: nothing came out`);
    // Not the built-in click a slot with nothing loaded falls back to.
    const none = runBrowser(device, { values, input: new Float32Array(frames * 2), frames, notes });
    let differs = 0;
    for (let i = 0; i < browser.length; i++) differs = Math.max(differs, Math.abs(browser[i] - none[i]));
    assert.ok(differs > 1e-3, `Kick ${what}: the click sample sounded like the built-in click`);
  }
});

test('a drawn grain window and the grains reported play the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Granular');
  const sampleParam = device.params.findIndex((p) => p.id === 'sample');
  const sampleSlot = device.params[sampleParam].options.length;
  const windowParam = device.params.findIndex((p) => p.id === 'window');
  const windowSlot = device.params[windowParam].options.length;
  const table = Float32Array.from({ length: 256 }, (_, i) => Math.fround(Math.sin((Math.PI * i) / 255) ** 3));
  const sound = testFile();
  const sampleFile = writeFile(path.join(WORK, 'Granular-grains.f32'), sound.data);
  const shapeFile = writeFile(path.join(WORK, 'Granular-window.f32'), table);
  const values = device.params.map((p, i) => (i === sampleParam ? sampleSlot : i === windowParam ? windowSlot : p.default));
  const frames = BLOCK * 30;
  const notes = [{ frame: 5, note: 60, velocity: 1 }];
  const reportFile = path.join(WORK, 'Granular-report.f32');
  let theirs = null;
  const native = runNative(binary, {
    id: 'Granular', values, input: new Float32Array(frames * 2), frames, notes,
    samples: [{ param: sampleParam, slot: sampleSlot, rate: sound.rate, file: sampleFile }],
    shapes: [{ param: windowParam, slot: windowSlot, file: shapeFile }], report: reportFile,
  });
  const browser = runBrowser(device, {
    values, input: new Float32Array(frames * 2), frames, notes,
    load: { param: 'sample', slot: sampleSlot, data: sound.data, rate: sound.rate },
    shapes: [{ param: 'window', slot: windowSlot, table }], onDone: (synth) => { theirs = synth.report(); },
  });
  const { rmsA } = compare('Granular', 'through a drawn window', native, browser);
  assert.ok(rmsA > 1e-3, 'the granulator made no sound through its drawn window');

  const raw = fs.readFileSync(reportFile);
  const mine = [];
  for (let i = 0; i + 16 <= raw.length; i += 16) mine.push([0, 1, 2, 3].map((k) => raw.readFloatLE(i + k * 4)));
  assert.ok(theirs?.grains?.length > 0, 'the browser reported no grains');
  assert.equal(mine.length, theirs.grains.length, 'the two engines report a different number of grains');
  mine.forEach((g, i) => g.forEach((v, k) => {
    assert.ok(Math.abs(v - theirs.grains[i][k]) < 1e-5, `grain ${i} field ${k}: ${v} against ${theirs.grains[i][k]}`);
  }));
});

test('the compressor reports where the signal is on its curve, and the same history as the browser', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Compressor');
  const frames = BLOCK * 40;
  // Loud enough to be well over the default threshold, so there is reduction to report. Nothing
  // on the key: both engines then listen to the input itself (see pd_key_patched).
  const input = testSignal(frames, inChannelsOf(device), 5, false);
  const values = device.params.map((p) => p.default);
  const reportFile = path.join(WORK, 'Compressor-report.f32');
  let theirs = null;
  runNative(binary, { id: 'Compressor', values, input, frames, keyed: false, report: reportFile });
  runBrowser(device, { values, input, frames, channels: inChannelsOf(device), keyed: false, onDone: (fx) => { theirs = fx.report(); } });
  const raw = fs.readFileSync(reportFile);
  const floats = Array.from({ length: raw.length / 4 }, (_, i) => raw.readFloatLE(i * 4));
  const mine = readReport('Compressor', floats)?.meters?.curve;
  assert.ok(mine, 'the native compressor reported nothing');
  const curve = theirs?.meters?.curve;
  assert.ok(curve, 'the browser compressor reported nothing');
  assert.ok(curve.grDb < -1, `the test signal was not compressed: ${curve.grDb} dB`);
  const close = (a, b, what) => assert.ok(Math.abs(a - b) < 0.05, `${what}: ${a} against ${b}`);
  close(mine.inDb, curve.inDb, 'the level in');
  close(mine.grDb, curve.grDb, 'the reduction');
  assert.equal(mine.history.end, curve.history.end, 'entries written');
  close(mine.history.blockSec, curve.history.blockSec, 'seconds per entry');
  assert.equal(mine.history.inDb.length, curve.history.inDb.length, 'ring length');
  curve.history.inDb.forEach((v, i) => close(mine.history.inDb[i], v, `level entry ${i}`));
  curve.history.grDb.forEach((v, i) => close(mine.history.grDb[i], v, `reduction entry ${i}`));
});

/** A device's native report, decoded as the engine decodes it. */
function nativeReport(id, file) {
  const raw = fs.readFileSync(file);
  return readReport(id, Array.from({ length: raw.length / 4 }, (_, i) => raw.readFloatLE(i * 4)));
}

/** Two numbers, or two rings of them, the same to within a hair. */
function sameNumbers(mine, theirs, what, tolerance = 0.05) {
  const a = Array.isArray(mine) ? mine : [mine];
  const b = Array.isArray(theirs) ? theirs : [theirs];
  assert.equal(a.length, b.length, `${what}: ${a.length} entries against ${b.length}`);
  // Equal first: a limiter's first entries are minus infinity on both engines, and a difference of two infinities is not a number.
  b.forEach((v, i) => assert.ok(a[i] === v || Math.abs(a[i] - v) < tolerance, `${what}${b.length > 1 ? ` entry ${i}` : ''}: ${a[i]} against ${v}`));
}

/** A dynamics lane - the live pair and the two rings - the same on both engines. */
function sameLane(mine, theirs, what) {
  assert.ok(mine, `${what}: the native device reported nothing`);
  assert.ok(theirs, `${what}: the browser device reported nothing`);
  sameNumbers(mine.inDb, theirs.inDb, `${what} level in`);
  sameNumbers(mine.grDb, theirs.grDb, `${what} reduction`);
  assert.equal(mine.history.end, theirs.history.end, `${what} entries written`);
  sameNumbers(mine.history.blockSec, theirs.history.blockSec, `${what} seconds per entry`, 1e-6);
  sameNumbers(mine.history.inDb, theirs.history.inDb, `${what} level ring`);
  sameNumbers(mine.history.grDb, theirs.history.grDb, `${what} reduction ring`);
}

for (const id of ['Limiter', 'Multiband']) {
  test(`the ${id.toLowerCase()} reports the same lane${id === 'Multiband' ? 's' : ''} as the browser`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 40;
    const input = testSignal(frames, 2, 5, false);
    // Driven hard enough to work: the limiter by its gain, the multiband by its thresholds.
    const values = device.params.map((p) => (p.id === 'gain' ? 18 : /threshold/.test(p.id) ? -40 : p.default));
    const reportFile = path.join(WORK, `${id}-report.f32`);
    let theirs = null;
    runNative(binary, { id, values, input, frames, report: reportFile });
    runBrowser(device, { values, input, frames, onDone: (fx) => { theirs = fx.report(); } });
    const mine = nativeReport(id, reportFile);
    assert.ok(mine, `the native ${id} reported nothing`);
    for (const key of Object.keys(theirs.meters)) {
      assert.ok(theirs.meters[key].grDb < -1, `${key}: the test signal was not compressed (${theirs.meters[key].grDb} dB)`);
      sameLane(mine.meters[key], theirs.meters[key], key);
    }
  });
}

test('the ducker reports the dip, the output under it and what is driving it, as the browser does', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Ducker');
  // Over a second: the clock only dips on a beat change, and the first beat seen is not one.
  const frames = BLOCK * 400;
  const channels = inChannelsOf(device);
  const values = device.params.map((p) => p.default);
  const ways = [
    { what: 'on the clock', keyed: false, notes: [] },
    { what: "on a routed track's notes", keyed: false, notes: [{ frame: BLOCK * 4, note: 60, velocity: 1 }, { frame: BLOCK * 200, note: 62, velocity: 1 }] },
    { what: 'on a key', keyed: true, notes: [] },
  ];
  for (const way of ways) {
    const input = testSignal(frames, channels, 11, way.keyed);
    const reportFile = path.join(WORK, 'Ducker-report.f32');
    let theirs = null;
    runNative(binary, { id: 'Ducker', values, input, frames, keyed: way.keyed, notes: way.notes, report: reportFile });
    runBrowser(device, { values, input, frames, channels, keyed: way.keyed, notes: way.notes, onDone: (fx) => { theirs = fx.report(); } });
    const mine = nativeReport('Ducker', reportFile);
    assert.ok(mine, `${way.what}: the native ducker reported nothing`);
    assert.equal(mine.trigger, theirs.trigger, `${way.what}: trigger`);
    assert.equal(mine.keyed, theirs.keyed, `${way.what}: keyed`);
    assert.equal(mine.history.end, theirs.history.end, `${way.what}: entries written`);
    sameNumbers(mine.history.blockSec, theirs.history.blockSec, `${way.what}: seconds per entry`, 1e-6);
    sameNumbers(mine.history.at, theirs.history.at, `${way.what}: place on the clock`, 1e-3);
    sameNumbers(mine.history.gain, theirs.history.gain, `${way.what}: gain ring`, 1e-3);
    sameNumbers(mine.history.out, theirs.history.out, `${way.what}: output ring`, 1e-3);
    if (theirs.history.key) sameNumbers(mine.history.key, theirs.history.key, `${way.what}: key ring`, 1e-3);
    else assert.equal(mine.history.key, null, `${way.what}: no key ring`);
    assert.ok(theirs.history.gain.some((g) => g < 0.9), `${way.what}: the browser ducker never dipped`);
  }
});

for (const id of ['Chorus', 'Flanger', 'Phaser']) {
  test(`the ${id.toLowerCase()} reports where its sweep is, as the browser does`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 25;
    const input = testSignal(frames, 2, 3, false);
    const values = device.params.map((p) => p.default);
    const reportFile = path.join(WORK, `${id}-report.f32`);
    let theirs = null;
    runNative(binary, { id, values, input, frames, report: reportFile });
    runBrowser(device, { values, input, frames, onDone: (fx) => { theirs = fx.report(); } });
    const mine = nativeReport(id, reportFile);
    assert.ok(mine && Number.isFinite(mine.phase), `the native ${id} reported no phase`);
    assert.ok(theirs.phase > 0, `the browser ${id} did not move`);
    sameNumbers(mine.phase, theirs.phase, 'phase', 1e-4);
  });
}

test('a stereo file at another rate is convolved side by side, as Chromium convolves it', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const frames = BLOCK * 16;
  const input = testSignal(frames, 2, 17);
  const next = rng(9);
  const rate = 44100;
  const taps = 1800;
  const left = new Float32Array(taps);
  const right = new Float32Array(taps);
  for (let i = 0; i < taps; i++) {
    left[i] = Math.fround((next() * 2 - 1) * Math.exp(-4 * i / taps));
    right[i] = Math.fround((next() * 2 - 1) * Math.exp(-7 * i / taps) * 0.6);
  }
  const file = writeFile(path.join(WORK, 'Convolver-stereo.f32'), interleave([left, right]));
  const slot = CONVOLVER.params.find((p) => p.id === 'ir').options.length;
  const irParam = CONVOLVER.params.findIndex((p) => p.id === 'ir');
  const values = defaultValues(CONVOLVER).map((v, i) => (i === irParam ? slot : v));
  values[CONVOLVER.params.findIndex((p) => p.id === 'predelay')] = 0;
  values[CONVOLVER.params.findIndex((p) => p.id === 'lowcut')] = 10;
  values[CONVOLVER.params.findIndex((p) => p.id === 'damping')] = 20000;
  values[CONVOLVER.params.findIndex((p) => p.id === 'mix')] = 1;
  // The browser's own resampling of a loaded response to the context's rate, then Chromium's
  // normalization of the two sides together.
  const buffer = bufferFromChannels(fakeContext(SAMPLE_RATE), { sampleRate: rate, channels: [left, right] });
  const response = normalized(buffer.getChannelData(0), buffer.getChannelData(1), SAMPLE_RATE);
  const mine = runNative(binary, {
    id: 'Convolver', values, input, frames,
    samples: [{ param: irParam, slot, rate, channels: 2, file }],
  });
  const theirs = convolverReference(CONVOLVER, { values, input, frames, response });
  const { rmsA } = compare('Convolver', 'with a stereo file at 44.1 kHz as its response', mine, theirs);
  assert.ok(rmsA > 1e-3, 'the loaded stereo response made no sound');
  // The two sides really are convolved apart: summing the response to one channel sounds different.
  const mono = Float32Array.from(left, (v, i) => Math.fround((v + right[i]) / 2));
  const summed = writeFile(path.join(WORK, 'Convolver-summed.f32'), mono);
  const flat = runNative(binary, { id: 'Convolver', values, input, frames, samples: [{ param: irParam, slot, rate, file: summed }] });
  let differs = 0;
  for (let i = 0; i < mine.length; i++) differs = Math.max(differs, Math.abs(mine[i] - flat[i]));
  assert.ok(differs > 1e-3, 'a stereo response sounded the same as its mono sum');
});

// ---- the filter bank: Filterbank and Resonator --------------------------------------------------------
//
// Both are driven by Shape, which is a picture moved across the bands - so the runs that matter
// are the ones where Shape MOVES, per sample, handed over the way a patched signal is (`-A`), in
// each mode and with the sides apart. Then the lists a pattern hands over (`-H`, as /shape hands
// a table over): a list of levels on both, and a scale on the Resonator - a diatonic one, and one
// off the 12-tone grid - and the Resonator tuned to held notes.

/** Shape as a pattern might move it: a slow sweep with something quicker riding on it. */
function movingShape(frames) {
  return Float32Array.from({ length: frames }, (_, i) => {
    const t = i / SAMPLE_RATE;
    return Math.fround(0.5 + 0.4 * Math.sin(2 * Math.PI * 7 * t) + 0.1 * Math.sin(2 * Math.PI * 190 * t));
  });
}

/** The browser's processor with Shape on a signal, lists in its slots and notes, block by block. */
function runBrowserBank(descriptor, { values, input, frames, notes = [], shapes = [], moving = null, changes = [] }) {
  const fx = new PROCESSORS[descriptor.id](SAMPLE_RATE);
  for (const one of shapes) fx.loadShape(one.param, one.slot, one.table);
  fx.setTempo(120, 0);
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * 2);
  const inputs = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
  let nextNote = 0;
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    if (moving) params[moving.id] = moving.values.subarray(at, at + n);
    for (const c of changes) if (c.frame === at) params[c.id] = Math.fround(c.value);
    while (nextNote < notes.length && notes[nextNote].frame < at + n) {
      const one = notes[nextNote++];
      if (one.velocity > 0) fx.noteOn(one.note, one.velocity, one.frame / SAMPLE_RATE);
      else fx.noteOff(one.note, one.frame / SAMPLE_RATE);
    }
    for (let i = 0; i < n; i++) {
      inputs[0][i] = input[(at + i) * 2];
      inputs[1][i] = input[(at + i) * 2 + 1];
    }
    processBlock(fx, descriptor, inputs, n, params, null, at, out);
  }
  return out;
}

/** A scale as the scheduler hands one over: [root, period, interval...], as floats. */
const scaleTable = (name) => {
  const { rootMidi, intervals, period } = parseScaleName(name);
  return Float32Array.from([rootMidi, period, ...intervals]);
};

/** One cycle's steps as the scheduler hands them over: [start, end, value] triples, as floats. */
const levelsTable = Float32Array.from([0, 0.25, 1, 0.25, 0.5, 0, 0.5, 0.75, 0.4, 0.875, 1, 0.8]);

const BANK_RUNS = [
  { what: 'scrolling up', set: { mode: 0, scroll: 64 } },
  { what: 'scrolling down with the sides mirrored', set: { mode: 0, scroll: -40, stereo: 1 } },
  { what: 'scrolling with the sides part way apart', set: { mode: 0, scroll: 50, stereo: 0.4, bands: 23 } },
  { what: 'rippling', set: { mode: 1, wavespeed: 200, where: 0.3, damping: 0.05 } },
  { what: 'rippling, the sides struck apart', set: { mode: 1, wavespeed: 150, where: 0.8, damping: 0.3, stereo: 0.7 } },
  { what: 'rippling fully damped', set: { mode: 1, wavespeed: 120, where: 0.5, damping: 1 } },
  { what: 'on random lines', set: { mode: 2, rate: 37, depth: 0.8 } },
  { what: 'on random lines, the sides part way apart', set: { mode: 2, rate: 23, depth: 1, stereo: 0.6, bands: 23 } },
  { what: 'on random lines a sixteenth apart', set: { mode: 2, sync: 4, depth: 0.5, stereo: 1 } },
  { what: 'scrolling slowly, Shape quicker than the scroll', set: { mode: 0, scroll: 3 } },
  { what: 'scrolling at a speed that lands on a sample exactly', set: { mode: 0, scroll: 40, stereo: 1 } },
  { what: 'stepping', set: { mode: 3, rate: 23, depth: 0.9 } },
  { what: 'stepping, the sides part way apart', set: { mode: 3, rate: 11, depth: 1, stereo: 0.6, bands: 23 } },
  { what: 'stepping a sixteenth apart', set: { mode: 3, sync: 4, depth: 0.7, stereo: 1 } },
];

for (const id of ['Filterbank', 'Resonator']) {
  test(`${id} follows a moving Shape the same on both engines, in every mode`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 120;
    const shapeIndex = device.params.findIndex((p) => p.id === 'shape');
    const values = movingShape(frames);
    const file = writeFile(path.join(WORK, `${id}-shape.f32`), values);
    const input = testSignal(frames, 2, 5);
    for (const { what, set } of BANK_RUNS) {
      const settings = device.params.map((p) => (p.id in set ? set[p.id] : p.default));
      const mine = runNative(binary, { id, values: settings, input, frames, moving: [{ param: shapeIndex, file }] });
      const theirs = runBrowserBank(device, { values: settings, input, frames, moving: { id: 'shape', values } });
      const { rmsA } = compare(id, `${what} with Shape moving`, mine, theirs);
      assert.ok(rmsA > 1e-3, `${id} ${what}: nothing came out`);
    }
  });

  test(`${id} lays a list of levels over its bands the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 48;
    const levels = device.params.findIndex((p) => p.id === 'levels');
    const file = writeFile(path.join(WORK, `${id}-levels.f32`), levelsTable);
    const input = testSignal(frames, 2, 3);
    for (const mode of [0, 1, 2]) {
      const settings = device.params.map((p) => (p.id === 'levels' ? 1 : p.id === 'mode' ? mode : p.default));
      const mine = runNative(binary, { id, values: settings, input, frames, shapes: [{ param: levels, slot: 1, file }] });
      const theirs = runBrowserBank(device, { values: settings, input, frames, shapes: [{ param: 'levels', slot: 1, table: levelsTable }] });
      compare(id, `with a list of levels, mode ${mode}`, mine, theirs);
      // And the list is heard: the same run with no list is a different sound.
      const flat = runBrowserBank(device, { values: device.params.map((p) => (p.id === 'mode' ? mode : p.default)), input, frames });
      let differs = 0;
      for (let i = 0; i < flat.length; i++) differs = Math.max(differs, Math.abs(flat[i] - theirs[i]));
      assert.ok(differs > 1e-3, `${id}: a list of levels changed nothing`);
    }
  });
}

test('Resonator tunes to a scale, and to one off the 12-tone grid, the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Resonator');
  const frames = BLOCK * 48;
  const scale = device.params.findIndex((p) => p.id === 'scale');
  const input = testSignal(frames, 2, 13);
  for (const [name, set] of [
    ['D dorian', {}],
    ['31edo major', { shift: 3.5, spread: 0.8, tilt: -9, decay: 0.4 }],
    ['702. 1200.', { spread: 0.3, decay: 2, mode: 1, stereo: 1 }],
    ['D dorian', { drift: 1, spread: 0.4, decay: 2 }],
    ['31edo major', { drift: 0.6, ringtilt: 0.8, mode: 2, depth: 0.9, stereo: 0.5 }],
    ['D dorian', { ringtilt: -1, tilt: 6 }],
    // Every density of scale, the window shifted to both ends, Decay at both ends.
    ['C chromatic', { decay: 0.05 }],
    ['C chromatic', { shift: 24, decay: 10 }],
    ['C minor pentatonic', { shift: -24, decay: 0.05, ringtilt: 1 }],
    ['C minor pentatonic', { shift: 7, decay: 10, drift: 0.8, spread: 0.6 }],
    ['C5', { decay: 0.05, shift: 12 }],
    ['C5', { decay: 10, shift: -7, ringtilt: -1 }],
  ]) {
    const table = scaleTable(name);
    const file = writeFile(path.join(WORK, 'Resonator-scale.f32'), table);
    const settings = device.params.map((p) => (p.id === 'scale' ? 1 : p.id in set ? set[p.id] : p.default));
    const mine = runNative(binary, { id: 'Resonator', values: settings, input, frames, shapes: [{ param: scale, slot: 1, file }] });
    const theirs = runBrowserBank(device, { values: settings, input, frames, shapes: [{ param: 'scale', slot: 1, table }] });
    const { rmsA } = compare('Resonator', `in ${name} at ${JSON.stringify(set)}`, mine, theirs);
    assert.ok(rmsA > 1e-3, `Resonator in ${name}: nothing came out`);
  }
});

test('GrainEcho snaps its grains to a scale, and to one off the 12-tone grid, the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'GrainEcho');
  const frames = BLOCK * 600;
  const scale = device.params.findIndex((p) => p.id === 'scale');
  const input = testSignal(frames, 2, 17);
  for (const [name, set] of [
    ['c minor', { time: 0.05, random: 12, feedback: 0.6 }],
    ['e minor pentatonic', { time: 0.03, pitch: -5, random: 7, size: 150, randomsize: 0.7, feedback: 0.5 }],
    ['31edo major', { time: 0.04, pitch: 3, random: 12, density: 60, feedback: 0.7, spread: 1, mix: 1 }],
    ['702. 1200.', { time: 0.02, random: 12, size: 300, randomsize: 1, spray: 0.8 }],
  ]) {
    const table = scaleTable(name);
    const file = writeFile(path.join(WORK, 'GrainEcho-scale.f32'), table);
    const settings = device.params.map((p) => (p.id === 'scale' ? 1 : p.id in set ? set[p.id] : p.default));
    const mine = runNative(binary, { id: 'GrainEcho', values: settings, input, frames, shapes: [{ param: scale, slot: 1, file }] });
    const theirs = runBrowserBank(device, { values: settings, input, frames, shapes: [{ param: 'scale', slot: 1, table }] });
    const { rmsA } = compare('GrainEcho', `in ${name} at ${JSON.stringify(set)}`, mine, theirs);
    assert.ok(rmsA > 1e-3, `GrainEcho in ${name}: nothing came out`);
    // And the scale is heard: the same run with none is a different sound.
    const free = runBrowserBank(device, { values: device.params.map((p) => (p.id in set ? set[p.id] : p.default)), input, frames });
    let differs = 0;
    for (let i = 0; i < free.length; i++) differs = Math.max(differs, Math.abs(free[i] - theirs[i]));
    assert.ok(differs > 1e-3, `GrainEcho: ${name} changed nothing`);
  }
});

test('GrainEcho follows the pitch of what it reads the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'GrainEcho');
  const frames = BLOCK * 900;
  const scale = device.params.findIndex((p) => p.id === 'scale');
  // A pitched line - D, then F#, then A, each a fifth of a second - fed back, so later passes are
  // tracked from what the grains wrote; and the mixed test signal, where some of it has no pitch.
  const line = new Float32Array(frames * 2);
  for (let i = 0; i < frames * 0.5; i++) {
    const note = [74, 66, 69][Math.floor(i / (0.2 * SAMPLE_RATE)) % 3];
    const v = Math.fround(0.4 * Math.sin(2 * Math.PI * 440 * Math.pow(2, (note - 69) / 12) * i / SAMPLE_RATE));
    line[i * 2] = v;
    line[i * 2 + 1] = v;
  }
  for (const [name, input, set] of [
    ['c minor', line, { time: 0.3, size: 100, density: 10, pitch: 3, spray: 0, feedback: 0.7, mix: 1 }],
    ['c minor pentatonic', line, { time: 0.2, size: 200, density: 40, random: 12, randomsize: 0.6, feedback: 0.7, spread: 1 }],
    ['31edo major', line, { time: 0.25, pitch: 7, random: 5, feedback: 0.6, mix: 1 }],
    ['d dorian', testSignal(frames, 2, 19), { time: 0.05, random: 12, feedback: 0.6, density: 60 }],
  ]) {
    const table = scaleTable(name);
    const file = writeFile(path.join(WORK, 'GrainEcho-follow.f32'), table);
    const settings = device.params.map((p) => (p.id === 'scale' ? 1 : p.id === 'followpitch' ? 1 : p.id in set ? set[p.id] : p.default));
    const mine = runNative(binary, { id: 'GrainEcho', values: settings, input, frames, shapes: [{ param: scale, slot: 1, file }] });
    const theirs = runBrowserBank(device, { values: settings, input, frames, shapes: [{ param: 'scale', slot: 1, table }] });
    const { rmsA } = compare('GrainEcho', `following pitch in ${name} at ${JSON.stringify(set)}`, mine, theirs);
    assert.ok(rmsA > 1e-3, `GrainEcho following pitch in ${name}: nothing came out`);
    // And it follows: the same run snapping only the interval is a different sound.
    const intervals = runBrowserBank(device, { values: settings.map((v, i) => (device.params[i].id === 'followpitch' ? 0 : v)), input, frames, shapes: [{ param: 'scale', slot: 1, table }] });
    let differs = 0;
    for (let i = 0; i < intervals.length; i++) differs = Math.max(differs, Math.abs(intervals[i] - theirs[i]));
    assert.ok(differs > 1e-3, `GrainEcho: following pitch in ${name} changed nothing`);
  }
});

test('Resonator follows held notes the same on both engines, ringing out what is let go', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Resonator');
  const frames = BLOCK * 64;
  const input = testSignal(frames, 2, 21);
  const notes = [
    { frame: 0, note: 57, velocity: 0.9 },
    { frame: 0, note: 64, velocity: 0.6 },
    { frame: BLOCK * 10 + 33, note: 69.5, velocity: 1 },
    { frame: BLOCK * 20 + 100, note: 57, velocity: 0 },
    { frame: BLOCK * 30 + 7, note: 52, velocity: 0.7 },
    { frame: BLOCK * 40, note: 64, velocity: 0 },
  ];
  for (const set of [{}, { spread: 0.7, shift: -5, tilt: 6, decay: 3 }, { mode: 1, stereo: 0.5 },
    { drift: 1, ringtilt: 0.7, decay: 3 }, { mode: 2, rate: 11, depth: 1, stereo: 1, drift: 0.5, ringtilt: -0.5 },
    { decay: 0.05, shift: 24 }, { decay: 10, shift: -24, ringtilt: 1 }]) {
    const settings = device.params.map((p) => (p.id in set ? set[p.id] : p.default));
    const mine = runNative(binary, { id: 'Resonator', values: settings, input, frames, notes });
    const theirs = runBrowserBank(device, { values: settings, input, frames, notes });
    const { rmsA } = compare('Resonator', `on held notes at ${JSON.stringify(set)}`, mine, theirs);
    assert.ok(rmsA > 1e-3, 'Resonator on held notes: nothing came out');
  }
});

test('Resonator weighs its bands by its filter the same on both engines, the cutoff swept, in sustain and choke', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Resonator');
  const frames = BLOCK * 96;
  const input = testSignal(frames, 2, 17);
  // The cutoff on a signal, as an lfo patched onto it would move it: 100 Hz to 20 kHz and back.
  const cutoffIndex = device.params.findIndex((p) => p.id === 'cutoff');
  const sweep = Float32Array.from({ length: frames }, (_, i) => Math.fround(100 * Math.pow(200, 0.5 - 0.5 * Math.cos((2 * Math.PI * 3 * i) / SAMPLE_RATE))));
  const file = writeFile(path.join(WORK, 'Resonator-cutoff.f32'), sweep);
  for (const set of [
    { resonance: 0.7 },
    { filtermode: 1, resonance: 0.4, decay: 3 },
    { slope: 0.5, resonance: 1, drift: 1, spread: 0.5 },
    { slope: 1, filtermode: 1, mode: 2, stereo: 1 },
    { slope: 0.3, resonance: 0.2, ringtilt: 0.6, filtermode: 1 },
  ]) {
    const settings = device.params.map((p) => (p.id in set ? set[p.id] : p.default));
    const mine = runNative(binary, { id: 'Resonator', values: settings, input, frames, moving: [{ param: cutoffIndex, file }] });
    const theirs = runBrowserBank(device, { values: settings, input, frames, moving: { id: 'cutoff', values: sweep } });
    const { rmsA } = compare('Resonator', `with the cutoff swept at ${JSON.stringify(set)}`, mine, theirs);
    assert.ok(rmsA > 1e-3, 'Resonator with the cutoff swept: nothing came out');
  }
  // On held notes, the cutoff closing mid-ring in each mode.
  const notes = [
    { frame: 0, note: 57, velocity: 0.9 },
    { frame: BLOCK * 3 + 17, note: 76, velocity: 0.7 },
    { frame: BLOCK * 30 + 5, note: 57, velocity: 0 },
    { frame: BLOCK * 50 + 90, note: 88.5, velocity: 1 },
  ];
  for (const set of [{ decay: 3 }, { decay: 3, filtermode: 1 }, { decay: 2, filtermode: 1, slope: 0.7, resonance: 0.5, drift: 0.8 }]) {
    const settings = device.params.map((p) => (p.id in set ? set[p.id] : p.default));
    const changes = [{ frame: BLOCK * 20, id: 'cutoff', value: 300 }, { frame: BLOCK * 60, id: 'cutoff', value: 5000 }];
    const extra = changes.flatMap((c) => ['-P', `${c.frame}:${cutoffIndex}:${c.value}`]);
    const mine = runNative(binary, { id: 'Resonator', values: settings, input, frames, notes, extra });
    const theirs = runBrowserBank(device, { values: settings, input, frames, notes, changes });
    const { rmsA } = compare('Resonator', `on held notes, the cutoff closing, at ${JSON.stringify(set)}`, mine, theirs);
    assert.ok(rmsA > 1e-3, 'Resonator on held notes with the cutoff closing: nothing came out');
  }
});

test('Resonator moves its bands the same on both engines in choke, with Even, Tilt across the window and any Octaves', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Resonator');
  const frames = BLOCK * 160;
  const shapeIndex = device.params.findIndex((p) => p.id === 'shape');
  const values = movingShape(frames);
  const file = writeFile(path.join(WORK, 'Resonator-motion-shape.f32'), values);
  const input = testSignal(frames, 2, 23);
  for (const set of [
    { filtermode: 1, mode: 0, scroll: 8 },
    { filtermode: 1, mode: 3, decay: 3, stereo: 1, rate: 17 },
    { filtermode: 1, mode: 2, rate: 9, depth: 1, cutoff: 1500, resonance: 0.4 },
    { even: 0.5, decay: 4 },
    { even: 1, decay: 6, filtermode: 1, tilt: -12 },
    { even: 1, mode: 3, rate: 13, decay: 2, spread: 0.7, drift: 1 },
    { tilt: 24, ringtilt: -1 },
    { tilt: -24, ringtilt: 1, shift: -7 },
    { octaves: 1, shift: 5 },
    { octaves: 4, shift: -24, tilt: 12 },
    { octaves: 10, shift: 12, decay: 0.5, even: 0.7 },
    { octaves: 6.5, shift: -3, filtermode: 1 },
  ]) {
    const settings = device.params.map((p) => (p.id in set ? set[p.id] : p.default));
    const mine = runNative(binary, { id: 'Resonator', values: settings, input, frames, moving: [{ param: shapeIndex, file }] });
    const theirs = runBrowserBank(device, { values: settings, input, frames, moving: { id: 'shape', values } });
    const { rmsA } = compare('Resonator', `at ${JSON.stringify(set)} with Shape moving`, mine, theirs);
    assert.ok(rmsA > 1e-3, `Resonator at ${JSON.stringify(set)}: nothing came out`);
  }
  // On held notes, in choke and with Even, one let go to ring out.
  const notes = [
    { frame: 0, note: 57, velocity: 0.9 },
    { frame: BLOCK * 3 + 17, note: 76, velocity: 0.7 },
    { frame: BLOCK * 30 + 5, note: 57, velocity: 0 },
    { frame: BLOCK * 50 + 90, note: 100, velocity: 1 },
  ];
  for (const set of [{ decay: 3, filtermode: 1, even: 1 }, { decay: 2, even: 0.5, tilt: 18, octaves: 2 }]) {
    const settings = device.params.map((p) => (p.id in set ? set[p.id] : p.default));
    const mine = runNative(binary, { id: 'Resonator', values: settings, input, frames, notes });
    const theirs = runBrowserBank(device, { values: settings, input, frames, notes });
    const { rmsA } = compare('Resonator', `on held notes at ${JSON.stringify(set)}`, mine, theirs);
    assert.ok(rmsA > 1e-3, 'Resonator on held notes: nothing came out');
  }
  // Octaves moved mid-run, from 1 to the whole range and back: the room for it is made up front.
  const octavesIndex = device.params.findIndex((p) => p.id === 'octaves');
  const settings = device.params.map((p) => (p.id === 'octaves' ? 1 : p.default));
  const changes = [{ frame: BLOCK * 40, id: 'octaves', value: 10 }, { frame: BLOCK * 100, id: 'octaves', value: 3 }];
  const extra = changes.flatMap((c) => ['-P', `${c.frame}:${octavesIndex}:${c.value}`]);
  const mine = runNative(binary, { id: 'Resonator', values: settings, input, frames, extra });
  const theirs = runBrowserBank(device, { values: settings, input, frames, changes });
  compare('Resonator', 'with Octaves moved from 1 to 10 and back to 3', mine, theirs);
});

// ---- the desktop makes room before it is needed -------------------------------------------------
//
// A device on the server grows its arrays in a work round that can take many blocks. The browser
// grows at once. So the desktop has to have asked BEFORE: a band count is said to the device when
// it is sent (ahead of its time by the bundle's latency), a scale when its table arrives, and held
// notes ask for more while half their room is free. Each of these is played here with every work
// round landing 20 blocks late, and has to come out the same as the browser - no band missing.

const LATE = ['-W', '20'];

// ---- the Kit: eight sounds, picked by the note ---------------------------------------------------
//
// A Sounds list in its option slot, as the engines hand one over: a whole kit (with values out of
// range, held at the Drum's ends) and a short one that reaches into the second sound only. Played
// for a few seconds with hits on every sound, at home and transposed, off the block edges, two on
// one sample, so Spread's stream and Drift's lines are read where the device is on both engines.

test('Kit plays a Sounds list, with Spread and Drift, the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Kit');
  const frames = SAMPLE_RATE * 3;
  const input = new Float32Array(frames * 2);
  const notes = [];
  // Every sound at home and off it, a fractional note, and notes past both ends.
  const offsets = [0, 3, -5, 0, 2.5, -6, 5, 0];
  for (let i = 0; i < 40; i++) notes.push({ frame: i * 3517 + (i % 3) * 41, note: 36 + 12 * (i % 8) + offsets[(i * 3) % 8], velocity: 0.4 + 0.6 * ((i * 7) % 10) / 10 });
  notes.push({ frame: 20000, note: 120, velocity: 1 });
  notes.push({ frame: 60000, note: 20, velocity: 0.9 });
  notes.push({ frame: 90000, note: 131.5, velocity: 0.9 });
  notes.sort((a, b) => a.frame - b.frame);
  const triples = (values) => Float32Array.from(values.flatMap((v, i) => [i / values.length, (i + 1) / values.length, v]));
  const whole = [];
  for (let s = 0; s < 8; s++) {
    whole.push(-20 + 7 * s, s / 7, (s % 3) / 2, 0.05 + 0.1 * s, s % 2 ? 0.5 : 0, s, 0.3, s % 4 ? 0.2 : 0.9, 800 + 900 * s, 0.03 + 0.02 * s,
      s === 3 ? 0.5 : 0, s === 3 ? 0.8 : 0, s === 5 || s === 7 ? 0.6 : 0, 1 + s / 2, s === 0 ? 300 : 20000, s === 0 ? 0.7 : 0, s === 0 ? 36 : 0, 0.1, s === 6 ? 0.5 : 0,
      // Drop Time, FM Decay, FM Snap, FM Feedback, FM Noise, FM 2, FM 2 Ratio, Algorithm.
      0.01 + 0.03 * s, 0.05 + 0.1 * s, s % 2, s === 7 ? 0.5 : 0, s === 5 ? 0.4 : 0, s >= 5 ? 0.5 : 0, 1.5 + s / 3, s % 3,
      0.5 + s / 16);
  }
  // Out of range: held at the ends on both engines.
  whole[1 * KIT_FIELDS.length + 0] = 200;
  whole[2 * KIT_FIELDS.length + 3] = -5;
  whole[4 * KIT_FIELDS.length + 8] = 1e6;
  assert.equal(whole.length, 8 * KIT_FIELDS.length);
  const lists = [['a whole kit', triples(whole)], ['a short list', triples([3, 0.6, 0.2, 0.3, 0, 2, 0.5, 0.3, 3000, 0.05, 0, 0, 0, 1, 20000, 0, 0, 0.2, 0, 0.03, 0.2, 1, 0, 0, 0, 1, 0, 1, -9, 0.9])]];
  const sounds = device.params.findIndex((p) => p.id === 'sounds');
  const at = (pin) => device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
  for (const [what, table] of lists) {
    const file = writeFile(path.join(WORK, `Kit-${what.replace(/ /g, '-')}.f32`), table);
    for (const pin of [{ spread: 0, drift: 0 }, { spread: 1, drift: 1 }, { spread: 0.3, drift: 0.6, voices: 3 }]) {
      const values = at({ ...pin, sounds: 1 });
      const { rmsA } = compare('Kit', `with ${what} at ${JSON.stringify(pin)}`,
        runNative(binary, { id: 'Kit', values, input, frames, notes, shapes: [{ param: sounds, slot: 1, file }] }),
        runBrowser(device, { values, input, frames, notes, shapes: [{ param: 'sounds', slot: 1, table }] }));
      assert.ok(rmsA > 1e-3, `Kit with ${what}: nothing came out`);
    }
  }
});

test('Filterbank plays every band at once when the count jumps, its room made from the early word', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Filterbank');
  const frames = BLOCK * 80;
  const input = testSignal(frames, 2, 9);
  const bands = device.params.findIndex((p) => p.id === 'bands');
  const values = device.params.map((p) => (p.id === 'bands' ? 8 : p.default));
  const word = writeFile(path.join(WORK, 'Filterbank-room.f32'), Float32Array.from([200]));
  const jump = ['-P', `${BLOCK * 40}:${bands}:200`];
  const theirs = runBrowserBank(device, { values, input, frames, changes: [{ frame: BLOCK * 40, id: 'bands', value: 200 }] });
  const mine = runNative(binary, { id: 'Filterbank', values, input, frames, extra: [...LATE, ...jump, '-T', `${BLOCK * 10}:${bands}:-1:${word}`] });
  compare('Filterbank', 'jumping to 200 bands with the work round 20 blocks late', mine, theirs);
  // Without the early word the same jump plays short of bands until the round lands: the test sees it.
  const short = runNative(binary, { id: 'Filterbank', values, input, frames, extra: [...LATE, ...jump] });
  let differs = 0;
  for (let i = 0; i < short.length; i++) differs = Math.max(differs, Math.abs(short[i] - theirs[i]));
  assert.ok(differs > 1e-3, 'a late work round changed nothing, so this test proves nothing');
});

test('Resonator takes a bigger scale and more held notes than its first room, with nothing dropped', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Resonator');
  const frames = BLOCK * 80;
  const input = testSignal(frames, 2, 4);
  // A tuning of 31 steps to the octave, three hundred bands and more, selected at block 40.
  const scaleIndex = device.params.findIndex((p) => p.id === 'scale');
  const table = scaleTable('31edo');
  const file = writeFile(path.join(WORK, 'Resonator-31edo.f32'), table);
  const theirs = runBrowserBank(device, { values: defaultValues(device), input, frames, shapes: [{ param: 'scale', slot: 1, table }], changes: [{ frame: BLOCK * 40, id: 'scale', value: 1 }] });
  const mine = runNative(binary, { id: 'Resonator', values: defaultValues(device), input, frames,
    extra: [...LATE, '-T', `${BLOCK * 5}:${scaleIndex}:1:${file}`, '-P', `${BLOCK * 40}:${scaleIndex}:1`] });
  compare('Resonator', 'switching to 31edo with the work round 20 blocks late', mine, theirs);
  // A hundred notes held at once, then eighty more: past the 128 there is room for to start with.
  const notes = [
    ...Array.from({ length: 100 }, (_, k) => ({ frame: 0, note: 30 + k * 0.7, velocity: 0.5 })),
    ...Array.from({ length: 80 }, (_, k) => ({ frame: BLOCK * 40, note: 30.35 + k * 0.7, velocity: 0.5 })),
  ];
  const held = runBrowserBank(device, { values: defaultValues(device), input, frames, notes });
  const ours = runNative(binary, { id: 'Resonator', values: defaultValues(device), input, frames, notes, extra: LATE });
  compare('Resonator', 'holding 180 notes with the work round 20 blocks late', ours, held);
});

// ---- what the device window draws of them --------------------------------------------------------
//
// The bands figure is drawn from the device's own report: each sounding band's frequency and the
// level it is being fed. The desktop's report (pd_report, read back by native-devices.js's
// readReport) has to say what the browser's processor says, or the window lies on one engine.

for (const id of ['Filterbank', 'Resonator']) {
  test(`${id} reports its bands to the window the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 30;
    const values = movingShape(frames);
    const shapeIndex = device.params.findIndex((p) => p.id === 'shape');
    const file = writeFile(path.join(WORK, `${id}-report-shape.f32`), values);
    const levels = device.params.findIndex((p) => p.id === 'levels');
    const lv = writeFile(path.join(WORK, `${id}-report-levels.f32`), levelsTable);
    // The Resonator's filter on too, so the levels reported are weighted; and (the second run) in
    // choke, where what is reported is the level each band's output is at.
    for (const choke of id === 'Resonator' ? [0, 1] : [0]) {
      const set = { levels: 1, mode: 1, tilt: 9, cutoff: 2500, resonance: 0.5, slope: 0.2, filtermode: choke };
      const settings = device.params.map((p) => (p.id in set ? set[p.id] : p.default));
      const input = testSignal(frames, 2, 8);
      const reportFile = path.join(WORK, `${id}-report.f32`);
      runNative(binary, { id, values: settings, input, frames, moving: [{ param: shapeIndex, file }], shapes: [{ param: levels, slot: 1, file: lv }], report: reportFile });
      const bytes = fs.readFileSync(reportFile);
      const raw = Array.from({ length: bytes.length / 4 }, (_, i) => bytes.readFloatLE(i * 4));
      const mine = readReport(id, raw);
      let theirs = null;
      const fx = new PROCESSORS[id](SAMPLE_RATE);
      fx.loadShape('levels', 1, levelsTable);
      const params = {};
      device.params.forEach((p, i) => { params[p.id] = Math.fround(settings[i]); });
      const inputs = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
      const out = new Float32Array(frames * 2);
      for (let at = 0; at < frames; at += BLOCK) {
        params.shape = values.subarray(at, at + BLOCK);
        for (let i = 0; i < BLOCK; i++) { inputs[0][i] = input[(at + i) * 2]; inputs[1][i] = input[(at + i) * 2 + 1]; }
        processBlock(fx, device, inputs, BLOCK, params, null, at, out);
      }
      theirs = fx.report();
      assert.ok(mine?.bands, `${id}: the compiled device reported nothing`);
      assert.equal(mine.bands.hz.length, theirs.bands.hz.length);
      for (let k = 0; k < theirs.bands.hz.length; k++) {
        assert.ok(Math.abs(mine.bands.hz[k] - Math.fround(theirs.bands.hz[k])) <= Math.abs(theirs.bands.hz[k]) * 1e-6);
        assert.ok(Math.abs(mine.bands.level[k] - theirs.bands.level[k]) < 1e-4, `${id} band ${k}: ${mine.bands.level[k]} against ${theirs.bands.level[k]}`);
      }
      assert.ok(theirs.bands.level.some((v) => v > 0.05), `${id}: every band reported silent`);
    }
  });
}

// The equalizer draws its curve over its own output's spectrum. The browser reads that from an
// AnalyserNode (analysis.mjs's SpectrumTap), which Node has none of, so the native report is held
// to the node's arithmetic instead: the browser's bands, a tone in the band that holds it, and the
// level a Blackman window reads of it after one smoothed read (0.3 of the magnitude).
test('EQ reports its output spectrum in the browser\'s bands', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'EQ');
  const frames = BLOCK * 64;
  const hz = 1000;
  const input = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) input[i * 2] = input[i * 2 + 1] = 0.5 * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE);
  const reportFile = path.join(WORK, 'EQ-report.f32');
  const out = runNative(binary, { id: 'EQ', values: defaultValues(device), input, frames, report: reportFile });
  const mine = nativeReport('EQ', reportFile)?.spectrum;
  assert.ok(mine, 'the native EQ reported no spectrum');
  const bands = SPECTRUM_BAND_FREQS.filter((f) => f < SAMPLE_RATE * 0.5);
  sameNumbers(mine.map((b) => b.hz), bands.map((f) => Math.fround(f)), 'band centers', 1e-3);
  const loudest = mine.reduce((a, b) => (b.db > a.db ? b : a));
  const nearest = bands.reduce((a, b) => (Math.abs(Math.log(b / hz)) < Math.abs(Math.log(a / hz)) ? b : a));
  assert.ok(Math.abs(loudest.hz - nearest) < 1e-3, `the tone read loudest at ${loudest.hz} Hz`);
  let peak = 0;
  for (let i = (frames - 4096) * 2; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  const expected = 20 * Math.log10(0.3 * peak * 0.42 * 0.5);
  assert.ok(Math.abs(loudest.db - expected) < 1, `the tone read ${loudest.db} dB against ${expected}`);
});

// ---- the decks' keylock, which is not a device ------------------------------------------------
//
// The keylock is a song reader rather than an effect - it reads the song itself, at the deck's
// rate - so it has its own harness: own/keylock-harness.cc, around own/dsp/keylock.h, against
// web-engine/src/dsp/keylock.mjs. The same song and the same script of blocks: rates held and
// ramped, a run backwards, starts and seeks (one landing inside another's crossfade, so three
// positions sound at once), blocks of odd lengths - and the song again far over the ceiling.

/** A song-like signal: a bass line, a chord, hits every 250 ms and a stereo difference. */
function keylockSong(frames, channels, seed) {
  const next = rng(seed);
  const song = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) {
    const t = i / SAMPLE_RATE;
    const bass = 0.3 * Math.sin(2 * Math.PI * (55 + 27.5 * Math.floor(t * 2) % 55) * t);
    const chord = 0.1 * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 554.37 * t) + Math.sin(2 * Math.PI * 3520 * t));
    const k = i % (SAMPLE_RATE / 4);
    const hit = k < 1500 ? (next() * 2 - 1) * Math.exp(-k / 250) * 0.5 : 0;
    song[i * channels] = Math.fround(bass + chord + hit);
    if (channels > 1) song[i * channels + 1] = Math.fround(bass + 0.8 * chord - hit * 0.7);
  }
  return song;
}

/** The blocks: [frames, rate, op (0 none, 1 start, 2 seek), pos]. */
function keylockScript() {
  const sr = SAMPLE_RATE;
  const blocks = [];
  for (let b = 0; b < 1400; b++) {
    const n = b % 7 === 3 ? 37 : 64;
    const rate = b < 300 ? 0.94 : b < 700 ? 0.94 + 0.14 * (b - 300) / 400 : b < 900 ? 1 : b < 1100 ? -0.97 : 1.06;
    let op = 0;
    let pos = 0;
    if (b === 0) { op = 1; pos = sr * 0.5; }
    if (b === 250) { op = 2; pos = sr * 2.25 + 0.37; }
    if (b === 252) { op = 2; pos = sr * 3.1; }
    if (b === 600) { op = 1; pos = sr * 1.7; }
    if (b === 1000) { op = 2; pos = sr * 4.2; }
    blocks.push([n, rate, op, pos]);
  }
  return blocks;
}

async function compileKeylockHarness() {
  fs.mkdirSync(WORK, { recursive: true });
  const binary = path.join(WORK, exeName('keylock-harness'));
  const src = path.join(NATIVE_DIR, 'own', 'keylock-harness.cc');
  const header = path.join(NATIVE_DIR, 'own', 'dsp', 'keylock.h');
  if (fs.existsSync(binary) && fs.statSync(binary).mtimeMs > Math.max(fs.statSync(src).mtimeMs, fs.statSync(header).mtimeMs)) return binary;
  const target = targetFlags().filter((f) => f !== '-fPIC');
  const link = process.platform === 'win32' ? linkFlags({ out: binary }).filter((f) => !['-shared', '-Wl,/noimplib'].includes(f)) : ['-o', binary];
  await execFileAsync(cxx(), [...DSP_FLAGS, ...target, '-I', NATIVE_DIR, src, ...link]);
  return binary;
}

test('the keylock plays a song the same on both engines', { skip: compiler ? false : 'no clang++' }, async () => {
  const binary = await compileKeylockHarness();
  const frames = SAMPLE_RATE * 6;
  const fade = Math.round(0.005 * SAMPLE_RATE);
  const blocks = keylockScript();
  const script = path.join(WORK, 'keylock-script.txt');
  fs.writeFileSync(script, `${blocks.map((b) => b.join(' ')).join('\n')}\n`);
  const total = blocks.reduce((a, b) => a + b[0], 0);
  // The song at the output's rate, and a 44.1 kHz song on a 48 kHz output (read interpolated).
  // Last, the song three times as loud, which the ceiling holds at -0.1 dBFS on both.
  for (const [channels, brs, loud] of [[2, 1, 1], [1, 1, 1], [2, 44100 / 48000, 1], [2, 1, 3]]) {
    const song = keylockSong(frames, channels, 5 + channels);
    if (loud !== 1) for (let i = 0; i < song.length; i++) song[i] = Math.fround(song[i] * loud);
    const planes = Array.from({ length: channels }, (_, c) => Float32Array.from({ length: frames }, (_, i) => song[i * channels + c]));
    const run = spawnSync(binary, [String(SAMPLE_RATE), String(channels), String(fade), String(frames), String(brs), script], { input: Buffer.from(song.buffer), maxBuffer: 1 << 28 });
    assert.equal(run.status, 0, `the keylock harness failed - ${run.stderr?.toString()}`);
    const mine = new Float32Array(total * channels);
    for (let i = 0; i < mine.length; i++) mine[i] = run.stdout.readFloatLE(i * 4);
    const player = new KeylockPlayer(SAMPLE_RATE, channels, fade);
    player.setSource(planes, frames, 1, brs);
    const theirs = new Float32Array(total * channels);
    let at = 0;
    for (const [n, rate, op, pos] of blocks) {
      if (op === 1) player.start(pos);
      else if (op === 2) player.seek(pos);
      const out = Array.from({ length: channels }, () => new Float64Array(n));
      player.process(out, n, rate);
      for (let s = 0; s < n; s++) for (let c = 0; c < channels; c++) theirs[(at + s) * channels + c] = out[c][s];
      at += n;
    }
    let worst = 0;
    let worstAt = -1;
    let energy = 0;
    for (let i = 0; i < mine.length; i++) {
      assert.ok(Number.isFinite(mine[i]), `the compiled keylock put out ${mine[i]} at ${i}`);
      const d = Math.abs(mine[i] - theirs[i]);
      if (d > worst) { worst = d; worstAt = i; }
      energy += theirs[i] * theirs[i];
    }
    assert.ok(Math.sqrt(energy / theirs.length) > 0.05, 'the keylock put out next to nothing');
    let peak = 0;
    for (let i = 0; i < mine.length; i++) peak = Math.max(peak, Math.abs(mine[i]));
    assert.ok(peak <= Math.fround(0.989), `the compiled keylock peaked at ${peak}, over the ceiling`);
    if (loud !== 1) assert.ok(peak > 0.98, `the compiled keylock peaked at only ${peak}: the loud song was not loud`);
    assert.ok(worst < 1e-4, `${channels} channel(s) at a buffer rate scale of ${brs}, ${loud}x as loud: the two engines disagree by `
      + `${worst.toExponential(2)} at sample ${worstAt} - compare web-engine/src/dsp/keylock.mjs with native/devices/own/dsp/keylock.h`);
  }
});

// ---- the sampler's stretch, the keylock's stretcher over a window --------------------------------
//
// own/keylock-voice-harness.cc around own/dsp/keylock.h's KeylockVoice, against keylock.mjs's: each
// run starts a voice and plays it in blocks of odd lengths, the pitch moving under it as a bend
// would - a one-shot forwards and one backwards, tight window loops wrapping and bouncing (10 and
// 30 ms, so corners fall mid-block and inside each other's crossfades), and a loop round the whole
// file entered near its end.

async function compileKeylockVoiceHarness() {
  fs.mkdirSync(WORK, { recursive: true });
  const binary = path.join(WORK, exeName('keylock-voice-harness'));
  const src = path.join(NATIVE_DIR, 'own', 'keylock-voice-harness.cc');
  const header = path.join(NATIVE_DIR, 'own', 'dsp', 'keylock.h');
  if (fs.existsSync(binary) && fs.statSync(binary).mtimeMs > Math.max(fs.statSync(src).mtimeMs, fs.statSync(header).mtimeMs)) return binary;
  const target = targetFlags().filter((f) => f !== '-fPIC');
  const link = process.platform === 'win32' ? linkFlags({ out: binary }).filter((f) => !['-shared', '-Wl,/noimplib'].includes(f)) : ['-o', binary];
  await execFileAsync(cxx(), [...DSP_FLAGS, ...target, '-I', NATIVE_DIR, src, ...link]);
  return binary;
}

test('the sampler stretch plays a window the same on both engines', { skip: compiler ? false : 'no clang++' }, async () => {
  const binary = await compileKeylockVoiceHarness();
  const sr = SAMPLE_RATE;
  const frames = sr * 3;
  // [pos, rate, loop, lo, hi, pingpong], each run 300 blocks.
  const runs = [
    [sr * 0.5, 0.6, 0, 0, 0, 0],
    [sr * 2.4, -1.3, 0, 0, 0, 0],
    [sr * 1.0, 0.5, 1, sr * 1.0, sr * 1.01, 0],
    [sr * 1.53, -0.8, 1, sr * 1.5, sr * 1.53, 1],
    [sr * 2.9, 1.7, 1, 0, frames, 0],
  ];
  const blocks = [];
  for (const run of runs) {
    for (let b = 0; b < 300; b++) {
      const n = b % 5 === 2 ? 37 : 64;
      const pitch = b < 100 ? 1 : 1 + 0.25 * Math.sin(b / 30);
      blocks.push(b === 0 ? [n, pitch, 1, ...run] : [n, pitch, 0, 0, 0, 0, 0, 0, 0]);
    }
  }
  const script = path.join(WORK, 'keylock-voice-script.txt');
  fs.writeFileSync(script, `${blocks.map((b) => b.join(' ')).join('\n')}\n`);
  const total = blocks.reduce((a, b) => a + b[0], 0);
  for (const [channels, brs] of [[2, 1], [1, 1], [2, 44100 / 48000]]) {
    const file = keylockSong(frames, channels, 9 + channels);
    const planes = Array.from({ length: channels }, (_, c) => Float32Array.from({ length: frames }, (_, i) => file[i * channels + c]));
    const run = spawnSync(binary, [String(sr), String(channels), String(frames), String(brs), script], { input: Buffer.from(file.buffer), maxBuffer: 1 << 28 });
    assert.equal(run.status, 0, `the voice harness failed - ${run.stderr?.toString()}`);
    const mine = new Float32Array(total * channels);
    for (let i = 0; i < mine.length; i++) mine[i] = run.stdout.readFloatLE(i * 4);
    const voice = new KeylockVoice(sr, channels);
    voice.setSource(planes, frames, 1, brs);
    const theirs = new Float32Array(total * channels);
    let at = 0;
    for (const [n, pitch, start, pos, rate, loop, lo, hi, pingpong] of blocks) {
      if (start) voice.start({ pos, rate, loop: !!loop, lo, hi, pingpong: !!pingpong });
      const out = Array.from({ length: channels }, () => new Float64Array(n));
      voice.process(out, n, pitch);
      for (let s = 0; s < n; s++) for (let c = 0; c < channels; c++) theirs[(at + s) * channels + c] = out[c][s];
      at += n;
    }
    let worst = 0;
    let worstAt = -1;
    let energy = 0;
    for (let i = 0; i < mine.length; i++) {
      assert.ok(Number.isFinite(mine[i]), `the compiled voice put out ${mine[i]} at ${i}`);
      const d = Math.abs(mine[i] - theirs[i]);
      if (d > worst) { worst = d; worstAt = i; }
      energy += theirs[i] * theirs[i];
    }
    assert.ok(Math.sqrt(energy / theirs.length) > 0.05, 'the voice put out next to nothing');
    assert.ok(worst < 1e-4, `${channels} channel(s) at a buffer rate scale of ${brs}: the two engines disagree by `
      + `${worst.toExponential(2)} at sample ${worstAt} - compare KeylockVoice in web-engine/src/dsp/keylock.mjs and native/devices/own/dsp/keylock.h`);
  }
});

// ---- Feedback past one, the Low Cut and Freeze ---------------------------------------------------
//
// The Delay at a Feedback of 1.5 in every mode, plain, ping-pong and with a chain in its loop; the
// Low Cut in the loop; and Freeze switched on and off again on a block edge, on the Delay (every
// mode, both ways round), the Reverb and the GrainEcho. A control switched mid-run reaches the
// compiled device as a patched control, the browser's as a block-long array, as any other does.

/** A switch that is off, on from `on` and off again from `off` (frames, on block edges). */
function switched(frames, on, off) {
  return Float32Array.from({ length: frames }, (_, i) => (i >= on && i < off ? 1 : 0));
}

test('the Delay past one, with its Low Cut and with Freeze, sounds the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Delay');
  const at = (pin) => device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
  const frames = BLOCK * 600;
  const input = testSignal(frames, 4, 7, true);
  const freezeIndex = device.params.findIndex((p) => p.id === 'freeze');
  const hold = switched(frames, BLOCK * 200, BLOCK * 400);
  const file = writeFile(path.join(WORK, 'Delay-freeze.f32'), hold);
  let loudest = 0;
  for (const loop of [null, BLOCK / SAMPLE_RATE + 0.0021]) {
    const where = loop === null ? 'plain' : 'looped';
    for (const mode of [0, 1, 2]) {
      const settings = [
        ['feedback 1.5', at({ mode, time: 0.013, feedback: 1.5, mix: 1 })],
        ['feedback 1.25, ping-pong, low cut', at({ mode, time: 0.021, feedback: 1.25, pingpong: 1, spread: 0.4, lowcut: 400, tone: 3000, mix: 1 })],
        ['low cut at the top', at({ mode, time: 0.017, feedback: 0.9, lowcut: 2000, mix: 1 })],
      ];
      for (const [what, values] of settings) {
        const native = runNative(binary, { id: 'Delay', values, input, frames, outs: 4, loop });
        const browser = runBrowser(device, { values, input, frames, channels: 4, keyed: true, loop });
        compare('Delay', `${where}, mode ${mode}, ${what}`, native, browser);
        for (let i = 0; i < frames * 2; i++) loudest = Math.max(loudest, Math.abs(browser[i]));
      }
      for (const pingpong of [0, 1]) {
        const values = at({ mode, time: 0.031, feedback: 0.7, pingpong, lowcut: 300, mix: 1 });
        const native = runNative(binary, { id: 'Delay', values, input, frames, outs: 4, loop, moving: [{ param: freezeIndex, file }] });
        const browser = runBrowserMovingFx(device, { values, input, frames, loop, sweptId: 'freeze', swept: hold });
        compare('Delay', `${where}, mode ${mode}, ping-pong ${pingpong}, frozen and let go`, native, browser);
      }
    }
  }
  assert.ok(loudest > 1e-2, 'the Delay never made a sound');
});

test('the Reverb and the GrainEcho freeze and let go the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const frames = BLOCK * 900;
  const input = testSignal(frames, 2);
  const hold = switched(frames, BLOCK * 300, BLOCK * 600);
  for (const [id, pin] of [['Reverb', { decay: 1.5, mix: 1 }], ['Reverb', { decay: 4, modulation: 0.6 }], ['GrainEcho', { time: 0.05, feedback: 0.6 }], ['GrainEcho', { time: 0.1, pitch: 7, spray: 0.5, mix: 1 }]]) {
    const { device } = devices.find((d) => d.id === id);
    const index = device.params.findIndex((p) => p.id === 'freeze');
    const file = writeFile(path.join(WORK, `${id}-freeze.f32`), hold);
    const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
    const native = runNative(binary, { id, values, input, frames, moving: [{ param: index, file }] });
    const browser = runBrowserSwept(device, { values, input, frames, notes: [], channels: 2, sweptId: 'freeze', swept: hold });
    const { rmsA } = compare(id, `${JSON.stringify(pin)}, frozen and let go`, native, browser);
    assert.ok(rmsA > 1e-3, `${id}: nothing came out`);
  }
});

// ---- the Filter's anti-resonance -------------------------------------------------------------------
//
// Every mode below zero, and the resonance swept through zero at audio rate, so the notch comes in
// and goes out again as it does when a knob or an LFO crosses the middle.

test('the Filter below zero resonance sounds the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Filter');
  const frames = BLOCK * 48;
  const input = testSignal(frames, 2);
  const index = device.params.findIndex((p) => p.id === 'resonance');
  const swept = Float32Array.from({ length: frames }, (_, i) => Math.fround(0.9 * Math.sin((2 * Math.PI * 40 * i) / SAMPLE_RATE)));
  const file = writeFile(path.join(WORK, 'Filter-antiresonance.f32'), swept);
  FILTER_MODES.forEach((name, mode) => {
    for (const resonance of [-0.4, -1]) {
      const values = device.params.map((p) => ({ mode, cutoff: 700, resonance, drive: 2, morph: 0.3 }[p.id] ?? p.default));
      const native = runNative(binary, { id: 'Filter', values, input, frames });
      const browser = runBrowser(device, { values, input, frames, channels: 2 });
      const { rmsA } = compare('Filter', `${name} at resonance ${resonance}`, native, browser);
      assert.ok(rmsA > 1e-4, `Filter ${name} at ${resonance}: nothing came out`);
    }
    const values = device.params.map((p) => ({ mode, cutoff: 700, drive: 2 }[p.id] ?? p.default));
    const native = runNative(binary, { id: 'Filter', values, input, frames, moving: [{ param: index, file }] });
    const browser = runBrowserSwept(device, { values, input, frames, notes: [], channels: 2, sweptId: 'resonance', swept });
    compare('Filter', `${name} with its resonance swept through zero`, native, browser);
  });
});

// ---- a moving bend, per sample ------------------------------------------------------------------
//
// The browser hands an instrument the track's bend per sample while it moves (bendOf in
// web-engine/src/worklets/shared.mjs), and poptart's own synths read it as their browser twins do
// - per sample, or where each piece of the block starts - through pd_bend_buffer, so another
// track's audio on .bend() is audio-rate FM on the desktop as it is in the browser.

/** A bend that moves at audio rate: a 300 Hz sine of 3 semitones on a slow ramp, still for a while. */
function audioRateBend(frames) {
  const bend = new Float32Array(frames);
  for (let i = 0; i < frames; i++) bend[i] = 3 * Math.sin((2 * Math.PI * 300 * i) / SAMPLE_RATE) - 2 + (4 * i) / frames;
  // Still for two blocks in the middle: handed over as one number, then moving again.
  const still = BLOCK * 30;
  bend.fill(bend[still], still, still + BLOCK * 2);
  return bend;
}

/** runBrowserSynth with the track's bend handed over block by block, as the synth worklet does. */
function runBrowserSynthBent(descriptor, { values, frames, notes, bend }) {
  const Synth = PROCESSORS[descriptor.id];
  const synth = new Synth(SAMPLE_RATE);
  if (typeof synth.setTempo === 'function') synth.setTempo(120, 0);
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * 2);
  const left = new Float32Array(BLOCK);
  const right = new Float32Array(BLOCK);
  let nextNote = 0;
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    synth.setParams(params);
    // bendOf: the block's first value while the block holds still, the block's values while not.
    const block = bend.subarray(at, at + n);
    synth.setBend(block.every((v) => v === block[0]) ? block[0] : block);
    while (nextNote < notes.length && notes[nextNote].frame < at + n) {
      const one = notes[nextNote++];
      if (one.velocity > 0) synth.queueNoteOn(one.note, one.velocity, one.frame - at, one.slide === true);
      else synth.queueNoteOff(one.note, one.frame - at);
    }
    left.fill(0);
    right.fill(0);
    synth.process(left, right, n);
    for (let i = 0; i < n; i++) {
      out[(at + i) * 2] = left[i];
      out[(at + i) * 2 + 1] = right[i];
    }
  }
  return out;
}

// A held note and a second one over it, landing inside a block; one note for the one-voice Acid,
// and two hits for the drums, which play out.
const BENT_HELD = [
  { frame: 0, note: 48, velocity: 0.9 },
  { frame: BLOCK * 5 + 37, note: 55, velocity: 0.7 },
  { frame: BLOCK * 20 + 5, note: 48, velocity: 0 },
  { frame: BLOCK * 34 + 90, note: 55, velocity: 0 },
];
const BENT_HITS = [
  { frame: 0, note: 48, velocity: 0.9 },
  { frame: BLOCK * 12 + 41, note: 52, velocity: 0.7 },
];
const BENT = [
  { id: 'Acid', notes: [{ frame: 0, note: 45, velocity: 0.9 }, { frame: BLOCK * 34 + 90, note: 45, velocity: 0 }] },
  { id: 'Additive', notes: BENT_HELD },
  { id: 'Drone', notes: BENT_HELD, pin: { attack: 0.05 } },
  { id: 'Drum', notes: BENT_HITS },
  { id: 'Formant', notes: BENT_HELD },
  { id: 'Formant', notes: BENT_HELD, pin: { mode: 1, glide: 0.05 } },
  { id: 'Hat', notes: BENT_HITS },
  { id: 'Kick', notes: BENT_HITS },
  { id: 'Noise', notes: BENT_HELD, pin: { color: 10, character: 0.3 } },
  { id: 'Noise', notes: BENT_HELD, pin: { color: 7, character: 0.2 } },
  { id: 'Pluck', notes: BENT_HELD },
];

for (const { id, notes, pin = {} } of BENT) {
  test(`${id} follows a bend moving at audio rate the same on both engines${Object.keys(pin).length ? ` at ${JSON.stringify(pin)}` : ''}`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 48;
    const input = new Float32Array(frames * 2);
    const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
    const bend = audioRateBend(frames);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-bend-'));
    try {
      const file = path.join(dir, 'bend.f32');
      fs.writeFileSync(file, Buffer.from(bend.buffer, bend.byteOffset, bend.byteLength));
      const mine = runNative(binary, { id, values, input, frames, notes, extra: ['-B', file] });
      const { rmsA } = compare(id, `under a moving bend at ${JSON.stringify(pin)}`, mine, runBrowserSynthBent(device, { values, frames, notes, bend }));
      assert.ok(rmsA > 1e-3, `${id}: nothing came out`);
      // And the bend is heard.
      const flat = path.join(dir, 'flat.f32');
      fs.writeFileSync(flat, Buffer.alloc(frames * 4));
      const still = runNative(binary, { id, values, input, frames, notes, extra: ['-B', flat] });
      assert.ok(mine.some((x, i) => Math.abs(x - still[i]) > 1e-3), `${id}: the bend made no difference`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ---- notes with ids, moved while held -----------------------------------------------------------
//
// A note whose pitch may move while it is held (pattern-core's Sig#intone with a moving amount)
// comes with an id: it takes a voice of its own whatever its pitch, its off ends that voice and no
// other, and a pitch sent to the id glides the voice there over the scheduler's poll interval
// (web-engine's dsp/livepitch.mjs, native/devices/own/dsp/livepitch.h). A unison stack of three
// is three voices, moved apart one by one.

/** runBrowserSynthBent's run with ids on the notes and pitches sent to them (`pitch` set). */
function runBrowserSynthVoiced(descriptor, { values, frames, events, bend = null, load = null }) {
  const Synth = PROCESSORS[descriptor.id];
  const synth = new Synth(SAMPLE_RATE);
  if (load) synth.loadSample(load.param, load.slot, { channels: [load.data], sampleRate: load.rate, frameLength: null });
  if (typeof synth.setTempo === 'function') synth.setTempo(120, 0);
  const params = {};
  descriptor.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
  const out = new Float32Array(frames * 2);
  const left = new Float32Array(BLOCK);
  const right = new Float32Array(BLOCK);
  let next = 0;
  for (let at = 0; at < frames; at += BLOCK) {
    const n = Math.min(BLOCK, frames - at);
    synth.setParams(params);
    if (bend) {
      const block = bend.subarray(at, at + n);
      synth.setBend(block.every((v) => v === block[0]) ? block[0] : block);
    } else {
      synth.setBend(0);
    }
    while (next < events.length && events[next].frame < at + n) {
      const e = events[next++];
      const offset = e.frame - at;
      // The desktop's wire is float: what it is handed is what this is handed.
      if (e.pitch !== undefined) synth.queueNotePitch(e.id, Math.fround(e.pitch), offset);
      else if (e.velocity > 0) synth.queueNoteOn(e.note, e.velocity, offset, e.slide === true, e.id ?? 0);
      else synth.queueNoteOff(e.note, offset, e.id ?? 0);
    }
    left.fill(0);
    right.fill(0);
    synth.process(left, right, n);
    for (let i = 0; i < n; i++) {
      out[(at + i) * 2] = left[i];
      out[(at + i) * 2 + 1] = right[i];
    }
  }
  return out;
}

/** The same events as the harness takes them: `-n frame:note:vel:slide:id` and `-p frame:id:pitch`. */
const voicedArgs = (events) => events.flatMap((e) => (e.pitch !== undefined
  ? ['-p', `${e.frame}:${e.id}:${e.pitch}`]
  : ['-n', `${e.frame}:${e.note}:${e.velocity}:${e.slide ? 1 : 0}:${e.id ?? 0}`]));

// A unison stack of three on one pitch, with ids, and a plain note on the same pitch beside it:
// two of the stack moved apart mid-block, one moved again before the first glide lands, then
// the stack ended note by note - the plain note last, by its pitch.
const VOICED = [
  { frame: 0, note: 48, velocity: 0.9, id: 1 },
  { frame: 0, note: 48, velocity: 0.8, id: 2 },
  { frame: 0, note: 48, velocity: 0.7, id: 3 },
  { frame: BLOCK * 2 + 9, note: 48, velocity: 0.6 },
  { frame: BLOCK * 6 + 13, pitch: 60, id: 2 },
  { frame: BLOCK * 6 + 13, pitch: 67.01955, id: 3 },
  { frame: BLOCK * 7 + 100, pitch: 55.5, id: 2 },
  { frame: BLOCK * 16 + 3, note: 48, velocity: 0, id: 2 },
  { frame: BLOCK * 18 + 77, note: 48, velocity: 0, id: 1 },
  { frame: BLOCK * 20, note: 48, velocity: 0, id: 3 },
  { frame: BLOCK * 22 + 5, note: 48, velocity: 0 },
];
const VOICED_SYNTHS = [
  { id: 'Analog', pins: [{}, { voices: 1 }, { glide: 0.05 }] },
  { id: 'Wavetable', pins: [{}, { glide: 0.05, 'glide.mode': 1 }] },
  { id: 'FM', pins: [{}, { glide: 0.05 }] },
];

for (const { id, pins } of VOICED_SYNTHS) {
  test(`${id} plays notes with ids and moves them while held the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 40;
    const input = new Float32Array(frames * 2);
    for (const pin of pins) {
      const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
      const mine = runNative(binary, { id, values, input, frames, extra: voicedArgs(VOICED) });
      const { rmsA } = compare(id, `notes with ids at ${JSON.stringify(pin)}`, mine, runBrowserSynthVoiced(device, { values, frames, events: VOICED }));
      assert.ok(rmsA > 1e-3, `${id}: nothing came out`);
      // The moves are heard, and an id is a voice of its own: without ids the stack is one voice.
      // A monosynth has one voice, which the plain note takes over with the stack's ids behind it.
      if (pin.voices === 1) continue;
      const unmoved = runNative(binary, { id, values, input, frames, extra: voicedArgs(VOICED.filter((e) => e.pitch === undefined)) });
      assert.ok(mine.some((x, i) => Math.abs(x - unmoved[i]) > 1e-3), `${id} at ${JSON.stringify(pin)}: moving the voices made no difference`);
      {
        const plain = VOICED.filter((e) => e.pitch === undefined).map(({ id: _, ...e }) => e);
        const merged = runNative(binary, { id, values, input, frames, extra: voicedArgs(plain) });
        assert.ok(unmoved.some((x, i) => Math.abs(x - merged[i]) > 1e-3), `${id}: notes with ids shared a voice`);
      }
    }
  });
}

// ---- the Analog's FM ------------------------------------------------------------------------------
//
// Osc 2 scaling osc 1's frequency, sample by sample, every shape modulating, through sync and the
// filter - and at zero the synth as it was.

test('Analog FM sounds the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Analog');
  const frames = BLOCK * 40;
  const input = new Float32Array(frames * 2);
  const pins = [
    { fm: 0.3 },
    { fm: 1, 'osc2.shape': 3, 'osc2.semi': 7 },
    { fm: 1, 'osc2.shape': 1, 'osc2.width': 0.2, 'osc2.semi': -12, 'osc1.shape': 1 },
    { fm: 0.6, 'osc2.shape': 2, sync: 1, 'osc2.semi': 5 },
    { fm: 0.8, 'osc2.semi': 24, 'osc1.shape': 2, drift: 0.6 },
  ];
  for (const pin of pins) {
    const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
    const mine = runNative(binary, { id: 'Analog', values, input, frames, notes: BENT_HELD });
    const { rmsA } = compare('Analog', `FM at ${JSON.stringify(pin)}`, mine, runBrowser(device, { values, input, frames, notes: BENT_HELD, channels: 2 }));
    assert.ok(rmsA > 1e-3, `Analog FM at ${JSON.stringify(pin)}: nothing came out`);
    const without = runNative(binary, { id: 'Analog', values: device.params.map((p) => (p.id === 'fm' ? 0 : p.id in pin ? pin[p.id] : p.default)), input, frames, notes: BENT_HELD });
    assert.ok(mine.some((x, i) => Math.abs(x - without[i]) > 1e-3), `Analog at ${JSON.stringify(pin)}: FM made no difference`);
  }
});

test('Analog FM follows a signal on its amount the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Analog');
  const frames = BLOCK * 32;
  const input = new Float32Array(frames * 2);
  const values = device.params.map((p) => (p.id === 'osc2.semi' ? 7 : p.default));
  const fm = new Float32Array(frames);
  for (let i = 0; i < frames; i++) fm[i] = 0.5 + 0.5 * Math.sin((2 * Math.PI * 3 * i) / SAMPLE_RATE);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-fm-'));
  try {
    const file = path.join(dir, 'fm.f32');
    fs.writeFileSync(file, Buffer.from(fm.buffer));
    const index = device.params.findIndex((p) => p.id === 'fm');
    const mine = runNative(binary, { id: 'Analog', values, input, frames, notes: BENT_HELD, moving: [{ param: index, file }] });
    // The browser's side: the block's values for the moving control, as the worklet hands them.
    const synth = new AnalogSynth(SAMPLE_RATE);
    const params = {};
    device.params.forEach((p, i) => { params[p.id] = Math.fround(values[i]); });
    const theirs = new Float32Array(frames * 2);
    const left = new Float32Array(BLOCK);
    const right = new Float32Array(BLOCK);
    let next = 0;
    for (let at = 0; at < frames; at += BLOCK) {
      synth.setParams({ ...params, fm: fm.slice(at, at + BLOCK) });
      synth.setBend(0);
      while (next < BENT_HELD.length && BENT_HELD[next].frame < at + BLOCK) {
        const one = BENT_HELD[next++];
        if (one.velocity > 0) synth.queueNoteOn(one.note, one.velocity, one.frame - at);
        else synth.queueNoteOff(one.note, one.frame - at);
      }
      left.fill(0);
      right.fill(0);
      synth.process(left, right, BLOCK);
      for (let i = 0; i < BLOCK; i++) { theirs[(at + i) * 2] = left[i]; theirs[(at + i) * 2 + 1] = right[i]; }
    }
    compare('Analog', 'FM under a moving amount', mine, theirs);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- a moving bend on the synths that read it through their oscillators ------------------------

for (const id of ['Analog', 'Wavetable', 'FM']) {
  test(`${id} follows a bend moving at audio rate the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 48;
    const input = new Float32Array(frames * 2);
    const bend = audioRateBend(frames);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-bend-'));
    try {
      const file = path.join(dir, 'bend.f32');
      fs.writeFileSync(file, Buffer.from(bend.buffer, bend.byteOffset, bend.byteLength));
      const flat = path.join(dir, 'flat.f32');
      fs.writeFileSync(flat, Buffer.alloc(frames * 4));
      const pins = id === 'Wavetable' ? [{}, { 'osc2.level': 0.5, 'osc2.cents': 30, 'sub.level': 0.4 }] : [{}];
      for (const pin of pins) {
        const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
        const mine = runNative(binary, { id, values, input, frames, notes: BENT_HELD, extra: ['-B', file] });
        const { rmsA } = compare(id, `under a moving bend at ${JSON.stringify(pin)}`, mine, runBrowserSynthBent(device, { values, frames, notes: BENT_HELD, bend }));
        assert.ok(rmsA > 1e-3, `${id}: nothing came out`);
        const still = runNative(binary, { id, values, input, frames, notes: BENT_HELD, extra: ['-B', flat] });
        assert.ok(mine.some((x, i) => Math.abs(x - still[i]) > 1e-3), `${id}: the bend made no difference`);
      }
      // And with notes moved while held, under the same bend.
      const values = device.params.map((p) => p.default);
      compare(id, 'notes with ids under a moving bend',
        runNative(binary, { id, values, input, frames, extra: [...voicedArgs(VOICED), '-B', file] }),
        runBrowserSynthVoiced(device, { values, frames, events: VOICED, bend }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ---- Sweep: each note starting off its pitch ------------------------------------------------------
//
// Every voice starts Sweep semitones off its note and glides onto it over Sweep time, on its own:
// the second note of BENT_HELD lands mid-block over the first and sweeps from its own start.

for (const id of ['Analog', 'Wavetable', 'FM']) {
  test(`${id} sweeps each note onto its pitch the same on both engines`, { skip: compiler ? false : 'no clang++' }, () => {
    const binary = buildHarness(devices);
    const { device } = devices.find((d) => d.id === id);
    const frames = BLOCK * 48;
    const input = new Float32Array(frames * 2);
    const pins = [{ sweep: 24 }, { sweep: -12, sweeptime: 0.3 }, { sweep: 48, sweeptime: 0.001 }, { sweep: 7, sweeptime: 2, glide: 0.05 }];
    if (id === 'Analog') pins.push({ sweep: 36, sweeptime: 0.08, voices: 1 }, { sweep: 24, fm: 0.5 });
    if (id === 'Wavetable') pins.push({ sweep: 24, 'osc2.level': 0.5, 'osc2.cents': 30, 'sub.level': 0.4 }, { sweep: 12, 'glide.mode': 1, glide: 0.05 });
    for (const pin of pins) {
      const values = device.params.map((p) => (p.id in pin ? pin[p.id] : p.default));
      const mine = runNative(binary, { id, values, input, frames, notes: BENT_HELD });
      const { rmsA } = compare(id, `sweeping at ${JSON.stringify(pin)}`, mine, runBrowserSynthVoiced(device, { values, frames, events: BENT_HELD }));
      assert.ok(rmsA > 1e-3, `${id} at ${JSON.stringify(pin)}: nothing came out`);
      const flat = runNative(binary, { id, values: device.params.map((p) => (p.id === 'sweep' ? 0 : p.id in pin ? pin[p.id] : p.default)), input, frames, notes: BENT_HELD });
      assert.ok(mine.some((x, i) => Math.abs(x - flat[i]) > 1e-3), `${id} at ${JSON.stringify(pin)}: the sweep made no difference`);
    }
    // Under a moving bend, with notes moved while held.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-sweep-'));
    try {
      const bend = audioRateBend(frames);
      const file = path.join(dir, 'bend.f32');
      fs.writeFileSync(file, Buffer.from(bend.buffer, bend.byteOffset, bend.byteLength));
      const values = device.params.map((p) => (p.id === 'sweep' ? -24 : p.id === 'sweeptime' ? 0.2 : p.default));
      compare(id, 'sweeping notes with ids under a moving bend',
        runNative(binary, { id, values, input, frames, extra: [...voicedArgs(VOICED), '-B', file] }),
        runBrowserSynthVoiced(device, { values, frames, events: VOICED, bend }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ---- Granular under a moving bend ---------------------------------------------------------------
//
// Read per sample on both engines, where each grain starts.

test('Granular follows a bend moving at audio rate the same on both engines', { skip: compiler ? false : 'no clang++' }, () => {
  const binary = buildHarness(devices);
  const { device } = devices.find((d) => d.id === 'Granular');
  const sampleParam = device.params.findIndex((p) => p.id === 'sample');
  const sampleSlot = device.params[sampleParam].options.length;
  const sound = testFile();
  const frames = BLOCK * 48;
  const input = new Float32Array(frames * 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-grains-'));
  try {
    const sampleFile = writeFile(path.join(dir, 'grains.f32'), sound.data);
    const bend = audioRateBend(frames);
    const file = path.join(dir, 'bend.f32');
    fs.writeFileSync(file, Buffer.from(bend.buffer, bend.byteOffset, bend.byteLength));
    const flatFile = path.join(dir, 'flat.f32');
    fs.writeFileSync(flatFile, Buffer.alloc(frames * 4));
    for (const pin of [{}, { density: 200, size: 20 }]) {
      const values = device.params.map((p, i) => (i === sampleParam ? sampleSlot : p.id in pin ? pin[p.id] : p.default));
      const samples = [{ param: sampleParam, slot: sampleSlot, rate: sound.rate, file: sampleFile }];
      const mine = runNative(binary, { id: 'Granular', values, input, frames, notes: BENT_HELD, samples, extra: ['-B', file] });
      const { rmsA } = compare('Granular', `under a moving bend at ${JSON.stringify(pin)}`, mine,
        runBrowserSynthVoiced(device, { values, frames, events: BENT_HELD, bend, load: { param: 'sample', slot: sampleSlot, data: sound.data, rate: sound.rate } }));
      assert.ok(rmsA > 1e-3, 'Granular: nothing came out');
      const still = runNative(binary, { id: 'Granular', values, input, frames, notes: BENT_HELD, samples, extra: ['-B', flatFile] });
      assert.ok(mine.some((x, i) => Math.abs(x - still[i]) > 1e-3), 'Granular: the bend made no difference');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
