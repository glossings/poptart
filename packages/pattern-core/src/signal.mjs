// The one unifying primitive: a Signal is a function of time. A note sequence from mini-
// notation and an LFO like `sine({rate:0.3})` are the same kind of thing here - the only
// difference is whether it has known step boundaries (so the scheduler can trigger exact
// note-on/off edges instead of just sampling) or not (a smooth signal, sampled continuously).
//
// A pattern here is conceptually just "a value that changes over time, sometimes with edges", so
// it is modeled as exactly that - plain data + closures, with no event object system and no
// separate continuous and discrete models to reconcile.

import { seqReach, ACID_ROOT_OCTAVE, acidScale } from './seq.mjs';
import { probeSafe } from './row-probe.mjs';
import { warningWhere } from './eval-errors.mjs';
import { parseMini, getStepsForCycle, warpSteps, stepLocs, joinLocs, withLocs, DIVISION_LABEL, euclidHits, miniStepCount } from './mini.mjs';
import {
  parseNoteValue, noteToMidi, degreeToMidi, midiToDegree, parseScaleName, quantizeToScale,
  globalScale, scaleAtOctave, scaleParts, scaleSize, DEFAULT_SCALE, DEFAULT_SCALE_OCTAVE, ARP_ORDERS,
} from './notes.mjs';
import { parseShapePoints, serializeShapePoints, SHAPE_PRESETS, sampleShape, parseAutoPoints, sampleAutoPoints, parseBendPoints, sampleBendPoints, bendIsFlat, smoothShape } from './shape.mjs';
import { grooveRef, resolveGroove, grooveTimeAt, grooveVelAt, grooveNameLike, looksLikeGrooveData, parseGroove, serializeGroove, setSessionGroove, sessionGroove, GROOVE_NAMES, DEFAULT_SWING_GRID, plainSwingTable } from './groove.mjs';
import { parsePianoRoll, normalizePianoRollSteps, noteIndex, noteSlice, noteNudgeChannel, pianoRollNoteGrid, PIANOROLL_DEFAULT_INDEX, PIANOROLL_MAX_NUDGE, PIANOROLL_MODES, looksLikeNoteString } from './pianoroll.mjs';
import { inSpans, clipShiftNow } from './arrange.mjs';
import { normalizeSlicePositions, normalizeSliceSet, sliceSetIsEmpty, sliceGridOf, isSliceGridLabel } from './slices.mjs';
import { lookupRoll, registerRoll, lookupShape, registerShape, lookupPreset, registerPreset, presetPluginsFor, registerPack, lookupSlices, registerSlices, lookupAuto, registerAuto, lookupGroove, registerGroove, defScope } from './rolls.mjs';
import { latestCC, registerMidiDevice } from './midi.mjs';
import { latestOsc, registerOscAddress, normalizeOscAddress } from './osc.mjs';
import { macroValue, assertMacroIndex } from './macros.mjs';
import { fxKnobValue, assertFxKnobIndex } from './fxknobs.mjs';
import { Frac } from './frac.mjs';
import { chordIntervals, chordExtension, invertVoices, spreadVoices, voicingVoices, leadVoices, VOICING_NAMES, justVoices, JI_LIMITS } from './harmony.mjs';
import { rateLedger } from './lfo-rate.mjs';
import { parseUnitValue, isCatalogDevice, deviceParamSpec } from './units.mjs';
import { triggerGrid, sampledEdges, edgeSteps, pressSteps, placedPresses, createTriggerCounter, miniSameEveryCycle, noteButtonGrid, schedulingWindow } from './triggers.mjs';
import { ENV_DEFAULTS, ENV_FLAGS } from './envctl.mjs';

/**
 * @typedef {Object} Step
 * @property {number} start  - fraction of a cycle, 0..1
 * @property {number} end    - fraction of a cycle, 0..1
 * @property {*} value       - null means "rest" (gate off)
 */

// ---------------------------------------------------------------------------------------------
// Warnings, not exceptions.
//
// This is an instrument. A block that throws is a block that stops making sound, and stopping the
// music is a far worse outcome than doing something slightly different from what was asked - the
// audience hears the silence, and the player has to fix it under the lights. So a userland mistake
// that HAS a sane reading (an option that no longer exists, a rate on something with no rate, a
// value out of range) says so on the console and carries on with the rest of the call honored.
// Throwing is for what can't be played at all: a chain built on a pattern that doesn't exist, a
// callback that returned something that isn't a signal.
//
// Warnings land in the editor's own console, where a livecoder is actually looking (the host wires
// this to the same queue Sig#log() uses - see setPatternWarn / web-app's server.js); the default
// sink is this process's console, all a standalone host has. Builders run once per evaluation, so
// a warning is printed once per evaluation, not once per event.
// ---------------------------------------------------------------------------------------------

// eslint-disable-next-line no-console
let warnSink = (line) => console.warn(line);

/** @param {(line: string) => void | null} fn - null restores the plain console sink. */
export function setPatternWarn(fn) {
  // eslint-disable-next-line no-console
  warnSink = typeof fn === 'function' ? fn : (line) => console.warn(line);
}

/** What was passed where a parameter name belongs, in as many words as are useful. */
function paramNameSaid(name) {
  if (name === null || name === undefined) return String(name);
  if (name instanceof Sig) return 'a pattern or signal (did you mean to pass it as the VALUE?)';
  if (Array.isArray(name)) return `a list (${name.length} long)`;
  if (typeof name === 'object') return `an object with keys ${Object.keys(name).slice(0, 6).join(', ') || '(none)'}`;
  return `a ${typeof name}`;
}

// The sink hears where in the buffer the warning comes from as well, when a block's code is what
// is running (see eval-errors.mjs): `{ deck, label, from, to, line, col }`, or null.
function warnUser(message, err = null) {
  let where = null;
  try {
    where = warningWhere(err);
  } catch {
    // a warning is still worth saying without its position
  }
  warnSink(message, where);
}

/**
 * warnUser for other modules in the package (the scheduler's per-eval routing warnings). `err`,
 * when the warning reports a caught error, is what its position is read from.
 */
export function warnPattern(message, err = null) {
  warnUser(message, err);
}

/** Warn, then carry on with `sig` untouched - the shape most "that argument does nothing" cases take. */
function warnAndKeep(sig, message) {
  warnUser(message);
  return sig;
}

// The constant a control was handed, if it lands outside the range that control has - else null.
// Only constants are worth a line: a number past the stops is a typo, where a patterned or swept
// value passing them is just a sweep reaching its limit, which clamps silently (see timeShift).
function constOutOfRange(sig, max) {
  return typeof sig.constVal === 'number' && Math.abs(sig.constVal) > max ? sig.constVal : null;
}

// Whether anything in this pattern lands where swing would move it, and if not, the grid that would
// have. Swing acts on a GRID rather than on events (see timeShift), which is what keeps a stacked
// kit honest - the kick of `s("hh*8, bd*4")` sits on onbeats of the eighth grid and rightly stays
// put while the hats shuffle - but it also means a pattern written entirely in quarters is silently
// unaffected, and a control that appears to do nothing is the one way .swing() can look broken.
// Several cycles, because `<bd*4 hh*8>` only has offbeats in half of them; anything that throws is
// answered "it moves", since a pattern this can't walk is not one to make claims about.
function swingGridReport(stepsForCycle, n, cycles = 4) {
  let finest = Infinity; // narrowest step seen - the resolution the pattern is written at
  for (let c = 0; c < cycles; c++) {
    let steps;
    try {
      steps = stepsForCycle(c);
    } catch {
      return { moves: true, suggest: null };
    }
    for (const st of steps) {
      if (st.value == null || st.cont) continue;
      const slot = Math.floor(st.start * n + SLOT_EPS);
      if (((slot % 2) + 2) % 2 === 1) return { moves: true, suggest: null };
      const width = st.end - st.start;
      if (width > 0 && width < finest) finest = width;
    }
  }
  // Nothing moved, so offer the grid the pattern is actually written on - its finest step. A pattern
  // of one event a cycle has no offbeat at any grid, and gets no suggestion.
  const suggest = Number.isFinite(finest) ? Math.round(1 / finest) : 0;
  return { moves: false, suggest: suggest >= 2 ? suggest : null };
}

// Said by .sc() when no setscale() has run. Falling back to C major keeps the pattern audible (a
// silent track mid-set is the worse failure) while naming the one line that's missing.
const NO_GLOBAL_SCALE = `[signal] .sc() has no scale yet - put setscale("F minor") anywhere in the buffer. Playing in ${DEFAULT_SCALE} until then.`;
// Said by .add(n(...)) / .sub(n(...)) on a note pattern that has no key to step in.
const NO_SCALE_FOR_STEP = `[signal] .add(n(...)) steps in a scale, but this pattern has none - put .sc() before it or setscale("F minor") anywhere in the buffer. Stepping in ${DEFAULT_SCALE} until then.`;
// Said by .chord(7) (a number: stack the key's thirds) on a note pattern that has no key.
const NO_SCALE_FOR_CHORD = `[signal] .chord() with a number stacks the key's thirds, but this pattern has none - put .sc() before it or setscale("F minor") anywhere in the buffer. Building in ${DEFAULT_SCALE} until then.`;

// A plugin name is a name, not a pattern. Which plugin is in a slot is fixed for as long as the
// slot exists - a plugin takes hundreds of milliseconds to open and throws its voices away when it
// closes - so mini notation here can only mean a misunderstanding, and one that would otherwise
// surface as "no plugin called <a b>" from the engine, several layers from the code that said it.
// What CAN vary per step is the plugin's state and its parameters, which is what this points at.
const PLUGIN_PATTERN_CHARS = /[<>[\]{}|]/;

/**
 * The devices with a feedback loop a chain can run inside: `.fx("Delay", (x) => x.fx("Filter"))`.
 * The engines take the loop out of the device and back in (see route.mjs's loop items).
 */
export const LOOP_DEVICES = Object.freeze(['Delay']);
const takesLoop = (pluginId) => LOOP_DEVICES.some((d) => d.toLowerCase() === String(pluginId).toLowerCase());

function assertPluginName(builder, pluginId) {
  if (typeof pluginId === 'string' && PLUGIN_PATTERN_CHARS.test(pluginId)) {
    throw new Error(
      `[signal] ${builder}("${pluginId}") looks like a pattern, but which plugin is loaded can't vary per step. `
        + 'Pattern its state or its parameters instead - .param("Cutoff", "<0.2 0.8>").',
    );
  }
}


export class Sig {
  /**
   * @param {(tSeconds: number, cps: number, cyclePos?: number) => *} sampleFn - `cyclePos` is
   *   the transport's cycle position at tSeconds. Callers that have a Transport pass it so
   *   cycle-based signals stay phase-correct across tempo changes (setbpm); when omitted it
   *   defaults to `tSeconds * cps` (exact for a constant tempo).
   * @param {object} [opts]
   * @param {(ast: any, cycle: number) => Step[] | null} [opts.stepsForCycle] - present only for
   *   patterns with known step boundaries (mini-notation-derived). Lets the scheduler compute
   *   exact onset/offset times instead of polling.
   */
  constructor(sampleFn, opts = {}) {
    this.sample = sampleFn;
    this.stepsForCycle = opts.stepsForCycle ?? null;
    this.lfoIR = opts.lfoIR ?? null; // present only for the sine/saw/tri/square builders below
    this.envIR = opts.envIR ?? null; // present only for the env() builder below
    this.ccIR = opts.ccIR ?? null; // present only for midicc() signals (see midicc below)
    this.ccLearn = opts.ccLearn ?? null; // a bare cc() waiting for a knob: { device }
    // Reads this signal as one EVENT - value plus the highlight spans of the atom that produced
    // it - at an exact cycle position (see readEvent). Present ONLY on signals whose value varies
    // WITHIN a cycle (choose/irand): their stepsForCycle can only report the phase-0 draw, so as a
    // control they must be read per onset rather than imposing that grid. Everything else is read
    // off the step covering the position, where value and spans already travel together.
    this.eventAt = opts.eventAt ?? null;
    // Reads this signal as the event an OUTSIDE pattern's onset strikes: `(cyclePos, k)`, k being
    // which onset of that pattern it is, counted from cycle 0. Present only on a named-order .arp()
    // and what is built from it by value maps and arithmetic: the stack plays one of its values per
    // onset of whatever reads it - .struct(), a control like .clip(), an operator - and which one
    // depends on how many onsets came before. Returns { value, locs, step }. See Sig#arp.
    this.pickAt = opts.pickAt ?? null;
    // How this signal meets a pattern it is an OPERAND of: null (mix - its own triggers cut the
    // events), 'in' or 'squeeze'. Set only on the copy a binop modifier makes of its argument -
    // `.add.in(x)` - see binopModes and operandSteps.
    this.how = opts.how ?? null;
    // The unit its numbers are in, when one was written on them ("3x", "800hz" - see units.mjs):
    // the family's name ('x', 'hz', 's', 'db', 'ct', ...), or null for plain numbers.
    this.unit = opts.unit ?? null;
    // A knob() or slider() drawn over a range of its own (`knob(600, 314, 2394)`): its numbers are in
    // the units of the device control it is handed to, not 0..1 positions (see scheduler.mjs).
    this.ownUnits = opts.ownUnits ?? false;

    // Track-building metadata, threaded through by .synth()/.fx()/.param() etc. Every control
    // method returns a NEW Sig (same sample/stepsForCycle) with this metadata carried forward -
    // see _clone().
    this.instrument = opts.instrument ?? null;
    this.fxChain = opts.fxChain ?? [];
    // The chain as a tree, once a .split() or .bands() has made it one; null while it is a plain
    // line through fxChain in slot order. A list of items: a slot number, `{ split: [branch] }` or
    // `{ bands: { slots, freqs, branches } }` (the crossovers' slots and frequencies), each branch
    // `{ items, level, pan }` (its .postgain() and .pan(), null when unset). fxChain still holds every device by slot - numbering runs straight
    // through the branches - so everything that addresses a slot reads it as before; only the
    // engine's wiring reads this (see route.mjs). A crossover's slot holds null in fxChain.
    this.fxRoute = opts.fxRoute ?? null;
    // "slot:name" -> { slot, name, sig }. Keyed by slot AND name because a chain can hold two
    // plugins with a parameter of the same name - Mix, Drive, Gain and Freq are on half the
    // plugins there are - and a name-only key silently dropped the earlier one. The key is only
    // ever a Map key: slot and name are read off the entry, never parsed back out of it, so a
    // parameter whose name contains a colon is safe.
    this.paramSignals = opts.paramSignals ?? {};
    // "slot:name" -> { slot, name, source, gain, offset }. The other half of .param(): where
    // paramSignals holds a value to SAMPLE, this holds a CONNECTION - another track's or bus's
    // audio wired straight onto the parameter, running at the sample rate rather than at the
    // scheduler's poll. `.param("Osc 1 Phase", audio("mod"))` is what puts an entry here, and
    // phase modulation is what it is for: a value polled every 30 ms cannot be a modulator at
    // audio rate however finely it is interpolated.
    // MIDI injected into a specific plugin in the chain (see Sig#midi, the injector form): each
    // { slot, name, note } routes another track's notes (or a MIDI device) into the plugin at
    // `slot` (1..n = fx). The engine fans a track source's notes to the plugin, or wires a device.
    // Drives MIDI-keyed effects: a sidechain ducker off a rhythm, an arp/vocoder fed a note line.
    this.midiInjects = opts.midiInjects ?? [];
    // Audio injected into a specific plugin's auxiliary (sidechain) input (see Sig#audio, the
    // injector form): each { slot, name, gain } feeds another track's output, or a hardware audio
    // input, into the plugin at `slot` - so an audio-keyed ducker/compressor responds to it.
    this.audioInjects = opts.audioInjects ?? [];
    // Live input feeding this track's HEAD (see the midi()/audio() source builders): { io, name,
    // channel? }. io 'midi' plays the named source's notes on this track's instrument (a MIDI
    // device, or another track's notes); io 'audio' feeds the named source's audio into the chain
    // input (a hardware input, or another track's output). null for an ordinary pattern track.
    this.inputSource = opts.inputSource ?? null;
    // Output-to-bus sends (see Sig#bus): each { name, amount } sends `amount` of this track's
    // output to a named audio bus. A track may feed several buses at once, and any number of tracks
    // sharing a name sum into that bus; read the sum with the audio("name") head source on another
    // track. Independent of the dry path (Sig#dry, a channel control) - a bus send doesn't change
    // how much still reaches the track's own output pair.
    this.busSends = opts.busSends ?? [];
    this.channel = opts.channel ?? {}; // track-level channel strip: 'gain'/'postgain'/'pan'/'out'/'dry' -> Sig
    // Persistent per-onset note channels (the "bundle" of the all-signals model): 'vel', 'clip' and
    // the time controls 'nudge'/'swing'/'swinggrid' (see timeShift), each a Sig. Unlike a track channel
    // these are sampled at each note ONSET, not streamed. Held separately from the step grid so they
    // survive a later pitch swap - "<0 1>".as("vel").note("f3") re-merges the velocity onto
    // note("f3")'s fresh trigger (see _noteLike / applyNoteChannels).
    // A discrete (step) channel also cross-merges into the grid, subdividing + retriggering the
    // events it overlaps and carrying its value as step.vel; a continuous one (vel(sine)/vel(0.6))
    // has no grid, so it's sampled at each onset by the scheduler instead.
    this.noteChannels = opts.noteChannels ?? {}; // NOTE_CONTROLS name -> Sig
    // Captured plugin state per chain slot (0 = instrument, 1.. = fx), from synth/fx's second
    // argument: { [slot]: "<opaque state string>" }. Applied by the scheduler after load. Legacy:
    // still read so older patches sound right, but nothing writes one any more - a captured sound
    // is a named preset now (see presetPatterns below, and Sig#preset).
    this.slotStates = opts.slotStates ?? {};
    // Patterned plugin state (Sig#preset): { [slot]: Sig of preset NAMES }. Where slotStates pins
    // one state per slot for the life of the pattern, this swaps between named ones as it plays -
    // the scheduler reads the pattern on its own step grid and pushes each state at the step's
    // onset. Which plugin is in the slot never varies; only what it is set to.
    this.presetPatterns = opts.presetPatterns ?? {};
    // Names the code gave chain slots (synth/fx's `{ label }`): { [slot]: "label" }. A label is how
    // .param()/.wet() reach one device from anywhere in the chain whatever order the chain is in -
    // see Sig#_slotFor.
    this.slotLabels = opts.slotLabels ?? {};
    // Sampler config, present only for sampler patterns: { index, begin, end, loop, speed,
    // stretch, fit, slice, attack, decay, sustain, release, envScale }, each a Sig (sampled per event
    // onset) or absent for its default.
    // Patterned values also merge their step grid into the pattern's (see _samplerOpt).
    this.sampler = opts.sampler ?? null;
    // ...and the same config written BEFORE the chain names a source - note("c3").i(2).s("bd"):
    // held here until .s()/.se()/.sr()/.sp() folds it into `sampler` (see _samplerOpt). Null once
    // a source has taken it; a chain that never names one plays its synth, and the server says so.
    this.samplerPending = opts.samplerPending ?? null;
    // Which namespace this sampler's step values address: 'pack' (s - a folder, plus an index),
    // 'named' (sp - a _pack() definition, plus an index), 'file' (se - one exact path under the
    // samples root), 'rec' (sr - a bounce, by name), or 'say' (say - spoken text). Held
    // OUTSIDE `sampler` on purpose: that object is walked generically wherever a pattern is
    // time-warped or condition-switched, and everything in it has to be a signal.
    this.samplerKind = opts.samplerKind ?? null;
    // The source argument as the chain named it - .s("hosd")'s string, or the Sig a patterned
    // source arrives as - kept so a grid-replacing swap (.copy()/.pcopy(), see _samplerRegrid)
    // can rebuild the source conversion over new notes. Outside `sampler` for the same reason
    // samplerKind is: it may be a plain string, and that object must hold only signals.
    this.samplerSrc = opts.samplerSrc ?? null;
    // The groove this pattern swings by (see groove.mjs), or null for the plain alternating swing the
    // `swing`/`swinggrid` channels describe on their own: `{ name, steps, time, vel }`, either a table
    // or just the name of one to look up when it is read. Held OUTSIDE noteChannels for the reason
    // samplerKind is held outside `sampler` - that map is walked generically as signals - and because
    // a table must not be cross-merged (it would subdivide the very grid it is describing) or warped:
    // a groove belongs to the bar, not to the phase of the pattern riding on it. The DEPTH is the
    // ordinary `swing` channel, so how much of a groove is applied stays patternable.
    this.groove = opts.groove ?? null;
    // .record()'s settings: { cycles, name, wrapTail, normalize }, or null. Nothing in playback reads this -
    // it's a marker for the editor's recorder panel, which finds the call in the code (see
    // client.js's findRecordCallAt) and bounces the block by its label.
    this.recordOpts = opts.recordOpts ?? null;
    // Live MIDI note routing, from midikeys(): { device, channel (null = all) }. The scheduler
    // hands this to the engine, which plays the device's note stream on this track directly.
    this.midiNotes = opts.midiNotes ?? null;
    // Whether this signal's values are absolute MIDI notes ('note'), scale degrees ('degree'),
    // or neither/unknown (null). Only .scale() reads it: on a note pattern it quantizes each
    // value to the nearest scale tone, on a degree pattern it maps degrees to MIDI. Set by the
    // n()/note()/synth() builders and threaded through arithmetic/track metadata so
    // note("c4 e4").add(12).scale(...) still knows it's holding notes.
    this.pitchKind = opts.pitchKind ?? null;
    // The scale the notes were last put through (.scale()/.sc()), or null. Metadata like pitchKind,
    // so a later .add(n(2)) knows which key to step in once the values are absolute notes.
    this.scaleName = opts.scaleName ?? null;
    // When the scale is a pattern of names (`.scale("<F2:minor F2:major>")`), that pattern - read at
    // each note's position. scaleName then holds the first name, for readers with no position.
    this.scaleNames = opts.scaleNames ?? null;
    // The setscale() in force when .fx() built this chain - an evaluation's own key, which a device
    // tuned to the track's scale (the Resonator) is tuned to when the pattern names none.
    this.buildScale = opts.buildScale ?? null;
    // Debug flag from Sig#log(): the scheduler prints one line per event this pattern fires.
    // Metadata like everything above, so it survives the rest of the chain (.log() can go
    // anywhere in it) - see _meta().
    this.logging = opts.logging ?? false;
    // .color(): how the track is drawn in the editor's displays - a CSS color name or hex, or null
    // for the automatic one. Metadata like logging: nothing in playback reads it.
    this.trackColor = opts.trackColor ?? null;
    // Headed by clips(): the track plays the rolls painted along its row, and places them in the
    // song ITSELF (see clips()). The host reads this to leave such a track on the song's own
    // clock - handing it clip-relative time as well would move every roll twice.
    this.clipsHead = opts.clipsHead ?? false;
    // A row of hits (steps()): an x is a hit, worth 1, not a pitch - so where the values become
    // notes (.s(), .synth()) each x plays the default note (see _hitsAsNotes).
    this.hitRow = opts.hitRow ?? false;
    // What this signal means as a LAYER of a binop (see _layers). null (the common case) says its
    // values take the verb of the binop they are handed to; a list of { op, fn, raw } says they are to be combined
    // with what those events already have in force, one operation at a time. `add(note(2))` is
    // [{ op: 'add', fn, raw: null }] - raw null meaning this signal's own values are the operand -
    // and a channel built by .add(vel(-0.3)) on a pattern with no velocity of its own records the
    // operand it was handed as `raw`, so what it composed against the resting default can be
    // recomposed against a real value later (see withPending). Metadata like pitchKind: it travels
    // through .fast()/.mapValue()/arithmetic, which transform the operand's values, not what is
    // to be done with them.
    this.pending = opts.pending ?? null;
    // On a group() head only: the event transforms written on the group, each { path, args } -
    // `.ply(2)` is { path: ['ply'], args: [2] }, `.add.in(x)` { path: ['add', 'in'], args: [x] } -
    // in the order they were written. A group has no events of its own, so they are kept here and
    // replayed on every member pattern (see group() and groups.mjs's applyGroupTransforms).
    this.groupOps = opts.groupOps ?? null;
    // How many steps a cycle of this pattern has, as a stepwise function counts them (see
    // Sig#pace): a number, a signal of one when it can change as the pattern plays (a row whose
    // cells are edited, a euclid whose step count is a knob), or null when nothing has said.
    // Metadata like the rest, so it rides through the controls and arithmetic after it; the
    // transforms that change it (ply, struct, seg, the euclids) set their own.
    this.stepCount = opts.stepCount ?? null;
    // An acid() line (see acidLine): its values are notes, and its steps carry the bar heights they
    // were picked by. Metadata like the rest, so it rides through time transforms; .range(), .scale()
    // and a control read the heights back (see Sig#_acidHeights).
    this.acidLine = opts.acidLine ?? false;
    // ...and, for a seq() row, the note its heights start from and how many steps of the scale they
    // reach over (see seqLine): `{ root, span }`, null for an acid() line.
    this.seqPick = opts.seqPick ?? null;
  }

  _clone(overrides) {
    return new Sig(this.sample, {
      stepsForCycle: this.stepsForCycle,
      lfoIR: this.lfoIR,
      envIR: this.envIR,
      ccIR: this.ccIR,
      eventAt: this.eventAt,
      ...this._meta(),
      ...overrides,
    });
  }

  /**
   * An acid() line's bar heights, 0 to 1, where its values are the notes picked by them (see
   * acidLine): the line it was made from when this is that line, else the steps as they are with
   * each note still the one its height picked put back to the height. A note something has moved
   * since stays what it is now.
   */
  _acidHeights() {
    if (this.acidHeights) return this.acidHeights;
    const base = this.stepsForCycle;
    const back = (s) => {
      if (s.acidHeight === undefined) return s;
      const { acidHeight, acidNote, ...rest } = s;
      return s.value === acidNote ? { ...rest, value: acidHeight } : rest;
    };
    const stepsForCycle = base ? (cycle) => base(cycle).map(back) : null;
    return new Sig(stepsForCycle ? (t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos) : this.sample, {
      ...this._meta(), stepsForCycle, acidLine: false, pitchKind: null, scaleName: null, scaleNames: null,
    });
  }

  /** Track-building metadata carried onto every derived Sig (chain, params, channel, sampler). */
  _meta() {
    return {
      how: this.how,
      instrument: this.instrument,
      fxChain: this.fxChain,
      fxRoute: this.fxRoute,
      paramSignals: this.paramSignals,
      midiInjects: this.midiInjects,
      audioInjects: this.audioInjects,
      inputSource: this.inputSource,
      busSends: this.busSends,
      channel: this.channel,
      noteChannels: this.noteChannels,
      sampler: this.sampler,
      samplerPending: this.samplerPending,
      samplerKind: this.samplerKind,
      samplerSrc: this.samplerSrc,
      groove: this.groove,
      recordOpts: this.recordOpts,
      slotStates: this.slotStates,
      presetPatterns: this.presetPatterns,
      slotLabels: this.slotLabels,
      midiNotes: this.midiNotes,
      pitchKind: this.pitchKind,
      unit: this.unit,
      ownUnits: this.ownUnits,
      scaleName: this.scaleName,
      scaleNames: this.scaleNames,
      buildScale: this.buildScale,
      logging: this.logging,
      trackColor: this.trackColor,
      clipsHead: this.clipsHead,
      hitRow: this.hitRow,
      pending: this.pending,
      groupOps: this.groupOps,
      stepCount: this.stepCount,
      acidLine: this.acidLine,
      seqPick: this.seqPick,
    };
  }

  /**
   * `.fmap(fn)` - every value through `fn`, timing untouched: `n("0 2 4").fmap((v) => v * 2)`.
   * A rest stays a rest. The value is what the pattern holds - a note or a degree, a pack name, a
   * number - and a whole event (its time, velocity, sampler controls) is `.events()`.
   */
  fmap(fn) {
    if (typeof fn !== 'function') throw new Error('[signal] .fmap() takes a function of the value: .fmap((v) => v * 2)');
    return this.mapValue(fn);
  }

  /**
   * `.events(fn)` - the pattern's events one cycle at a time, as plain objects to move, stretch,
   * drop, copy or make from nothing. `fn(events, cycle)` gets one cycle's events and returns the
   * events to play (or edits them in place and returns nothing). Each is
   *
   *   { start, end, value, vel, clip, nudge, controls }
   *
   * `start`/`end` are in cycles from the top of the song (cycle 3's downbeat is 3), `value` is the
   * note, degree or pack name, and `controls` holds the sampler controls this event carries, by
   * the name you'd call them with (`{ speed: 2, begin: 0.25 }`). Copy one with a spread,
   * `{ ...e, start: e.start + 0.5 }`, and the copy keeps everything the original had - the atom it
   * highlights included; an object made from scratch needs only `start`, `end` and `value`.
   *
   *   Signal.prototype.humanize = function (amt = 0.01) {
   *     return this.events((es) => es.map((e) => ({ ...e, start: e.start + (Math.random() - 0.5) * amt, vel: e.vel * (0.9 + Math.random() * 0.1) })));
   *   };
   *
   * An event may move up to a cycle either way and still play; further than that it is lost.
   * Each cycle is worked out once and remembered, so `Math.random()` in `fn` gives one answer per
   * cycle rather than a different one every time the cycle is read.
   */
  events(fn) {
    if (typeof fn !== 'function') throw new Error('[signal] .events() takes a function of one cycle\'s events: .events((es) => es.filter((e) => e.vel > 0.5))');
    if (!this.stepsForCycle) {
      warnUser('[signal] .events() needs a pattern with events - this one has none of its own (an LFO, a live input), so it is left as it was');
      return this;
    }
    const base = this.stepsForCycle;
    const channels = this.noteChannels;
    const sampler = this.sampler;
    const doneNow = probeSafe(() => new Map()); // cycle -> the steps fn gave back, phases relative to that cycle
    const worked = (cycle) => {
      const done = doneNow();
      if (done.has(cycle)) return done.get(cycle);
      const shown = base(cycle).filter((s) => s.value != null).map((s) => eventOf(s, cycle, channels, sampler));
      let got;
      try {
        got = fn(shown, cycle);
      } catch (err) {
        throw new Error(`[signal] .events(): your function threw at cycle ${cycle}: ${err?.message ?? err}`);
      }
      const list = got === undefined ? shown : got;
      if (!Array.isArray(list)) throw new Error(`[signal] .events(): your function has to return a list of events (or nothing, having edited them in place) - it returned ${typeof list}`);
      const steps = [];
      for (const e of list) {
        const step = stepOfEvent(e, cycle);
        if (step) steps.push(step);
      }
      if (done.size >= EVENTS_CACHE_CYCLES) done.delete(done.keys().next().value);
      done.set(cycle, steps);
      return steps;
    };
    // A cycle's events are its own that stayed, plus its neighbors' that moved in.
    const stepsForCycle = (cycle) => {
      const out = [];
      for (const from of [cycle - 1, cycle, cycle + 1]) {
        for (const s of worked(from)) {
          const start = s.start + from - cycle;
          if (start < -MIX_EPS || start >= 1 - MIX_EPS) continue;
          out.push(from === cycle ? s : { ...s, start, end: s.end + from - cycle });
        }
      }
      return out.sort((a, b) => a.start - b.start);
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /** Maps this signal's values through `fn`; rests (null) pass through untouched. */
  mapValue(fn) {
    // Audio has no values here to map - the engine has them - so a function of the value can't
    // reach it. Said rather than dropped, whichever method got here.
    if (isConnection(this)) return this._audioRefuse('[signal] that operation needs the values themselves, which audio does not have here, so it is left out');
    const mappedStepsForCycle = this.stepsForCycle
      ? (cycle) => this.stepsForCycle(cycle).map((s) => (s.value == null ? s : { ...s, value: fn(s.value) }))
      : null;
    return new Sig(
      (t, cps, pos) => {
        const v = this.sample(t, cps, pos);
        return v == null ? null : fn(v);
      },
      { stepsForCycle: mappedStepsForCycle, eventAt: mapEventAt(this, fn), pickAt: mapPickAt(this, fn), ...this._meta() },
    );
  }

  /**
   * Applies a scale, in one of two ways depending on what the pattern already holds:
   *   - degree pattern (`n("0 2 3").scale("F minor")`) - reads the numbers as scale degrees and
   *     converts them to absolute MIDI notes (0 = the root, 1 = the next scale tone, ...).
   *   - note pattern (`note("c4 e4 f#4").scale("F minor")`) - quantizes each already-absolute
   *     note to the nearest tone in the scale, bending out-of-key notes into it. This is the
   *     same snap the engine does to live midikeys() notes, so pattern and live notes agree.
   * The kind comes from which builder made the values (n() -> degree, note()/synth() -> note),
   * carried through any arithmetic in between; an unmarked signal (a bare mini string) is read
   * as degrees, the historical default.
   *
   * On a sampler pattern the note/degree values live in the `.n()`/`.note()` repitch signal (the
   * pattern's own values are pack names), so scale maps that instead: s("pluck").n("0 2 4").scale(...)
   * quantizes-or-converts by that signal's kind exactly as above. On a live midikeys() route it
   * also tags the route with the scale so incoming live notes are quantized engine-side (see the
   * scheduler's setMidiNotes call and the engine's midiRoute).
   *
   * `keys` says what incoming MIDI keys do in a TUNING (a 12-tone scale always snaps): "steps", the
   * default, plays the next step of the tuning on each key from the root's key up, so a keyboard
   * reaches every step; "nearest" snaps each key to the tuning's nearest pitch instead, so a key
   * plays (close to) the pitch printed on it. A pattern's own notes always snap to the nearest.
   */
  scale(scaleName, keys = 'steps') {
    // A pattern of names (`"<F2:minor F2:31edo>"`) is read at each note's onset; one name is
    // validated now - a live-keys-only chain never samples, so a bad name would otherwise stay silent.
    const names = scalePattern(scaleName);
    if (!names && scaleName instanceof Sig) scaleName = typeof scaleName.miniText === 'string' ? scaleName.miniText.trim() : scaleName.constVal;
    if (names) scaleName = firstScaleName(names) ?? DEFAULT_SCALE;
    else parseScaleName(scaleName);
    // An acid() line picks its notes again, from this scale's degrees (see acidLine).
    if (!names && this.acidLine) {
      const line = this.seqPick ? seqLine(this._acidHeights(), this.seqPick.home ? acidScale(scaleName) : scaleName, this.seqPick) : acidLine(this._acidHeights(), acidScale(scaleName));
      if (!this.midiNotes) return line;
      // A seq() a midikeys() track plays (see _swapNotes): picked again on the track, and the keys
      // take the scale too.
      return this._keysLine(line)._clone({ midiNotes: { ...this.midiNotes, scale: scaleName, pitchOps: [...(this.midiNotes.pitchOps ?? []), { op: 'scale', name: scaleName, keys: literalWord(keys) === 'nearest' ? 'nearest' : 'steps' }] }, scaleName, scaleNames: null });
    }
    keys = literalWord(keys); // a "nearest" literal arrives wrapped by the editor's mini() transpile
    if (keys !== 'steps' && keys !== 'nearest') {
      warnUser(`[signal] .scale(${JSON.stringify(scaleName)}, ${JSON.stringify(keys)}) - live keys in a tuning are "steps" or "nearest". Using "steps".`);
      keys = 'steps';
    }
    const by = (kind) =>
      kind === 'note'
        ? (v, name) => quantizeToScale(Number(v), name)
        : (v, name) => degreeToMidi(Number(v), name);
    // A value at cycle position `pos` through the scale in force there.
    const at = (kind) => {
      const f = by(kind);
      return names ? (v, pos) => { const n = scaleNameAt(names, pos); return n == null ? null : f(v, n); } : (v) => f(v, scaleName);
    };
    const apply = (sig, kind) => (names ? mapByScale(sig, names, by(kind)) : sig.mapValue((v) => by(kind)(v, scaleName)));
    let out;
    if (this.sampler) {
      if (!this.sampler.note) {
        throw new Error('[signal] .scale() on a sampler needs degrees or notes first - e.g. s("pluck").n("0 2 4").scale("F minor")');
      }
      const kind = this.sampler.note.pitchKind;
      const map = at(kind);
      const mapped = withPitchKind(apply(this.sampler.note, kind), 'note'); // the channel now holds MIDI too
      // The repitch note also rides on each event (step.cfg.note, see crossMerge) - that merged
      // copy is what the scheduler reads, so it has to be mapped too or .scale() would quantize
      // the channel and leave the events playing their raw degrees.
      const base = this.stepsForCycle;
      const stepsForCycle = base
        ? (cycle) =>
            base(cycle).map((s) => {
              if (!s.cfg || s.cfg.note === undefined) return s;
              const note = map(s.cfg.note, cycle + s.start);
              if (note == null) return { ...s, value: null };
              return withLocs({ ...s, cfg: { ...s.cfg, note: Number(note) } }, names && readEvent(names, cycle + s.start));
            })
        : base;
      out = this._clone({ sampler: { ...this.sampler, note: mapped }, stepsForCycle });
    } else {
      out = this.pitchKind === 'degree' ? placeDegreeChords(this, apply, names, scaleName) : apply(this, this.pitchKind);
    }
    // On a live note source the scale is one link of the route's pitch-op chain, in chain order -
    // `.scale("c minor").add(1)` quantizes then shifts, `.add(1).scale("c minor")` the reverse -
    // exactly as the same chain would read on an ordinary pattern (see Scheduler#_buildNoteMap).
    const op = { op: 'scale', name: scaleName, keys, ...(names ? { names } : {}) };
    if (this.midiNotes) {
      out = out._clone({ midiNotes: { ...this.midiNotes, scale: scaleName, pitchOps: [...(this.midiNotes.pitchOps ?? []), op] } });
    }
    if (this.inputSource?.io === 'midi') {
      out = out._clone({ inputSource: { ...this.inputSource, scale: scaleName, pitchOps: [...(this.inputSource.pitchOps ?? []), op] } });
    }
    out.pitchKind = 'note'; // the result now holds absolute MIDI notes, whichever way we got here
    out.scaleName = scaleName; // ...and remembers the key, for .add(n(...)) downstream
    out.scaleNames = names;
    return out;
  }

  /**
   * The GLOBAL scale - whatever `setscale("F minor")` last set for the buffer - applied exactly
   * like `.scale()`: degrees are read against it, an absolute note pattern is quantized into it.
   * `n("0 2 4").sc()` and `n("0 2 4").scale("F minor")` play the same thing; the difference is
   * that re-keying the patch is then one edit to the setscale line, wherever in the buffer it
   * sits (the host hoists it - see web-app's server.js).
   *
   * The optional argument is the octave to put the scale's ROOT in, like writing the octave into
   * a scale name by hand: with `setscale("F minor")` in force, `.sc(3)` is `.scale("f3 minor")`
   * and bare `.sc()` leaves the root where setscale put it (octave 5 unless it said otherwise).
   * A PATTERNED octave - `.sc("<3 4>")` - can't name a scale, so it becomes what it means
   * musically instead: the scale at its own root, transposed by whole octaves per cycle.
   */
  sc(octave, keys = 'steps') {
    let name = globalScale();
    if (!name) {
      warnUser(NO_GLOBAL_SCALE);
      name = DEFAULT_SCALE;
    }
    // `keys` is .scale()'s: what live MIDI keys do in a tuning. Given alone, `.sc("nearest")`, it
    // stands where the octave would.
    keys = literalWord(keys);
    const word = literalWord(octave);
    if (word === 'steps' || word === 'nearest') {
      keys = word;
      octave = undefined;
    }
    if (octave === undefined || octave === null) return this.scale(this.acidLine ? scaleAtOctave(name, ACID_ROOT_OCTAVE) : name, keys);
    // A `"3"` literal in pattern position arrives as a constant Sig (the editor's mini() transpile),
    // so read through to the constant rather than NaN-ing on the object.
    const fixed = octave instanceof Sig ? octave.constVal : octave;
    if (fixed !== undefined && Number.isFinite(Number(fixed))) return this.scale(scaleAtOctave(name, Number(fixed)), keys);
    const base = scaleParts(name).octave ?? DEFAULT_SCALE_OCTAVE;
    return this.scale(name, keys).add(toSignal(octave).mapValue((v) => (Number(v) - base) * 12));
  }

  /**
   * Rescales a 0..1-ish signal (LFO/env builders) into [min,max] - shorthand for
   * `.mul(max - min).add(min)`. Bounds may themselves be signals (a mini string, a Sig, ...):
   * `lfo().range("200 300", 4000)` sweeps 200..4000 in the first half of the cycle and
   * 300..4000 in the second. Signal bounds on a Tier-2 modulator (LFO/env) stay symbolic:
   * the bound signals ride along in the IR and the scheduler polls just them, updating the
   * running native modulator's lo/hi in place - so even env() and note-synced lfo() shapes,
   * whose values only exist engine-side, take signal bounds.
   */
  range(min, max) {
    // An acid() line ranges its bar heights, 0 to 1, as it did before it played notes.
    if (this.acidLine) return this._acidHeights().range(min, max);
    // A bound with a unit on it ("1x", "800hz") is its number, and the range is in that unit. A
    // division of the beat ("1/8") is its beats, whichever way it was handed over.
    const unit = unitOfValue(min) ?? unitOfValue(max);
    if (unit) {
      const plain = (b) => divisionBeats(b) ?? (typeof b === 'string' ? parseUnitValue(b)?.value ?? b : b);
      const out = this._range(plain(min), plain(max));
      out.unit = unit;
      return out;
    }
    return this._range(min, max);
  }

  _range(min, max) {
    if (typeof min === 'number' && typeof max === 'number') {
      if (this.lfoIR) return withLfoIR({ ...this.lfoIR, min, max });
      if (this.envIR) return withEnvIR({ ...this.envIR, min, max });
      if (this.ccIR) return withCcIR({ ...this.ccIR, min, max });
    }
    if (this.lfoIR) return withLfoIR({ ...this.lfoIR, min: toBound(min), max: toBound(max) });
    if (this.envIR) return withEnvIR({ ...this.envIR, min: toBound(min), max: toBound(max) });
    if (this.ccIR) return withCcIR({ ...this.ccIR, min: toBound(min), max: toBound(max) });
    // Everything else is plain arithmetic, so range works on whatever arithmetic works on. It maps
    // the signal's own span onto min..max: 0..1 for most signals, -1..1 for audio.
    const [lo, hi] = this._span();
    if (typeof min === 'number' && typeof max === 'number') {
      const k = (max - min) / (hi - lo);
      return this.mul(k).add(min - lo * k);
    }
    const minSig = toSignal(min);
    const scaled = this.sub(lo);
    return scaled.mul(toSignal(max).sub(minSig).div(hi - lo)).add(minSig);
  }

  /**
   * `x.smooth(0.1)` - this signal lagged: it moves toward each new value exponentially instead of
   * jumping, reaching within 60 dB of it after `time` seconds (a pattern or signal like any other
   * argument). Works on anything a control takes - a stepped pattern, an LFO, a knob, audio, an
   * envelope follower, arithmetic - and runs on the engine every sample.
   *
   * `x.smooth(rise, fall)` lags it by `rise` seconds while it goes up and `fall` while it comes
   * down - `button().smooth(2, 4)` swells in over two seconds as it is held and fades over four
   * when let go.
   *
   * Read in JavaScript (a control the scheduler polls, such as a bus send's amount, or an engine
   * that cannot run expressions) it is lagged the same way, read by read as time moves on. With
   * audio in it there is nothing to read there, and it rests.
   */
  smooth(time = 0.1, fall) {
    const node = fall === undefined
      ? { k: 'fn', op: 'smooth', a: [exprOf(this), exprTime(time)] }
      : { k: 'fn', op: 'smooth', a: [exprOf(this), exprTime(time), exprTime(fall)] };
    if (exprHasSource(node)) {
      const out = new Sig(() => null, {});
      out.expr = node;
      return out;
    }
    const riseSig = toSignal(time);
    const fallSig = fall === undefined ? riseSig : toSignal(fall);
    const lag = jsLag();
    const out = new Sig((t, cps, pos) => {
      const raw = this.sample(t, cps, pos);
      const v = Number(raw);
      if (raw == null || !Number.isFinite(v)) return raw;
      return lag(v, t, Number(riseSig.sample(t, cps, pos)), Number(fallSig.sample(t, cps, pos)));
    });
    out.expr = node;
    return out;
  }

  /**
   * The values this signal swings between, which .range() maps from: 0..1 for patterns, LFOs and
   * envelopes, and for anything with audio in it whatever its arithmetic makes of audio's -1..1.
   */
  _span() {
    return isConnection(this) ? exprSpan(exprOf(this)) : [0, 1];
  }


  /**
   * Speeds playback up: `.fast(2)` fits two cycles of the pattern into every cycle; `.fast(1/2)`
   * (= `.slow(2)`) stretches it over two. A NEGATIVE factor plays the pattern in reverse -
   * `.fast(-1)` is reverse playback at normal speed, `.fast(-2)` reversed double-time. The step
   * grid, ties/ringing tails, and per-event controls attached BEFORE the .fast() (.vel(), sampler
   * .i()/.speed()/...) all warp together, so their values stay aligned with their events;
   * track-level params and channel modulators (.param(sine(...)), .gain(env())...) stay in real
   * time. On an LFO builder it multiplies the rate instead - sine(2).fast(2) runs at 4 Hz, and
   * sine(1).fast("<1 2>") alternates its rate per cycle - use .rate() to set an LFO's rate
   * absolutely.
   */
  fast(factor) {
    // A PATTERNED factor - a mini string or any step Sig - lets the rate vary across the cycle,
    // mirroring mini-notation's "a*[2 3]": each rate step is a window in which the whole pattern
    // plays sped by that window's rate (only onsets landing inside the window sound). A plain
    // number (or numeric-valued factor) keeps the exact fast path below.
    //
    // Every signal kind counts as patterned except a constant: a Sig with no grid of its own (an
    // LFO, a macro knob, `rand()`) is read once per cycle (.hold()) and drives the rate like any
    // other pattern, and a constant-valued Sig - Signal(2) - takes the exact numeric path below.
    // A `"2"` literal is NOT one of those: the editor's location transpile makes it mini("2", …),
    // a one-step pattern with no constVal, so it comes through here as a single whole-cycle
    // window. The two routes have to agree on every onset, and fastslow.test.mjs holds them to it.
    const factorSig = factor instanceof Sig ? factor : null;
    const patterned = typeof factor === 'string' || (factorSig && factorSig.constVal === undefined);
    // On an LFO, "faster" is its rate - except rand(), which has no pace to scale (see rand()). A
    // patterned factor makes the rate a pattern (see parseRate), read continuously rather than
    // held per cycle: the rate is a signal like any other argument.
    if (this.lfoIR?.shape === 'rand') return warnAndKeep(this, NO_RAND_RATE);
    if (this.lfoIR && patterned) return this._lfoTimesRate(toSignal(factor));
    if (patterned) {
      return this._fastPatterned(factorSig && !factorSig.stepsForCycle ? factorSig.hold() : toSignal(factor));
    }
    const f = Number(factorSig ? factorSig.constVal : factor);
    if (!Number.isFinite(f) || f === 0) {
      throw new Error('[signal] .fast() takes a nonzero factor, e.g. .fast(2) - negative plays in reverse');
    }
    if (this.lfoIR) {
      const ir = this.lfoIR;
      if (ir.rateSig) return withLfoIR({ ...ir, rateSig: ir.rateSig.mul(f) });
      return withLfoIR(ir.rateHz != null
        ? { ...ir, rateHz: ir.rateHz * f }
        : { ...ir, rateCycles: (ir.rateCycles ?? 1) * f });
    }
    if (this.envIR) {
      throw new Error("[signal] .fast() on an env() isn't supported - envelope times are set in its options");
    }
    if (f === 1) return this;
    // Result time P reads source time P*f, for the continuous sample and the step grid alike.
    // The tiny negative-direction nudge keeps an onset-time sample (how the scheduler reads
    // .vel()/sampler configs) inside its own source step: reversed, an onset maps exactly onto
    // its source step's exclusive END boundary, which would otherwise read the neighbor.
    const srcTime = (x) => x * f - (f < 0 ? 1e-6 : 0);
    // srcTime is a pure map of position, so a per-onset reader (Sig#eventAt) rides through it like
    // everything else - warping a control must not flatten `.begin(irand(16).div(16).fast(2))` into
    // one draw per bar (see rib's remapEventAt for the same rule).
    const warp = (sig) =>
      sig instanceof Sig
        ? new Sig((t, cps, pos) => sig.sample(srcTime(t), cps, pos == null ? undefined : srcTime(pos)), {
            stepsForCycle: warpSteps(sig.stepsForCycle, f),
            ...(sig.eventAt ? { eventAt: (cyclePos) => sig.eventAt(srcTime(cyclePos)) } : {}),
            ...(sig.pickAt ? { pickAt: (cyclePos, k) => sig.pickAt(srcTime(cyclePos), k) } : {}),
            ...sig._meta(),
          })
        : sig;
    const out = warp(this);
    if (this.sampler) {
      out.sampler = Object.fromEntries(Object.entries(this.sampler).map(([k, v]) => [k, warp(v)]));
    }
    out.noteChannels = Object.fromEntries(Object.entries(this.noteChannels).map(([k, v]) => [k, warp(v)]));
    return out;
  }

  /** `.slow(4)` spreads the pattern over 4 cycles - the inverse of .fast(). Negative reverses too. */
  slow(factor) {
    // Patterned factor: slow by a pattern is fast by its reciprocal, per window (.slow("2 3") =
    // .fast("0.5 0.333...")). mapValue keeps the factor's step grid, inverting each rate value.
    // Same "what counts as patterned" rule as .fast() above.
    const factorSig = factor instanceof Sig ? factor : null;
    if (typeof factor === 'string' || (factorSig && factorSig.constVal === undefined)) {
      // An LFO's rate follows a continuous factor as it moves, so only a pattern's is held.
      const rate = factorSig && !factorSig.stepsForCycle && !this.lfoIR ? factorSig.hold() : toSignal(factor);
      return this.fast(rate.mapValue((v) => 1 / Number(v)));
    }
    const f = Number(factorSig ? factorSig.constVal : factor);
    if (!Number.isFinite(f) || f === 0) {
      throw new Error('[signal] .slow() takes a nonzero factor, e.g. .slow(2) - negative plays in reverse');
    }
    return this.fast(1 / f);
  }

  /**
   * Plays the pattern at `n` steps a cycle, whatever its own count of steps: `steps()` with twelve
   * cells `.pace(16)` plays a cell every sixteenth and comes round every three quarters of a bar,
   * drifting against it. It is `.fast(n / count)`, with the count the pattern's own - the cells of
   * a row, the top-level steps of a mini string ("a b c" is 3, "a@3 b" is 4), a euclid's steps, a
   * ply's or a seg's multiple of them - and the result counts `n` steps from then on. `n` takes a
   * pattern or a signal like any rate: `.pace("<12 16>")`, `.pace(knob(16, 1, 32, 1))`.
   */
  pace(n) {
    const count = this.stepCount;
    if (count == null) {
      return warnAndKeep(this, '[signal] .pace() needs a pattern with a count of steps - a row of cells, a mini string, a euclid - so this one plays as it is');
    }
    const target = n instanceof Sig ? n : toSignal(n);
    const fixedTarget = typeof target.constVal === 'number' ? target.constVal : null;
    if (fixedTarget !== null && !(fixedTarget > 0)) {
      throw new Error(`[signal] .pace() takes a number of steps per cycle above 0, e.g. .pace(16) - got ${fixedTarget}`);
    }
    if (typeof count === 'number' && !(count > 0)) return warnAndKeep(this, '[signal] .pace() on a pattern of no steps plays nothing faster - it plays as it is');
    let out;
    if (fixedTarget !== null && typeof count === 'number') {
      if (fixedTarget === count) return this;
      out = this.fast(fixedTarget / count);
    } else {
      // The rate is the target over the count, each read where it is: a target pattern keeps its
      // own grid (mini "<12 16>"), and a count that can change (a row edited as it plays) is read
      // with it. A rate with no grid is read once a cycle, as .fast() reads any signal.
      const countAt = (t, cps, pos) => (typeof count === 'number' ? count : Number(count.sample(t, cps, pos)));
      const rate = (v, t, cps, pos) => {
        const c = countAt(t, cps, pos);
        const r = Number(v) / c;
        return Number.isFinite(r) && r > 0 ? r : null;
      };
      const base = target.stepsForCycle;
      const factor = new Sig((t, cps, pos) => rate(target.sample(t, cps, pos), t, cps, pos), {
        stepsForCycle: base
          ? (cycle) => base(cycle).map((st) => {
            if (st.value == null) return st;
            const at = cycle + st.start;
            return { ...st, value: rate(st.value, at, 1, at) };
          })
          : null,
      });
      out = this.fast(factor);
    }
    if (out === this) out = this._clone({});
    out.stepCount = fixedTarget ?? target;
    return out;
  }

  // Patterned .fast() (see fast()): warps the step grid by a rate that varies across the cycle.
  // Only meaningful on a step pattern; the factor's own step grid supplies the windows. velocity
  // and sampler-config sub-signals warp alongside so their per-onset values stay aligned.
  _fastPatterned(factorSig) {
    if (this.lfoIR || this.envIR || !this.stepsForCycle) {
      throw new Error('[signal] a patterned .fast()/.slow() factor needs a step pattern, e.g. n("0 1 2").fast("2 3")');
    }
    // A factor that never yields a usable rate (a non-numeric token like "x", or a constant 0) is
    // a user error, flagged now at eval time rather than silently producing an empty grid - same
    // guard the numeric path applies. Check the first couple of cycles so an alternation whose
    // first pick is a rest ("<~ 2>") isn't misjudged.
    const usable = [0, 1].some((c) => factorWindows(factorSig, c).some((w) => Number.isFinite(w.rate) && w.rate !== 0));
    if (!usable) {
      throw new Error('[signal] .fast()/.slow() takes a nonzero factor or a numeric rate pattern, e.g. .fast(2) or .fast("2 3")');
    }
    const patWarp = (sig) => {
      if (!(sig instanceof Sig) || !sig.stepsForCycle) return sig; // constants/LFOs stay real-time
      const swc = warpStepsWindowed(sig.stepsForCycle, factorSig);
      return new Sig((t, cps, pos) => sampleViaSteps(swc, t, cps, pos), { stepsForCycle: swc, ...sig._meta() });
    };
    const out = patWarp(this);
    if (this.sampler) out.sampler = Object.fromEntries(Object.entries(this.sampler).map(([k, v]) => [k, patWarp(v)]));
    out.noteChannels = Object.fromEntries(Object.entries(this.noteChannels).map(([k, v]) => [k, patWarp(v)]));
    return out;
  }

  /**
   * Sets an LFO's rate absolutely (unlike .fast(), which multiplies it): a number of cycles per
   * pass, a pattern or signal of them (.rate("<1 2 4>"), .rate(auto("wobble"))), or a string like
   * "0.5hz" for a free-running rate that ignores the tempo.
   */
  rate(rate) {
    // rand() is the one shape with nothing to pace: it draws afresh at every read, so a rate would
    // only re-index the stream (see rand()). Say so, and play on with the rand unchanged.
    if (this.lfoIR?.shape === 'rand') return warnAndKeep(this, NO_RAND_RATE);
    if (this.lfoIR) return withLfoIR(withRate(this.lfoIR, rate));
    throw new Error('[signal] .rate() only applies to LFO signals - on a pattern use .fast()/.slow()');
  }

  // An LFO sped up by a patterned factor: its rate becomes rate x factor, a pattern in cycles. A
  // free "hz" rate has no cycle grid for a pattern to sit on (see parseRate), so it plays on as it
  // was, and says so.
  _lfoTimesRate(factorSig) {
    const ir = this.lfoIR;
    if (ir.rateHz != null) {
      return warnAndKeep(this, `[signal] a free-running "${ir.rateHz}hz" rate can't follow a pattern - write the rate in cycles to pattern it, e.g. sine(1).fast("<1 2>").`);
    }
    const rateSig = ir.rateSig ? ir.rateSig.mul(factorSig) : factorSig.mul(ir.rateCycles ?? 1);
    return withLfoIR({ ...ir, rateCycles: undefined, rateSig });
  }
  phase(phaseCycles) {
    if (this.lfoIR?.shape === 'rand') return warnAndKeep(this, NO_RAND_RATE);
    if (this.lfoIR) return withLfoIR({ ...this.lfoIR, phaseCycles });
    throw new Error('.phase() on a non-LFO signal is not supported yet');
  }

  /**
   * Sets which plugin (by id, from native-engine's scanned plugin list) is this track's instrument.
   *
   * `config.state` is an opaque captured-state string that restores the plugin's full saved state
   * on load. It is READ but no longer written: a captured sound now lives under a
   * name, as a preset (see Sig#preset), so that storing one and patterning between several are the
   * same thing rather than two. Patches that carry a `{ state }` go on sounding exactly as they
   * did; the first time the editor captures that slot, the preset replaces it.
   */
  synth(pluginId, config) {
    // vel("1 0.5").synth("X") plays the default note at those velocities, the same thing
    // "1 0.5".as("vel").synth("X") means - not MIDI notes 1 and 0.5 (see _fromHeadCtl).
    if (this.ctl) return this._fromHeadCtl((trigger) => trigger.synth(pluginId, config));
    if (this.hitRow) return this._hitsAsNotes().synth(pluginId, config);
    assertPluginName('synth', pluginId);
    // Envelope options written before the synth (`n(0).decay(0.2).synth("W")`) were waiting for a
    // sampler; on a synth they are its own amp envelope.
    const pending = this.samplerPending ?? {};
    const ampKeys = Object.keys(pending).filter((k) => k in AMP_STAGE_OF);
    let out = this._clone({
      instrument: pluginId,
      ...(config?.state ? { slotStates: { ...this.slotStates, 0: config.state } } : {}),
      slotLabels: this._withLabel(0, config?.label, 'synth'),
      ...(ampKeys.length ? { samplerPending: Object.fromEntries(Object.entries(pending).filter(([k]) => !(k in AMP_STAGE_OF))) } : {}),
    });
    for (const key of ampKeys) out = out._paramAt(0, `@amp.${AMP_STAGE_OF[key]}`, pending[key]);
    return out;
  }

  /**
   * Appends an effect plugin to this track's chain, after the instrument and any prior .fx()
   * calls. Takes the same optional (and equally legacy) `{ state }` second argument as synth().
   */
  fx(pluginId, config) {
    assertPluginName('fx', pluginId);
    // A function, or `{ loop }`, is a chain for the device's feedback loop.
    if (typeof config === 'function') return this._fxLoop(pluginId, null, config);
    if (config?.loop !== undefined) {
      const { loop, ...rest } = config;
      if (typeof loop === 'function') return this._fxLoop(pluginId, rest, loop);
      warnUser(`[signal] fx("${pluginId}")'s loop is a function, e.g. { loop: (x) => x.fx("Filter") } - it was ${loop === null ? 'null' : typeof loop}, so ${pluginId} plays without one.`);
      config = rest;
    }
    const slot = this.fxChain.length + 1; // this fx's chain slot (0 = instrument)
    return this._clone({
      fxChain: [...this.fxChain, pluginId],
      buildScale: globalScale() ?? this.buildScale,
      ...(this.fxRoute ? { fxRoute: [...this.fxRoute, slot] } : {}),
      ...(config?.state ? { slotStates: { ...this.slotStates, [slot]: config.state } } : {}),
      slotLabels: this._withLabel(slot, config?.label, 'fx'),
    });
  }

  // A device whose feedback loop runs a chain: `fn` builds it on the chain at this point, as a
  // .split() branch is built, and its devices take the slots before the device's own, so a
  // .param() written after the call reaches the device. The tree gets a loop item (see route.mjs):
  // the device's repeats leave through its loop output, run through the chain and come back into
  // its return input. A loop with no devices in it is no loop.
  _fxLoop(pluginId, config, fn) {
    if (!takesLoop(pluginId)) {
      warnUser(`[signal] fx("${pluginId}") has no feedback loop to run a chain in - only ${LOOP_DEVICES.join(', ')} has one. The function is ignored.`);
      return this.fx(pluginId, config);
    }
    const said = `fx("${pluginId}")'s loop`;
    const base = this._routed();
    const checked = (entry) => {
      const out = fn(entry);
      if (out instanceof Sig) return out;
      warnUser(`[signal] ${said} returned ${out === undefined ? 'nothing' : typeof out} - it returns the chain it built, e.g. (x) => x.fx("Filter"). ${pluginId} plays without it.`);
      return entry;
    };
    const { built, after } = base._branches(base, [checked], 'fx', said);
    const [branch] = built;
    if (!branch.items.some((item) => typeof item === 'number' || item.split || item.bands || item.loop)) {
      return this.fx(pluginId, config);
    }
    const slot = after.fxChain.length + 1;
    return after._clone({
      fxChain: [...after.fxChain, pluginId],
      fxRoute: [...base.fxRoute, { loop: { p: slot, items: branch.items, level: branch.level, pan: branch.pan } }],
      ...(config?.state ? { slotStates: { ...after.slotStates, [slot]: config.state } } : {}),
      slotLabels: after._withLabel(slot, config?.label, 'fx'),
    });
  }

  /**
   * Parallel effect branches. Each argument is a function handed the chain at this point and
   * building an ordinary chain on it - devices, .param(), .preset(), modulators - and the branches
   * are summed; whatever follows .split() processes the sum:
   *
   *   lead: note("c2 eb2 g2").synth("Wavetable")
   *     .split(
   *       (x) => x,                                        // the signal as it arrives
   *       (b) => b.fx("LPG").param("Decay", 0.08),
   *       (b) => b.fx("LPG").param("Decay", 0.6).pan(-0.5).postgain(0.7),
   *     )
   *     .fx("Reverb")                                      // the sum, reverberated
   *
   * A branch's .postgain() and .pan() are its own level and pan in the sum, taking anything a
   * control takes. Every device in every branch is on this one track, so it hears the track's
   * notes and modulators exactly as a device in a plain chain does, and slot numbering runs straight
   * through the branches. Branches nest.
   */
  split(...branches) {
    if (!branches.length) {
      warnUser('[signal] .split() takes the branches as functions, e.g. .split((x) => x, (b) => b.fx("Filter")) - with none it changes nothing.');
      return this;
    }
    const base = this._routed();
    const { built, after } = base._branches(base, branches, 'split');
    return after._clone({ fxRoute: [...base.fxRoute, { split: built }] });
  }

  /**
   * Splits the signal into frequency bands at the crossovers given, one function per band from the
   * lowest up (so N frequencies take N + 1 functions), and sums them back - a band left alone is
   * passed through, and bands nobody touches sum back to the input:
   *
   *   drums: s("break").bands([250, 2500], (low) => low, (mid) => mid.fx("Distort").param("Drive", 0.6).param("Auto Gain", 1), (high) => high)
   *
   * The crossovers are Linkwitz-Riley, the DJ isolator's kind. They are the engine's, not the
   * chain's: they take no slot number, so the devices in the bands number as if the .bands() were
   * a .split() (see route.mjs). Each frequency, in Hz, is a control, so it takes anything a
   * control takes - `[sine(0.1).range(200, 800)]`, `["<250 400>"]`. A band is a branch of a
   * .split() in every other way, .postgain() and .pan() included.
   */
  bands(freqs, ...branches) {
    const list = (Array.isArray(freqs) ? freqs : [freqs]).filter((f) => f != null);
    if (!list.length) {
      warnUser('[signal] .bands() takes its crossover frequencies first, e.g. .bands([250, 2500], (low) => low, (mid) => mid, (high) => high) - with none it changes nothing.');
      return this;
    }
    const want = list.length + 1;
    if (branches.length !== want) {
      warnUser(`[signal] .bands() with ${list.length} crossover${list.length === 1 ? '' : 's'} makes ${want} bands, so it takes ${want} functions - it was given ${branches.length}. ${branches.length < want ? 'The missing bands pass through untouched.' : 'The extra functions are ignored.'}`);
    }
    const fns = Array.from({ length: want }, (_, i) => branches[i] ?? ((band) => band));
    const base = this._routed();
    const { built, after } = base._branches(base, fns, 'bands');
    return after._clone({ fxRoute: [...base.fxRoute, { bands: { freqs: list, branches: built } }] });
  }

  // This chain with its tree started: the slots so far become its first items.
  _routed() {
    if (this.fxRoute) return this;
    return this._clone({ fxRoute: this._routeItems() ?? this.fxChain.map((_, i) => i + 1) });
  }

  // The items of this chain's tree (see route.mjs): the tree itself, or - for a plain line with a
  // .bus() written before one of its devices - the line with each send at its place. Null for a
  // plain line with nothing to place, which every engine plays as it is.
  _routeItems() {
    if (this.fxRoute) return this.fxRoute;
    const n = this.fxChain.length;
    if (!this.busSends.some((s) => s.at < n)) return null;
    const items = [];
    for (let slot = 0; slot <= n; slot++) {
      if (slot > 0) items.push(slot);
      this.busSends.forEach((s, i) => { if (s.at === slot) items.push({ send: i }); });
    }
    return items;
  }

  // Runs each branch function on the chain as it stands after the previous one, so slot numbers
  // carry on through them, and gathers what each built. What a branch may change is its own
  // devices and everything addressed by slot; its .postgain()/.pan() are taken off as the branch's
  // level and pan, and the notes and the rest of the strip stay the track's.
  _branches(start, fns, method, name = null) {
    const built = [];
    let acc = start;
    const { postgain: outerLevel, pan: outerPan } = start.channel;
    for (let i = 0; i < fns.length; i++) {
      const fn = fns[i];
      const said = name ?? `.${method}() branch ${i + 1}`;
      if (typeof fn !== 'function') {
        warnUser(`[signal] .${method}()'s branches are functions, e.g. (b) => b.fx("Filter") - branch ${i + 1} is ${fn === null ? 'null' : typeof fn}, so it passes the signal through.`);
        built.push({ items: [], level: null, pan: null });
        continue;
      }
      const { postgain: _l, pan: _p, ...rest } = acc.channel;
      const entry = acc._clone({ fxRoute: [], channel: rest });
      // A branch that throws throws as the same call would in a plain chain: it is the chain.
      let out = fn(entry);
      if (!(out instanceof Sig)) {
        warnUser(`[signal] ${said} returned ${out === undefined ? 'nothing' : typeof out} - a branch returns the chain it built, e.g. (b) => b.fx("Filter"). It passes the signal through.`);
        out = entry;
      }
      if (out.sample !== entry.sample || out.instrument !== entry.instrument || out.sampler !== entry.sampler) {
        warnUser(`[signal] ${said} changes the notes or the instrument, which belong to the whole track - a branch builds effects. Those changes are ignored.`);
      }
      for (const key of Object.keys({ ...rest, ...out.channel })) {
        if (key === 'postgain' || key === 'pan' || /^wet\d+$/.test(key)) continue;
        if (out.channel[key] !== rest[key]) {
          warnUser(`[signal] .${key}() inside ${name ?? `a .${method}() branch`} sets it for the whole track - a branch's own level and pan are its .postgain() and .pan().`);
        }
      }
      built.push({ items: out.fxRoute ?? [], level: out.channel.postgain ?? null, pan: out.channel.pan ?? null });
      const { postgain: _bl, pan: _bp, ...kept } = out.channel;
      acc = acc._clone({
        fxChain: out.fxChain,
        paramSignals: out.paramSignals,
        paramRoutes: out.paramRoutes,
        midiInjects: out.midiInjects,
        audioInjects: out.audioInjects,
        slotStates: out.slotStates,
        presetPatterns: out.presetPatterns,
        slotLabels: out.slotLabels,
        busSends: out.busSends,
        channel: kept,
      });
    }
    const channel = { ...acc.channel };
    delete channel.postgain;
    delete channel.pan;
    if (outerLevel !== undefined) channel.postgain = outerLevel;
    if (outerPan !== undefined) channel.pan = outerPan;
    return { built, after: acc._clone({ channel }) };
  }

  // The slot labels with `label` given to `slot` (or taken off it, for a call with none - a
  // re-.synth() replaces the instrument, and the old one's name goes with it).
  _withLabel(slot, label, builder) {
    const { [slot]: _replaced, ...rest } = this.slotLabels;
    if (label == null) return rest;
    const name = typeof label === 'string' ? label.trim() : '';
    if (!name) {
      warnUser(`[signal] ${builder}()'s label has to be a word, e.g. ${builder}("Filter", { label: "lo" }) - this one is left unlabeled.`);
      return rest;
    }
    if (Object.values(rest).includes(name)) {
      warnUser(`[signal] two devices on this track are labeled "${name}" - .param("${name}", ...) reaches the later one.`);
    }
    return { ...rest, [slot]: name };
  }

  /**
   * The chain slot a device reference names, as .param(target, ...) and .wet(target, ...) read it:
   *
   *   "lo"        a label given with synth/fx's { label: "lo" }
   *   "Filter"    the device of that name, when the chain holds one
   *   "Filter#2"  the second of that name, counting from the instrument in chain order
   *
   * Resolved against the chain as it stands at the call, the same moment every other chain method
   * reads it, so a reference can only reach a device already added. A plain name that matches
   * several devices reaches the last, as a bare .param() would, and says so; one that matches
   * nothing is null, with a console line naming what the chain holds.
   */
  /** The shortest reference _slotFor resolves to `slot`: its label, its name, or "Name#k". */
  _refFor(slot) {
    if (this.slotLabels[slot] != null) return this.slotLabels[slot];
    const devices = [this.instrument, ...this.fxChain];
    const name = devices[slot];
    if (name == null) return `slot ${slot}`;
    const same = devices.flatMap((d, i) => (d != null && String(d).toLowerCase() === String(name).toLowerCase() ? [i] : []));
    return same.length > 1 ? `${name}#${same.indexOf(slot) + 1}` : name;
  }

  _slotFor(target, method) {
    const ref = typeof target === 'string' ? target.trim() : '';
    const devices = [this.instrument, ...this.fxChain]; // index = slot
    const held = devices.filter((d) => d != null).map((d) => `"${d}"`).join(', ') || 'nothing yet';
    if (!ref) {
      warnUser(`[signal] .${method}() names a device with a word - a label, a device's name or "Name#2". Nothing was set.`);
      return null;
    }
    const labeled = Object.entries(this.slotLabels).filter(([, label]) => label === ref).map(([slot]) => Number(slot));
    if (labeled.length) return Math.max(...labeled); // a label given twice was warned about at the second
    const nth = /^(.*?)\s*#\s*(\d+)$/.exec(ref);
    const name = (nth ? nth[1] : ref).toLowerCase();
    const slots = devices.flatMap((d, slot) => (d != null && String(d).toLowerCase() === name ? [slot] : []));
    if (nth) {
      const k = Number(nth[2]);
      if (k >= 1 && k <= slots.length) return slots[k - 1];
      warnUser(`[signal] .${method}("${ref}", ...) - this chain holds ${slots.length === 1 ? 'one' : slots.length || 'no'} "${nth[1]}" at that point, so there is no #${k}. Nothing was set.`);
      return null;
    }
    if (slots.length > 1) {
      warnUser(`[signal] .${method}("${ref}", ...) - this chain holds ${slots.length} of those, so it reaches the last. Say "${ref}#1" for the first, or give it a { label }.`);
    }
    if (slots.length) return slots[slots.length - 1];
    warnUser(`[signal] .${method}("${ref}", ...) names no device on this track at that point - it holds ${held}. Nothing was set.`);
    return null;
  }

  /**
   * How much of an effect reaches the chain: 1 (the default) is the plugin's output, 0 is the
   * signal that went in - a bypass that happens to be continuous. Aims at whatever is last in the
   * chain, like .param()/.preset(), so it belongs right after the .fx(...) it turns down:
   *
   *   pad: pianoroll("wash").synth("Diva")
   *     .fx("ValhallaRoom").wet(0.3)                 // a third of the reverb, dry underneath
   *     .fx("FilterFreak 1").wet(auto("intro"))      // ...and a filter that only exists in the intro
   *
   * This is how an effect comes and goes without being spawned and freed. Plugins can't be added
   * to a running chain (see the SynthDef scaffold note in poptart.scd), and loading one mid-set
   * costs a hitch and whatever state it had - so wire the whole song's effects up front and let a
   * lane decide when each one is there. On a bus track (`audio("drums").fx(...)`) that gives a
   * section its own processing without touching the tracks feeding it.
   *
   * Takes any value a control takes - a number, mini notation, a signal - so `.wet(auto("drop"))`
   * automates it over the arrangement and `.wet("<1 0>")` alternates by cycle. The crossfade is
   * linear, so 0 and 1 are EXACTLY the two signals rather than a 3dB-loud blend of them.
   *
   * With a device named first - `.wet("Shift", 0)` - it turns that one down wherever it sits in the
   * chain, by the same names .param() takes (see _slotFor).
   *
   * Blending (rather than fully bypassing) an effect that delays its output - a linear-phase EQ, a
   * lookahead limiter - combs against the dry path, since only the plugin side is late. That is
   * true of a wet knob in any host; the fix is to use those at wet 1 and automate something else.
   */
  wet(...args) {
    if (args.length >= 2) {
      // .wet("Reverb", 0.3): the device named, wherever it sits in the chain (see _slotFor).
      const [target, value] = args;
      const slot = this._slotFor(target, 'wet');
      if (slot == null) return this;
      if (slot === 0) {
        warnUser(`[signal] .wet("${target}", ...) names the instrument, which has no dry signal to mix back - .wet() turns an effect down.`);
        return this;
      }
      return this._wetAt(slot, value);
    }
    return this._wetAt(this.fxChain.length, args[0]);
  }

  _wetAt(slot, value) {
    if (slot === 0) {
      throw new Error('[signal] .wet() turns an effect down - put it after an .fx(...), e.g. .fx("ValhallaRoom").wet(0.3)');
    }
    return this._clone({ channel: { ...this.channel, [`wet${slot}`]: ctlSignal(value) } });
  }

  /**
   * Channel strip: the track's INPUT gain (1 = unity), applied BEFORE the fx chain - the level the
   * plugins get fed. Turning a track down with this drives its own compressor, saturator and
   * reverb less hard, rather than turning down what they made; `.gain(env())` is a per-note VCA
   * into the chain, so the reverb tail it feeds still rings on past the note. `.postgain()` is the
   * same control on the way out, and is the one the mixer's faders write.
   *
   * Accepts numbers, mini strings, or any signal - `.gain("1 0.5 1 0.5")` is a stepped tremolo.
   *
   * Chainable: `.gain(a).gain(b)` multiplies (overall gain = a*b), so a base level and a
   * modulator compose - `.gain(0.5).gain(env())`. Multiplying a plain number onto a Tier-2
   * gain modulator (LFO/env/cc) stays symbolic (scales its bounds), so it keeps the native
   * fast path; two signal gains multiply into one polled (Tier-1) signal.
   */
  gain(value) {
    const incoming = ctlSignal(value);
    const combined = this.channel.gain ? multiplyGain(this.channel.gain, incoming) : incoming;
    return this._clone({ channel: { ...this.channel, gain: combined } });
  }

  /**
   * Channel strip: the track's OUTPUT gain (1 = unity), applied after the whole plugin chain and
   * before everything fed from it - the bus sends, the sidechain send, the recorder and mixer
   * taps, the DJ stage. This is the channel fader, and what the ctrl+g mixer writes; `.gain()` is
   * the level going into the chain.
   *
   * Takes the same values as .gain() and chains the same way - `.postgain(a).postgain(b)`
   * multiplies, so a level and a modulator compose and an appended literal is a clean trim.
   */
  postgain(value) {
    const incoming = ctlSignal(value);
    const combined = this.channel.postgain ? multiplyGain(this.channel.postgain, incoming) : incoming;
    return this._clone({ channel: { ...this.channel, postgain: combined } });
  }

  /**
   * Channel strip: pitch bend, in SEMITONES, positive up. One control, both kinds of track:
   *
   *   lead: pianoroll("lead").synth("Serum 2").bend(sine(0.25).range(-2, 2))   // MIDI pitch bend
   *   vox:  s("acap").bend("<0 -1 0 2>")                                       // the sampler repitches
   *
   * A signal like any other channel control, so it takes an LFO, an envelope, a mini string, a
   * drawn `auto()` lane or plain arithmetic over them - and it is CONTINUOUS, not per-note: the
   * track bends, everything sounding on it bends with it. That is what MIDI pitch bend is (a
   * channel message, not a note one), and it is why two notes cannot bend apart on a synth track.
   * A drawn curve does the same job from the piano roll's bend overlay, where it rides on the roll
   * (see pianoroll()'s `bend` option) and this replaces it, the way setting any control replaces
   * what was there.
   *
   * How far a semitone IS depends on where it lands. A sampler bends the playback rate, so the
   * range is whatever the file can stand; a plugin reads MIDI pitch bend, which is a 14-bit number
   * against a range the plugin itself decides - nearly always +/-2 semitones. `range` is how you
   * tell poptart what that plugin is set to, so `.bend(7, 12)` means seven semitones on a synth
   * whose wheel is set to an octave. Ask for more than the range and the plugin can only give you
   * the range: the curve is clipped at the edge and a line says so, because the alternative is a
   * bend that silently flattens out where it was supposed to peak.
   */
  bend(value, range) {
    const channel = { ...this.channel, bend: ctlSignal(value) };
    if (range !== undefined) {
      const r = toSignal(range);
      if (r.constVal != null && !(r.constVal > 0)) {
        throw new Error('[signal] .bend()\'s range is how many semitones a full MIDI bend is worth, so it has to be positive - e.g. .bend(sig, 12)');
      }
      channel.bendrange = r;
    }
    // Only a constant can be checked here; a signal's travel isn't known until it is sampled (the
    // scheduler checks it there - see _warnBendRange) and a drawn curve is checked where it is
    // drawn. Warned, never thrown: a bend past the range still plays, it just stops climbing.
    // Only where the instrument is already known to read MIDI bend: one written after this (or
    // none yet) is the scheduler's to check, since it polls the constant as well.
    const extent = channel.bend.constVal;
    const limit = channel.bendrange?.constVal ?? DEFAULT_BEND_RANGE;
    if (this.instrument != null && bendIsMidi(this) && extent != null && Math.abs(extent) > limit) warnUser(bendRangeWarning(extent, limit));
    return this._clone({ channel });
  }

  /** Channel strip: stereo pan, -1 (left) .. 1 (right), 0 = center. Signals welcome: `.pan(sine(0.2).range(-1, 1))`. */
  pan(value) {
    return this._clone({ channel: { ...this.channel, pan: ctlSignal(value) } });
  }

  /**
   * Channel strip: stereo width, mid/side. 0 is mono, 1 leaves the track alone, and 4 is the
   * ceiling - the difference between the channels is what gets scaled, so a track
   * with no stereo content of its own (most synth patches, every mono sample) has nothing to
   * widen and stays where it is however far this goes.
   *
   * Applied BEFORE .pan(), which is the order that composes: narrow a wide pad down and then
   * place it somewhere, rather than panning it and smearing it back out. Signals welcome, and
   * cheap - `.width(sine(0.1).range(0.6, 1.8))` breathes.
   *
   * Widening past 1 costs mono compatibility: it is literally turning up the part of the signal
   * that cancels when the two channels are summed. The mixer's stereo image (ctrl+g) is where
   * that shows up - content past the ±45° safe lines is the part a mono system will lose.
   */
  width(value) {
    return this._clone({ channel: { ...this.channel, width: ctlSignal(value) } });
  }

  /**
   * Channel strip: collapse everything below `hz` to mono, keeping the width above it. 0 (the
   * default) is off; `.bassmono(120)` is the usual starting point.
   *
   * Only the side signal is filtered, so this costs the low end nothing but its width - the
   * mono content underneath is untouched. Worth doing to any wide bass: stereo information down
   * there is what disappears on a club system or a phone, and on vinyl it is what makes a
   * cutting engineer phone you. Applied after .width(), so the guarantee holds however wide the
   * track is set.
   */
  bassmono(hz) {
    return this._clone({ channel: { ...this.channel, bassmono: toSignal(hz) } });
  }

  /**
   * Channel strip: which stereo output pair the track plays to - .o(1) sends to output
   * channels 1/2 (the default), .o(2) to 3/4, and so on. Pairs past the last one in use wrap
   * around, and how many are in use is the editor's "output channels" setting - 2 unless raised,
   * so by default .o(2) is channels 1/2 again on any interface. Takes the same value kinds
   * as .postgain()/.pan(): `.o("1 2")` alternates pairs each half-cycle.
   */
  o(value) {
    return this._clone({ channel: { ...this.channel, out: ctlSignal(value) } });
  }

  /**
   * Sends `amount` of this track's output to a named audio bus, so several tracks can be summed and
   * processed together: give any number of tracks the same bus name and their outputs mix into it,
   * then read the sum on another track with the audio("name") head source and run it through one
   * chain -
   *
   *   kick:  s("bd*4").bus("drums")
   *   snare: s("~ sn").bus("drums")
   *   drums: audio("drums").fx("Saturn 2")   // the summed kick+snare, distorted once, to master
   *
   * A track may call .bus() more than once to feed several buses at once (e.g. a reverb bus and a
   * delay bus). This is an aux *send* - it doesn't touch the dry signal still going to the track's
   * own output pair; control that independently with .dry() (or use .bsend() to send and mute the
   * dry in one call). `amount` defaults to 1. The bus is created on first use and freed when
   * nothing references it; reading a bus that no track feeds is silence.
   *
   * Both halves take patterns. The NAME may be a pattern of names - .bus("<reverb delay>") sends
   * to the reverb one cycle and the delay the next, a re-route the scheduler makes as the pattern
   * turns it over, and a rest drops the send for as long as it lasts. The AMOUNT is a signal like
   * any other level: .bus("reverb", sine().range(0, 0.6)) sweeps the send, .bus("reverb", "0 .5")
   * steps it.
   *
   * The send leaves the chain where it is written. After the last device it is the track's output
   * (after the strip's level and pan, and the fader); written before a device it taps the signal
   * at that point, so what follows is not in the send -
   *
   *   delay: audio("delay").fx("Delay").bus("feedback").fx("Reverb")   // the reverb stays out of the loop
   *
   * Inside a .split()/.bands() branch it taps that branch, and at the branch's end it is after the
   * branch's level and pan. A tapped send still wears the fader, so a deck's crossfade applies to it.
   */
  bus(name, amount = 1) {
    // A Sig name is a pattern of names - both what the editor's transpile hands us for any string
    // here (it wraps every pattern-position literal in mini()) and the bare .bus("<a b>") spelling
    // typed where the transpile doesn't reach. A plain string stays one literal name: a bus name is
    // a lookup key, and the ones a group generates carry characters mini would read as syntax (see
    // groups.mjs). Same split as .s() / .preset().
    const nameSig = name instanceof Sig ? name : null;
    if (!nameSig && (typeof name !== 'string' || !name.trim())) {
      throw new Error('[signal] .bus() takes a bus name, e.g. .bus("drums")');
    }
    // The send level is a level like .postgain()'s: a plain number is the static fast path (nothing
    // to poll), anything else becomes a Sig the scheduler samples per tick.
    const amountSig = typeof amount === 'number' ? null : toSignal(amount);
    if (!amountSig && !Number.isFinite(amount)) {
      throw new Error('[signal] .bus() amount must be a number or a signal (a send level), e.g. .bus("reverb", 0.3)');
    }
    // Where in the chain the send is written: the devices so far (`at`), and, in a chain with a
    // tree, its own item among them - a branch's too, since a branch builds on a routed chain.
    const i = this.busSends.length;
    return this._clone({
      busSends: [...this.busSends, { name: nameSig ?? name.trim(), amount: amountSig ?? amount, at: this.fxChain.length }],
      ...(this.fxRoute ? { fxRoute: [...this.fxRoute, { send: i }] } : {}),
    });
  }

  /**
   * How much of the dry signal still reaches this track's own output pair, sampled per onset like
   * .postgain()/.pan(). Defaults to 1 (untouched). Independent of .bus() sends, so .dry(0) mutes the
   * direct output while any bus sends keep carrying the signal - the basis of .bsend().
   */
  dry(value) {
    return this._clone({ channel: { ...this.channel, dry: ctlSignal(value) } });
  }

  /**
   * Bus send with the dry killed: `.bsend("reverb")` is exactly `.bus("reverb").dry(0)` - route the
   * track entirely into the bus and stop it playing directly. `amount` scales the send (default 1).
   * Patterns the same way .bus() does: a pattern of names re-routes, a signal amount rides the send.
   */
  bsend(name, amount = 1) {
    return this.bus(name, amount).dry(0);
  }

  /**
   * Per-note velocity, sampled at each onset. On synth tracks it becomes MIDI velocity (0..1);
   * on sampler tracks it scales the sample's volume linearly. A patterned vel also gives the
   * track structure: events are split on vel's step grid (a `~` drops the event), each fresh
   * vel step retriggers, and each event is gated to its step - so s("long").vel("1 1 ~ 1")
   * plays three quarter-cycle hits that stop ringing at their step ends (a sampler's "gate"
   * mode), instead of one full-length sample.
   */
  vel(value) {
    const sig = ctlSignal(value);
    // Velocity is a note channel (see Sig#noteChannels): a discrete/patterned vel cross-merges onto
    // the note steps, subdividing + retriggering the events it overlaps and carrying its value as
    // step.vel (right-winning any upstream per-step vel from .as("note:vel")/pianoroll); a
    // continuous vel (vel(sine)/vel(0.6)) has no grid, so crossMerge no-ops and the scheduler
    // samples the channel at each onset instead. Synth and sampler tracks carry it identically -
    // the walker reads step.vel / the channel uniformly, mapping it to MIDI velocity or sample gain.
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampField('vel'));
    return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, vel: sig }, stepsForCycle }));
  }

  /**
   * Multiplies each event's duration, read per onset: `.clip(2)` makes every note ring for twice
   * its step width; `.clip("<1 4 1>*4")` reads the control at each event. Same knob as the `clip`
   * field in .as("note:vel:clip") - the noteOff just lands later (possibly in a following cycle),
   * like a mini-notation tie's ringing tail. Non-positive or missing values fall back to 1.
   *
   * clip is a key on the event bundle like any other (see Sig#noteChannels): setting it replaces
   * whatever clip was in force, and arithmetic composes with it - `.mul(clip(2))` doubles the
   * ringing of a pattern that already carries its own, `"0:2".as("n:clip").mul(clip(2))` rings 4
   * steps. Nothing about the pattern's STRUCTURE changes - the step stays its own width, and the
   * multiplication happens where the event is emitted (see soundingEnd).
   */
  clip(value) {
    // A control in head position - vel(0.3).clip(…) - has no grid yet and needs none: the channel
    // waits for the sound (or the layer) that brings the events. See _fromHeadCtl.
    if (!this.stepsForCycle && !this.ctl) {
      throw new Error('[signal] .clip() needs a step pattern, e.g. n("0 3 5").clip(2)');
    }
    const sig = ctlSignal(value);
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampField('clip'));
    return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, clip: sig }, stepsForCycle }));
  }

  /**
   * Slides into each note marked 1: `.slide("0 0 1 0")`. A sliding note glides from the note before
   * it over the synth's Glide time and its envelopes carry on rather than starting again - a 303's
   * slide - whether or not the two notes overlap. Read per onset, like .clip().
   */
  slide(value) {
    if (!this.stepsForCycle && !this.ctl) {
      throw new Error('[signal] .slide() needs a step pattern, e.g. n("0 3 5").slide("0 1 0")');
    }
    const sig = ctlSignal(value);
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampField('slide'));
    return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, slide: sig }, stepsForCycle }));
  }

  /**
   * Moves each note by whole octaves when it is played: `.octave("0 1 0 -1")`. Read per onset like
   * .clip(), and added as 12 semitones at the end, so whatever the chain did to the pitch first -
   * .range(), .sc(), arithmetic - the octave is an octave.
   */
  octave(value) {
    if (!this.stepsForCycle && !this.ctl) {
      throw new Error('[signal] .octave() needs a step pattern, e.g. n("0 3 5").octave("0 1 0")');
    }
    const sig = ctlSignal(value);
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampField('octave'));
    return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, octave: sig }, stepsForCycle }));
  }

  /**
   * Legato: every note rings until the next one starts. The gaps between notes close, and a note
   * that ran past the next onset stops there, so what comes out has neither gaps nor overlaps -
   * the way the legato command on a clip works in a DAW. Notes that start together (a chord) all
   * reach the next onset after them, and the last note of a cycle reaches the first note of the
   * next, so a looping line is seamless. A note with nothing after it keeps its own length.
   *
   * The reach is written as the event's `clip` (see Sig#clip), so nothing structural changes: the
   * step keeps its width, and the noteOff lands where the next note starts. A clip set before
   * .legato() is replaced - legato IS the length - and arithmetic after it composes, so
   * `.legato().mul(clip(0.9))` leaves a sliver of air before each note.
   */
  legato() {
    if (!this.stepsForCycle) {
      warnUser('[signal] .legato() needs a pattern with events - this one has none of its own (an LFO, a live input), so it is left as it was');
      return this;
    }
    const base = this.stepsForCycle;
    const clipStamp = stampField('clip');
    const isOnset = (s) => s.value != null && !s.cont;
    // The first onset in the cycles after `cycle`, in that cycle's own time (so >= 1), or
    // undefined when nothing follows within reach.
    const firstOnsetAfter = (cycle) => {
      for (let k = 1; k <= LEGATO_LOOKAHEAD; k++) {
        const found = base(cycle + k).filter(isOnset);
        if (found.length) return k + Math.min(...found.map((s) => s.start));
      }
      return undefined;
    };
    const stepsForCycle = (cycle) => {
      const own = base(cycle);
      const onsets = [...new Set(own.filter(isOnset).map((s) => s.start))].sort((a, b) => a - b);
      let ahead; // looked up once per cycle, and only when a note needs it
      let looked = false;
      const nextAfter = (start) => {
        for (const o of onsets) if (o > start + MIX_EPS) return o;
        if (!looked) { ahead = firstOnsetAfter(cycle); looked = true; }
        return ahead;
      };
      return own.map((s) => {
        if (!isOnset(s)) return s;
        const width = s.end - s.start;
        const to = nextAfter(s.start);
        const cleared = clipStamp.clear(s);
        if (to === undefined || !(width > 0)) return cleared;
        return { ...cleared, clip: (to - s.start) / width };
      });
    };
    const { clip: _replaced, ...noteChannels } = this.noteChannels;
    return this._keepCtl(this._clone({ noteChannels, stepsForCycle }));
  }

  /**
   * Moves each event off its grid position in time, as a fraction of its own step width: .nudge(0.1)
   * plays every note a tenth of a step late, .nudge(-0.05) a twentieth early. Same knob as the
   * `nudge` field in .as("note:vel:nudge"), and the channel .swing() adds to.
   *
   * Like clip, this is a key on the event bundle rather than anything structural (see timeShift):
   * the note keeps its place in the pattern - conditions, inner patterns and the roll all still see
   * it where it was written - and only the timestamp it is played at moves. Beyond half a step
   * either way it is clamped, since past that the event has swapped places with its neighbor and
   * what you meant was a different rhythm.
   */
  nudge(value) {
    // A control in head position - vel(0.3).nudge(…) - has no grid yet and needs none: the channel
    // waits for the sound (or the layer) that brings the events. See _fromHeadCtl.
    if (!this.stepsForCycle && !this.ctl) {
      throw new Error('[signal] .nudge() needs a step pattern, e.g. s("hh*8").nudge(0.05)');
    }
    const sig = ctlSignal(value);
    const over = constOutOfRange(sig, MAX_NUDGE);
    if (over !== null) {
      warnUser(`[signal] .nudge(${over}) is more than half a step - clamping. nudge is a fraction of the event's OWN step width, so .nudge(0.1) plays it a tenth of a step late.`);
    }
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampField('nudge'));
    return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, nudge: sig }, stepsForCycle }));
  }

  /**
   * Swing: delays the offbeats of a subdivision grid, leaving the onbeats where they are.
   *
   *   s("hh*16").swing(1/3)        // the classic triplet shuffle, on sixteenths
   *   s("hh*8").swing(0.2, 8)      // a light eighth-note swing
   *   s("hh*16").swing("<0 0.33>") // straight bar, swung bar
   *
   * (Write fractions as JS - swing(1/3). Inside a mini string "1/3" is the slow operator, not a
   * third, so a patterned amount takes decimals.)
   *
   * `amount` is how far a late note moves, as a fraction of one slot of the grid: 0 is straight,
   * 1/3 is the triplet feel the word usually means, and 0.5 (the maximum) drags the offbeat all the
   * way onto the next onbeat. A drum machine's percentage converts as (pct - 50) / 50, so an MPC's
   * `grid` is how many slots the cycle is divided into, 16 (sixteenth notes) by default - it is the
   * `swinggrid` channel, so it can be patterned on its own too.
   *
   * In the `grid` position a NAME swings by that groove instead of by the alternating offbeats - a
   * table saying what every slot of the bar does, which is what a drawn or measured feel is (see
   * groove.mjs). `amount` is then how much of it to apply, 1 being as it was drawn:
   *
   *   s("hh*16").swing(1, "metric16")   // the metric hierarchy: strong pulses on, the rest laid back
   *   s("hh*16").swing(0.4, "clave16")  // ...at 40% of the way there
   *   s("hh*16").swing("clave16")       // the same at full depth
   *
   * A pattern of names is a pattern of grooves, read at each onset like any other patterned value:
   *
   *   s("hh*16").swing(1, "<clave16 push16>")  // one bar of the clave feel, then one pushed
   *   s("hh*16").swing(1, "metric16 ~")        // laid back for half a bar, straight for the rest
   *
   * Switching grooves never changes the notes: a name that rests is simply no groove for that
   * stretch, and a note ringing across a switch is not cut in two by it.
   *
   * Swing is applied where the event is emitted (see timeShift), never by rewriting the pattern: the
   * notes keep their written positions, and swing adds to whatever per-event .nudge() is in force
   * rather than replacing it.
   */
  swing(amount, grid) {
    // A control in head position - vel(0.3).swing(…) - has no grid yet and needs none: the channel
    // waits for the sound (or the layer) that brings the events. See _fromHeadCtl.
    if (!this.stepsForCycle && !this.ctl) {
      throw new Error('[signal] .swing() needs a step pattern, e.g. s("hh*16").swing(1/3)');
    }
    // .swing("name") - a groove on its own, at full depth. A groove NAME has letters in it and an
    // amount never can (it is a number or a pattern of numbers), so the two readings can't collide.
    if (typeof amount === 'string' && grooveNameLike(amount)) return this.swing(1, amount);
    // A groove in the grid position brings its own subdivision: the table's length IS the grid, so
    // there is nothing for swinggrid to say about it. A groove arrives as a NAME or as a list of
    // per-slot offsets; a string of numbers stays what it has always been, a patterned subdivision
    // ("<8 16>" is eighths for half the bar and sixteenths for the other half), which is why only a
    // name is read out of a string here.
    // The editor's transpile hands a pattern of names through as a Sig (it wraps one in mini() the
    // way it does a pianoroll's roll ids). A pattern of names is a pattern of GROOVES - the feel
    // changes bar by bar - and is carried as a patterned reference read at each onset (see
    // groovePatternRef), which is also why it is kept out of the note grid: a groove belongs to the
    // bar, so switching one may not split a note that is ringing across the switch, nor silence a
    // bar whose name is a rest, the way a resting control does.
    const patterned = grid instanceof Sig ? grooveNamesIn(grid) : null;
    // One name covering every cycle is that groove, not a pattern of them: the transpile wraps even
    // a lone name in mini(), and a plain reference is what the panel reads back off Sig#groove.
    const name = patterned ? grooveLoneName(grid) : typeof grid === 'string' && grooveNameLike(grid) ? grid : null;
    const shape = patterned && !name
      ? groovePatternRef(grid)
      : name
        ? grooveRef(name)
        : Array.isArray(grid) || (grid && typeof grid === 'object' && !(grid instanceof Sig))
          ? grooveRef(grid)
          : null;
    const sig = toSignal(amount === undefined ? DEFAULT_SWING : amount);
    // Past half a slot an offbeat has swapped places with the onbeat after it, so that is where the
    // amount stops - but only where the amount IS an offset. Under a groove it is a depth on the
    // table's own values, and 1 (as drawn) is the ordinary thing to ask for.
    const over = shape ? null : constOutOfRange(sig, MAX_SWING);
    if (over !== null) {
      // A whole number that far out is almost always a subdivision written where the amount goes -
      // a swing that takes the grid alone is a common habit - so that reading gets its own line, with the number
      // put back where it belongs. Anything else is just an amount past the stops.
      warnUser(Number.isInteger(over) && over >= 2
        ? `[signal] .swing(${over}) reads as an amount of ${over} slots - clamping to ${MAX_SWING}. The AMOUNT comes first and the grid is the second argument: .swing(1/3, ${over}) puts a triplet shuffle on a ${over}-per-cycle grid.`
        : `[signal] .swing(${over}) is more than half a slot - clamping. The amount is a fraction of one slot: 0 is straight, 1/3 the triplet feel, ${MAX_SWING} the most there is.`);
    }
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, swingStampField());
    if (shape) return this._grooveChannels(sig, stepsForCycle, shape);
    // Only when the grid is known here and the amount isn't a deliberate zero: a patterned grid is
    // read per event, and a swinggrid already on the pattern is the grid rather than this default.
    const known = grid === undefined ? DEFAULT_SWING_GRID : Math.round(Number(grid));
    if (sig.constVal !== 0 && Number.isFinite(known) && known >= 1 && !(grid === undefined && this.noteChannels.swinggrid)) {
      const { moves, suggest } = swingGridReport(stepsForCycle, known);
      if (!moves) {
        // Written back the way it was typed - 1/3 is a third, not 0.3333333333333333.
        const amount = sig.constVal === undefined || Math.abs(sig.constVal - DEFAULT_SWING) < 1e-9
          ? '1/3'
          : String(Number(sig.constVal.toFixed(4)));
        const fix = suggest ? ` Name the grid this pattern is written on: .swing(${amount}, ${suggest}).` : '';
        warnUser(`[signal] .swing() on a ${known}-per-cycle grid has nothing to move here - every event is on an onbeat of that grid, so this plays exactly as it would straight.${fix} (Anything that subdivides the pattern afterwards - .fast(), .ply() - changes that.)`);
      }
    }
    return this._swingChannels(sig, stepsForCycle, grid);
  }

  // The channel half of .swing(), without the advice. Split out for the piano roll, which sets the
  // same channels from its own panel: the "this does nothing" check is worth making there too, but
  // the fix it should offer is a control in the roll's side bar, not an edit to a .swing() call the
  // person never wrote (see the pianoroll builder).
  _swingChannels(sig, stepsForCycle, grid) {
    // `groove: null` because setting swing replaces the feel outright, the way setting any control
    // replaces that channel: .swing(0.2, "myfeel").swing(0.3, 16) is a plain sixteenth shuffle, not
    // a shuffle read against a table that is no longer mentioned. The table rides on Sig#groove, so
    // clearing the stamp (see swingStampField) is only half of it.
    const out = this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, swing: sig }, stepsForCycle, groove: null }));
    return grid === undefined ? out : out.swinggrid(grid);
  }

  // The groove half of .swing(): the depth on the `swing` channel like any amount, and the table
  // beside it as plain data (see Sig#groove). The table carries its own subdivision, so `swinggrid`
  // is cleared rather than left to say something about a grid it no longer describes.
  _grooveChannels(sig, stepsForCycle, shape) {
    const noteChannels = { ...this.noteChannels, swing: sig };
    delete noteChannels.swinggrid;
    return this._keepCtl(this._clone({ noteChannels, stepsForCycle, groove: shape }));
  }

  /**
   * Which grid .swing() swings: 16 (sixteenth notes) by default, 8 for an eighth-note shuffle.
   * The subdivision half of swing, as its own channel so it can be patterned - usually you just
   * pass it as .swing(amount, grid).
   */
  swinggrid(value) {
    // A control in head position - vel(0.3).swinggrid(…) - has no grid yet and needs none: the channel
    // waits for the sound (or the layer) that brings the events. See _fromHeadCtl.
    if (!this.stepsForCycle && !this.ctl) {
      throw new Error('[signal] .swinggrid() needs a step pattern, e.g. s("hh*16").swing(0.2, 16)');
    }
    const sig = ctlSignal(value);
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampField('swinggrid'));
    return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, swinggrid: sig }, stepsForCycle }));
  }

  /**
   * How much of a groove's VELOCITY row to apply: 0 leaves every velocity as written, 1 (the default)
   * is the row as drawn. Only grooves have one (see groove.mjs) - a plain swing moves notes without
   * touching how hard they are played.
   *
   *   s("hh*16").swing(0.4, "myfeel").swingvel(0)   // four tenths of the timing, none of the accents
   *   s("hh*16").swing(1, "myfeel").swingvel(0.5)   // all of the timing, half of the accents
   *
   * Independent of the swing amount, which turns the TIMING down - except at zero, where the whole
   * groove is off and there are no accents either.
   */
  swingvel(value) {
    // A control in head position - vel(0.3).swingvel(…) - has no grid yet and needs none: the channel
    // waits for the sound (or the layer) that brings the events. See _fromHeadCtl.
    if (!this.stepsForCycle && !this.ctl) {
      throw new Error('[signal] .swingvel() needs a step pattern, e.g. s("hh*16").swing(1, "myfeel").swingvel(0.5)');
    }
    const sig = ctlSignal(value);
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampField('swingvel'));
    return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, swingvel: sig }, stepsForCycle }));
  }

  /**
   * Sets any named parameter (by its real VST parameter name - see the params panel /
   * autocomplete in the editor), targeting whatever's last in the chain right now:
   *
   *   .fx("Filter").param("Cutoff", 0.4)
   *
   * or, with a device named first, that device wherever it sits in the chain - by its name, by
   * "Name#2" for the second of two, or by a label given with synth/fx's `{ label }`:
   *
   *   .fx("Filter", { label: "lo" }).fx("Delay")
   *   .when("<0 1>", x => x.param("lo", "Cutoff", 0.8).param("Delay", "Feedback", 0.6))
   */
  param(...args) {
    if (args.length >= 3) {
      // .param("Filter", "Cutoff", 0.8): the device named, wherever it sits (see _slotFor).
      const [target, name, value] = args;
      const slot = this._slotFor(target, 'param');
      return slot == null ? this : this._paramAt(slot, name, value);
    }
    return this._paramAt(this.fxChain.length, args[0], args[1]); // 0 = instrument, 1..n = effects
  }

  _paramAt(slot, name, value) {
    // A parameter is addressed by NAME or by index, and nothing else can reach a plugin. Anything
    // else is a slip in the buffer - a device handle where the name should go, a signal, an
    // options object - and it used to travel all the way to the OSC encoder before failing, which
    // took the WHOLE evaluation down with it: a 500 from /api/evaluate, nothing playing at all,
    // and "cannot encode OSC argument: [object Object]" as the only clue (hit live, 2026-10-05).
    // Warned and ignored instead, like every other userland mistake: the rest of the buffer plays.
    if (typeof name !== 'string' && !Number.isFinite(name)) {
      warnUser(`[signal] .param() takes a parameter name or index first - got ${paramNameSaid(name)}. `
        + 'That .param() is ignored; everything else on this track still plays.');
      return this;
    }
    const key = `${slot}:${name}`;
    // A tempo division written whole is that option's label. Read as mini notation, "1/8." is 1
    // slowed by 8 (option 1, a 1/32) and "1 bar" two steps. A pattern of them quotes each one:
    // "<'1/8.' '1/4'>".
    const text = typeof value === 'string' ? value : value instanceof Sig ? value.miniText : null;
    // The same goes for any option written whole on one of poptart's own controls: "fm osc",
    // "lowpass 24", a scale "D hirajoshi" (see wholeOptionValue).
    if (typeof text === 'string' && DIVISION_LABEL.test(text)) {
      const label = text.trim();
      // In beats, for a control in seconds that takes them (a Delay's Time); an option's label on
      // a switch (see units.mjs).
      value = new Sig(() => label, { stepsForCycle: () => [{ start: 0, end: 1, value: label }], unit: 'beats' });
    } else if (typeof text === 'string') {
      const whole = wholeOptionValue(slot === 0 ? this.instrument : this.fxChain[slot - 1], name, text);
      if (whole != null) value = new Sig(() => whole, { stepsForCycle: () => [{ start: 0, end: 1, value: whole }] });
    }
    // A knob or slider written straight into a list control names an option by its index; it is
    // told the options so it can show the name it is on (see widgets.mjs's rangedWidget).
    if (value instanceof Sig && typeof value.widgetOptions === 'function') {
      const device = slot === 0 ? this.instrument : this.fxChain[slot - 1];
      const spec = deviceParamSpec(typeof device === 'string' ? device : null, name);
      if (Array.isArray(spec?.options)) value.widgetOptions(spec.options);
    }
    // Any signal is the value, audio and expressions included: `.param("Osc 1 Phase",
    // audio("mod"))` is phase modulation, and `audio("a").mul(0.2).add(0.4)` moves the control
    // around 0.4 (see Expressions). The engine is handed what can't be sampled here.
    // A line of notes (seq(), acid()) reaches a control as its heights, where a hit at height 0 is
    // still a hit: `notes` says so, for a Trigger it strikes (see the Scheduler's _scheduleStrikes).
    const entry = { slot, name, sig: ctlSignal(value) };
    if (value instanceof Sig && value.acidLine) entry.notes = true;
    return this._clone({ paramSignals: { ...this.paramSignals, [key]: entry } });
  }

  /**
   * Patterns the plugin's whole STATE - every knob at once - between named presets:
   *
   *   lead: note("c e g").synth("Serum 2").preset("<init growl>")
   *
   * Which plugin is in the slot never varies (that stays a name, see synth()); what varies is what
   * it is set to. Like .param() it aims at whatever is last in the chain, so put it after the
   * .synth(...) or .fx(...) it belongs to. The names are ordinary mini notation, so the whole
   * language applies - `<a b>` takes one per cycle, `a b` splits the cycle, `~` holds whatever is
   * already loaded.
   *
   * A preset belongs to the PLUGIN it was captured from - a program is only meaningful to the
   * plugin that wrote it - so names are unique per plugin rather than per patch, and every slot in
   * a chain can carry one called by the same word:
   *
   *   disco: pianoroll("<disco ~ disco2 disco>").s("dstab")
   *     .fx("ValhallaDelay").preset("disco")
   *     .fx("ValhallaVintageVerb").preset("disco")
   *     .fx("RC-20 Retro Color").preset("disco")
   *
   * Each `disco` there is a different sound, resolved against the plugin its slot holds. Naming one
   * that belongs to some other plugin doesn't load it - the console says which plugin has it.
   *
   * You don't write the presets: name one here, evaluate, and the editor files an empty definition
   * under that name. Double-click `preset` to open the picker on one - which HOLDS the slot on it,
   * since a preset is edited by turning the plugin's own knobs and this pattern would otherwise
   * swap the sound out from under you - and anything you touch in the plugin's own window is saved
   * into that preset (the same auto-pin that writes `{ state }`). Pick the other name, shape that
   * one, close the panel, and `<a b>` is two sounds you built by ear.
   *
   * A state is the plugin's own program, so a swap costs it a program load - fine at cycle rate,
   * audible as a click if you swap every sixteenth of a heavy synth. Nothing stops you.
   */
  preset(names) {
    const slot = this.fxChain.length; // 0 = instrument, 1..n = effects, in call order
    if (names == null || (typeof names === 'string' && !names.trim())) {
      // Warn rather than throw: the editor names a bare .preset() for you on the next evaluation
      // (see materialize), and a buffer that goes silent in the meantime is the worse failure.
      warnUser('[signal] .preset() names no preset - .preset("<a b>") swaps between named ones.');
      return this;
    }
    return this._clone({ presetPatterns: { ...this.presetPatterns, [slot]: toSignal(names) } });
  }

  /**
   * Injects MIDI into the plugin last added to the chain, alongside (and independent of) the
   * track's own notes. Two argument forms:
   *
   *   bass: note("c2*8").synth("Serum 2").fx("Kickstart").midi("kick")   // ducked by kick's rhythm
   *   lead: synth("Serum 2").fx("Arp").midi("KeyStep")                    // hardware keys drive the arp
   *
   * `source` is another track's label or a MIDI device, resolved track-first (a connected device
   * is matched case-insensitively by substring); prefix "track:"/"dev:" to force one. A track
   * source replays its notes into the plugin - a track with pitch (a synth, or a sampler whose
   * events carry a repitch note) passes it through, a drum track fires MIDI 60 / c5 on each hit,
   * which is what a ducker wants. `{ note }` pins the pitch for either kind - for a plugin that
   * listens on one key. Like .param() it targets whatever plugin is last in the chain, so put
   * .midi() right after the .fx(...) it should drive. As a *source* at the head of a track, the
   * bare midi("...") builder plays that input on the track's own instrument instead - see midi().
   */
  midi(source, opts = {}) {
    const slot = this.fxChain.length; // 0 = instrument, 1..n = fx, in call order (last one)
    if (slot < 1) {
      throw new Error('[signal] .midi() injects into an effect - put it after an .fx(...), e.g. .fx("Kickstart").midi("kick")');
    }
    if (typeof source !== 'string' || !source.trim()) {
      throw new Error('[signal] .midi() takes a source name - a track label or a MIDI device, e.g. .midi("kick")');
    }
    // null, not the default note: "unset" has to stay distinguishable engine-side, where it means
    // "play the source's own pitch, falling back to DEFAULT_TRIG_NOTE for a source that has none".
    const note = opts.note == null ? null : Math.round(opts.note);
    return this._clone({ midiInjects: [...this.midiInjects, { slot, name: source.trim(), note }] });
  }

  /**
   * Injects audio into the plugin last added to the chain, as that plugin's auxiliary (sidechain)
   * input - so an audio-keyed ducker or compressor responds to the source:
   *
   *   bass: note("c2*8").synth("Serum 2").fx("Pro-C 2").audio("kick")   // Pro-C's sidechain = kick
   *   kick: s("bd*4")
   *
   * `source` is another track's label, or a hardware audio input (resolved track-first, same as
   * .midi(); prefix "track:"/"dev:" to force). It may also be an input(...) - `.audio(input(1))`
   * sidechains off a live mic on channel 1. `{ gain }` scales the amount sent (default 1). Put
   * .audio() right after the .fx(...) whose sidechain input it should feed - it needs an effect,
   * since the instrument has no audio input. The engine routes the cross-track audio and orders
   * the source ahead of this track so the send lands the same block. As a *source* at the head of
   * a track, the bare audio("...") builder feeds that input through the chain - see audio().
   */
  audio(source, opts = {}) {
    const slot = this.fxChain.length; // last plugin in the chain (0 = instrument)
    if (slot < 1) {
      throw new Error('[signal] .audio() feeds an effect\'s aux input - put it after an .fx(...), e.g. .fx("Pro-C 2").audio("kick")');
    }
    // An input(...) carries its channel request on inputSource.hw; unwrap it so the injector and
    // the head source resolve through the same path (the scheduler, per eval).
    const hw = source instanceof Sig ? source.inputSource : null;
    if (hw) {
      if (hw.io !== 'audio') {
        throw new Error('[signal] .audio() takes an audio source - midi(...) routes notes, not audio');
      }
      return this._clone({ audioInjects: [...this.audioInjects, { slot, name: hw.name, hw: hw.hw ?? null, gain: opts.gain ?? 1 }] });
    }
    if (typeof source !== 'string' || !source.trim()) {
      throw new Error('[signal] .audio() takes a source name (track or audio input) or an input(...), e.g. .audio("kick") / .audio(input(1))');
    }
    return this._clone({ audioInjects: [...this.audioInjects, { slot, name: source.trim(), gain: opts.gain ?? 1 }] });
  }

  // -------------------------------------------------------------------------------------------
  // Arithmetic / comparison operators. Structure comes from the left: `mini("0 3 5").add(12)`
  // keeps "0 3 5"'s step grid. The right side may be a number, a mini string, or another Sig.
  // -------------------------------------------------------------------------------------------

  _unop(op, fn) {
    // An audio connection has no values to operate on - it samples to null - so anything but the
    // gain and offset .mul()/.add() carry would quietly do nothing. Saying so is the whole point:
    // silently accepting `.round()` here is how somebody spends an afternoon on a modulation that
    // was never connected. Said, not thrown: the connection still plays, just without this.
    const plain = () => this.mapValue((v) => fn(Number(v)));
    if (EXPR_FNS.has(op) && (this.expr || isNativeMod(this) || isConnection(this))) {
      const node = { k: 'fn', op, a: [exprOf(this)] };
      const out = exprHasSource(node) ? new Sig(() => null, {}) : plain();
      out.expr = node;
      return out;
    }
    if (isConnection(this)) return this._audioRefuse(`[signal] .${op}() is not something audio can go through, so it is left out`);
    return plain();
  }

  /**
   * `linear: true` marks ops where a plain-number operand can be applied to a Tier-2 LFO/env
   * symbolically (rewriting min/max), keeping it a native, sample-accurate modulator instead of
   * demoting it to polled JS sampling.
   */
  // `inScale` says fn already works in scale degrees (see _arith) - it only matters to the
  // live-route fold below.
  _binop(op, other, fn, linear, inScale = false) {
    // An audio connection has no values to operate on - it samples to null - so anything but the
    // gain and offset .mul()/.add() carry would quietly do nothing. Saying so is the whole point:
    // silently accepting `.round()` here is how somebody spends an afternoon on a modulation that
    // was never connected. Said, not thrown: the connection still plays, just without this.
    if (isConnection(this) || isConnection(other)) {
      return this._audioRefuse(`[signal] .${op}() is not something audio can go through, so it is left out`);
    }
    // A CONTROL operand - one of the top-level sampler builders, `speed("-1")`/`begin(0.5)`/… -
    // names a CHANNEL rather than a value stream, so the operation lands on that channel instead
    // of on this pattern's own values: `x.mul(speed("-1"))` lands on the speed channel and leaves
    // the notes alone. This is what lets a combinator reach into a pattern it was handed
    // (`.when(c, x => x.add(flip(1)))`), the same way `x.add(note(3))` reaches into pitch.
    if (other instanceof Sig && other.ctl) return this._ctlBinop(other.ctl, other, fn, op);
    // A live note source (midi(), midikeys()): its notes are a wire from the source into this
    // track's instrument, played engine-side, so they never pass through this pattern and
    // arithmetic composed over them would silently do nothing. But every incoming note IS an
    // onset, so the operation is ALSO appended to the route's pitch-op chain, where the right
    // operand is sampled at each note's own arrival time (see Scheduler#_buildNoteMap) -
    // `midi("keys").add(note(irand(8).seg(8)))` reads a fresh draw per note, exactly as it
    // would per event on an ordinary pattern. A chain that carries its own events too
    // (kb(1).pianoroll()) then falls through so the op reaches both kinds of note alike.
    if (this.inputSource?.io === 'midi' || this.midiNotes) {
      const routed = this._routeBinop(op, other, fn, inScale);
      if (this.sampler) return routed._ctlBinop('note', other, fn, op);
      if (this.stepsForCycle || this.eventAt) return routed._binopValues(op, other, fn, linear);
      return routed;
    }
    // On a sampler pattern the values are PACK NAMES, so plain arithmetic can only sensibly mean
    // the repitch note (60 = "c3" = as recorded): `s("rave").add(7)` is seven semitones up, the
    // same thing `s("rave").add(note(7))` says. Without this the pack name coerces to NaN.
    if (this.sampler) return this._ctlBinop('note', other, fn, op);
    return this._binopValues(op, other, fn, linear);
  }

  // The value-stream half of _binop - the arithmetic as it lands on this pattern's own events
  // and samples. Split out so a live-route chain can apply an op to its wire (the pitch-op
  // entry) and to its own events with one spelling.
  /** Whether this pattern's pitch values are absolute MIDI notes (see pitchKind / _binop). */
  _holdsNotes() {
    if (this.inputSource?.io === 'midi' || this.midiNotes) return true; // a live source plays MIDI notes
    if (this.sampler) return this.sampler.note?.pitchKind === 'note';
    return this.pitchKind === 'note';
  }

  /**
   * Lifts a semitone arithmetic `fn` into the same operation in scale degrees: the left operand
   * (an absolute note) becomes its degree in this pattern's key, `fn` applies, and the result
   * (rounded - a degree is a whole step, so .div(n(2)) can't land between two) comes back as a
   * note. A note that isn't IN the key keeps its distance from the degree it is nearest to, so a
   * chromatic passing tone stays a passing tone after the step and .add(n(0)) changes nothing.
   * The key is the last .scale()/.sc() in the chain, else the global setscale().
   */
  _degreeStep(fn, noScale = NO_SCALE_FOR_STEP) {
    let scale = this.scaleName ?? globalScale();
    if (!scale) {
      warnUser(noScale);
      scale = DEFAULT_SCALE;
    }
    const inKey = (key) => (a, b) => {
      const degree = midiToDegree(a, key);
      const offKey = a - degreeToMidi(degree, key);
      return degreeToMidi(Math.round(fn(degree, b)), key) + offKey;
    };
    const step = inKey(scale);
    // A patterned key: the callers that know where the event is ask for the key in force there
    // (see fnAtPos); anywhere else it is the first.
    const names = this.scaleNames;
    if (names) step.keyAt = (pos) => { const key = scaleNameAt(names, pos); return key ? inKey(key) : step; };
    return step;
  }

  _binopValues(op, other, fn, linear) {
    // A plain number, or a signal that is one (Signal(2), a channel holding a constant).
    const k = typeof other === 'number' ? other
      : other instanceof Sig && typeof other.constVal === 'number' && !other.stepsForCycle ? other.constVal : null;
    if (k !== null && linear) {
      // Bounds may be signals (see range()) - map those through fn instead of applying it directly.
      const mapBound = (b) => (typeof b === 'number' ? fn(b, k) : b.mapValue((v) => fn(Number(v), k)));
      if (this.lfoIR) return withLfoIR({ ...this.lfoIR, min: mapBound(this.lfoIR.min), max: mapBound(this.lfoIR.max) });
      if (this.envIR) return withEnvIR({ ...this.envIR, min: mapBound(this.envIR.min), max: mapBound(this.envIR.max) });
      if (this.ccIR) return withCcIR({ ...this.ccIR, min: mapBound(this.ccIR.min), max: mapBound(this.ccIR.max) });
    }
    // The same rewrite with the operands the other way round: a CONSTANT on the left of a
    // modulator. `Signal(0.4).add(rand().mul(0.01))` is the sum `rand().mul(0.01).add(0.4)` is, and
    // it is the spelling a control operand produces - `.begin(0.4).add(begin(rand().mul(0.01)))`
    // combines the channel's constant with the operand in exactly this order - so demoting it
    // would make the native path depend on which side of the operator the number was typed.
    // Everything linear but .div(): c / lfo is not a straight line in the lfo.
    if (linear && op !== 'div' && typeof this.constVal === 'number' && !this.stepsForCycle && other instanceof Sig) {
      const c = this.constVal;
      const mapBound = (b) => (typeof b === 'number' ? fn(c, b) : b.mapValue((v) => fn(c, Number(v))));
      if (other.lfoIR) return withLfoIR({ ...other.lfoIR, min: mapBound(other.lfoIR.min), max: mapBound(other.lfoIR.max) });
      if (other.envIR) return withEnvIR({ ...other.envIR, min: mapBound(other.envIR.min), max: mapBound(other.envIR.max) });
      if (other.ccIR) return withCcIR({ ...other.ccIR, min: mapBound(other.ccIR.min), max: mapBound(other.ccIR.max) });
    }
    // Anything else - another modulator included - is the generic product/sum below, a polled
    // signal. env() and the note-gated lfo() modes sample from the track's own note grid (see
    // sampleEnvIR), so a modulator composed with another loses only the native fast path, never
    // its shape: the engine runs one native synth per parameter, and an expression it can't
    // express as one is polled and ramped instead (see Scheduler#_pollGenericParams).
    const otherSig = toSignal(other);
    // Steps only know cycle positions (not seconds), so for step values the right side is
    // sampled in cycle-time (t=cyclePos, cps=1) - exact for mini/constant operands, approximate
    // for an LFO operand inside a note pattern. The continuous sample() path below stays in
    // real time, so param-signal math is always exact.
    // An operand arpeggiated in a named order ("up") plays one of its values per event here (see Sig#pickAt).
    const hostK = otherSig.pickAt && !otherSig.how && this.stepsForCycle ? hostOnsetCounter(this.stepsForCycle) : null;
    const stepsForCycle = this.stepsForCycle
      ? (cycle) => {
          const cycleSteps = mixableSteps(otherSig, cycle);
          const kOf = hostK ? hostK(cycle) : null;
          const out = [];
          for (const s of this.stepsForCycle(cycle)) {
            if (s.value == null) {
              out.push(s);
              continue;
            }
            const otherSteps = operandSteps(otherSig, cycle, s, cycleSteps);
            // The right operand MIXES its triggers in: it keeps its own timeline and cuts each left
            // event where it changes, so `n("0").add("1 2")` is two events (1, then 2) rather than one
            // event reading whichever half it happened to look at. An operand with no grid of its own
            // adds no edges, so it is still one event in, one out.
            const edges = mixEdges(s, otherSteps);
            for (let e = 0; e + 1 < edges.length; e++) {
              const start = edges[e];
              const end = edges[e + 1];
              // A note ringing past the cycle line is cut there by an operand that changes at it;
              // the part after the line belongs to the next cycle, which has the note's tail as a
              // step of its own and reads the operand there.
              if (start >= 1 - MIX_EPS) continue;
              const at = (start + end) / 2; // read INSIDE the segment - never on a boundary
              // A `,`-stack on the right is several values sounding AT ONCE, so it fans each event
              // out into one event per layer instead of collapsing to whichever layer sample() picks:
              // `.add(note("0,7"))` keeps the note and sounds its fifth alongside it, `.add("-0.3,0.3")`
              // detunes two ways at once. Layers cross-product with the left's own stack, so a chord
              // plus a stacked offset gives every combination - which is what "both at the same time"
              // means either side of the operator.
              const layers = otherSteps ? coveringSteps(otherSteps, at) : [];
              if (layers.length > 1) {
                for (const b of layers) {
                  out.push({
                    ...s,
                    start,
                    end,
                    cont: mixedCont(s, b, start),
                    value: fnAtPos(fn, cycle + start)(numericValue(s.value), numericValue(b.value)),
                    locs: joinLocs(s, b),
                    ...chainWith(s, op, fn, numericValue(b.value)),
                  });
                }
                continue;
              }
              // A modified operand (.add.in/.squeeze) is read off the steps it was fitted to; one
              // with no grid, under .in, is read at the event's onset.
              // A per-onset operand (choose/irand) with no layer here is read once, value and lit
              // atom together, as crossMerge reads one - so `.sub(choose("24", "0"))` lights its pick.
              const picked = kOf ? otherSig.pickAt(cycle + s.start, kOf(s))
                : !otherSig.how && !layers.length && otherSig.eventAt ? readEvent(otherSig, cycle + at) : null;
              const b = picked ? picked.value
                : !otherSig.how ? otherSig.sample(cycle + at, 1)
                : otherSteps ? layers[0]?.value ?? null
                : readEvent(otherSig, cycle + (otherSig.how === 'in' ? s.start : at)).value;
              if (b == null) {
                // A rest on the right silences the segment it covers, rather than dropping the event
                // outright - the grid keeps its shape for the highlighter.
                out.push({ ...s, start, end, value: null });
                continue;
              }
              // Union the highlight spans of both operands, so `n("0 1").add("7 0")` lights the
              // live atom in each literal - the value that sounds genuinely propagated from both.
              const locs = joinLocs(s, (layers.length === 1 && layers[0]) || picked);
              out.push({ ...s, start, end, cont: mixedCont(s, layers[0], start), value: fnAtPos(fn, cycle + start)(numericValue(s.value), numericValue(b)), locs, ...chainWith(s, op, fn, numericValue(b)) });
            }
          }
          return out;
        }
      : null;
    // A left operand with no honest grid (choose/irand) keeps its per-onset reader through the
    // arithmetic, so `.begin(irand(16).div(16))` still draws at every event rather than freezing
    // the cycle's first draw - and the step grid the highlighter reads agrees with what plays.
    // The right operand's reader is folded in there but can't create one: when the LEFT has a real
    // grid that structure is honest and must survive (n("0 1").add(irand(12)) keeps its two steps).
    // One event in, one event out here - a per-onset reader has no grid to fan a stacked operand
    // out into, so `,`-stacking only multiplies events on the step path above.
    const eventAt = this.eventAt
      ? (cyclePos) => {
          const a = readEvent(this, cyclePos);
          if (a.value == null) return { value: null, locs: a.locs };
          const b = readEvent(otherSig, cyclePos);
          if (b.value == null) return { value: null, locs: joinLocs(a, b) };
          return { value: fnAtPos(fn, cyclePos)(numericValue(a.value), numericValue(b.value)), locs: joinLocs(a, b) };
        }
      : null;
    // A left side arpeggiated in a named order keeps playing one value per outside onset.
    const pickAt = this.pickAt
      ? (cyclePos, k) => {
          const a = this.pickAt(cyclePos, k);
          if (a.value == null) return a;
          const b = otherSig.pickAt ? otherSig.pickAt(cyclePos, k) : readEvent(otherSig, cyclePos);
          if (b.value == null) return { value: null, locs: joinLocs(a, b), step: null };
          const value = fnAtPos(fn, cyclePos)(numericValue(a.value), numericValue(b.value));
          return { value, locs: joinLocs(a, b), step: a.step ? { ...a.step, value } : null };
        }
      : null;
    return new Sig(
      (t, cps, pos) => {
        const a = this.sample(t, cps, pos);
        if (a == null) return null;
        const b = otherSig.sample(t, cps, pos);
        return b == null ? null : fn(numericValue(a), numericValue(b));
      },
      { stepsForCycle, eventAt, pickAt, ...this._meta() },
    );
  }

  /**
   * Arithmetic aimed at one CHANNEL rather than at the pattern's values (see _binop and the control
   * builders below). The channel's current signal is the left operand; where it isn't set yet the
   * channel's resting default stands in - 1 for speed/stretch/vel/clip, 0 for begin, 24 for the
   * repitch note - so `x.mul(speed("-1"))` on a pattern with no explicit speed is 1 * -1, and
   * `s("rave").add(7)` is "as recorded, seven semitones up". With the channel unset the OPERAND
   * supplies the step structure (via mapValue), so `x.mul(speed("1 -1"))` subdivides exactly as
   * `.speed("1 -1")` does.
   *
   * Note channels work identically - `"0:2".as("n:clip").mul(clip(2))` rings each note for four
   * steps instead of two - which is the whole point of them being ordinary keys.
   *
   * ...but a note channel's value doesn't only live on the channel. It can sit on the EVENT itself -
   * a pianoroll's drawn velocities, a chord token's `57:0.8` - where a channel can't reach it,
   * because two events at one onset would have to share one value and a splayed chord is exactly
   * what that isn't. So the composition happens per EVENT (composeOnSteps), against whatever is in
   * force there: the event's own value, else the channel, else the resting default. Going through
   * the setter instead would clear the drawn values off first (crossMerge's replace-the-channel
   * rule) and play the whole roll at the operand's own value.
   *
   * With no channel to compose against, the operation is applied to the resting default AND
   * remembered on the result (Sig#pending, via withPending): as a layer of a binop the same
   * operation is then redone against the value the target event has in force, which is what makes
   * `.set(note(12).add(vel(-0.3)))` mean "0.3 quieter than the note it lands on". Played on its own
   * the channel reads exactly as before.
   */
  _ctlBinop(ctl, other, fn, op = 'op') {
    const note = NOTE_CONTROLS[ctl];
    if (note) {
      const otherSig = bareSig(toSignal(other));
      const current = this.noteChannels[note.key];
      // The channel half of the composition: what an event with no value of its own reads, and what
      // survives onto a later pitch swap (see applyNoteChannels).
      const combined = withPending(
        current instanceof Sig
          ? bareSig(current)._binop(ctl, otherSig, fn, false)
          : composedChannel(otherSig, note.unset, op, fn),
        current, op, fn, otherSig,
      );
      // With no events at all (a bare control signal) there is nowhere for a per-event value to be,
      // and the setter is both correct and the thing that reports .clip()/.swing()'s own errors.
      if (!this.stepsForCycle) return this[ctl](combined);
      const stepsForCycle = composeOnSteps(this.stepsForCycle, otherSig, note.key, note.unset, current, fn, op);
      return this._keepCtl(this._clone({ noteChannels: { ...this.noteChannels, [note.key]: combined }, stepsForCycle }));
    }
    const spec = SAMPLER_CONTROLS[ctl];
    // fit() with no argument carries no number to combine with - it just sets the channel.
    if (other instanceof Sig && other.ctlAuto) return this._samplerOpt(ctl, spec.key, 'auto');
    const otherSig = bareSig(toSignal(other));
    // Ahead of the source the channel is pending (see _samplerOpt) and combines the same way:
    // note("c3").mul(speed(-1)).s("bd") reads as the s("bd").mul(speed(-1)) it means.
    const current = (this.sampler ?? this.samplerPending ?? {})[spec.key];
    // Under its real verb, so linear arithmetic between a constant and a modulator stays a native
    // modulator (see _binopValues): `.begin(0.4).add(begin(rand().mul(0.01)))` is one rand() with
    // moved bounds, not a sum to be polled.
    const combined = withPending(
      current instanceof Sig
        ? bareSig(current)._binop(op, otherSig, fn, LINEAR_OPS.has(op))
        : composedChannel(otherSig, spec.unset, op, fn),
      current, op, fn, otherSig,
    );
    // The repitch channel keeps its note/degree kind, so a later .scale() still reads it right.
    if (spec.key === 'note') combined.pitchKind = current?.pitchKind ?? otherSig.pitchKind ?? 'note';
    return this._samplerOpt(ctl, spec.key, combined);
  }

  /**
   * The LAYER form of the binops: `.add(a, b)`, `.set(a, b)`, ... edit every event once per
   * argument and play all the edits at once. A layer is a chain of pieces, each naming a channel:
   * its own values are the pitch (`note(12)`), a setter adds a channel (`.vel(0.7)`, `.clip(2)`,
   * `.speed(2)`), a sound swaps the sample (`s("hh")`). The binop is the VERB every piece takes -
   * under .add() a bare `.vel(0.7)` is 0.7 louder, under .set() it is exactly 0.7 - unless the
   * piece names its own: a binop chained inside the layer (`note(12).set(vel(0.7))`,
   * `note(2).mul(vel(1.3))`) or a top-level wrapper on the layer's own values (`set(note(30))`,
   * `add(note(12))` - see operatorBuilder). A channel no piece mentions keeps the event's value.
   *
   *   pianoroll().add(note(0).set(vel(0.3).clip(0.5)), note(12).mul(vel(0.7)))
   *   pianoroll().set(note(30).clip(2), add(note(12)).vel(0.7))
   *
   * The first plays each drawn note pinned to velocity 0.3 and half its length, plus its octave at
   * 70% of the drawn velocity; the second plays a c1 twice as long, plus the octave at 0.7. With
   * several arguments each event fans out the way a `,`-stacked operand does; a single layer that
   * carries configuration takes this path too, so `.add(note(12).set(vel(0.7)))` is one voicing.
   *
   * Pieces read the way operands do everywhere: a patterned piece cuts the event where it changes
   * (`add(note("0 7"))` transposes the halves differently), a rest in a piece silences that span, a
   * `,`-stack inside a piece sounds every layer, and the event's own chord cross-products with the
   * layers. "In force" for a verb is the event's own value, else the pattern's channel, else the
   * channel's resting default - the rule `.mul(vel(0.7))` already follows. A verb on a layer of
   * degrees (`add(n(2))`) steps in the scale, as .add(n(2)) does. Values a layer's own events
   * carry (a roll's drawn velocities, an .as("note:vel") field) are pieces too, in the binop's verb.
   *
   * On a sampler the pitch pieces land on the repitch note and a sound piece swaps the sample; a
   * sound piece on a synth pattern has nowhere to land and is skipped with a warning.
   */
  _layers(op, fn, layers) {
    if (!layers.length) throw new Error(`[signal] .${op}() takes one or more arguments, e.g. .${op}(note(12).vel(0.7))`);
    // A control in head position is a trigger plus a channel, never a pitch (see _noteLike).
    if (this.ctl) return this._fromHeadCtl((trigger) => trigger._layers(op, fn, layers));
    // A live source's notes play engine-side and never pass through this pattern (see _binop) -
    // and a layer says things (set the pitch, cut the event) the route's pitch-op chain can't.
    if (this.inputSource?.io === 'midi' || this.midiNotes) {
      warnUser(`[signal] .${op}() with a layer cannot edit the notes of a live source (midi/midikeys) - they play engine-side. Use one plain value there, .add(12) or .note(...)`);
      return this;
    }
    if (!this.stepsForCycle) throw new Error(`[signal] .${op}() with a layer needs a step pattern to edit, e.g. note("c3 e3").${op}(note(12).vel(0.7))`);
    const plans = layers.map((l) => layerPlan(this, toSignal(l), op, fn));
    const stepsForCycle = (cycle) => {
      const out = [];
      for (const s of this.stepsForCycle(cycle)) {
        if (s.value == null) {
          out.push(s);
          continue;
        }
        for (const plan of plans) applyLayer(this, plan, s, cycle, out);
      }
      return out;
    };
    // The kind of pitch the events hold now: what the layers SET them to, if they agree, else what
    // came in (an arithmetic verb keeps the incoming kind, as .add() does).
    const setKinds = new Set(plans.flatMap((p) => p.pieces.filter((x) => x.kind === 'pitch' && x.pending.at(-1).op === 'set').map((x) => x.sig.pitchKind ?? this.pitchKind)));
    const pitchKind = setKinds.size === 1 ? [...setKinds][0] : this.pitchKind;
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta(), pitchKind });
  }

  /**
   * Consumes a control tag in HEAD position - `vel("1!4").s("bd")`, `speed("2").s("bd")`. A control
   * names a CHANNEL and carries no pitch of its own, so its values must not become the pattern's
   * own values: read as notes they'd play MIDI 1 instead of a kick at native speed, and the channel
   * would be dropped entirely. The control's grid is the TRIGGER instead, at the default note, and
   * its values go to the channel it named - so `vel("1!4").s("bd")` is exactly `s("bd").vel("1!4")`.
   *
   * `attach` adds the sound (.s()/.note()/.synth()) in between, because a sampler channel can only
   * be set once the sampler exists; aimed at a synth track it still errors, as .speed() does.
   */
  /**
   * Carries a HEAD control tag across a method that merely adds a channel - .vel(), .clip() - to a
   * derived Sig. No other derivation keeps the tag (see _clone, and bareSig, which strips it so an
   * operand can't route a merge back into itself), and rightly: mapping the VALUES of `i("0 3")`
   * makes something that is no longer the index channel. But a note channel is a second thing said
   * about the same events, and the control is still waiting for its sound - so
   * `i("0 3").vel(0.8).s("dstab")` has to reach .s() with the tag intact. Without this it arrived
   * bare, and .s() read 0 and 3 as PITCHES: the sample played at the pack's first file, transposed
   * down to nothing.
   */
  _keepCtl(out) {
    if (this.ctl) out.ctl = this.ctl;
    if (this.ctlAuto) out.ctlAuto = this.ctlAuto;
    return out;
  }

  _fromHeadCtl(attach) {
    const { ctl, ctlAuto } = this;
    // The channel takes the VALUES alone: no tag (one here would route the setter below straight
    // back into this method) and no track metadata.
    const values = bareSig(this);
    // The trigger takes the grid, at the default note, keeping anything else already chained on -
    // and dropping the tag, which no derived Sig carries. A control with no grid of its own
    // (vel(0.6), speed(sine(…)), bare fit()) has nothing to trigger from, so it takes the
    // one-note-per-cycle grid a note-less synth("X") takes and the channel is sampled at that
    // onset; with a grid, its own steps are the trigger - rests included, like .as("vel").
    const trigger = this.stepsForCycle
      ? withPitchKind(this.mapValue(() => DEFAULT_SYNTH_NOTE), 'note')
      : withPitchKind(note(DEFAULT_SYNTH_NOTE)._clone(this._meta()), 'note');
    const out = attach(trigger);
    return ctlAuto ? out[ctl]() : out[ctl](values);
  }

  /**
   * Value arithmetic on a live note source, carried on the route as one entry of its pitch-op
   * chain (see _binop for why it can't compose over this pattern's values). Each entry keeps the
   * operator's own fn and the right operand as a signal, to be sampled per incoming note at that
   * note's time; a CONSTANT operand additionally records its value, which is what lets the
   * scheduler fold an all-constant chain back into the engine's zero-overhead static route (a
   * plain transpose+scale - for a hardware device that is the difference between playing direct
   * in sclang and looping each note through Node).
   */
  _routeBinop(op, other, fn, inScale = false) {
    // A scale step is never a constant number of semitones (a third is 3 or 4 of them), so an
    // in-scale op can't fold into the route's static transpose - it rides the per-note map.
    const entry = { op, fn, sig: toSignal(other), const: inScale ? null : constantSemitones(other) };
    if (this.midiNotes) {
      return this._clone({ midiNotes: { ...this.midiNotes, pitchOps: [...(this.midiNotes.pitchOps ?? []), entry] } });
    }
    const src = this.inputSource;
    return this._clone({ inputSource: { ...src, pitchOps: [...(src.pitchOps ?? []), entry] } });
  }

  /**
   * A bare `audio("x")` or `bsend`-fed bus reference: a handle on somebody else's output that
   * has not yet been built into a track of its own. Once it carries an instrument, effects or a
   * step pattern it is a track reading a live input and ordinary arithmetic applies again.
   */
  _isBareAudioHandle() {
    return this.inputSource?.io === 'audio'
      && !this.stepsForCycle
      && !this.instrument
      && this.fxChain.length === 0;
  }

  /**
   * `this op x` as an expression (see Expressions, beside constantOf), or null when plain
   * JavaScript is the whole answer. The result still samples in JavaScript wherever it can - the
   * same values, for the editor and for an engine that can't evaluate expressions - and only a
   * signal with audio in it has nothing to sample.
   */
  _exprBinop(op, xs, plain) {
    if (xs.length !== 1) {
      return isConnection(this) || xs.some(isConnection)
        ? this._audioRefuse(`[signal] .${op}() on audio takes one operand at a time, so it is left out`)
        : null;
    }
    const x = xs[0];
    if (isLayer(x) || (x instanceof Sig && x.ctl) || this.inputSource?.io === 'midi' || this.midiNotes) return null;
    if (!wantsExpr(op, this, x)) return null;
    if (!EXPR_OPS.has(op)) return this._audioRefuse(`[signal] .${op}() is not something audio can go through, so it is left out`);
    const node = { k: 'op', op, a: [exprOf(this), exprOf(x)] };
    const out = exprHasSource(node) ? new Sig(() => null, {}) : plain();
    out.expr = node;
    return out;
  }

  /**
   * An operation a connection cannot carry: said on the console, and the handle comes back as it
   * was. A mistake in one modulation is not a reason for the whole evaluation to fail and every
   * other track with it - the connection still plays, at the gain and offset it had.
   */
  _audioRefuse(line) {
    warnPattern(line);
    return this;
  }

  // The binops come with modifiers that say whose events the result plays on (see binopModes):
  // `.add(x)` mixes x's triggers in, `.add.in(x)` keeps this pattern's events, `.add.out(x)` plays
  // on x's events, and `.add.squeeze(x)` fits a cycle of x into each event.
  get add() { return binopModes(this, (sig, xs) => sig._arith('add', xs, ARITHMETIC.add, true)); }
  get sub() { return binopModes(this, (sig, xs) => sig._arith('sub', xs, ARITHMETIC.sub, true)); }
  get mul() { return binopModes(this, (sig, xs) => sig._arith('mul', xs, ARITHMETIC.mul, true)); }
  get div() { return binopModes(this, (sig, xs) => sig._arith('div', xs, ARITHMETIC.div, true)); }
  get mod() { return binopModes(this, (sig, xs) => sig._arith('mod', xs, ARITHMETIC.mod, false)); }
  /**
   * The binop that REPLACES: `.set(x)` puts x's values where this pattern's were, keeping this
   * pattern's rhythm (cut where x changes, as every operand cuts), and `.set(vel(0.5))` puts 0.5 on
   * the velocity channel. Its reason to exist is the layer form shared by all the binops - see
   * _layers - where it is the verb that pins a channel: `.add(note(12).set(vel(0.7)))` is the
   * octave AT 0.7, where `.add(note(12).vel(0.7))` is the octave 0.7 louder.
   */
  get set() { return binopModes(this, (sig, xs) => sig._arith('set', xs, ARITHMETIC.set, false)); }

  /**
   * The pitch-returning arithmetic (add/sub/mul/div/mod) on top of _binop. A DEGREE operand -
   * `n(2)`, `n("<0 2 -1>")` - names its unit: scale steps. On a pattern that already holds absolute
   * notes (a pianoroll, anything past .scale()/.sc(), a live source) the whole operation then
   * happens in scale degrees rather than semitones: .add(n(2)) walks each note up two scale tones
   * the way .add(2) walks it up two semitones, .mod(n(7)) folds a line into one in-key octave. On a
   * degree pattern the numbers ARE steps already, so nothing changes. The rewrite happens once,
   * here, so every path under _binop (values, sampler repitch channel, live-route pitch ops) steps
   * the same way; the comparisons return 1/0 rather than a pitch, so they stay on _binop as-is.
   */
  _arith(op, xs, fn, linear) {
    // A NOTE operand on a pattern of degrees - `n("0 2 4").add(note(12))` - is semitones: the
    // degrees become notes in the key first (the setscale() one, as .sc() reads it), then the
    // operation happens on those, so .add(note(12)) is an octave whatever the scale.
    if (this.pitchKind === 'degree' && !this._holdsNotes() && xs.some((x) => x instanceof Sig && x.pitchKind === 'note' && !x.ctl)) {
      return this.sc()._arith(op, xs, fn, linear);
    }
    // Several operands, or one that carries configuration or a verb of its own, are LAYERS (see
    // _layers). A bare value or a bare control is the one-operand arithmetic below. .set() has no
    // one-operand arithmetic to speak of - replacing values IS the one-layer edit - so everything
    // but a bare control (which .set() aims at its channel, like every binop) goes the layer way.
    // A bare audio handle is a CONNECTION, not a series of values - it samples to null, so
    // ordinary arithmetic on it would compose over nothing. Scaling and offsetting it are still
    // meaningful though, and they are what `.param("phase", audio("mod").mul(0.5))` needs, so
    // they are carried on the handle and become a gain and an offset in the graph.
    const asExpr = this._exprBinop(op, xs, () => this._arithPlain(op, xs, fn, linear));
    if (asExpr) return withUnit(asExpr, this, ...xs);
    return withUnit(this._arithPlain(op, xs, fn, linear), this, ...xs);
  }

  _arithPlain(op, xs, fn, linear) {
    const x = xs[0];
    if (xs.length !== 1 || isLayer(x) || (op === 'set' && !isBareControl(x))) return this._layers(op, fn, xs);
    const inScale = x instanceof Sig && x.pitchKind === 'degree' && this._holdsNotes();
    return this._binop(op, x, inScale ? this._degreeStep(fn) : fn, linear, inScale);
  }
  /**
   * Each value moved to the nearest of a set: `.snap([1, 2, 3, 4, 6, 8])`, or the set in mini
   * notation, its values stacked with commas: `.snap("1,2,4,8")`. A pattern of sets changes as it
   * goes: `.snap("<[1,2,4,8] [1,3,6]>")`. A set written with a unit ("2x", "100hz") is in it.
   *
   *   .param("Op 2 Ratio", sine.range("1x", "8x").snap([1, 2, 3, 4, 6, 8]))
   */
  snap(set) {
    const fixed = snapSet(set);
    if (fixed && !fixed.values.length) {
      warnUser('[signal] .snap() has no numbers to snap to - give it a list, e.g. .snap([1, 2, 4]). The values are left as they were.');
      return this;
    }
    let out;
    if (fixed && (this.expr || isNativeMod(this) || isConnection(this))) {
      // On the engine, per sample: the lowest value, then a step up at each midpoint.
      const v = fixed.values;
      out = null;
      for (let i = 0; i + 1 < v.length; i++) {
        const step = this.gte((v[i] + v[i + 1]) / 2).mul(v[i + 1] - v[i]);
        out = out ? out.add(step) : step;
      }
      out = out ? out.add(v[0]) : this.mul(0).add(v[0]);
    } else if (fixed) {
      out = this.mapValue((x) => (typeof x === 'number' ? nearestOf(fixed.values, x) : x));
    } else {
      const setSig = set instanceof Sig ? set : mini(String(set));
      const setAt = (pos, t, cps) => {
        const cycle = Math.floor(pos);
        const steps = setSig.stepsForCycle?.(cycle);
        if (!steps) {
          const one = setSig.sample(t, cps, pos);
          return typeof one === 'number' ? [one] : [];
        }
        const at = pos - cycle;
        return steps.filter((st) => st.start <= at && at < st.end && typeof st.value === 'number').map((st) => st.value);
      };
      const snapAt = (x, values) => (typeof x === 'number' && values.length ? nearestOf(values, x) : x);
      out = new Sig(
        (t, cps, pos = t * cps) => snapAt(this.sample(t, cps, pos), setAt(pos, t, cps)),
        {
          ...this._meta(),
          stepsForCycle: this.stepsForCycle
            ? (cycle) => this.stepsForCycle(cycle).map((st) => (st.value == null ? st : { ...st, value: snapAt(st.value, setAt(cycle + st.start)) }))
            : null,
        },
      );
    }
    out.unit = this.unit ?? (fixed ? fixed.unit : unitOfValue(set));
    return out;
  }

  round() { return this._unop('round', Math.round); }
  abs() { return this._unop('abs', Math.abs); }
  floor() { return this._unop('floor', Math.floor); }
  ceil() { return this._unop('ceil', Math.ceil); }
  /** Bounds each value into [lo, hi]. Both bounds take patterns/signals, like every other control. */
  clamp(lo, hi) {
    const floorPlain = () => this._binop('clamp', lo, (a, b) => Math.max(a, b), false);
    const floor = this._exprBinop('max', [lo], floorPlain) ?? floorPlain();
    const ceilPlain = () => floor._binop('clamp', hi, (a, b) => Math.min(a, b), false);
    return withUnit(floor._exprBinop('min', [hi], ceilPlain) ?? ceilPlain(), this, lo, hi);
  }

  /** A comparison: 1 where it holds, 0 where it doesn't. */
  _compare(op, xs, fn) {
    const plain = () => this._binop(op, xs[0], fn, false);
    return this._exprBinop(op, xs, plain) ?? plain();
  }

  get gte() { return binopModes(this, (sig, xs) => sig._compare('gte', xs, (a, b) => (a >= b ? 1 : 0))); }
  get gt() { return binopModes(this, (sig, xs) => sig._compare('gt', xs, (a, b) => (a > b ? 1 : 0))); }
  get lte() { return binopModes(this, (sig, xs) => sig._compare('lte', xs, (a, b) => (a <= b ? 1 : 0))); }
  get lt() { return binopModes(this, (sig, xs) => sig._compare('lt', xs, (a, b) => (a < b ? 1 : 0))); }
  get eq() { return binopModes(this, (sig, xs) => sig._compare('eq', xs, (a, b) => (a === b ? 1 : 0))); }
  get neq() { return binopModes(this, (sig, xs) => sig._compare('neq', xs, (a, b) => (a !== b ? 1 : 0))); }

  /**
   * `n("0 1 2 3").when("1 0", x => x.add(12))` - applies `fn` to this pattern wherever `cond` is
   * truthy (nonzero). Where cond is falsy (including rests) the original pattern plays.
   *
   * The condition is READ BY THE INCOMING EVENTS: it is sampled at the onsets the pattern
   * already has, and never contributes triggers of its own, whether or not it has a grid.
   * So the events decide how finely it can change -
   *
   *   s("breaks:197").fit().seg(8).when(rand().gte(0.5), x => x.flip(1))  // eight coins a bar
   *   s("breaks:197").fit().when(rand().gte(0.5), x => x.flip(1))         // one a bar
   *   s("bd").when("1 0 1 0", x => x.mul(speed(-1)))                      // ONE hit, decided once
   *
   * (Structure the callback adds is still structure - `x => x.ply(4)` retriggers as it says.)
   *
   * Controls the callback set switch WITH the condition - sampler config and velocity per onset,
   * and the channel strip (.gain()/.postgain()/.pan()/.width()/.o()/.dry()) as a streamed value - so
   * `.when(rand().gte(0.99), x => x.pan(0.49))` moves the hats that one bar in a hundred and
   * leaves `.pan(-0.49)` playing the rest. A strip control only the callback sets returns to its
   * neutral default (pan 0, gain 1, ...) where the condition is falsy.
   *
   * What can't be switched stays unconditional: the chain (.synth()/.fx()), .param() signals,
   * whose "off" state would be an unknown plugin value to revert to rather than a named one, and
   * a strip control a Tier-2 modulator drives (.gain(env()) - the engine runs that natively,
   * mapped onto the control). Put those inside the pattern you pass in, not inside the callback.
   */
  /**
   * `.sometimes(0.3, x => x.flip(1))` - applies `fn` at a share of the pattern's events, chosen
   * at random: three in ten here, one in two for `.sometimes(fn)` with no share given. It is
   * `.when(rand().lt(share), fn)` with the coin already tossed - every `.sometimes()` in a
   * document draws its own rand(), so two of them on one track fire independently, and like
   * every rand() the draws are the same on every play of the same document.
   *
   * The share is read at the pattern's own events, like any .when() condition, and can be a
   * pattern itself (`.sometimes("<0.1 0.9>", …)`). To make two `.sometimes()` calls agree -
   * a flip on the hats exactly where the kick drops out - give both the same `{ seed }`.
   */
  sometimes(share, fn, opts = {}) {
    // `.sometimes(fn)` - the share left out, a coin toss.
    if (typeof share === 'function') { opts = fn ?? {}; fn = share; share = 0.5; }
    if (typeof fn !== 'function') throw new Error('[signal] .sometimes() takes a share and a callback: .sometimes(0.3, x => x.flip(1))');
    const seed = opts && typeof opts === 'object' && opts.seed != null ? { seed: opts.seed } : {};
    return this.when(rand(seed).lt(share ?? 0.5), fn);
  }

  when(cond, fn) {
    const condSig = toSignal(cond);
    const transformed = fn(this);
    if (!(transformed instanceof Sig)) throw new Error('[signal] .when() callback must return a pattern');
    const truthy = gateOn; // a condition is a gate, read as .mask()/.struct()/.hold() read one

    const sample = (t, cps, pos) => (truthy(condSig.sample(t, cps, pos)) ? transformed : this).sample(t, cps, pos);

    // Where the condition is READ, in cycle time: at the incoming events, always. The pattern
    // arriving from OUTSIDE the .when() owns the structure, and the condition is sampled on its
    // onsets even when the condition has a grid of its own - nothing written inside a .when() can
    // introduce a trigger the pattern didn't already have. So .seg(8).when(rand().gte(0.5), ...)
    // reads a fresh coin per eighth because the eighths are there to read it on, and
    // s("bd").when("1 0 1 0", ...) is still ONE hit, deciding once, rather than four.
    //
    // Spans run onset to onset (with a filler from 0 to the first), and neighbors that agree -
    // same truthiness, same condition atom - merge rather than split, so a callback that lengthens
    // events (.slow(2)) isn't chopped back up at boundaries where nothing changed. The atom read at
    // each onset rides along on the span, so the "<0 1>" currently choosing lights up in the editor
    // alongside the notes it gates.
    const locKey = (locs) => locs.map((l) => (Array.isArray(l) ? l.join(':') : String(l))).join('|');
    const condStepsAt = (cycle, own = this.stepsForCycle ? this.stepsForCycle(cycle) : null) => {
      // Real onsets only: a rest is not an event, and a continuation ("_", "@") is the same event
      // still sounding, so neither is an instant at which the condition gets to change its mind.
      const onsets = [
        ...new Set([0, ...(own ?? []).filter((s) => s.value != null && !s.cont).map((s) => s.start)]),
      ]
        .filter((x) => x >= 0 && x < 1)
        .sort((a, b) => a - b);
      const out = [];
      for (let k = 0; k < onsets.length; k++) {
        const start = onsets[k];
        const end = onsets[k + 1] ?? 1;
        const ev = readEvent(condSig, cycle + start);
        const key = locKey(ev.locs);
        const prev = out[out.length - 1];
        if (prev && truthy(prev.value) === truthy(ev.value) && prev.key === key) {
          prev.end = end;
          continue;
        }
        out.push({ start, end, value: ev.value, key, ...(ev.locs.length ? { locs: ev.locs } : {}) });
      }
      return out;
    };

    // The condition read in CYCLE time, exactly the way the step grid below reads it: the per-onset
    // controls have to flip on the same events the notes do, and an LFO/rand condition sampled in
    // real seconds (as sample() above does) would disagree with the grid it just gated.
    const condAtCycle = (cyclePos) => {
      const cycle = Math.floor(cyclePos);
      const phase = cyclePos - cycle;
      const c = fillCondGaps(condStepsAt(cycle)).find((x) => phase >= x.start && phase < x.end);
      return c ? c.value : null;
    };

    const stepsForCycle = this.stepsForCycle
      ? (cycle) => {
          const out = [];
          // Each side is read once for the cycle, however many spans the condition cuts it into.
          const own = this.stepsForCycle(cycle);
          let changed = null;
          const stepsOf = (branch) => (branch === this ? own : (changed ??= branch.stepsForCycle(cycle)));
          for (const c of fillCondGaps(condStepsAt(cycle, own))) {
            const branch = truthy(c.value) ? transformed : this;
            if (!branch.stepsForCycle) continue;
            // The condition atom currently selecting here (a "<0 1>" pick) lights up alongside the
            // note it gates - its span rode in on the cond step (empty for a synthesized gap fill).
            const condLocs = stepLocs(c);
            for (const s of stepsOf(branch)) {
              const start = Math.max(s.start, c.start);
              const end = Math.min(s.end, c.end);
              if (start < end) {
                out.push(withLocs({ ...s, start, end }, condLocs));
              }
            }
          }
          return out;
        }
      : null;

    // Track metadata comes from the transformed side - fn may have added an .fx(); that applies
    // unconditionally, since a plugin can't come and go per step (turn one in and out with
    // .wet("Name", ...) instead). What the scheduler reads as a VALUE is the exception: the
    // per-onset controls (see condSwitchMap), the channel strip (see condSwitchChannel) and the
    // plugin parameters (see condSwitchParams) all switch with the condition.
    const switched = (before, after, skip) => condSwitchMap(before, after, condAtCycle, truthy, skip);
    return new Sig(sample, {
      stepsForCycle,
      ...transformed._meta(),
      paramSignals: condSwitchParams(this.paramSignals, transformed.paramSignals, condAtCycle, truthy),
      channel: condSwitchChannel(this.channel, transformed.channel, condAtCycle, truthy),
      noteChannels: switched(this.noteChannels, transformed.noteChannels),
      // Only when the callback's result is still a sampler pattern - a callback that swapped the
      // track for a synth one has no channels to switch, and must not be handed a sampler back.
      ...(transformed.sampler ? { sampler: switched(this.sampler, transformed.sampler) } : {}),
    });
  }

  /** Envelope curve (see env()): negative = exponential-ish scoop, 0 = linear, positive = bulge. */
  curve(c) {
    if (this.envIR) return withEnvIR({ ...this.envIR, curve: toBound(c) });
    throw new Error('[signal] .curve() only applies to env() signals');
  }

  /**
   * `seq("0 . . 0").env({ attack: 0.005, decay: 0.25, sustain: 0 })` - an env() gated by this
   * rhythm's hits instead of the track's notes: the gate opens at each hit's onset and closes at
   * the end of its step. Same options, defaults and composition as env(); a hit is what strikes a
   * Trigger (see rhythmHit). The engine runs it natively, gated by the hits the scheduler sends
   * with the lookahead, as it sends notes (see Scheduler#_scheduleEnvHits).
   */
  env(opts = {}) {
    const ir = env(opts != null && typeof opts === 'object' && !(opts instanceof Sig) ? opts : {}).envIR;
    if (typeof this.stepsForCycle !== 'function') {
      warnUser('[signal] .env() needs a rhythm to open it - seq(), steps(), n() or a mini string like "x . x x". '
        + 'This one has no steps, so the envelope rests at its floor.');
      return withEnvIR({ ...ir, hits: NO_HITS, hitsPitched: false });
    }
    return withEnvIR({ ...ir, hits: this, hitsPitched: rhythmPitched(this) });
  }

  /**
   * Sample-and-hold: `rand().hold("1*8")` samples this signal at each truthy onset of the
   * trigger pattern and holds the value until the next one - the stepped-random ("sandy") use
   * case, but synced to any rhythm you like. Works on any sampleable signal.
   *
   * Naked `.hold()` (no argument) discretizes the signal against its OWN structure: if it already
   * has a step grid (a pattern), it re-samples the value at each of its onsets; if it's a bare
   * continuous signal (rand()/sine()/a cc), it takes one value per cycle at the cycle boundary -
   * the universal "freeze this continuous thing into once-per-cycle updates" operator.
   */
  hold(trig) {
    const truthy = gateOn; // a trigger pattern is a gate, like .mask()/.struct()'s
    let trigSig;
    if (trig === undefined) {
      // Naked: trigger on this signal's own onsets (every non-rest step), or once per cycle when it
      // has no structure of its own. The trigger's values are all 1 so every onset counts (a "0"
      // step is still an onset here - we're borrowing timing, not gating on the held value).
      const base = this.stepsForCycle;
      trigSig = new Sig(() => 1, {
        stepsForCycle: base
          ? (cycle) => base(cycle).filter((s) => s.value != null && !s.cont).map((s) => ({ start: s.start, end: s.end, value: 1, loc: s.loc }))
          : (cycle) => [{ start: 0, end: 1, value: 1 }],
      });
    } else {
      trigSig = toSignal(trig);
      if (!trigSig.stepsForCycle) {
        throw new Error('[signal] .hold() needs a step pattern of triggers, e.g. .hold("1*8") - or call it bare, .hold(), to freeze one value per cycle');
      }
    }

    // Most recent trigger onset at or before cyclePos (bounded lookback for sparse patterns).
    const lastOnset = (cyclePos) => {
      const from = Math.floor(cyclePos);
      for (let cycle = from; cycle >= from - 16; cycle--) {
        const onsets = trigSig
          .stepsForCycle(cycle)
          .filter((s) => truthy(s.value))
          .map((s) => cycle + s.start)
          .filter((p) => p <= cyclePos + 1e-9);
        if (onsets.length) return Math.max(...onsets);
      }
      return null;
    };

    const sample = (t, cps, pos) => {
      const cyclePos = pos ?? t * cps;
      const onset = lastOnset(cyclePos);
      if (onset == null) return this.sample(t, cps, pos);
      // Convert the onset cycle back to seconds using the current cps - exact for constant
      // tempo, a close approximation for a recent onset under a tempo signal.
      return this.sample(t - (cyclePos - onset) / cps, cps, onset);
    };

    // Steps span trigger-to-trigger; values read in cycle-time (cps=1) - same caveat as _binop for
    // real-seconds sources like LFOs; the sample() path above is always exact. Reading through
    // readEvent (rather than a bare sample) brings the source atom's highlight spans along, so a
    // held pattern lights the value it froze alongside the trigger that froze it.
    const stepsForCycle = (cycle) => {
      const steps = trigSig
        .stepsForCycle(cycle)
        .filter((s) => truthy(s.value))
        .sort((a, b) => a.start - b.start);
      return steps.map((s, i) => {
        const ev = readEvent(this, cycle + s.start);
        const locs = joinLocs(ev, s);
        return {
          start: s.start,
          end: steps[i + 1]?.start ?? 1,
          value: ev.value,
          ...(locs.length ? { locs } : {}),
          loc: s.loc,
        };
      });
    };

    return new Sig(sample, { stepsForCycle, ...this._meta() });
  }

  /**
   * `.seg(8)` - re-reads this pattern on an even grid of n steps per cycle (also spelled
   * `segment`). Each step is a fresh event holding whatever this pattern is worth at that
   * instant, so it's the operator that gives a *structureless* signal structure: `rand().seg(8)`
   * is eighth-note stepped random, `s("breaks:19").fit().begin(irand(8).seg(8).div(8))` fires
   * eight random slice starts per bar, and `s("breaks:19").fit().seg(16)` chops the break itself
   * into sixteen retriggers. On a pattern that already has steps it re-quantizes onto the grid
   * (each grid point takes the value sounding there; anything falling between grid points is
   * skipped) - `n("0 1 2 3").seg(2)` plays "0 2".
   *
   * `n` may be patterned: `.seg("<8 16>")` alternates bar by bar, and `.seg("4 8")` reads as the
   * windowed rate `"1*[4 8]"` does - a 4-per-cycle grid across the first half, 8-per-cycle across
   * the second. Any signal works, not just a step pattern: a gridless one (`macro1.range(2, 16)`,
   * `irand(8)`) is read once per cycle. Sample-and-hold against an arbitrary rhythm rather than an
   * even grid is `.hold()`, which this is the evenly-spaced shorthand for.
   */
  seg(n) {
    const out = isLiveSource(this) ? this._segLive(n) : this.hold(segTrigger(n));
    const nSig = n instanceof Sig ? n : typeof n === 'number' ? null : toSignal(n);
    out.stepCount = nSig ? (typeof nSig.constVal === 'number' ? nSig.constVal : nSig) : n;
    return out;
  }

  // .seg() of a LIVE source - a button, a knob, pads, a midicc(), a macro, or arithmetic on one -
  // whose value changes in real time, after the scheduler may already have sent the steps ahead of
  // it. A change lands on the first step of the grid not yet sent (the rule a live button's press
  // follows as a rhythm, see triggers.mjs): each step keeps the value it was sent with, and a read
  // of a step already sent answers what was sent. Steps are "sent" by the reads that send: every
  // sample() (the polled controls - a .bus() amount, a .gain()) and a scheduler's read of its
  // window. `n` is read once a cycle, at its start.
  _segLive(n) {
    const nSig = toSignal(n);
    const gridAt = (pos) => {
      const c = Math.floor(pos);
      const g = Math.round(Number(nSig.sample(c, 1, c)));
      return g >= 1 ? g : null;
    };
    let changes = []; // { at, v }: the value from position `at` on, in landing order
    let sent = -Infinity; // the start of the last step a sending read asked for
    let sentGrid = 16;
    const same = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
    const look = (pos, t, cps, sending) => {
      const g = gridAt(pos);
      if (!g) return null;
      const at = Math.floor(pos * g + 1e-9) / g;
      // The transport went back (a seek, a restart): nothing ahead of it has been sent.
      if (sending && at < sent - 1) {
        changes = [];
        sent = -Infinity;
      }
      const v = this.sample(t, cps, pos);
      const last = changes[changes.length - 1];
      if (!last) changes.push({ at: -Infinity, v });
      else if (!same(v, last.v)) {
        const next = sent === -Infinity ? -Infinity : sent + 1 / sentGrid;
        changes.push({ at: sending ? Math.max(at, next) : next, v });
        if (changes.length > 64) changes.shift();
      }
      if (sending && at > sent) {
        sent = at;
        sentGrid = g;
      }
      let found = changes[0];
      for (const ch of changes) if (ch.at <= at + 1e-9) found = ch;
      return found.v;
    };
    const sample = (t, cps, pos) => look(pos ?? t * cps, t, cps, true);
    const stepsForCycle = (cycle) => {
      const g = gridAt(cycle);
      if (!g) return [];
      const win = schedulingWindow();
      const from = win ? win.posAt(win.from) : null;
      const to = win ? win.posAt(win.to) : null;
      const out = [];
      for (let i = 0; i < g; i++) {
        const pos = cycle + i / g;
        const sending = win !== null && pos >= from - 1e-9 && pos < to;
        out.push({ start: i / g, end: (i + 1) / g, value: look(pos, pos, 1, sending) });
      }
      return out;
    };
    return new Sig(sample, { stepsForCycle, ...this._meta() });
  }

  /** The long spelling of `.seg()`. */
  segment(n) {
    return this.seg(n);
  }

  /**
   * Reads the pattern's steps as the bits of a looping shift register: one value per step of the
   * cycle's step grid, rests included, from 0 to 1 - the window of the current step and the n-1
   * steps before it (wrapping round the cycle) read as a binary number, the current step as its
   * most significant bit, divided by 2^n - 1. A step is a 1 when an event starts in it whose
   * value is not a rest, 0 or false. Each value is the one before it halved, plus the new step's
   * bit on top: runs of rests fall away step by step, and a hit leaps up.
   *
   * `n` may be patterned; it is read once a cycle, at its start. The grid is the fewest equal
   * steps every event's start and end falls on - steps("x . x x . . x .") reads as eight.
   */
  bits(n = 8) {
    if (!this.stepsForCycle) {
      throw new Error('[signal] .bits() needs a step pattern, e.g. steps("x . x x . . x .").bits()');
    }
    const nSig = toSignal(n);
    const widthAt = (cycle) => {
      const v = Math.round(Number(nSig.sample(cycle, 1, cycle)));
      return Number.isFinite(v) ? Math.max(1, v) : 8;
    };
    const base = this.stepsForCycle;
    const sized = this.gridSize ?? null; // a row of cells knows its count even when it is all rests
    const stepsForCycle = (cycle) => {
      const src = (base(cycle) ?? []).filter((s) => !s.cont);
      const count = sized?.() ?? stepGridOf(src);
      if (!count) return [];
      const width = widthAt(cycle);
      const on = new Array(count).fill(0);
      const from = Array.from({ length: count }, () => []);
      for (const s of src) {
        const i = Math.floor(s.start * count + 1e-9);
        if (i < 0 || i >= count) continue;
        if (isBitOn(s.value)) on[i] = 1;
        from[i].push(s);
      }
      const top = 2 ** width - 1;
      return registerWords(on, width).map((word, i) => withLocs({ start: i / count, end: (i + 1) / count, value: word / top }, ...from[i]));
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Binary digit `k` of each value from 0 to 1, as 0 or 1 - `k` 1 the most significant. A
   * shiftreg()'s value is its register as a binary fraction, so `.bit(1)` is the step it is on and
   * `.bit(2)` the step before: gates pulled off one register. `k` may be patterned.
   */
  bit(k) {
    if (typeof k === 'number' && !(Number.isInteger(k) && k >= 1)) warnUser(`[signal] .bit(k) reads digit k from 1 (the most significant) - got ${k}`);
    return this._binop('bit', k, bitOf, false);
  }

  /**
   * Loops a band of cycles forever: `.rib(14, 2)` plays cycles 14 and 15 over and over (a
   * ribbon). A query for cycle position `c` is remapped to `time + ((c - time) mod length)` -
   * exact via Frac, so a moment reached two different ways samples identically (deterministic
   * randoms stay put). Handy for freezing a good couple of bars, or looping a short window of a
   * deterministic random signal - `irand(8).rib(0, 2)` is a repeating 2-cycle random melody.
   *
   * Both arguments may be signals/patterns, sampled at the OUTER (pre-remap) cycle position so the
   * band can move: `.rib("<0 8>", 2)` loops cycles 0-1 for a while, then jumps to loop 8-9. A REST
   * in either argument is SILENCE - `.rib("<29 ~ 29 34>", 1)` plays nothing on its second bar -
   * which is what a rest means in every other control. An ill-defined band (a non-finite start, a
   * zero or negative length) is a bad value rather than an absence, so it falls through as the
   * identity and plays straight rather than dividing by zero.
   *
   * A FRACTIONAL length loops a sub-cycle window: `.rib(14, 0.5)` plays the first half of cycle 14
   * twice per measure. The grid is remapped phase-aware (not floored to a whole source cycle) so the
   * notes the scheduler triggers stay in lock-step with sample()'s continuous remap.
   *
   * Every control set BEFORE the .rib() loops with it - sampler config, vel/clip, gain/pan/dry,
   * .param() signals - so `.begin(irand(16).div(16)).rib(29, 1)` freezes cycle 29's random begins
   * into a repeating bar. Controls chained after the .rib() stay outside the loop and keep
   * evolving. Native engine-side modulators (lfo()/env()/cc()) can't be remapped and run free.
   *
   * Randomness is a function of time and this is a remap of time, so ribbing INSIDE a control means
   * the same as ribbing outside it: `.begin(irand(16).div(16).rib(29, 1))` freezes the same sixteen
   * begins as the line above (see remapEventAt). The two spellings differ only in what ELSE loops -
   * the outer one takes the notes and every other channel with it, the inner one just that control.
   */
  rib(time, length) {
    const timeSig = toSignal(time);
    const lenSig = toSignal(length);
    // Constant args get validated up front with a helpful error; patterned args can't be checked
    // statically (they're guarded per-query in remap instead).
    if (
      timeSig.constVal !== undefined &&
      lenSig.constVal !== undefined &&
      (!Number.isFinite(timeSig.constVal) || !(lenSig.constVal > 0))
    ) {
      throw new Error('[signal] .rib(time, length) takes a start cycle and a positive length in cycles, e.g. .rib(14, 2)');
    }
    // Remap an absolute cycle position into the loop band [t0, t0+len). t0/len are sampled at the
    // outer position c so patterned args shift the band over time. Frac keeps whole-cycle bands
    // landing exactly on integer cycles (no float drift into the neighbor).
    //
    // Two ways an argument can fail to name a band, kept deliberately apart. A REST ("~") is an
    // absence - there is no band here, so nothing sounds - and returns null, the rest every reader
    // in this file already understands. A BAD VALUE (a non-finite start, a zero or negative length)
    // is a value that can't be used, and falls through as the identity so the pattern plays straight
    // rather than dividing by zero. Collapsing the two would make `~` mean "play unlooped".
    const remap = (c) => {
      const t0Raw = timeSig.sample(c, 1, c);
      const lenRaw = lenSig.sample(c, 1, c);
      if (t0Raw == null || lenRaw == null) return null; // a rest in the band -> silence
      const t0 = Number(t0Raw);
      const len = Number(lenRaw);
      if (!Number.isFinite(t0) || !(len > 0)) return c; // ill-defined band -> identity (play straight)
      return Frac.fromNumber(c).sub(t0).mod(len).add(t0).toNumber();
    };
    // The band's own atoms, read at the OUTER position like remap reads their values. A patterned
    // time/length lights alongside the events it moved - the per-onset half of what ribMergeArg
    // folds into the grid. crossMerge takes locs from whichever path the control travels, ONE of
    // the two, so a reader that returned only the source's spans would leave the "<29 34>" dark.
    const bandLocs = (c) => [
      ...(timeSig.stepsForCycle ? readEvent(timeSig, c).locs : []),
      ...(lenSig.stepsForCycle ? readEvent(lenSig, c).locs : []),
    ];
    // A per-onset reader (Sig#eventAt - irand()/choose() and anything built from them) is part of a
    // signal's read contract, not an optimization: crossMerge branches on it, and a signal that
    // loses it stops being read at each event and gets its phase-0 draw stamped across the whole
    // bar instead. rib only MOVES time, so the reader survives through the same remap that sample()
    // uses - for the carried control channels below AND for rib's own return value, which is what
    // makes `.begin(irand(16).div(16).rib(29, 1))` draw per note like its outer-rib spelling.
    const remapEventAt = (sig) =>
      sig.eventAt
        ? (cyclePos) => {
            const rc = remap(cyclePos);
            const locs = bandLocs(cyclePos);
            if (rc == null) return { value: null, locs };
            const ev = sig.eventAt(rc);
            return withLocs(ev, locs);
          }
        : null;
    // The grid is built phase-aware (remapGrid): each output cycle is walked in sub-windows split at
    // the loop-band wraps, so a fractional band loops within the cycle exactly as sample() does. For
    // a whole-cycle band this collapses to one window = one source cycle (the old fast path).
    let stepsForCycle = this.stepsForCycle
      ? (cycle) => remapGrid(cycle, this.stepsForCycle, timeSig, lenSig)
      : null;
    // rib re-times WHICH cycle sounds, so it affects the MIDI notes: a patterned time/length is
    // combined into the trigger (crossMerge) so its edges retrigger and its live atom lights
    // alongside the note (highlighting). A constant arg has no step structure, so crossMerge no-ops
    // it - only a patterned band changes anything. A resting arg passes the note through rather than
    // dropping it (crossMerge drops on a control rest), matching remap's play-straight fallback.
    if (stepsForCycle) {
      stepsForCycle = ribMergeArg(stepsForCycle, timeSig);
      stepsForCycle = ribMergeArg(stepsForCycle, lenSig);
    }
    const sample = (t, cps, pos) => {
      const c = pos ?? t * cps;
      const rc = remap(c);
      return rc == null ? null : this.sample(rc / cps, cps, rc); // resting band -> nothing sounds
    };
    // rib re-times WHICH cycle sounds, and the scheduler samples sampler config, note channels,
    // the channel strip and generic params at OUTPUT positions - so every carried control signal
    // must loop with the notes, or .begin(irand(16)).rib(29, 1) would keep drawing fresh begins
    // while the note grid repeats. Constants are position-independent, and engine-side IR signals
    // (native LFO/env/CC) run on the server's clock where a cycle remap can't reach - both pass
    // through untouched. Controls chained AFTER the .rib() stay outside the loop as before.
    const remapSig = (sig) => {
      if (!(sig instanceof Sig) || sig.constVal !== undefined || sig.lfoIR || sig.envIR || sig.ccIR) return sig;
      return new Sig(
        (t, cps, pos) => {
          const c = pos ?? t * cps;
          const rc = remap(c);
          return rc == null ? null : sig.sample(rc / cps, cps, rc);
        },
        {
          ...(sig.stepsForCycle ? { stepsForCycle: (cycle) => remapGrid(cycle, sig.stepsForCycle, timeSig, lenSig) } : {}),
          ...(sig.eventAt ? { eventAt: remapEventAt(sig) } : {}),
        },
      );
    };
    const remapObj = (obj) => obj && Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, remapSig(v)]));
    // paramSignals holds { slot, name, sig } entries rather than bare Sigs (see the constructor).
    const remapParams = (obj) => obj && Object.fromEntries(
      Object.entries(obj).map(([k, e]) => [k, { ...e, sig: remapSig(e.sig) }]));
    return new Sig(sample, {
      stepsForCycle,
      eventAt: remapEventAt(this),
      ...this._meta(),
      sampler: remapObj(this.sampler),
      samplerPending: remapObj(this.samplerPending),
      noteChannels: remapObj(this.noteChannels),
      channel: remapObj(this.channel),
      paramSignals: remapParams(this.paramSignals),
    });
  }

  // -------------------------------------------------------------------------------------------
  // Randomised / structural combinators. Each rebuilds the step grid and routes
  // sample() through it (sampleViaSteps), so the two stay in lock-step; randomness is a
  // deterministic hash of cycle+onset (rng2), so re-queries and the highlighter always agree.
  // -------------------------------------------------------------------------------------------

  /**
   * Randomly drops notes: `.degrade(0.3)` silences each event with 30% probability (default
   * 0.5). The choice is deterministic per cycle+onset, so the scheduler
   * and the editor's highlighter agree and a bar replays the same each time it comes round. The
   * mini-notation `?` postfix (`"4?0.3"`) is the same operation written inside a pattern string.
   * Independent .degrade()s decorrelate on their own (each takes its own build-time seed, like
   * choose()/irand()); pass `seed` only to pin a particular one - two .degrade()s given the same
   * explicit seed deliberately drop the same events, which is how you gate two patterns together.
   */
  degrade(prob = 0.5, seed = null) {
    if (!this.stepsForCycle) {
      throw new Error('[signal] .degrade() needs a step pattern, e.g. n("0 1 2 3").degrade(0.3)');
    }
    // The probability is a control like any other and may be patterned - `.degrade("<0 0.4>")`
    // thins every other bar - read at each event's own onset. A resting/non-numeric probability
    // drops nothing.
    const probSig = toSignal(prob);
    // An explicit seed keeps its historical hash (seed + 1, so the default 0 isn't the bare 0);
    // omitted, it comes off the shared counter, out of reach of anything hand-written.
    const hashSeed = seed == null ? nextAutoSeed() : Number(seed) + 1;
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) =>
      base(cycle).map((s) => {
        if (s.value == null) return s;
        const p = Number(probSig.sample(cycle + (s.start + s.end) / 2, 1));
        return Number.isFinite(p) && rngAtPos(cycle, s.start, hashSeed) < p ? { ...s, value: null } : s;
      });
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Gates this pattern with a boolean one WITHOUT touching its rhythm (a mask): an event
   * whose onset falls where the mask is off becomes a rest, and one still ringing when the mask
   * closes stops there. Nothing retriggers and nothing is subdivided - which is the whole
   * difference from gating with a control, since `.vel("1 1 ~ 1")` cuts the events it covers into
   * its own steps and re-strikes each one.
   *
   *   hats: pianoroll("hats").synth("XO").mask("<1@7 0>")   // drops out every eighth bar
   *   s("hh*16").mask("1 0 1 1")                            // hats in three quarters of the bar
   *   s("hh*16").mask(rand().gte(0.5).seg(4))               // ...or wherever a signal says so
   *
   * Off is a rest (`~`), a `0`, or the word `f`/`false`; anything else that sounds is on, so the
   * mask can be another pattern's rhythm - `.mask(s("bd ~ ~ bd"))`. A masked-out event stays in the
   * grid as a rest rather than being dropped, so the highlighter simply has nothing to light there
   * and the pattern's own structure (a `<a b>` alternating through the bars it is gated out of) is
   * untouched - the same rule .degrade() and the arrangement painter follow.
   */
  mask(bool) {
    if (!this.stepsForCycle) {
      throw new Error('[signal] .mask() needs a step pattern, e.g. s("hh*8").mask("1 0 1 1")');
    }
    const maskSig = toSignal(bool);
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) => {
      // A mask with no honest grid (a bare 0/1, an LFO, a within-cycle signal like irand()) is read
      // at each onset instead, exactly as a control with no grid is.
      const on = mixableSteps(maskSig, cycle)?.filter((m) => gateOn(m.value)) ?? null;
      return base(cycle).map((s) => {
        if (s.value == null) return s;
        if (!on) return gateOn(readEvent(maskSig, cycle + s.start).value) ? s : { ...s, value: null };
        const cover = on.find((m) => s.start >= m.start - MIX_EPS && s.start < m.end - MIX_EPS);
        if (!cover) return { ...s, value: null };
        // Still sounding when the mask closes: the note ends there. Shortening a tail adds no
        // trigger, which is the one thing a mask must not do - it never picks the note back up at
        // the next opening.
        return cover.end < s.end - MIX_EPS ? { ...s, end: cover.end } : s;
      });
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Takes the RHYTHM from a boolean pattern and the values from this one (a struct): every
   * `on` step fires a fresh event carrying whatever this pattern is worth at that instant, and every
   * off step is a silence. The mirror image of `.mask()`, which keeps this pattern's own rhythm and
   * only gates it.
   *
   *   note("c3 g3").struct("1 ~ 1 1")        // those two notes, drummed out on that rhythm
   *   s("breaks:19").fit().struct("t*8")     // the break re-struck eight times a bar
   *   pianoroll("chords").struct("1 ~ 1 ~")  // the roll's chords, on a new rhythm
   *
   * The whole event bundle travels with the value - the velocity, clip, nudge and sampler config in
   * force at that instant come with it - so struct'ing a drawn roll keeps its velocities and its
   * chosen slices. Each trigger is its own attack and lasts its own width, so `"1@3 1"` is a long
   * hit then a short one, and a trigger landing over a rest sounds nothing. `.hold()` is the same
   * trigger grid used the other way round: it stretches each value to the NEXT trigger instead.
   *
   * The rhythm can also be a 0/1 SIGNAL - a button(), a recorded take of one, square(), a drawn
   * shape: every time it rises through 0.5 is a trigger, on the next step of `grid` (16 a cycle
   * unless given), lasting that step. `note("c3").struct(button())` plays c3 on each press.
   */
  struct(bool, grid) {
    const boolSig = toSignal(bool);
    const triggers = triggerSource(boolSig, grid);
    const base = this.stepsForCycle;
    const pickAt = this.pickAt;
    const stepsForCycle = (cycle) => {
      // A chord arpeggiated in a named order ("up") plays one tone per trigger, in turn (see Sig#arp).
      if (pickAt) {
        const out = [];
        for (const t of triggers.counted(cycle)) {
          const ev = pickAt(cycle + t.start, t.k);
          if (ev.value == null) continue;
          const step = { ...(ev.step ?? {}), start: t.start, end: t.end, value: ev.value, cont: undefined };
          const locs = joinLocs(ev, t);
          if (locs.length) step.locs = locs;
          else delete step.locs;
          out.push(step);
        }
        return out;
      }
      const srcSteps = base ? base(cycle) : null;
      return triggers.steps(cycle).flatMap((t) => struckAt(this, srcSteps, cycle, t));
    };
    // Its count of steps is the rhythm's: a row's cells, a mini string's steps, a signal's grid.
    const stepCount = boolSig.stepsForCycle ? boolSig.stepCount : triggerGrid(grid);
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta(), stepCount });
  }

  /**
   * A euclidean rhythm, as mini's "x.e(pulses,steps,rotation)" plays one: `pulses` hits spread as
   * evenly as they go over `steps` steps a cycle, turned `rotation` steps later, each held until
   * the next hit (the last to the end of the cycle) - `s("bd").euclid(3, 8)` is three hits, a dotted
   * eighth, a dotted eighth and an eighth long. The rhythm is the euclid's and the values are this
   * pattern's: every overlap of a hit with one of its events is an event, so a pattern that changes
   * inside a hit changes there too. Every argument is a pattern or a signal (`.euclid(knob(3, 0, 16,
   * 1), 16)`, `.euclid("<3 5>", 8, "<0 2>")`), read where the hits are laid - the cycle is cut
   * wherever one changes; a rest in one is a cycle with no hits. Negative pulses play the steps the
   * hits leave out. It counts `steps` steps (see .pace()).
   */
  euclid(pulses, steps, rotation = 0) {
    const args = [toSignal(pulses), toSignal(steps), toSignal(rotation)];
    const base = this.stepsForCycle;
    const hitsFor = (cycle) => {
      const argSteps = args.flatMap((a) => mixableSteps(a, cycle) ?? []);
      const edges = mixEdges({ start: 0, end: 1 }, argSteps);
      const out = [];
      for (let e = 0; e + 1 < edges.length; e++) {
        const from = edges[e];
        const to = edges[e + 1];
        const at = cycle + (from + to) / 2;
        const [p, n, r] = args.map((a) => readEvent(a, at));
        if (p.value == null || n.value == null || r.value == null) continue;
        const locs = joinLocs(p, n, r);
        for (const slot of euclidSlots(Number(p.value), Number(n.value), Number(r.value))) {
          if (slot.start < from - MIX_EPS || slot.start >= to - MIX_EPS) continue; // laid by another piece
          out.push({ ...slot, locs });
        }
      }
      return out;
    };
    const stepsForCycle = (cycle) => {
      const srcSteps = base ? base(cycle) : null;
      const out = [];
      for (const hit of hitsFor(cycle)) {
        if (!srcSteps) {
          // A source with no steps (rand(), an LFO) is read once, at the hit.
          const ev = readEvent(this, cycle + hit.start);
          if (ev.value != null) out.push(withLocs({ start: hit.start, end: hit.end, value: ev.value, locs: ev.locs }, hit.locs));
          continue;
        }
        // Mini's rule: each overlap of the hit with a sounding step is one event, a fresh attack.
        for (const st of srcSteps) {
          if (st.value == null) continue;
          const start = Math.max(st.start, hit.start);
          const end = Math.min(st.end, hit.end);
          if (end - start <= MIX_EPS) continue;
          out.push(withLocs({ ...st, start, end, cont: false }, hit.locs));
        }
      }
      return out;
    };
    const stepSig = args[1];
    const stepCount = typeof stepSig.constVal === 'number'
      ? Math.round(stepSig.constVal)
      : new Sig((t, cps, pos) => Math.round(Number(stepSig.sample(t, cps, pos))));
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta(), stepCount });
  }

  /**
   * Takes the RHYTHM from a trigger and steps through this pattern's values, one per trigger:
   * the first trigger plays the first value, the next the next, round and round.
   *
   *   n("0 4 7").advance("1 ~ 1 1")                              // 0 4 7 0, 4 7 0 4, ...
   *   n(sliders("0 4 7", 0, 12).advance(button())).scale("A1:minor")  // the next note on each press
   *
   * The values are this pattern's events in the cycle the trigger lands in, in time order, so a
   * `<...>` still changes them cycle by cycle; events starting together (a chord, a stack) are one
   * value, struck together. The trigger is anything .struct() takes - a step pattern, or a 0/1
   * signal read on the next step of `grid` - and is counted from cycle 0, so the same cycle always
   * plays the same values; a live button() counts its presses as they come, and a recorded one
   * counts its take and its presses as one stream, each trigger the next. The whole event travels
   * with its value - velocity, clip and the rest - as it does through .struct().
   */
  advance(trig, grid) {
    const base = this.stepsForCycle;
    if (!base) throw new Error('[signal] .advance() steps through a pattern of values, e.g. n("0 4 7").advance("1 ~ 1 1")');
    const triggers = triggerSource(trig, grid);
    const stepsForCycle = (cycle) => {
      const trigs = triggers.counted(cycle);
      if (!trigs.length) return [];
      // The values in play this cycle: each onset with everything that starts with it.
      const groups = [];
      const onsets = base(cycle).filter((s) => s.value != null && !s.cont).sort((a, b) => a.start - b.start);
      for (const s of onsets) {
        const last = groups[groups.length - 1];
        if (last && Math.abs(last[0].start - s.start) < MIX_EPS) last.push(s);
        else groups.push([s]);
      }
      if (!groups.length) return [];
      const out = [];
      for (const t of trigs) {
        const group = groups[(((t.k % groups.length) + groups.length) % groups.length)];
        for (const src of group) {
          // A fresh attack on the trigger's step, as .struct() strikes one.
          const step = { ...src, start: t.start, end: t.end, cont: undefined };
          const locs = joinLocs({ value: src.value, locs: stepLocs(src) }, t);
          if (locs.length) step.locs = locs;
          else delete step.locs;
          out.push(step);
        }
      }
      return out;
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  // The named orders of .arp() ("up", "climb", "<up walk>" - see ARP_ORDERS): one tone of each
  // stack per onset of whatever plays it, counted from cycle 0. A number in the pattern is a fixed
  // index, as in an index arp. Read by an outside pattern through Sig#pickAt.
  _arpOrder(name, text) {
    // One name written out ("climb", or the mini() the editor wraps it in) is checked now; anything
    // else is a pattern, read at each onset.
    const fixedName = /^\s*[a-z]+\s*$/i.test(text) ? arpOrderName(text, true) : null;
    const nameSig = fixedName ? null : toSignal(name);
    const seed = nextAutoSeed();
    const walk = walkPositions(seed);
    const base = this.stepsForCycle;
    const before = createTriggerCounter((c) => stackGroups(base(c)).filter((g) => !g.cont).length);
    // Which onset a group is: a tie belongs to the onset before it.
    const kOf = (cycle, groups, g) => before(cycle) + groups.filter((x) => !x.cont && x.start <= g.start + MIX_EPS).length - 1;
    // Where the onset a tied group belongs to began, so it keeps the value that onset chose.
    const onsetPos = (cycle, groups, g) => {
      if (!g.cont) return cycle + g.start;
      const earlier = groups.filter((x) => !x.cont && x.start < g.start - MIX_EPS);
      if (earlier.length) return cycle + earlier[earlier.length - 1].start;
      const prev = stackGroups(base(cycle - 1)).filter((x) => !x.cont);
      return prev.length ? cycle - 1 + prev[prev.length - 1].start : cycle + g.start;
    };
    // One layer of `layers`, the k-th onset's in the order in force at `pos`.
    const choose = (layers, k, pos) => {
      const ev = fixedName ? { value: fixedName, locs: [] } : readEvent(nameSig, pos);
      if (ev.value == null) return null; // a rest in the order pattern
      const tones = stackOrder(layers);
      const len = tones.length;
      let step;
      const index = Number(ev.value);
      if (typeof ev.value === 'number' || (String(ev.value).trim() !== '' && Number.isFinite(index))) {
        // A number among the names: that tone, every onset, wrapping by octaves as an index arp does.
        const i = Math.round(index);
        const tone = tones[wrapIndex(i, len)];
        const pitch = pitchOf(tone.value);
        step = withoutChord({ ...tone, value: Number.isFinite(pitch) ? pitch + 12 * Math.floor(i / len) : tone.value });
      } else {
        const order = arpOrderName(ev.value);
        const cycle = Math.floor(pos);
        step = withoutChord({ ...tones[arpOrderIndex(order, k, len, () => rngAtPos(cycle, pos - cycle, seed), walk)] });
      }
      const locs = joinLocs(step, ev);
      if (locs.length) step.locs = locs;
      return step;
    };
    const stepsForCycle = (cycle) => {
      const groups = stackGroups(base(cycle));
      const out = [];
      for (const g of groups) {
        const step = choose(g.layers, kOf(cycle, groups, g), onsetPos(cycle, groups, g));
        if (step) out.push(step);
      }
      return out;
    };
    // Read by an outside onset: the stack sounding there, and the k-th of ITS onsets (or, asked
    // with no count, this stack's own).
    const pickAt = (cyclePos, k) => {
      const cycle = Math.floor(cyclePos);
      const cover = coveringSteps(base(cycle), cyclePos - cycle);
      if (!cover.length) return { value: null, locs: [], step: null };
      const top = cover.reduce((a, b) => (b.start > a.start ? b : a));
      const layers = cover.filter((st) => Math.abs(st.start - top.start) < MIX_EPS);
      let at = cyclePos;
      if (k == null) {
        const groups = stackGroups(base(cycle));
        const g = groups.find((x) => Math.abs(x.start - top.start) < MIX_EPS) ?? { start: top.start, cont: false };
        k = kOf(cycle, groups, g);
        at = onsetPos(cycle, groups, g);
      }
      const step = choose(layers, k, at);
      return step ? { value: step.value, locs: stepLocs(step), step } : { value: null, locs: [], step: null };
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, pickAt, ...this._meta() });
  }

  /**
   * Holds each step for a number of steps, pushing the ones after it later, so the line grows past
   * the cycle rather than squeezing into it:
   *
   *   n("0 2 4 7").elongate("1 4 1 2")      // 0 for one step, 2 for four, 4 for one, 7 for two
   *   note(sliders(16).range("C1", "F4").round()).elongate(sliders(8).range(1, 5).round())
   *
   * A step lasts until the next one starts, so a rest is held like a note, and a chord is one step.
   * The lengths are taken in turn, one per step, from the events of the cycle the step comes from:
   * five lengths over sixteen notes drift against them. A length that is not a positive number is
   * 1. The line is counted from cycle 0; when a length changes as it plays, the step sounding keeps
   * its place and the change is heard from the next step on.
   */
  elongate(lengths) {
    const base = this.stepsForCycle;
    if (!base) throw new Error('[signal] .elongate() holds the steps of a pattern, e.g. n("0 2 4 7").elongate("1 4 1 2")');
    // Its line is remembered as it is laid: a probed read lays a line of its own (see row-probe.mjs).
    const lines = probeSafe(() => elongateSteps(base, toSignal(lengths)));
    const stepsForCycle = (cycle) => lines()(cycle);
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * The arrangement painter's gate (see arrange.mjs): keeps only the events whose onset falls
   * inside one of `spans` ([start, end) in cycles, sorted and merged). Everything else becomes a
   * rest, so the step grid keeps its shape and the highlighter simply has nothing to light - and
   * past the last span that is everything, which is the song having ended. The pattern still runs
   * on the song's whole timeline - a `<a b>` keeps alternating through the bars it is gated out
   * of - which is what makes painting a part in and out leave its own rhythm alone. Host-applied,
   * not userland.
   *
   * The host's readers already ask in song positions (see arrange.mjs's songSteps), so a cycle is
   * taken as one; a position function may be passed for a caller asking in raw transport cycles.
   */
  _arrangeGate(spans, posOf = (c) => c) {
    if (!this.stepsForCycle) return this; // nothing event-shaped to gate - a bare control signal
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) =>
      base(cycle).map((s) => {
        if (s.value == null) return s;
        return inSpans(spans, posOf(cycle + s.start)) ? s : { ...s, value: null };
      });
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Subdivides each event into `reps` retriggers (a ply). The optional second argument
   * `(x, n) => signal` transforms the value on each repetition - `n` is the repetition index
   * (0..reps-1) and `x` is this whole signal - so `n("0 2").ply(3, (x, n) => x.add(n * 12))`
   * plays each degree three times, climbing an octave per hit. Omit it for a plain retrigger
   * (`s("bd").ply(2)`). The transform is sampled at the original event's onset.
   *
   * `reps` may itself be patterned - `.ply("<2 4>")`, `.ply("2 4")` - and MIXES its own triggers in:
   * it cuts each event where the count changes, and inside each piece the subdivision is laid over
   * the whole event, so only the retriggers landing in that piece sound. `n("0").ply("4 3")` plays
   * the first two of four quarter-notes, then switches to the triplet grid and picks up its last
   * note at 2/3 - the reading mini's patterned `"*[1 2]"` rate already has.
   *
   * The second argument may instead be options, `{ accel, ramp }`, each -1..1 and patternable, for
   * a ratchet: `accel` spaces the repeats unevenly inside the event - positive makes each gap
   * longer than the last, negative each shorter (an accelerating roll), 0 even - and `ramp` sets
   * their velocity, positive rising to full over the repeats, negative falling toward silence.
   * `s("sd").ply(4, { accel: -0.6, ramp: 0.8 })`.
   */
  ply(reps, fn) {
    if (!this.stepsForCycle) {
      throw new Error('[signal] .ply() needs a step pattern, e.g. n("0 2").ply(3)');
    }
    // `.ply(reps, { accel, ramp })`: the repeats spaced unevenly and swelling or fading (see below).
    let opts = null;
    if (fn && typeof fn === 'object' && !(fn instanceof Sig)) {
      opts = fn;
      fn = undefined;
      for (const k of Object.keys(opts)) {
        if (!PLY_OPTIONS.includes(k)) warnUser(`[signal] .ply() has no option ${JSON.stringify(k)} (it has ${PLY_OPTIONS.join(', ')})`);
      }
    }
    const accelSig = opts?.accel != null ? toSignal(opts.accel) : null;
    const rampSig = opts?.ramp != null ? toSignal(opts.ramp) : null;
    const plyOpt = (sig, at) => {
      if (!sig) return 0;
      const v = Number(readEvent(sig, at).value);
      return Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
    };
    // `reps` is a control like any other, so it may be patterned: it's read at each source event's
    // ONSET, which makes `.ply("<2 4>")` alternate bar by bar and `.ply("2 4")` ply the two halves
    // differently. A resting or non-numeric count means "don't subdivide" (1) rather than dropping
    // the event. Variants are built lazily now that the count isn't known up front.
    const repsSig = toSignal(reps);
    const variants = new Map();
    const variantAt = (i) => {
      if (!variants.has(i)) variants.set(i, fn ? toSignal(fn(this, i)) : this);
      return variants.get(i);
    };
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) => {
      const out = [];
      const repSteps = mixableSteps(repsSig, cycle);
      for (const s of base(cycle)) {
        if (s.value == null || s.cont) { out.push(s); continue; } // rests/ties don't subdivide
        // The count pattern MIXES its triggers in: it keeps its own timeline and cuts the event
        // wherever it changes. Within each piece the subdivision it asks for is laid over the WHOLE
        // event, and only the retriggers whose onset falls inside that piece sound - so
        // `n("0").ply("4 3")` plays the first two of four quarter-notes, then switches to the triplet
        // grid and picks up its last note at 2/3. Mini's patterned "*[1 2]" rate reads the same way.
        const edges = mixEdges(s, repSteps);
        for (let e = 0; e + 1 < edges.length; e++) {
          const from = edges[e];
          const to = edges[e + 1];
          const at = cycle + (from + to) / 2; // the count and the transform are read inside the piece
          const ev = readEvent(repsSig, at);
          const rounded = Math.round(Number(ev.value));
          const count = Number.isFinite(rounded) ? Math.max(1, rounded) : 1;
          const w = (s.end - s.start) / count;
          const accel = plyOpt(accelSig, at);
          const ramp = plyOpt(rampSig, at);
          // Where repeat i starts, as a share of the event: even, or with each gap a constant ratio
          // longer (accel > 0) or shorter (accel < 0) than the one before it, the last gap 8^|accel|
          // times the first.
          const edgesAt = accel === 0 ? null : plyEdges(count, accel);
          const baseVel = ramp === 0 ? null : (typeof s.vel === 'number' ? s.vel : channelAt('vel', s, this.noteChannels, cycle + s.start, 1, cycle + s.start) ?? 1);
          // The count's own atom lights with the notes it multiplied (the live pick of a "<2 4>").
          for (let i = 0; i < count; i++) {
            const start = edgesAt ? s.start + edgesAt[i] * (s.end - s.start) : s.start + i * w;
            const end = edgesAt ? s.start + edgesAt[i + 1] * (s.end - s.start) : start + w;
            if (start < from - MIX_EPS || start >= to - MIX_EPS) continue; // its onset is in another piece
            const v = variantAt(i).sample(at, 1);
            const step = { ...s, start, end, value: v == null ? null : v };
            if (baseVel !== null) step.vel = baseVel * plyRampAt(i, count, ramp);
            out.push(withLocs(step, ev));
          }
        }
      }
      return out;
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta(), stepCount: stepCountTimes(this.stepCount, repsSig) });
  }

  /**
   * Overlays `reps` delayed copies of the pattern, each offset a further `time` cycles (like a
   * tape echo): `.echo(3, 1/8)` plays the dry hit plus two repeats an eighth-cycle apart. The
   * optional `(x, n) => signal` transforms copy `n` (`n = 0` is the dry copy), so
   * `.echo(4, 1/8, (x, n) => x.gain(Math.pow(0.6, n)))` fades the tail. Copies ring across cycle
   * boundaries, reported as `cont` tails in the following cycle like a held note (so the
   * scheduler triggers each onset exactly once).
   */
  echo(reps, time = 0.25, fn) {
    if (!this.stepsForCycle) {
      throw new Error('[signal] .echo() needs a step pattern, e.g. s("bd").echo(3, 1/8)');
    }
    // Both arguments may be patterned. Unlike ply's per-event count these are read once per OUTPUT
    // cycle (at its start): the copy layout has to hold still across a cycle for the tails spilling
    // in from the previous one to line up, so `.echo("<2 4>", 1/8)` changes bar by bar rather than
    // event by event. Variants are built lazily, since the count isn't known up front.
    const repsSig = toSignal(reps);
    const timeSig = toSignal(time);
    const countAt = (cycle) => {
      const v = Math.round(Number(repsSig.sample(cycle, 1, cycle)));
      return Number.isFinite(v) ? Math.max(1, v) : 1;
    };
    const dtAt = (cycle) => {
      const v = Number(timeSig.sample(cycle, 1, cycle));
      return Number.isFinite(v) ? v : 0;
    };
    const variants = new Map();
    const variantAt = (i) => {
      if (!variants.has(i)) variants.set(i, fn ? toSignal(fn(this, i)) : this);
      return variants.get(i);
    };
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) => {
      const out = [];
      const count = countAt(cycle);
      const dt = dtAt(cycle);
      for (let n = 0; n < count; n++) {
        const shift = n * dt;
        // Copies land `shift` cycles later, so this cycle's events can originate up to a cycle
        // either side of (cycle - shift). Each source cycle's steps are distinct - no double count.
        const anchor = Math.floor(cycle - shift);
        for (let src = anchor - 1; src <= anchor + 1; src++) {
          for (const s of base(src)) {
            if (s.value == null || s.cont) continue;
            const start = src + s.start + shift - cycle;
            const end = src + s.end + shift - cycle;
            // Tolerant edges (see warpSteps): a copy shifted by 1/3 from a step at 2/3 lands a
            // float hair off the boundary, and read exactly it was either the last instant of
            // this cycle or a tail with no onset in the next - an echo that never sounded.
            if (end <= MIX_EPS || start >= 1 - MIX_EPS) continue;
            const v = variantAt(n).sample(src + (s.start + s.end) / 2, 1);
            const value = v == null ? null : v;
            // Onset before this cycle -> a ringing tail, not a fresh trigger (cont), same as a tie.
            if (start < -MIX_EPS) out.push({ ...s, start: 0, end, value, cont: true });
            else out.push({ ...s, start: Math.max(0, start), end, value });
          }
        }
      }
      return out.sort((a, b) => a.start - b.start);
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Arpeggiates chords: the notes sounding SIMULTANEOUSLY become a sequence, picked out by an
   * index pattern. `0` is the chord's lowest note, `1` the next up, and so on; an index past the
   * top wraps back to the bottom an OCTAVE higher, and a negative one wraps off the top an octave
   * down. On a C-E-G triad that makes 0=c, 1=e, 2=g, 3=c+12, 4=e+12, -1=g-12, -2=e-12 - so
   * `note("[c3,e3,g3]").arp("0 1 2 3")` climbs the triad and lands on the octave.
   *
   * The index pattern runs at its OWN rate and MIXES its triggers with the chord's - it is not
   * squeezed into each chord. `.arp("0 1 2")` is thirds of a cycle whatever is underneath, so
   * `note("[c3,e3,g3] [f3,a3,c4]").arp("0 1")` plays the low note of the first chord and the middle
   * note of the second (two notes, at 0 and 1/2); write `.arp("0 1 0 1")` for a pass per chord. A
   * chord change part-way through an index step retriggers it on the new chord. Anything that makes
   * a signal works as the index - a mini string, `irand(3)` (no grid of its own, so one draw per
   * chord), an alternation like `"<0 1> 2"` (per cycle, as everywhere else) - and a rest (`~`)
   * leaves its slot silent.
   *
   * The chord at any moment is simply everything RINGING then, so the arpeggio is always one note
   * at a time (only the index pattern can stack it: `.arp("0 1 [2,3]")`). It re-reads at every
   * onset: a new note joining restarts the pass with the fuller chord, and notes of unequal length
   * - a drawn pianoroll() chord, a triad struck over a held pedal - are one chord, not several
   * overlapping arpeggios. A lone note is a chord of one, so each index is an octave
   * transposition of it (`note("c3 e3").arp("0 1")` plays each note, then its octave). The pass
   * runs until the next onset or until the chord dies away, and a chord still ringing at the
   * cycle line ("<[c3,e3,g3]@2>") picks the arpeggio up again in the next cycle.
   *
   * Octaves are MIDI octaves (+12), so on a DEGREE pattern apply `.scale()` first -
   * `n("[0,2,4]").scale("F minor").arp("0 1 2 3")` - or the wrap lands 12 scale steps up.
   *
   * NAMED ORDERS. `.arp("up")` walks each chord instead, one tone per onset, and carries on from
   * cycle to cycle: "up", "down", "updown" (up then back down, the ends once), "downup", "climb"
   * (two forward, one back), "climbupdown" (climbing up, then down), "random" (a seeded draw per
   * onset) and "walk" (a random step to a neighbor each time). The onsets are those of whatever
   * plays the chord - its own (`n("[0,2,4,6]*8").arp("updown")`), the pulses of a .struct() after
   * it (`note("c3,e3,g3,b3").arp("climb").struct("x.e(5,8)")`), the events of the pattern it is a
   * control or an operand of (`s("hh*8").clip("0.25,0.5,1,2".arp("random"))`) - counted from
   * cycle 0, so a cycle always plays the same tones. The name may be a pattern, `"<up walk>"`; a
   * number in it is that index every onset (`"<up 0>"`, a bar walking up and a bar on the root).
   * A chord is walked low to high; values that aren't pitches keep the order they were written in.
   */
  arp(indices) {
    if (!this.stepsForCycle) {
      throw new Error('[signal] .arp() needs a step pattern, e.g. note("[c3,e3,g3]").arp("0 1 2 3")');
    }
    if (this.sampler) {
      throw new Error('[signal] .arp() reads the pattern\'s own notes - arpeggiate before .s(), e.g. note("[c3,e3,g3]").arp("0 1 2").s("pluck")');
    }
    // A named order anywhere in what was written makes it a walk (see _arpOrder); a single word
    // that names none is a typo, said now rather than played as silence.
    const text = typeof indices === 'string' ? indices : indices instanceof Sig ? (indices.constVal ?? indices.miniText) : null;
    if (typeof text === 'string') {
      const words = text.match(/[a-z]+/gi) ?? [];
      if (words.some((w) => ARP_ORDERS.includes(w.toLowerCase()))) return this._arpOrder(indices, text);
      if (/^\s*[a-z]+\s*$/i.test(text)) arpOrderName(text, true);
    }
    const idxSig = toSignal(indices);
    const base = this.stepsForCycle;
    const channels = this.noteChannels;
    const stepsForCycle = (cycle) => {
      const out = [];
      // "The chord is everything ringing" is a question about SOUNDING time, so clip is resolved
      // here (withSoundingSpan) before the chord is read - a drawn chord whose notes have different
      // lengths rings exactly as long as its longest note. The arp notes it emits carry their own
      // spans, so the key is consumed rather than passed on for the scheduler to apply again.
      for (const seg of chordSegments(base(cycle).map((st) => withSoundingSpan(st, channels, cycle)))) {
        // The chord's tones, low to high - the ladder the indices climb. Values are already MIDI
        // numbers on a note()/n() pattern; a bare mini string ("[c3,e3,g3]".arp(...)) still holds
        // note-name strings, so parse the same way the note() builder would.
        const tones = seg.members
          .map((m) => ({ midi: parseNoteValue(m.value), step: m }))
          .sort((a, b) => a.midi - b.midi);
        for (const idx of arpIndexSteps(idxSig, cycle, seg)) {
          if (idx.value == null) continue; // a rest in the index pattern = a gap in the arpeggio
          const i = Math.round(Number(idx.value));
          if (!Number.isFinite(i)) continue;
          const len = tones.length;
          const tone = tones[((i % len) + len) % len];
          // The index pattern is NOT squeezed into the chord: it runs at its own rate and MIXES its
          // triggers with the chord's, so every overlap of an index step with the chord is one arp
          // note. "0 1 2" is thirds of a cycle whether the chord under it lasts a whole cycle or
          // half of one, and a chord change part-way through an index step retriggers it on the new
          // chord.
          const start = Math.max(idx.start, seg.start);
          const end = Math.min(idx.end, seg.end);
          if (end - start <= CHORD_EPS) continue; // merely touching at a boundary, not overlapping
          // A note is a fresh attack wherever the chord begins - a new chord retriggers, and so does
          // one ringing in from an earlier cycle. Only a tie the INDEX pattern itself carries stays a
          // continuation.
          const cont = idx.cont && start > seg.start + CHORD_EPS ? true : undefined;
          const step = { ...withoutChord(tone.step), start, end, value: tone.midi + 12 * Math.floor(i / len), cont };
          // Light the chord tone that sounded and the index that chose it, as crossMerge does.
          const locs = joinLocs(tone.step, idx);
          if (locs.length) step.locs = locs;
          out.push(step);
        }
      }
      return out.sort((a, b) => a.start - b.start);
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  // The chord methods' shared refusals, as warnings: the pattern comes back unchanged so a
  // misplaced call keeps playing. `notes` adds the one that only voicing needs - scale degrees
  // aren't pitches yet. Null when the method can go ahead.
  _chordRefusal(method, eg, { notes = true } = {}) {
    if (!this.stepsForCycle) {
      return warnAndKeep(this, `[signal] .${method}() needs notes with a rhythm - e.g. ${eg}, or .seg(4) before it on a random line`);
    }
    if (this.sampler) {
      return warnAndKeep(this, `[signal] .${method}() shapes the pattern's own notes - put it before .s(), e.g. ${eg}.s("pluck")`);
    }
    if (notes && this.pitchKind === 'degree') {
      return warnAndKeep(this, `[signal] .${method}() voices notes, not scale degrees - put .sc() or .scale() before it`);
    }
    return null;
  }

  // A pattern whose chords are re-voiced by `fn(group, midis, cyclePos)` (see revoiceSteps).
  _revoiced(fn) {
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) => revoiceSteps(base(cycle), (g, midis) => fn(g, midis, cycle + g.start));
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Builds a chord on every note, the note as its root. A quality name - "m", "m7", "maj7",
   * "dom7", "m9", "sus4", "dim", ... (harmony.mjs CHORD_NAMES) - is the same chord in any key. A
   * number stacks the key's thirds up to that extension: 5 the triad (the default), 7 the seventh
   * chord, 9/11/13 taller, so `n("0 1 4").sc().chord(7)` is Imaj7 iim7 V7 in a major key. The key
   * is the last .scale()/.sc() before it, else setscale(); on scale degrees (n() with no .sc() yet)
   * a number adds the degrees themselves, for a later .scale() to place.
   *
   * Patternable, read at each note's onset: `.chord("<m9 maj7>")`; a rest plays the root alone. The
   * chord's notes are ordinary notes, so .inv(), .voicing(), .spread(), .lead() and .arp() shape
   * them afterwards.
   *
   * Each note keeps the chord it belongs to (`step.chord`: the quality, which note of the chord it
   * is, its distance from the root, and the key), so the chord is rebuilt wherever its root
   * changes: `chord("m7").note("c3")` is Cm7, a second `.chord()` replaces the quality on the same
   * root, and a quality name on scale degrees - `n("0 4").chord("m7")` - is built in the key by the
   * .scale() after it. .arp(), .inv(), .voicing(), .spread(), .lead() and .ji() fix the notes:
   * after them the chord is plain notes.
   */
  chord(quality = 5) {
    const refusal = this._chordRefusal('chord', 'note("c3 f3").chord("m7")', { notes: false });
    if (refusal) return refusal;
    const qSig = toSignal(quality);
    const degrees = this.pitchKind === 'degree';
    let warnedKey = false;
    const sayMissingKey = () => {
      if (warnedKey) return;
      warnedKey = true;
      this._degreeStep((d, offset) => d + offset, NO_SCALE_FOR_CHORD);
    };
    for (const v of chordArgValues(qSig)) {
      if (isExtension(v) ? !chordExtension(v) : !chordIntervals(v)) {
        warnUser(`[signal] .chord(${JSON.stringify(v)}) is not a chord - give a quality (m, m7, maj7, dom7, m9, sus4, dim) or how high to stack the key (5, 7, 9). Playing the triad in key instead.`);
      }
      if (!degrees && (isExtension(v) || !chordIntervals(v))) sayMissingKey(); // say a missing key now, not mid-play
    }
    const names = this.scaleNames;
    const fixedKey = this.scaleName ?? globalScale() ?? DEFAULT_SCALE;
    const keyAt = (pos) => (names ? scaleNameAt(names, pos) ?? fixedKey : fixedKey);
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) => {
      const out = [];
      for (const st of base(cycle)) {
        // A note of an earlier chord: the chord is rebuilt once, from its root, with this quality.
        if (st.chord && st.chord.i !== 0) continue;
        const kind = st.chord ? st.chord.kind : degrees ? 'degree' : 'note';
        const value = st.value == null ? NaN : kind === 'degree' ? Number(st.value) : stepMidi(st.value);
        const root = st.chord ? value - st.chord.off : value;
        if (!Number.isFinite(root)) {
          out.push(st);
          continue;
        }
        const pos = cycle + st.start;
        const q = chordArgAt(qSig, pos);
        const shape = { q: q.value ?? null, kind, key: keyAt(pos) };
        chordTones(root, shape).forEach((tone, i) => {
          out.push(withLocs({ ...st, value: tone, chord: { ...shape, i, off: tone - root } }, q));
        });
      }
      return out;
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Inverts each chord: every voice moves up to the next chord tone, `n` times (down for a negative
   * `n`), and the chord is moved by octaves back to where it was - so `.inv("<0 1 2>")` re-voices
   * in place rather than climbing. Any voicing keeps its shape: a drop-2 stays a drop-2. After
   * .lead(), it inverts from the voicing lead chose. Patternable, read at each chord's onset.
   */
  inv(n) {
    const refusal = this._chordRefusal('inv', 'note("[c3,e3,g3]").inv(1)');
    if (refusal) return refusal;
    const nSig = toSignal(n);
    return this._revoiced((g, midis, at) => {
      const ev = chordArgAt(nSig, at);
      const times = Math.round(Number(ev.value));
      if (!Number.isFinite(times)) return midis;
      g.locs = ev.locs;
      return invertVoices(midis, times);
    });
  }

  /**
   * Re-voices each chord by name: "close" (every voice within the octave above the bass), "open"
   * (every second voice above the bass up an octave), "drop2"/"drop3" (the second/third voice from
   * the top down an octave), "shell" (root, 3rd and 7th only). A voicing that doesn't fit a chord
   * (drop3 on a triad, shell with no 7th) leaves it as it is. Patternable, read at each chord's
   * onset.
   */
  voicing(name) {
    const refusal = this._chordRefusal('voicing', 'note("[c3,e3,g3,b3]").voicing("drop2")');
    if (refusal) return refusal;
    const nameSig = toSignal(name);
    for (const v of chordArgValues(nameSig)) {
      if (voicingVoices([60, 64, 67], v) === undefined) {
        warnUser(`[signal] .voicing(${JSON.stringify(v)}) is not a voicing - use one of ${VOICING_NAMES.join(', ')}. Leaving those chords as they are.`);
      }
    }
    return this._revoiced((g, midis, at) => {
      const ev = chordArgAt(nameSig, at);
      if (ev.value == null) return midis;
      const voiced = voicingVoices(midis, ev.value);
      if (!voiced) return midis;
      g.locs = ev.locs;
      return voiced;
    });
  }

  /**
   * Just intonation: retunes notes to pure ratios. With no argument each chord is tuned to its own
   * lowest note, which stays where it is - a major triad becomes 4:5:6, chord by chord, with no
   * drift - and a single note is left alone. With a reference note (`.ji("c3")`, patternable, read at
   * each onset) every note is tuned to that tonic instead. `limit` 5 (the default) uses 5-limit
   * ratios; 7 adds the harmonic seventh (7/4) and the 7/5 tritone. The notes come out between the
   * keys, which poptart's own instruments play exactly and a plugin plays at the nearest key.
   */
  ji(reference = null, limit = 5) {
    const refusal = this._chordRefusal('ji', 'note("[c3,e3,g3]").ji()');
    if (refusal) return refusal;
    if (!JI_LIMITS.includes(Number(limit))) {
      warnUser(`[signal] .ji(..., ${JSON.stringify(limit)}) - the limit is ${JI_LIMITS.join(' or ')}. Using 5.`);
      limit = 5;
    }
    const refSig = reference === undefined || reference === null ? null : toSignal(reference);
    return this._revoiced((g, midis, at) => {
      if (!refSig) return midis.length < 2 ? midis : justVoices(midis, null, limit);
      const ev = chordArgAt(refSig, at);
      const ref = ev.value == null ? NaN : stepMidi(ev.value);
      if (!Number.isFinite(ref)) return midis;
      g.locs = ev.locs;
      return justVoices(midis, ref, limit);
    });
  }

  /**
   * Widens each chord by octaves from the middle out: the lowest and highest notes move `amount`
   * octaves apart from the middle and the notes between move in proportion, rounded to whole
   * octaves, so the chord keeps its notes. A negative amount narrows. Patternable, read at each
   * chord's onset.
   */
  spread(amount) {
    const refusal = this._chordRefusal('spread', 'note("[c3,e3,g3,b3]").spread(1)');
    if (refusal) return refusal;
    const amountSig = toSignal(amount);
    return this._revoiced((g, midis, at) => {
      const ev = chordArgAt(amountSig, at);
      const n = Number(ev.value);
      if (!Number.isFinite(n)) return midis;
      g.locs = ev.locs;
      return spreadVoices(midis, n);
    });
  }

  /**
   * Turns each note into a stack of `voices` notes spread by frequency RATIO from it: voice k (k = 0
   * for the note itself) at 1 + k x amount times its frequency for an amount above 0 - toward the
   * harmonic series, so `note("c2").intone(1)` is harmonics 1 to 6 - and at 1 / (1 + k x |amount|)
   * of it below 0, the subharmonics. At 0 every voice sounds the note. A chord is stacked note by
   * note, each its own stack, so a triad at six voices is eighteen notes. Both are patternable and
   * read at each note's onset; `voices` is held to 1..INTONE_MOST_VOICES, and a change takes effect
   * from the next note. A moving amount (a knob, an lfo) also moves the voices of a note already
   * held, each gliding to its new pitch without starting again on poptart's own synths. The notes
   * come out between the keys, which poptart's own instruments play exactly and a plugin plays at
   * the nearest key.
   */
  intone(amount, voices = 6) {
    const refusal = this._chordRefusal('intone', 'note("c2").intone(1)');
    if (refusal) return refusal;
    const amountSig = toSignal(amount);
    const voicesSig = toSignal(voices);
    const still = amountSig.constVal !== undefined;
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) => {
      const out = [];
      for (const step of base(cycle)) {
        const root = step.value == null ? NaN : stepMidi(step.value);
        if (!Number.isFinite(root)) {
          out.push(step);
          continue;
        }
        const pos = cycle + step.start;
        const ev = chordArgAt(amountSig, pos);
        const a0 = Number(ev.value);
        const count = Number(chordArgAt(voicesSig, pos).value);
        if (!Number.isFinite(a0) || !Number.isFinite(count)) {
          out.push(step);
          continue;
        }
        const n = Math.min(INTONE_MOST_VOICES, Math.max(1, Math.round(count)));
        for (let k = 0; k < n; k++) {
          const st = { ...withoutChord(step), value: root + intoneSemitones(k, a0) };
          // A moving amount: how far this voice has moved since its onset, at any later moment.
          if (!still && k > 0) {
            st.livePitch = (t, cps, at) => {
              const a = Number(amountSig.sample(t, cps, at));
              return Number.isFinite(a) ? intoneSemitones(k, a) - intoneSemitones(k, a0) : null;
            };
          }
          out.push(withLocs(st, ev.locs));
        }
      }
      return out;
    };
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Voice leading: each chord takes the inversion and octave that moves its notes least from the
   * chord before, kept near `anchor` (a note, e.g. "c4"; patternable) or, without one, near where
   * the chord was written. Voicings keep their shape - only inversions and octaves are chosen - so
   * .voicing()/.spread() go before it, and an .inv() after it offsets from its choice. Single notes
   * are left alone.
   */
  lead(anchor) {
    const refusal = this._chordRefusal('lead', 'note("<[c3,e3,g3] [f3,a3,c4]>").lead()');
    if (refusal) return refusal;
    const anchorSig = anchor === undefined || anchor === null ? null : toSignal(anchor);
    const base = this.stepsForCycle;
    // Each cycle is led once and remembered, chaining from the last chord of the cycle before - so
    // what played is what the next cycle leads from. A cycle asked for out of order looks back a
    // few cycles and leads forward from there.
    const memoNow = probeSafe(() => new Map());
    const led = (cycle, depth) => {
      const memo = memoNow();
      if (memo.has(cycle)) return memo.get(cycle);
      const before = depth < LEAD_LOOKBACK ? led(cycle - 1, depth + 1).last : null;
      let prev = before?.out ?? null;
      let last = before;
      const steps = revoiceSteps(base(cycle), (g, midis) => {
        if (midis.length < 2) return midis;
        // A chord ringing in from the last cycle keeps the voicing it was struck with.
        if (g.cont && before && before.written.join() === midis.join()) {
          prev = before.out;
          return before.out;
        }
        let home = null;
        if (anchorSig) {
          const ev = chordArgAt(anchorSig, cycle + g.start);
          const midi = ev.value == null ? NaN : stepMidi(ev.value);
          if (Number.isFinite(midi)) {
            home = midi;
            g.locs = ev.locs;
          }
        }
        const out = leadVoices(midis, prev, home);
        prev = out;
        if (!g.cont) last = { written: midis, out };
        return out;
      });
      const entry = { steps, last };
      memo.set(cycle, entry);
      if (memo.size > LEAD_MEMO) memo.delete(memo.keys().next().value);
      return entry;
    };
    const stepsForCycle = (cycle) => [...led(cycle, 0).steps];
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...this._meta() });
  }

  /**
   * Remixes the pattern by chopping it into a grid of bites and re-ordering them with an index
   * pattern: `.bite("<0 3 2 1>*8")` re-sequences the pattern's grid-th notes. The source is laid
   * out over a window of `len` cycles chopped into `grid` bites per cycle - 8 x 4 = 32 bites by
   * default, so an index that simply counts them in order (`"<0 1 2 ... 31>*8"`, written out)
   * plays the pattern exactly as written, and any other order is a remix of it. Config is
   * `{ grid, len }` (a bare number is read as the grid); both may themselves be patterned, read
   * once per cycle.
   *
   * Each index event JUMPS the playhead to bite `v` and rolls forward from there for the event's
   * whole span - an event exactly one grid-th long (the `*8` form) plays exactly its one bite,
   * while `.bite("0 8")` (two half-cycle events, grid 8) plays bites 0-3 and then 8-11. A
   * fractional index starts that far INTO the bite - 2.5 reads from halfway through bite 2 - and
   * an index wraps mod `grid * len`, so -1 is the window's last bite. A rest in the index pattern
   * is a gap where nothing new is struck.
   *
   * What a bite strikes is every source note whose ONSET it covers, and each note keeps the
   * duration it was written with - a held pad bitten near its start rings its full length past the
   * next bite rather than being truncated to the grid. A note already sounding where the playhead
   * lands does NOT re-strike (its onset belongs to another bite), which is what keeps the identity
   * index a true identity instead of double-striking long notes.
   *
   * The window is the len-aligned block around NOW - during output cycles 4-7 the bites come from
   * source cycles 4-7 - so the source's own longer structure (`<...>` alternations, irand melodies)
   * keeps evolving underneath the remix; freeze it first with .rib() if you want fixed material.
   * Every control set BEFORE the .bite() travels with its notes - sampler config, vel/clip,
   * gain/pan, .param() signals - exactly as .rib() carries them. An index with no step grid of its
   * own (irand(32), a continuous LFO) is read once per output grid slot: `.bite(irand(32))` is a
   * fresh random splice every grid-th note.
   */
  bite(indices, config = {}) {
    if (!this.stepsForCycle) {
      throw new Error('[signal] .bite() needs a step pattern, e.g. n("0 1 2 3").bite("<3 2 1 0>*4")');
    }
    if (indices == null) {
      throw new Error('[signal] .bite() takes an index pattern, e.g. .bite("<0 1 2 3>*8", { grid: 8, len: 4 })');
    }
    const idxSig = toSignal(indices);
    // A bare number is the grid (`.bite("0 3", 16)`); everything else reads off the config object.
    const cfg =
      typeof config === 'number'
        ? { grid: config }
        : config && typeof config === 'object'
          ? config
          : warnAndKeep({}, `[signal] .bite() config should be an object like { grid: 8, len: 4 } (got ${JSON.stringify(config)}) - using the defaults`);
    for (const k of Object.keys(cfg)) {
      if (k !== 'grid' && k !== 'len') warnUser(`[signal] .bite() config has no '${k}' - it takes { grid, len }`);
    }
    // grid/len are controls like any other, so they may be patterned - read once per cycle (the
    // bite layout has to hold still across a cycle, like echo's). A constant that can't cut a grid
    // warns now and falls back to the default; a patterned value is guarded per cycle instead.
    let gridSig = toSignal(cfg.grid ?? DEFAULT_BITE_GRID);
    let lenSig = toSignal(cfg.len ?? DEFAULT_BITE_LEN);
    if (gridSig.constVal !== undefined && !(gridSig.constVal >= 1)) {
      gridSig = warnAndKeep(toSignal(DEFAULT_BITE_GRID), `[signal] .bite() grid takes at least 1 bite per cycle (got ${cfg.grid}) - using ${DEFAULT_BITE_GRID}`);
    }
    if (lenSig.constVal !== undefined && !(lenSig.constVal > 0)) {
      lenSig = warnAndKeep(toSignal(DEFAULT_BITE_LEN), `[signal] .bite() len takes a positive number of cycles (got ${cfg.len}) - using ${DEFAULT_BITE_LEN}`);
    }
    const layoutAt = (cycle) => {
      const g = Math.round(Number(gridSig.sample(cycle, 1, cycle)));
      const l = Number(lenSig.sample(cycle, 1, cycle));
      return { grid: g >= 1 ? g : DEFAULT_BITE_GRID, len: l > 0 ? l : DEFAULT_BITE_LEN };
    };
    // Everything here is deterministic in the cycle, and the lookback walks re-ask for the same
    // cycles constantly (each note query walks BITE_LOOKBACK cycles of events) - memoized.
    const eventCacheNow = probeSafe(() => new Map());
    const events = (cycle) => {
      const eventCache = eventCacheNow();
      if (!eventCache.has(cycle)) eventCache.set(cycle, biteEventsFor(idxSig, cycle, layoutAt(cycle)));
      return eventCache.get(cycle);
    };
    const base = this.stepsForCycle;
    const stepsForCycle = (cycle) => biteSteps(cycle, events, base);
    // Where the playhead reads from at output position c - the emit-time map every control set
    // before the .bite() follows, exactly as rib's remap does. Controls are sampled at note
    // ONSETS, which always land inside an index event; an uncovered position (an index rest) maps
    // to itself, so continuous streams (a pre-bite .gain(sine)) stay defined everywhere.
    // The index event covering output position c, or null where the playhead has none (an index
    // rest). Its `locs` are the index atom's own spans, which light with the events it moved.
    const coveringEvent = (c) => {
      const cyc = Math.floor(c);
      for (let b = cyc; b >= cyc - BITE_LOOKBACK; b--) {
        let best = null;
        for (const ev of events(b)) {
          if (ev.onset <= c + BITE_EPS && ev.end > c + BITE_EPS) best = ev; // latest onset wins
        }
        if (best) return best;
      }
      return null;
    };
    const remapPos = (c) => {
      const ev = coveringEvent(c);
      return ev ? ev.src + (c - ev.onset) : c;
    };
    // A per-onset reader (Sig#eventAt) read through the playhead's map, with the index atom that
    // moved it lighting alongside - rib's remapEventAt, said with bites instead of a band. Both
    // halves matter: without the remap a control freezes to its source's phase-0 draw, and without
    // the locs the "0 1" goes dark, because crossMerge reads spans from the grid or the reader but
    // never both.
    const remapEventAt = (sig) =>
      sig.eventAt
        ? (cyclePos) => {
            const idx = coveringEvent(cyclePos);
            const ev = sig.eventAt(idx ? idx.src + (cyclePos - idx.onset) : cyclePos);
            return withLocs(ev, idx?.locs);
          }
        : null;
    // Carried control signals loop through the same jumps as the notes (see rib's remapSig):
    // constants are position-independent and engine-side IR modulators run on the server's clock,
    // so both pass through untouched. A control's own step grid is remapped by COVERAGE (clipped at
    // the jumps, like rib's remapGrid) - a control holds over a window, it doesn't strike.
    const remapSig = (sig) => {
      if (!(sig instanceof Sig) || sig.constVal !== undefined || sig.lfoIR || sig.envIR || sig.ccIR) return sig;
      return new Sig(
        (t, cps, pos) => {
          const c = pos ?? t * cps;
          const rc = remapPos(c);
          return sig.sample(rc / cps, cps, rc);
        },
        {
          ...(sig.stepsForCycle ? { stepsForCycle: (cycle) => biteCoverSteps(cycle, events, sig.stepsForCycle) } : {}),
          ...(sig.eventAt ? { eventAt: remapEventAt(sig) } : {}),
        },
      );
    };
    const remapObj = (obj) => obj && Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, remapSig(v)]));
    // paramSignals holds { slot, name, sig } entries rather than bare Sigs (see the constructor).
    const remapParams = (obj) => obj && Object.fromEntries(
      Object.entries(obj).map(([k, e]) => [k, { ...e, sig: remapSig(e.sig) }]));
    // A bare per-onset signal (Sig#eventAt - irand()/choose()) has no note grid to bite into: it IS
    // a control, so .bite() on it means what it means on a carried channel above - read through the
    // playhead's map, per onset. Sampling it through the step grid instead would hand every event
    // in a bite the source's phase-0 draw, the same flattening rib() used to do (see remapEventAt).
    const readsPerOnset = Boolean(this.eventAt);
    const sample = readsPerOnset
      ? (t, cps, pos) => {
          const c = pos ?? t * cps;
          const rc = remapPos(c);
          return this.sample(rc / cps, cps, rc);
        }
      : (t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos);
    return new Sig(sample, {
      stepsForCycle,
      ...(readsPerOnset ? { eventAt: remapEventAt(this) } : {}),
      ...this._meta(),
      sampler: remapObj(this.sampler),
      samplerPending: remapObj(this.samplerPending),
      noteChannels: remapObj(this.noteChannels),
      channel: remapObj(this.channel),
      paramSignals: remapParams(this.paramSignals),
    });
  }

  // -------------------------------------------------------------------------------------------
  // Sampler config - read by s("pack") patterns, in whatever order the chain sets it (an option
  // written ahead of the source waits for it - see _samplerOpt). Every setter accepts a number, a
  // mini string, or any Sig; the value is sampled at each event's onset, so patterns and LFOs
  // all work: s("bd").i("0 3").speed(sine(0.2).range(0.5, 2)). A patterned value also gives
  // structure, subdividing the events it overlaps - s("breaks2").slice("0 1 2 3") retriggers
  // on each slice step.
  // -------------------------------------------------------------------------------------------

  _samplerOpt(method, key, sig) {
    // On a synth the envelope options are its own amp envelope - whichever controls the device
    // has for them, in the same seconds (see the engines' `@amp.` names).
    if (!this.sampler && this.instrument && key in AMP_STAGE_OF) return this._paramAt(0, `@amp.${AMP_STAGE_OF[key]}`, sig);
    // Patterned values mix their structure into the event grid like .vel()/.note() do, so
    // s("breaks2").slice("0 1 2 3") plays four quarter-cycle events, not one, and a `,`-stacked
    // value plays its layers at once - `.speed("1.1,0.9")` is two hits, detuned apart. Each event
    // carries the layer's own value (stampCfg), which is what the scheduler reads back. 'auto'
    // (fit) and plain-number Sigs have no stepsForCycle, so crossMerge only clears the channel and
    // leaves the structure alone - the value is then sampled per onset instead.
    const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampCfg(key));
    // Written before the source - note("c3").i(2).s("bd") - the option waits in samplerPending for
    // the .s() that folds it in (see _asSampler): the order the controls are typed in is not a
    // thing to trip over, and the result is exactly the chain with .s() first.
    if (!this.sampler) return this._clone({ samplerPending: { ...(this.samplerPending ?? {}), [key]: sig }, stepsForCycle });
    return this._clone({ sampler: { ...this.sampler, [key]: sig }, stepsForCycle });
  }

  /** Which sample of the pack to play, 0-based (wraps past the end). */
  i(v) { return this._samplerOpt('i', 'index', toSignal(v)); }
  /** Playback start position within the sample, 0..1. */
  begin(v) { return this._samplerOpt('begin', 'begin', toSignal(v)); }
  /** Playback end position within the sample, 0..1. */
  end(v) { return this._samplerOpt('end', 'end', toSignal(v)); }
  /**
   * Plays the sample through, one event's worth per event: each event begins where its cycle points
   * in the file - cycle k of the pattern at k / L of it, L the sample's length in cycles (its fitted
   * length, or its natural one), wrapping at the end. It sets the begin channel, so arithmetic on
   * begin after it composes with it and a later .begin() replaces it.
   */
  play() {
    // saw().slow(L), with L the one value only the engine has: a per-event length read where the
    // engine resolves the sample (see withSampleLength), saw().slow() built for each L it meets.
    return this.begin(new Sig((t, cps, pos) => {
      const length = sampleLengthNow();
      return length > 0 ? sawSlowedBy(length).sample(t, cps, pos) : 0;
    }));
  }
  /**
   * Loop the sample for the event's duration instead of playing it as a one-shot. Truthy/falsy and
   * patternable like any channel - and `.loop(0)` is also how a negative .speed() opts out of its
   * default backwards loop. HOW it loops is .loopwrap() (which region repeats) and .loopdir() (what
   * happens at the region's edge), each its own channel:
   *
   *   s("breaks:35").fit().begin(0.9).loop()                     // ...0.9 -> 1 -> 0 -> 1 -> 0
   *   s("breaks:35").fit().slice(3).loop().loopwrap(1)           // just that slice
   *   s("breaks:35").fit().begin(0.4).loop().loopdir(1)          // 0.4 -> 1 -> 0.4 -> 1 ...
   */
  loop(v = 1, opts) {
    // The old options object still loops - it just no longer says HOW, so the modes fall back to
    // their defaults and the console explains where they went. A document written against the old
    // spelling keeps playing.
    if (opts !== undefined) warnUser(LOOP_OPTS_MOVED);
    return this._samplerOpt('loop', 'loop', toSignal(v));
  }
  /**
   * Which region a .loop() repeats, as a mode number (bare `.loopwrap()` means 1):
   *
   *   0 "file" (default) - the loop is the whole FILE and .begin() is only where it enters, so
   *                        .begin(0.9).loop() runs out the end and carries on from 0 instead of
   *                        repeating that last tenth over and over.
   *   1 "window"         - loop the .begin()..end() region itself. What a .slice() wants.
   *
   * A channel like any other, so it takes patterns and continuous signals: the value is rounded to
   * the nearest integer and wrapped into the mode count, so .loopwrap(rand().range(0, 2)) picks a
   * real mode per event rather than falling off the end (see LOOP_MODES).
   */
  loopwrap(v = 1) { return this._samplerOpt('loopwrap', 'loopWrap', toSignal(v)); }
  /**
   * What a .loop() does at the edge of its region, as a mode number (bare `.loopdir()` is 1):
   *
   *   0 "forward" (default) - playback restarts from the region's start.
   *   1 "pingpong"          - playback reverses direction, alternating forward and backward passes.
   *
   * Rounds and wraps exactly like .loopwrap(), so any signal drives it: .loopdir(irand(2)).
   */
  loopdir(v = 1) { return this._samplerOpt('loopdir', 'loopDir', toSignal(v)); }
  /**
   * Playback rate (repitches) - the speed the playhead leaves .begin() at. Positive runs up to
   * .end(), 0 plays nothing, negative walks backwards out of .begin(), which wraps round to .end() - so a
   * negative speed loops by default and `.speed(-1)` plays the sample backwards from the end,
   * repeating for the event. `.loop(0)` opts out (one backwards pass). To reverse the region as a
   * single pass that lands on the beat, use .flip().
   */
  speed(v) { return this._samplerOpt('speed', 'speed', toSignal(v)); }
  /**
   * Play the window backwards INTO the beat: over 0.5 it reverses .speed() over the .begin()..
   * .end() region and delays the voice so it finishes on .begin() exactly at the step's end - a
   * flipped snare sweeps into the next hit (`s("sd").flip("<1 0>*2")`). Unlike .speed(-1) it is
   * one pass, not a backwards loop, and its timing is anchored to the step rather than the onset.
   * A switch, not a rate, so any 0..1 signal drives it: .flip(rand()).
   */
  flip(v = 1) { return this._samplerOpt('flip', 'flip', toSignal(v)); }
  /** Timestretch factor (2 = twice as long at the same pitch). How it stretches is .stretchmode(). */
  stretch(v) { return this._samplerOpt('stretch', 'stretch', toSignal(v)); }
  /**
   * How a stretched sample is stretched - .stretch(), and .fit()/.splice() in "stretch" mode - as a
   * mode number (bare `.stretchmode()` means 1):
   *
   *   0 "clean" (default) - the two-band stretcher the DJ decks' keylock runs: a phase vocoder
   *                         below 1.9 kHz, WSOLA above it.
   *   1 "grain"           - overlapping 100 ms grains: a rougher sound that smears transients.
   *
   * Named like .fitmode()'s, and a channel like it: values round and wrap, so any signal drives it.
   */
  stretchmode(v = 1) { return this._samplerOpt('stretchmode', 'stretchMode', modeSignal('stretchMode', v)); }
  /**
   * Repitch so the whole sample lasts exactly `measures` cycles at the current tempo -
   * `.fit()` with no argument picks the nearest power of 2 of its natural length (2.4 measures
   * -> 2, 3.6 -> 4). The rate is set from the full file regardless of .begin()/.end()/.slice(),
   * so those select a window within the fitted sample without changing its pitch.
   */
  fit(measures = 'auto', mode) {
    // The mode can stand in the length's place: `.fit("stretch")` is auto length, pitch held.
    if (typeof measures === 'string' && modeIndex('fitMode', measures) >= 0) {
      mode = measures;
      measures = 'auto';
    }
    const out = this._samplerOpt('fit', 'fit', measures === 'auto' ? 'auto' : toSignal(measures));
    return mode === undefined ? out : out.fitmode(mode);
  }
  /**
   * How `.fit()` reaches its length, as a mode number (bare `.fitmode()` means 1):
   *
   *   0 "repitch" (default) - bend the playback rate; pitch follows.
   *   1 "stretch"           - timestretch, as .stretch() does (see .stretchmode()); pitch holds.
   *
   * Named like .splicemode()'s, and a channel like it: values round and wrap, so any signal drives it.
   */
  fitmode(v = 1) { return this._samplerOpt('fitmode', 'fitMode', modeSignal('fitMode', v)); }
  /** Play the nth detected transient slice (wraps past the last one). Needs a WAV sample. */
  slice(v) { return this._samplerOpt('slice', 'slice', toSignal(v)); }
  /**
   * `.slice()`, with each chop fitted to ITS OWN event: `.splice("<0 1 2>*8")` plays those three
   * slices as 8th notes whatever their natural lengths. How it fits is `.splicemode()` - repitch
   * (the default: rate bends, pitch follows, a classic splice) or stretch (timestretched, pitch holds) -
   * and the mode can ride along as the second argument: `.splice("0 1 2 3", "stretch")`.
   *
   * It fits the WINDOW in force, so bare `.splice()` (no slice of its own) fits whatever
   * `.begin()`/`.end()` or an earlier `.slice()` selected - and the on/off is a channel like any
   * other, so `.splice("0 1").when(...)` and fanned `,`-stacks behave as every control does.
   * `.speed()` and `.note()` multiply on top (double speed fills half the event); `.stretch()` in
   * stretch mode multiplies how many events it spans. A `.fit()` stands down while splice is on:
   * both set the rate from a length, and the per-event instruction beats the per-file one.
   */
  splice(v, mode) {
    const on = (v === undefined ? this : this.slice(v))._samplerOpt('splice', 'splice', toSignal(1));
    return mode === undefined ? on : on.splicemode(mode);
  }
  /**
   * How `.splice()` fits a chop to its event, as a mode number (bare `.splicemode()` means 1):
   *
   *   0 "repitch" (default) - bend the playback rate so the chop lasts the event; pitch follows,
   *                           the way .fit() repitches - the classic splice.
   *   1 "stretch"           - timestretch to the event's length, as .stretch() does (see
   *                           .stretchmode()); pitch holds.
   *
   * The mode names are accepted as strings, and it is a channel like .loopwrap(): values round to
   * the nearest mode and wrap, so any signal drives it - .splicemode("<0 1>").
   */
  splicemode(v = 1) { return this._samplerOpt('splicemode', 'spliceMode', modeSignal('spliceMode', v)); }
  /**
   * WHERE the slices are, replacing the sample's own transient analysis: the start positions
   * `.slice(n)` indexes into, as fractions of the file (`.slices([0, 0.131, 0.27])`). Slice k runs
   * from its position to the next one, and the last runs to the end of the file - so three markers
   * are three slices, and a set that doesn't start at 0 simply never plays the pickup before its
   * first marker. `.slice()` still wraps past the end of the set.
   *
   * A STRING (or any pattern of them) names sets defined by `_slices("break", …)` instead, so
   * the chop map can change as it plays: `.slice("0 1 2 3").slices("<tight loose>")`. Names are
   * resolved when the event is emitted, like a preset's, so the definitions can sit anywhere in the
   * buffer - and an unknown name warns once and falls back to the file's own transients rather than
   * dropping the sound. The slice editor (double-click `slice`) writes both halves for you.
   *
   * A named set holds markers PER FILE, so one name follows a changing `.i()`: `.slices("main")`
   * over `s("breaks").i("<19 3>")` chops each break where that break was drawn, and a file the set
   * says nothing about goes back to its own transients (see slices.mjs). An entry can carry that
   * sample's `fit` alongside its markers, since how many cycles a break lasts is a fact about the
   * break - a `.fit()` on the chain overrides it.
   *
   * Unlike the other sampler channels this one adds no structure of its own: the set is a MAP, not
   * a rhythm, so a `<a b>` of them is sampled at the events the pattern already has rather than
   * splitting them further. `.slice()` is what plays the chops.
   */
  slices(v) {
    // Ahead of the source it waits like any other sampler option (see _samplerOpt).
    if (!this.sampler) return this._clone({ samplerPending: { ...(this.samplerPending ?? {}), slices: slicesSignal(v) } });
    return this._clone({ sampler: { ...this.sampler, slices: slicesSignal(v) } });
  }
  /**
   * Which drum machine's pack a name plays: `s("bd").bank("808")` plays the pack "808_bd", and
   * `s("bd:3").bank("808")` its fourth file. A pattern of names is read at each event, like
   * .slices() - it adds no structure. A bank with no pack for a name warns once and plays the name
   * as written, so `s("bd")` still sounds where the bank is not available.
   */
  bank(v) {
    const sig = bankSignal(v);
    if (!this.sampler) return this._clone({ samplerPending: { ...(this.samplerPending ?? {}), bank: sig } });
    return this._clone({ sampler: { ...this.sampler, bank: sig } });
  }

  // -------------------------------------------------------------------------------------------
  // Granular voice. One synth per event, like every other sampler voice, so the amplitude ADSR,
  // the gate, .note()/.speed() and the fx chain all mean what they mean anywhere else - what
  // changes is how the file is read: as a stream of short overlapping grains cut from around
  // .begin(), instead of one pass from it.
  //
  // .grain() is the switch, a per-event sampler channel like .loop(). The three controls that
  // tune it are CHANNEL controls (Sig#channel, the family .pan()/.gain() belong to), because the
  // thing that reads them is the grain, not the event: a grain fires many times inside one note,
  // so its size, rate and place in the stereo field have to be values that are still moving while
  // the note sounds. That is also what makes `.grainpan(rand().range(-1, 1))` scatter grains
  // rather than notes. Each of them turns the switch on if nothing has set it, so a lone
  // .grainsize(0.05) is a granular voice and not a control waiting for one.
  //
  // .begin() does the same double duty on a granular track: a begin with a rhythm of its own still
  // makes events and is read at their onsets, and a continuous one - an LFO, rand(), a constant
  // plus either - is streamed and read by every grain (see the scheduler's _grainPosSig).
  // -------------------------------------------------------------------------------------------

  /**
   * Plays the sample as a stream of short overlapping grains cut from around .begin(), instead of
   * one pass through it. Over 0.5 is on, so it patterns like .loop(): `.grain("<0 1>")` alternates
   * plain and granular playback. The voice sounds for the event's length and takes the amplitude
   * envelope as a whole; .grainsize(), .grainrate(), .grainshape() and .grainpan() set the grains.
   *
   *   s("pad").grain().begin(saw(0.25).range(0.2, 0.6)).attack(0.4).release(1.5)
   */
  grain(v = 1) { return this._samplerOpt('grain', 'grain', toSignal(v)); }
  /** Length of each grain in seconds. Read as each grain starts, so it can move inside a note. */
  grainsize(v) { return this._grainChannel('grainsize', v); }
  /** Grains per second. Overlap is .grainsize() times this. Read continuously. */
  grainrate(v) { return this._grainChannel('grainrate', v); }
  /**
   * Stereo position of each grain, -1 (left) .. 1 (right), read as the grain starts - so a fast
   * signal places every grain separately: `.grainpan(rand().range(-0.6, 0.6))`. Applied ahead of
   * the fx chain; .pan() still places the whole track after it.
   */
  grainpan(v) { return this._grainChannel('grainpan', v); }
  /**
   * The amplitude window of each grain: a drawn shape ("0,0 0.1,1,-4 1,0"), the name of a shape
   * definition or preset ("pluck"), or a pattern of names ("<pluck swell>") read at each event.
   * Unset, grains take a symmetric bell.
   */
  grainshape(v) {
    const shape = grainShapeSignal(v);
    const on = this._grainOn();
    if (!on.sampler) return on._clone({ samplerPending: { ...(on.samplerPending ?? {}), grainShape: shape } });
    return on._clone({ sampler: { ...on.sampler, grainShape: shape } });
  }

  _grainChannel(name, v) {
    return this._grainOn()._clone({ channel: { ...this.channel, [name]: toSignal(v) } });
  }

  // A grain control implies the switch - unless the chain has already said something about it, in
  // which case `.grain("<0 1>").grainsize(0.05)` keeps its pattern.
  _grainOn() {
    if (this.sampler?.grain || this.samplerPending?.grain) return this;
    return this.grain();
  }

  // ADSR amplitude envelope over the voice. attack/decay/release are SECONDS, the way a sampler
  // and env() both measure them: .attack(0.005) is 5ms of fade-in whatever the note, the file or
  // the speed, which is what lets an envelope line up with the sound itself (shaving a harsh
  // transient). Attack->decay->sustain run across playback; once the note ends the envelope
  // releases from wherever it is. sustain is a 0..1 level. All default to 0 (sustain 1), which
  // floors to the tiny declick the sampler used before, so unset ADSR is unchanged.
  //
  // .envscale() multiplies the three times at emit time (osc-engine's envelopeSeconds), so times
  // that follow the note instead are `.envscale(dur())`.
  /** Attack time in seconds - the fade-in from silence toward full. */
  attack(v) { return this._samplerOpt('attack', 'attack', toSignal(v)); }
  /** Decay time in seconds - the fall from the attack peak to the sustain level. */
  decay(v) { return this._samplerOpt('decay', 'decay', toSignal(v)); }
  /** Sustain level, 0..1 - the held level after decay (a level, not a duration). */
  sustain(v) { return this._samplerOpt('sustain', 'sustain', toSignal(v)); }
  /** Release time in seconds - the fade-out once the note ends. */
  release(v) { return this._samplerOpt('release', 'release', toSignal(v)); }
  /** Short for .attack(). */
  att(v) { return this.attack(v); }
  /** Short for .decay(). */
  dec(v) { return this.decay(v); }
  /** Short for .sustain(). */
  sus(v) { return this.sustain(v); }
  /** Short for .release(). */
  rel(v) { return this.release(v); }
  /** Multiplies attack, decay and release (not sustain): `.envscale(dur())` scales them by the note's length. */
  envscale(v) { return this._samplerOpt('envscale', 'envScale', toSignal(v)); }
  /** Set all four ADSR controls at once: .adsr(attack, decay, sustain, release). */
  adsr(a, d, s, r) {
    let out = this;
    if (a !== undefined) out = out.attack(a);
    if (d !== undefined) out = out.decay(d);
    if (s !== undefined) out = out.sustain(s);
    if (r !== undefined) out = out.release(r);
    return out;
  }

  /**
   * Note pattern for this track - works before or after .synth(): note("c3 e3").synth("X")
   * and synth("X").note("c3 e3") are equivalent. On a synth track the note merges onto the
   * events already there, like any other control: a patterned note cuts the events it falls
   * across (synth("X").note("c3 e3") plays c3 then e3), and a note that holds across the cycle
   * ("F0", 60, "<c3 e3>") sets the pitch of each event without adding or cutting any, so
   * struct("1 ~ 1 1").note("F0") plays F0 on each hit. The chain, params, channel strip and
   * note channels are kept.
   *
   * On a sampler pattern it repitches instead: 60 ("c3") plays the sample as recorded, 72 an
   * octave up. Takes note names, numbers, mini strings, or any Sig, sampled per onset. A
   * patterned note also gives structure - each fresh note step retriggers the sample, gated
   * to its step - so s("pluck").note("45 52 _ 57") plays a melodic line from one sample.
   */
  /**
   * `.seq("0 . 0.4:3 .")` - the track's notes as a seq() row: `.note(seq("…"))`, its widget drawn
   * where it is written. On a midikeys() track it plays beside the keys, in their scale.
   */
  seq(line) {
    if (!(line instanceof Sig && line.acidLine && line.seqPick)) {
      throw new Error('[signal] .seq() takes a row of steps, as seq() does: .seq("0 . 0.4:3 .") or .seq(16)');
    }
    return this.note(line);
  }

  note(value) {
    return this._noteLike(note(value));
  }

  /**
   * Scale-degree pattern for this track - n()'s builder semantics as a method, so it too works
   * before or after .synth(), and on samplers: s("pluck").n("0 2 4").scale("F minor") repitches
   * by degree exactly like a synth melody (degrees are plain numbers until .scale()).
   */
  n(value) {
    return this._noteLike(n(value));
  }

  /**
   * A drawn roll played ALONGSIDE what this signal already plays, rather than in place of it:
   * `kb(1).pianoroll("kb")` puts a roll under a live keyboard, `n("<0 1 2>").sc(3).pianoroll()`
   * under a pattern. Takes exactly what the builder takes - drawn notes, a name, a pattern of
   * names, options - and a bare `.pianoroll()` gets a roll named after its track, same as a bare
   * `pianoroll()` does.
   *
   * This is the ONE note method that layers instead of merging (.note()/.n() set the pitch of the
   * events already there; see _noteLike), because it is the one whose data you go on to edit by hand: the point of
   * writing it after a source is to keep hearing the source while you draw. Both sides keep their
   * own timing and their own note channels, exactly as a `,`-stack does.
   *
   * A live midikeys() route survives the mix (it rides the track's metadata and plays engine-side,
   * so the roll and the keys sound together), which is what makes the roll's ● rec and capture
   * buttons work on a keyboard track: they find this call and write what was played into it.
   */
  pianoroll(str = '', opts = {}) {
    // `pianoroll` here is the builder, not this method - a class method's name is not a binding in
    // its own body.
    const roll = pianoroll(str, opts);
    // A bare control in head position (`vel("1!4").pianoroll(…)`) has no note layer of its own, so
    // there is nothing to mix WITH: the roll is simply the pattern those velocities play, which is
    // what .note()/.n() already do with a head control. See _fromHeadCtl.
    if (this.ctl) return this._swapNotes(roll);
    // Under a sampler - s("brk").slice(pads(16)).pianoroll() - the roll's notes play the chain's
    // source, each repitched by its own pitch and taking its own file and slice: what
    // pianoroll(...).s("brk") plays. Left as they were, their pitches were played as pack names.
    if (this.sampler && this.samplerSrc != null) {
      return this._mixNotes(roll._asSampler('s', this.samplerSrc, this.samplerKind ?? 'pack', 'a source'));
    }
    return this._mixNotes(roll);
  }

  /**
   * The named track's pattern with THIS signal's notes swapped in - the method form of copy():
   *
   *   kick2: pianoroll("kickB").copy("kick")   // kick's chain and feel, playing the kickB roll
   *
   * Everything the copied block chained - instrument, fx, params, channel strip - carries over,
   * and this signal becomes its note source: its notes swapped in whole (see _swapNotes), so the copy's
   * own note channels (drawn velocities, clips) re-merge onto the new grid. Use
   * the bare builder - copy("kick") - when the copy should play the original's notes too.
   */
  copy(name) {
    // `copy` here is the builder, not this method (a class method's name is not a binding in its
    // own body), same trick as .pianoroll() above.
    const sig = copy(name);
    if (this.ctl) {
      warnUser('[copy] a control head has no notes to swap into a copy - write the control after it instead: copy("kick").vel(...)');
      return sig;
    }
    // A sampler can't take the swap through _noteLike - that is .note()'s repitch semantics,
    // which keeps the copied grid - so it re-grids instead (see _samplerRegrid).
    return sig.sampler ? sig._samplerRegrid(this) : sig._swapNotes(this);
  }

  /**
   * The named track's NOTES swapped in as THIS chain's pattern - the method form of pcopy(), and
   * the mirror image of .copy(): `synth("X").fx("Y").pcopy("a")` keeps this chain and plays a's
   * notes through it, swapped in whole (this chain's own note channels re-merge onto the
   * copied grid - see _swapNotes). Use the bare builder - pcopy("a") - when
   * there is no chain yet to keep.
   */
  pcopy(name) {
    // `pcopy` here is the builder, same trick as .copy() above. A sampler chain re-grids for the
    // reason .copy() does: the incoming notes must BE the events, not a repitch channel.
    const notes = pcopy(name);
    return this.sampler ? this._samplerRegrid(notes) : this._swapNotes(notes);
  }

  /**
   * `this` and `sig` sounding at once, keeping THIS signal's track metadata - the instrument, the
   * chain, the channel strip, the note channels, and (the reason this exists) a live midikeys()
   * route. A stack is a concatenation of step grids and nothing more, which is exactly what mini's
   * `,` builds.
   *
   * The channels are deliberately NOT merged onto the incoming grid here: they are read against
   * each step at emit time (see channelAt), and a value the step already carries wins - so a
   * track-wide `.vel(0.6)` covers both layers while the roll's own drawn velocities still stand.
   */
  _mixNotes(sig) {
    const mine = this.stepsForCycle;
    const theirs = sig.stepsForCycle;
    const stepsForCycle = mine ? (cycle) => [...mine(cycle), ...theirs(cycle)] : theirs;
    // A layer that rests where the other sounds is silent there, not a rest for both.
    const sample = (t, cps, pos) => this.sample(t, cps, pos) ?? sig.sample(t, cps, pos);
    const out = new Sig(sample, { ...this._meta(), stepsForCycle });
    // Same rule the cat()/seq() join follows: a unanimous kind survives, a mixed one has no honest
    // answer. Worth saying out loud here, though - a roll is always absolute notes, so mixing one
    // into a degree pattern and then asking for a scale would read its MIDI numbers as degrees.
    if (this.pitchKind && sig.pitchKind && this.pitchKind !== sig.pitchKind) {
      out.pitchKind = null;
      warnUser(`[signal] .pianoroll() mixed a roll (absolute notes) into a ${this.pitchKind} pattern - a later .scale()/.sc() has no one way to read both. Put .sc() before .pianoroll() so the degrees are notes by the time the roll joins them.`);
    } else {
      out.pitchKind = this.pitchKind ?? sig.pitchKind;
    }
    return out;
  }

  /**
   * Destructures multi-field tokens into separate note/velocity/duration controls:
   * `"<36:1:4 ~ 47:0.5:3 ~>*8".as("note:vel:clip")`. Each token's fields are split on ":" and
   * read in the order the spec names them. The pitch fields are `note` (MIDI number or note name)
   * and `n` (scale degree - map it with .scale() afterwards); every other field is a CONTROL, by
   * the name of the method that sets it - any of the note controls (`vel`, 0..1 velocity for that
   * one event; `clip`, duration as a multiple of the token's own step width - at *8, clip 3 rings
   * for three eighth-slots; `nudge`, how far off its grid position that one event plays, as a
   * fraction of its own step - `38::0.04` pushes just that snare late; `swing`/`swinggrid`) or any
   * of the sampler controls (`i`, which file of the pack; `slice`, which chop of it - what a
   * slice-mode piano roll writes; `begin`/`end`/`speed`/`flip`/`loop`/`stretch`/`fit`/`attack`/…
   * - see SAMPLER_CONTROLS for the whole list). Missing/empty fields keep their defaults, so a
   * spec only costs the tokens that use it. This is the form the piano roll's →♪ button writes (a
   * live recording goes into a roll, not a string - see record.mjs).
   *
   * Each field is set onto the SAME channel the equivalent method would use - `note`/`n` become
   * the pitch value stream, `vel` a velocity signal (as if by .vel()), `clip` a duration scale
   * (as if by .clip()), `nudge` a per-event time offset (as if by .nudge(), and still added to by a
   * later .swing()) - so any of them can be overridden afterwards: `"<0 1 0.5>".as("vel")`
   * carries the velocities and a later .note("f3") (or .s("rave")) supplies the pitch/sound while
   * the velocities ride along. The sampler controls are the exception: there is no sampler yet for
   * a channel to live on, so each token's value rides on its own event (step.cfg, the same place a
   * drawn roll puts its index and chop, and what the scheduler reads first) and the .s("pack") that
   * follows carries it through; a later .speed()/.i()/… replaces it, as setting a control always
   * does. `splice` reads as .splice() does - the token's value is the chop, played fitted to its
   * event. A spec with no pitch field - `.as("vel:clip")`, `.as("vel:flip")`, `.as("i")` - is a
   * note-less pattern: every present token fires the default note (like a note-less synth("X")) at
   * its velocity/clip, until a later .note()/.n() sets the pitch. Rests (`~`) stay rests
   * throughout.
   */
  as(spec) {
    const fields = String(spec).split(':').map((f) => f.trim().toLowerCase());
    // The pitch fields, then every control there is (note channels and sampler channels alike).
    const KNOWN = ['note', 'n', ...SAMPLER_CONTROL_NAMES];
    for (const f of fields) {
      if (!KNOWN.includes(f)) {
        throw new Error(`[signal] .as(): unknown field "${f}" - fields are note, n, or any control: ${SAMPLER_CONTROL_NAMES.join(', ')} (e.g. .as("note:vel:clip"))`);
      }
    }
    if (!this.stepsForCycle) {
      throw new Error('[signal] .as() needs a step pattern, e.g. "<36:1:4 ~>*8".as("note:vel:clip")');
    }
    // Pull field `f` out of one "a:b:c" token. A token missing that field (or a rest) yields null -
    // a gate-off for the pitch stream, "use the default" for vel/clip.
    const fieldOf = (raw, f, coerce) => {
      const p = String(raw).split(':')[fields.indexOf(f)];
      return p === undefined || p === '' ? null : coerce(p);
    };
    // The same field pulled out as its own sub-signal over this pattern's step grid.
    const fieldSig = (f, coerce) => this.mapValue((raw) => fieldOf(raw, f, coerce));
    const noteFields = fields.filter((f) => NOTE_CONTROLS[f]);
    const samplerFields = fields.filter((f) => SAMPLER_CONTROLS[f] && f !== 'note');
    // The controls are split off PER STEP rather than by sampling a parallel signal at each onset,
    // because every field here comes off the same token: a chord cell - `[57:0.8,59:10]`, what the
    // piano roll writes for a chord whose notes differ in length or velocity - puts two steps at the
    // SAME onset, and a point sample there can only return one of the two values (both notes would
    // take the first layer's clip). Walking the steps keeps each token's fields with its own note -
    // which is also what lets the notes of one chord be splayed apart by their own nudges.
    // A note control lands as a plain key on the event, the same one .vel()/.clip()/.nudge() merge.
    let base = this;
    if (noteFields.length || samplerFields.length) {
      const split = (s) => {
        if (s.value == null) return s;
        const step = { ...s };
        for (const f of noteFields) {
          const v = fieldOf(s.value, f, Number);
          if (v != null && !Number.isNaN(v)) step[NOTE_CONTROLS[f].key] = v; // absent -> unset, i.e. the default
        }
        // Sampler config, so these go under `cfg` rather than on the step itself - the keys the
        // scheduler reads per event, and the ones a later .i()/.speed()/… would clear and replace.
        for (const f of samplerFields) {
          const v = fieldOf(s.value, f, Number);
          if (v == null || Number.isNaN(v)) continue;
          // .splice(n) is .slice(n) with the splice flag on; the field says the same thing.
          if (f === 'splice') step.cfg = { ...step.cfg, slice: v, splice: 1 };
          else step.cfg = { ...step.cfg, [SAMPLER_CONTROLS[f].key]: v };
        }
        return step;
      };
      base = this._clone({ stepsForCycle: (cycle) => this.stepsForCycle(cycle).map(split) });
    }
    // The value stream is the pitch tokens (note = absolute MIDI, n = scale degree). With no pitch
    // field every present token fires the default note, so a vel/clip-only spec still triggers
    // (and a later .note()/.n() can replace this placeholder pitch). mapValue keeps each step's
    // other fields, so the vel/end stamped above ride through onto the pitch grid.
    let out;
    if (fields.includes('note')) out = withPitchKind(base.mapValue((raw) => fieldOf(raw, 'note', parseNoteValue)), 'note');
    else if (fields.includes('n')) out = withPitchKind(base.mapValue((raw) => fieldOf(raw, 'n', Number)), 'degree');
    else out = withPitchKind(base.mapValue(() => DEFAULT_SYNTH_NOTE), 'note');
    // The note controls also ride as note channels (the same ones .vel()/.clip()/.nudge() set) so
    // they survive a later .note()/.n()/.s() replacing the trigger grid - that's what lets
    // .as("vel").note("f3") work. They are NOT merged onto THIS grid (no .vel()/.clip() call here):
    // the per-step split above already put each token's own value on its own event, which a merge
    // would overwrite.
    if (!noteFields.length) return out;
    const noteChannels = { ...out.noteChannels };
    for (const f of noteFields) noteChannels[NOTE_CONTROLS[f].key] = fieldSig(f, Number);
    // The sampler fields get no channel of their own: the per-step stamp above is the whole of them.
    return out._clone({ noteChannels });
  }

  /**
   * Play this pattern's notes with a sample pack as the sound - the method form of s(). Whatever
   * pitch this pattern carries (from note()/n()/.as("note")) becomes the sampler's repitch note
   * and the value stream becomes the pack name, so `note("c e g").s("rave")` plays the rave sample
   * as a three-note line and `"<0 1 0.5>".as("vel").note("f3").s("rave")` keeps the velocities.
   * Configure it with .i()/.begin()/.speed()/etc. exactly like the s("...") builder.
   */
  s(pack) {
    return this._asSampler('s', pack, 'pack', 'a sample pack name, e.g. note("c e g").s("rave")');
  }

  /**
   * The method form of se() - play this pattern's notes with one exact file as the sound, by its
   * path under the samples folder: `note("c e g").se("hits/stab.wav")`. Everything .s() does about
   * pitch and velocity applies unchanged; only how the file is named differs.
   *
   * The argument is a plain path, NOT a mini string - so unlike the se("…") builder it needs no
   * single quotes around a path with a "/" in it. Quotes here would be part of the filename, so
   * they're rejected rather than silently looked up.
   */
  se(file) {
    return this._asSampler('se', file, 'file', 'a sample file path, e.g. note("c e g").se("hits/stab.wav")');
  }

  /**
   * The method form of sr() - play this pattern's notes with a bounce as the sound, by name.
   * A plain name, not a mini string (see .se()).
   */
  sr(name) {
    return this._asSampler('sr', name, 'rec', 'a recording name, e.g. note("c e g").sr("stab")');
  }

  /**
   * The method form of sp() - play this pattern's notes with a NAMED pack as the sound:
   * `note("c e g").sp("kit")`. Like .s(), the argument may be a pattern of names ("<kit kit2>");
   * each step's pitch becomes the repitch note, and the index picks the file (.i(), or an index
   * roll's rows).
   */
  sp(name) {
    return this._asSampler('sp', name, 'named', 'a pack name, e.g. note("c e g").sp("kit")');
  }

  /**
   * The method form of say() - play this pattern's notes with spoken text as the sound, each
   * note's pitch repitching it: `note("c3 e3 g3").say("hi there", "Whisper")` says the whole
   * phrase on every note. The text is literal, as say()'s is; a pattern of phrases is a pattern
   * argument (`.say(mini("<hello goodbye>"))`), and the voice may be a pattern too.
   */
  say(text, voice) {
    let src = text;
    if (voice != null && text != null) {
      const value = text instanceof Sig ? null : String(text).trim();
      src = withVoice(text instanceof Sig ? text : new Sig(() => value, { stepsForCycle: () => [{ start: 0, end: 1, value }] }), voice);
    }
    return this._asSampler('say', src, 'say', 'some text to say, e.g. note("c e g").say("hello")');
  }

  _asSampler(method, value, kind, expected) {
    // A control in head position - vel("1!4").s("bd") - is a channel plus a trigger grid, never a
    // pitch: without this its velocities would be read as the repitch note (see _fromHeadCtl).
    if (this.ctl) return this._fromHeadCtl((trigger) => trigger._asSampler(method, value, kind, expected));
    if (this.hitRow) return this._hitsAsNotes()._asSampler(method, value, kind, expected);
    // A Sig argument is a patterned source name - both what the editor's transpile hands us for
    // ANY string (it wraps every pattern-position literal in mini(), so .s("bd") arrives as a
    // one-atom Sig) and the method spelling note("c e g").s("<bd sd>"). It's sampled at each
    // onset: the notes own the structure, the name pattern adds no triggers of its own.
    const nameSig = value instanceof Sig ? value : null;
    if (!nameSig && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`[signal] .${method}() takes ${expected}`);
    }
    // A quoted-looking argument is the mini-string spelling leaking into the method form, where
    // the value is literal - fail loudly instead of hunting for a file whose name has quotes in it.
    if (!nameSig && kind !== 'pack' && kind !== 'say' && /^['"]|['"]$/.test(value.trim())) {
      throw new Error(`[signal] .${method}() takes ${expected} - drop the quotes (they're only needed inside a ${method}("…") pattern)`);
    }
    const name = nameSig ? null : value.trim();
    // This pattern's values are the pitch: keep them as the sampler's repitch note and swap the
    // value stream for the source name over the same grid. An existing sampler keeps its
    // note (re-.s()-ing just changes what plays).
    const noteSig = this.sampler?.note ?? this;
    // ...and picks up any option written ahead of the source (see _samplerOpt's samplerPending).
    const sampler = { ...(this.sampler ?? this.samplerPending ?? {}), note: noteSig };
    // Each step's own pitch also rides as its repitch note (step.cfg.note, where the scheduler
    // reads merged values first): a chord - two steps at ONE onset, what pianoroll() draws - can't
    // be told apart by sampling the note channel at that shared onset, the same reason .as() walks
    // steps for vel/clip. Only on the synth->sampler conversion: an existing sampler's step values
    // are pack names, not pitches. Later .note()/.add() replace it per event (stampCfg's clear).
    const wasSampler = !!this.sampler;
    const stepsForCycle = this.stepsForCycle
      ? (cycle) => {
          const out = [];
          for (const s of this.stepsForCycle(cycle)) {
            if (s.value == null) {
              out.push(s);
              continue;
            }
            const step = { ...s };
            if (nameSig) {
              const ev = readEvent(nameSig, cycle + s.start);
              if (ev.value == null) continue; // a rest in the name pattern silences the event
              step.value = String(ev.value);
              const locs = joinLocs(s, ev);
              if (locs.length) step.locs = locs;
            } else {
              step.value = name;
            }
            if (!wasSampler && typeof s.value === 'number') step.cfg = { ...step.cfg, note: s.value };
            out.push(step);
          }
          return out;
        }
      : null;
    // Velocity carries through untouched: it's a note channel now (Sig#noteChannels), read the same
    // way on synth and sampler tracks, so a vel set while this was a synth track (.vel()/.as("vel"))
    // needs no relocation - the walker maps step.vel / the channel to sample gain on the sampler
    // path exactly as it maps it to MIDI velocity on the synth path.
    const sample = nameSig
      ? (t, cps, pos) => {
          const v = nameSig.sample(t, cps, pos);
          return v == null ? null : String(v);
        }
      : (t, cps, pos) => (this.sample(t, cps, pos) == null ? null : name);
    const eventAt = nameSig ? mapEventAt(nameSig, (v) => String(v)) : mapEventAt(this, () => name);
    return new Sig(sample, { stepsForCycle, eventAt, ...this._meta(), sampler, samplerPending: null, samplerKind: kind, samplerSrc: nameSig ?? name });
  }

  /**
   * Prints every event this track fires to the editor's console (and devtools with it - see the
   * scheduler's setEventLogger). A debugging aid for "why is this silent / why does it drop
   * out": each line carries the onset and end of the event in cycles plus the
   * config the engine actually resolved, so a sampler line shows the begin/end window, the rate
   * .fit()/.speed()/.note() worked out to, and how much audio that window holds against how long
   * the event is - a window shorter than its event is a hole in the sound.
   *
   *   tops: s("breaks:35").fit().begin("<0 0.75>").log()
   *   [tops] 1.000 -> 2.000  s breaks i=35 begin=0.75 end=1 speed=1.006 audio=0.50c/1.00c gap=0.50c
   *
   * Anywhere in the chain does the same thing - it's a flag on the track, not a step in the
   * pattern. Remove it to stop logging; it costs nothing when it isn't there.
   */
  log(on = true) {
    return this._clone({ logging: !!on });
  }

  /**
   * How this track is drawn in the editor's displays - its events in a punchcard() behind the
   * code, its trace, its own .scope() and the rest: a CSS color name or a hex color.
   *
   *   bass: note("c2 eb2").synth("Wavetable").color("orange")
   *
   * Anywhere in the chain; it never changes the sound. A track without one gets a color of its
   * own from the theme, the same one every evaluation - and so does a bare `.color()`, which the
   * editor draws as a swatch that opens a color picker.
   */
  color(c) {
    if (c === undefined) return this._clone({ trackColor: null });
    // A string argument arrives as a mini pattern; its text is the color written.
    const raw = c instanceof Sig && typeof c.miniText === 'string' ? c.miniText : c;
    const name = trackColorOf(raw);
    if (name === null) {
      const said = typeof raw === 'string' ? JSON.stringify(raw) : c instanceof Sig ? 'a pattern' : String(raw);
      warnUser(`[signal] .color() takes a CSS color name or a hex color, like .color("pink") or .color("#ff7a9c") - got ${said}; using the track's own`);
    }
    return this._clone({ trackColor: name });
  }

  /**
   * Marks this track as one you bounce to audio, and gives the editor a handle to hang the
   * recorder panel off: click the `record` name and the panel opens on this block, showing its
   * live level. Press its button (or ctrl+b anywhere in the block) and it records from the next
   * phrase boundary for `cycles` cycles, files the result under ~/.poptart/recordings, mutes this
   * block and writes `label: sr("name").slow(cycles)` in below it.
   *
   *   bass: note("c2 eb2").synth("Serum 2").record({ cycles: 8 })
   *
   * It changes nothing about the sound - like .log(), it's a flag on the track, not a step in the
   * pattern, and anywhere in the chain does the same thing. `name` is what the recording will be
   * called (the block's label if you leave it out; either way a name already in use gets a "-2"),
   * and `wrapTail` folds the release tail back over the head for a track that was silent going in
   * - leave it off when bouncing a loop that's already running, whose head already carries the
   * previous pass's tail. The finished take is normalized to a -1 dBFS peak; `normalize: false`
   * keeps the level it was recorded at.
   *
   * ctrl+b needs none of this: it bounces whichever block the cursor is in. .record() is for
   * seeing the signal and setting the length up front.
   */
  record(opts = {}) {
    if (typeof opts === 'number') return this.record({ cycles: opts }); // .record(8) shorthand
    if (typeof opts !== 'object' || opts === null) {
      throw new Error('[signal] .record(...) takes options, e.g. .record({ cycles: 8, name: "bass" })');
    }
    const cycles = opts.cycles ?? 4;
    if (!Number.isFinite(Number(cycles)) || Number(cycles) < 1) {
      throw new Error(`[signal] .record() cycles must be a positive number of cycles (got ${JSON.stringify(opts.cycles)})`);
    }
    if (opts.name != null && typeof opts.name !== 'string') {
      throw new Error('[signal] .record() name must be a string, e.g. .record({ name: "bassline" })');
    }
    return this._clone({
      recordOpts: { cycles: Math.round(Number(cycles)), name: opts.name ?? null, wrapTail: opts.wrapTail === true, normalize: opts.normalize !== false },
    });
  }

  /**
   * A row of hits as notes: steps("x . x .").s("sd") plays each x at the default note, where
   * reading the hit's 1 as a pitch would play MIDI note 1. A number written in a cell is that note.
   */
  _hitsAsNotes() {
    return withPitchKind(this.mapValue((v) => (v === 1 ? DEFAULT_SYNTH_NOTE : v))._clone({ hitRow: false }), 'note');
  }

  _noteLike(sig) {
    // A control in head position carries no pitch, so the pitch arriving now is the trigger and the
    // control keeps its own channel: vel("1!4").note("c2") is note("c2").vel("1!4"), four events.
    // Without this the tag is simply dropped (it isn't track metadata) and with it the velocities -
    // leaving the note pattern's bare grid, one event per cycle.
    if (this.ctl) return this._fromHeadCtl((trigger) => trigger._noteLike(sig));
    if (this.sampler) {
      const stepsForCycle = crossMerge(this.stepsForCycle, sig, stampCfg('note'));
      return this._clone({ sampler: { ...this.sampler, note: sig }, stepsForCycle });
    }
    // A live source (synth("X").note(kb(1))) has no grid to merge - its notes arrive as played.
    if (sig.midiNotes || sig.inputSource || !this.stepsForCycle) return this._swapNotes(sig);
    // Synth track: the note is a control like any other, merged onto the events the way crossMerge
    // merges every control - a patterned note mixes (synth("X").note("c3 e3") cuts the whole-cycle
    // default note in two), a note that only holds across the cycle (note("F0"), "<c3 e3>")
    // neither cuts nor re-strikes anything, so struct("1 ~ 1 1").note("F0") plays F0 on each hit.
    // The note channels are already on the events and stay there. pitchKind follows the note
    // signal: whether these are notes or degrees is a property of the values just supplied, so a
    // later .scale() reads them the right way even on a synth("X") track.
    const stepsForCycle = mergeNotes(this.stepsForCycle, sig);
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), {
      stepsForCycle, ...this._meta(), pitchKind: sig.pitchKind,
    });
  }

  /**
   * The note-REPLACING swap .copy()/.pcopy() mean on a synth track (and what a live source does
   * to one): `sig`'s events become the pattern, and everything chained so far (instrument, fx,
   * params, channel strip...) carries over. A live source keeps its own midiNotes (the chain's meta
   * would otherwise null it out), and pitchKind follows the incoming notes. Any note channels
   * attached earlier (`.as("vel").pcopy(...)`) re-merge onto the new grid - the whole point of
   * holding them separately from the grid (see Sig#noteChannels).
   */
  _swapNotes(sig) {
    if (this.ctl) return this._fromHeadCtl((trigger) => trigger._swapNotes(sig));
    if (this.sampler) return this._noteLike(sig);
    // A seq() line on a midikeys() track picks its notes in the scale its keys are laid out in on a
    // pad controller: the track's .scale(), else the song's, else DEFAULT_SCALE.
    if (this.midiNotes && sig.acidLine && sig.seqPick && !sig.seqPick.home) {
      return this._keysLine(seqLine(sig._acidHeights(), this.midiNotes.scale ?? globalScale() ?? DEFAULT_SCALE, sig.seqPick));
    }
    const stepsForCycle = applyNoteChannels(sig.stepsForCycle, this.noteChannels);
    return sig._clone({ ...this._meta(), stepsForCycle, midiNotes: sig.midiNotes ?? this.midiNotes, pitchKind: sig.pitchKind });
  }

  // `line` (a seq() line) as this midikeys() track's notes, the chain carried over as _swapNotes
  // carries it, still a line a later .scale() picks again.
  _keysLine(line) {
    const stepsForCycle = applyNoteChannels(line.stepsForCycle, this.noteChannels);
    const out = line._clone({ ...this._meta(), stepsForCycle, midiNotes: this.midiNotes, pitchKind: 'note', acidLine: true, seqPick: line.seqPick });
    out.acidHeights = line.acidHeights;
    return out;
  }

  /**
   * The grid-REPLACING swap .copy()/.pcopy() mean, on a SAMPLER track: `noteSig`'s events become
   * the grid, and this track's source, controls and chain re-fold onto them - exactly the track
   * that typing the same chain over the new notes would build. _noteLike can't serve here: its
   * sampler branch is .note()'s repitch semantics - the incoming pitches sampled AT the sampler's
   * own onsets - which for a copy kept the copied grid and dropped every new note falling between
   * its onsets: a track that never sounded (found 2026-10-03).
   */
  _samplerRegrid(noteSig) {
    // A sampler whose source can't be recovered (none was ever recorded on this Sig) keeps the
    // old annotate behavior rather than silencing or throwing.
    if (this.samplerSrc == null) {
      const stepsForCycle = crossMerge(this.stepsForCycle, noteSig, stampCfg('note'));
      return this._clone({ sampler: { ...this.sampler, note: noteSig }, stepsForCycle });
    }
    const method = { pack: 's', file: 'se', rec: 'sr', named: 'sp', say: 'say' }[this.samplerKind] ?? 's';
    let out = noteSig._asSampler(method, this.samplerSrc, this.samplerKind, 'a sample source');
    for (const [key, v] of Object.entries(this.sampler)) {
      if (v == null || key === 'note') continue; // the new notes ARE the repitch now
      // slices/grainShape/bank are set without a grid merge (they add no structure); every other key
      // is a control and folds in exactly as its chain method did.
      if (key === 'slices' || key === 'grainShape' || key === 'bank') out = out._clone({ sampler: { ...out.sampler, [key]: v } });
      else out = out._samplerOpt(key, key, v);
    }
    // The chain, params, channel strip and note channels carry over exactly as the synth path's
    // grid swap carries them (see _noteLike above); the grid and sampler stay the rebuilt ones.
    return out._clone({
      ...this._meta(),
      sampler: out.sampler,
      samplerPending: null,
      samplerKind: this.samplerKind,
      samplerSrc: this.samplerSrc,
      stepsForCycle: applyNoteChannels(out.stepsForCycle, this.noteChannels),
      pitchKind: noteSig.pitchKind,
      midiNotes: noteSig.midiNotes ?? this.midiNotes,
    });
  }
}

/**
 * The signal type itself, as userland sees it. Two uses:
 *
 *   Signal(1)                       // constant signal (also takes a mini string or a Sig)
 *   Signal.prototype.co = function (num) {   // extend the language through the
 *     return this.o(num).gain(...);          // prototype - every pattern,
 *   };                                       // LFO, and mini string picks the method up
 *
 * It's a plain callable (no `new` needed) sharing `Sig`'s prototype, so `instanceof Signal`
 * holds for every signal and prototype extensions land on all of them. A bare number stays a
 * continuous constant (no step grid - the right thing for controls); use n()/note()/mini() when
 * the constant should have a whole-cycle step (a trigger).
 */
export function Signal(value) {
  return toSignal(value);
}
Signal.prototype = Sig.prototype; // one shared prototype: extending Signal extends every Sig

// Warps a step grid by a rate that varies across the cycle (patterned .fast()/.slow()). The rate
// pattern's own steps become windows: within window [start,end) at `rate`, the whole pattern is
// laid over the cycle sped by `rate` (via the constant-rate warpSteps) and only onsets falling in
// the window are kept - the same windowed semantics as mini-notation's "a*[2 3]". `cont` tails
// (ties/echoes/reverse spill) overlapping the window carry through. A resting or non-numeric rate
// step is a silent window.
const WARP_WIN_EPS = 1e-9;
function warpStepsWindowed(baseStepsForCycle, factorSig) {
  return (cycle) => {
    const out = [];
    for (const w of factorWindows(factorSig, cycle)) {
      if (!Number.isFinite(w.rate) || w.rate === 0) continue;
      // The rate atom driving this window (the "-1"/"1" of .fast("-1 1")) lights up with the notes
      // it warps - union its span onto each step falling in the window.
      const tag = (s) => withLocs(s, w.locs);
      for (const s of warpSteps(baseStepsForCycle, w.rate)(cycle)) {
        if (s.cont) {
          if (s.start < w.end - WARP_WIN_EPS && s.end > w.start + WARP_WIN_EPS) out.push(tag(s));
        } else if (s.start >= w.start - WARP_WIN_EPS && s.start < w.end - WARP_WIN_EPS) {
          out.push(tag(s));
        }
      }
    }
    return out.sort((a, b) => a.start - b.start);
  };
}

// The rate windows a factor signal supplies for a cycle: one window per step of a step pattern
// (["2 3"] -> two half-cycle windows), or a single full-cycle window for a whole-cycle/constant
// factor (a number, "<2 3>", or a continuous signal sampled at the cycle midpoint).
function factorWindows(factorSig, cycle) {
  if (factorSig.stepsForCycle) {
    return factorSig
      .stepsForCycle(cycle)
      .filter((s) => s.value != null && !s.cont)
      .map((s) => ({ start: s.start, end: s.end, rate: Number(s.value), locs: stepLocs(s) }));
  }
  return [{ start: 0, end: 1, rate: Number(factorSig.sample(cycle + 0.5, 1)), locs: [] }];
}

// A value as arithmetic sees it: a number, a numeric string, or a NOTE NAME - "C2" is MIDI 48, so
// `note("C2".add("0 12"))` transposes instead of producing NaN. The operand is a pattern of notes
// before note()/n() has had a chance to convert it, and "add 12 to a note" is the same operation
// either side of that builder. Anything else - a sound like "bd", a sample pack name - stays NaN, and
// the operators leave those values alone (see _binop).
// The fixed number of semitones an operand means, or null if it isn't fixed - what decides
// whether a transpose can ride a live MIDI route (see Sig#_transposeInput). Fixed means: the same
// single value across the whole cycle AND across cycles, so note(24), 24 and mini("24") qualify
// while "<0 12>", "0 12" and any signal do not. Alternations are probed rather than reasoned
// about, so a cycle-pattern longer than PROBE_CYCLES that reads constant over them would slip
// through as its first value; nothing writes one, and the failure is a wrong transpose, not a
// silent one.
const PROBE_CYCLES = 8;
function constantSemitones(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  if (typeof x === 'string' && x.trim() !== '' && Number.isFinite(Number(x))) return Number(x);
  if (!(x instanceof Sig)) return null;
  if (x.eventAt) return null; // a per-onset reader (irand/choose) draws again every event
  let first = null;
  for (let cycle = 0; cycle < PROBE_CYCLES; cycle++) {
    let v;
    if (x.stepsForCycle) {
      const steps = x.stepsForCycle(cycle);
      if (steps.length !== 1) return null; // a grid of its own - it would change mid-note
      const step = steps[0];
      if (step.start !== 0 || step.end !== 1 || step.value == null) return null;
      v = numericValue(step.value);
    } else {
      // No grid: constant only if it reads the same everywhere - which an LFO or a ramp doesn't.
      for (const t of [0, 0.13, 0.5, 0.77]) {
        const at = numericValue(x.sample(cycle + t, 1, cycle + t));
        if (v === undefined) v = at;
        else if (at !== v) return null;
      }
    }
    if (!Number.isFinite(v)) return null;
    if (first === null) first = v;
    else if (v !== first) return null;
  }
  return first;
}

function numericValue(value) {
  if (typeof value === 'number') return value;
  const num = Number(value);
  if (!Number.isNaN(num) && value !== '' && value !== null) return num;
  const midi = noteToMidi(value);
  return midi == null ? NaN : midi;
}

// Where two grids meet. `otherSteps` is another pattern's steps for this cycle; the returned edges
// cut `step` at every instant that pattern changes, first edge = step.start, last = step.end. This is
// what "the triggers mix" means mechanically: an operator's argument keeps its own timeline and adds
// its own onsets to the events it lands on, rather than being squeezed into them. Shared by _binop
// and .ply(); crossMerge does the same job inline for controls, and mini's euclid/rate windows for
// the notation.
const MIX_EPS = 1e-9;
function mixEdges(step, otherSteps) {
  const edges = [step.start];
  for (const o of otherSteps ?? []) {
    for (const e of [o.start, o.end]) {
      if (e <= step.start + MIX_EPS || e >= step.end - MIX_EPS) continue;
      if (!edges.some((x) => Math.abs(x - e) < MIX_EPS)) edges.push(e);
    }
  }
  edges.sort((a, b) => a - b);
  edges.push(step.end);
  return edges;
}

// ------------------------------------------------------------------------------------------------
// Events as userland sees them (Sig#events)
// ------------------------------------------------------------------------------------------------

// How many cycles of a .events() result are remembered. The readers ask for the same few cycles
// over and over (the scheduler's window, the highlighter, a neighbor's spill-over), and a
// remembered cycle is what keeps a Math.random() in the user's function to one answer per cycle.
const EVENTS_CACHE_CYCLES = 64;

// How far ahead .legato() looks for the note after a cycle's last one. Past this a line has a hole
// in it rather than a gap, and the note keeps its own length.
const LEGATO_LOOKAHEAD = 16;

// Where an event keeps the step it was made from, and what it was shown as. A symbol, so a spread
// copy of the event carries it along (the copy keeps the original's highlight and sampler config)
// while nothing a person types can collide with it.
const EVENT_SOURCE = Symbol('poptart.event');

// Sampler config key -> the control's own name, for an event's `controls` (index -> i, ...).
let CONTROL_NAMES = null;
function controlNames() {
  CONTROL_NAMES ??= new Map(Object.entries(SAMPLER_CONTROLS).filter(([name]) => name !== 'note').map(([name, spec]) => [spec.key, name]));
  return CONTROL_NAMES;
}

// The fields of an event that are note channels (see NOTE_CONTROLS), in the order they're shown.
const EVENT_CHANNELS = ['vel', 'clip', 'nudge'];

// A step of cycle `cycle` as the event userland is handed. The channels show what is IN FORCE -
// the event's own value, else the pattern's channel read at the onset, else the resting default -
// so `e.vel * 0.5` means half as loud whatever set the velocity. `controls` shows each sampler
// control that is set, the same way (a control nobody set isn't there).
function eventOf(step, cycle, channels, sampler) {
  const at = cycle + step.start;
  const shown = {};
  for (const name of EVENT_CHANNELS) shown[name] = channelAt(name, step, channels, at, 1, at) ?? NOTE_CONTROLS[name].unset;
  const controls = {};
  for (const [key, name] of controlNames()) {
    const own = step.cfg?.[key];
    const ch = sampler?.[key];
    const v = typeof own === 'number' ? own : ch instanceof Sig ? Number(ch.sample(at, 1, at)) : NaN;
    if (Number.isFinite(v)) controls[name] = v;
  }
  return {
    start: at,
    end: cycle + step.end,
    value: step.value,
    ...shown,
    controls,
    [EVENT_SOURCE]: { step, at, shown, controls: { ...controls } },
  };
}

// An event handed back by userland as a step of cycle `cycle`, or null (with a warning) for one
// that can't play. A field left as it was shown stays as the step had it - a channel read off an
// LFO at the onset is not frozen onto the event just because it was shown - and only what changed
// is written.
function stepOfEvent(e, cycle) {
  if (!e || typeof e !== 'object') {
    warnUser(`[signal] .events(): ${JSON.stringify(e)} is not an event - it needs start, end and value`);
    return null;
  }
  const start = Number(e.start);
  const end = Number(e.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) {
    warnUser(`[signal] .events(): an event needs a start before its end, in cycles - got start ${e.start}, end ${e.end}`);
    return null;
  }
  const src = e[EVENT_SOURCE];
  const step = src ? { ...src.step } : {};
  step.start = start - cycle;
  step.end = end - cycle;
  step.value = e.value ?? null;
  // A tie stays a tie only where it still starts where it did.
  if (!src || Math.abs(start - src.at) > MIX_EPS) delete step.cont;
  for (const name of EVENT_CHANNELS) {
    if (src && e[name] === src.shown[name]) continue;
    if (!src && e[name] === undefined) continue;
    const v = Number(e[name]);
    if (e[name] == null || Number.isNaN(v)) delete step[name];
    else step[name] = v;
    if (step.pend?.[name]) step.pend = withoutKey(step.pend, name);
  }
  const controls = e.controls && typeof e.controls === 'object' ? e.controls : {};
  // A control taken out of `controls` is taken off the event.
  for (const name of Object.keys(src?.controls ?? {})) if (!(name in controls)) controls[name] = null;
  for (const [name, v] of Object.entries(controls)) {
    if (src && src.controls[name] === v) continue;
    const spec = SAMPLER_CONTROLS[name];
    if (!spec || name === 'note') {
      warnUser(`[signal] .events(): there is no sampler control called ${JSON.stringify(name)} - leaving it out`);
      continue;
    }
    const n = Number(v);
    const cfg = { ...step.cfg };
    if (v == null || Number.isNaN(n)) delete cfg[spec.key];
    else cfg[spec.key] = n;
    step.cfg = cfg;
    if (step.cfgPend?.[spec.key]) step.cfgPend = withoutKey(step.cfgPend, spec.key);
  }
  return step;
}

function withoutKey(bag, key) {
  const { [key]: _gone, ...kept } = bag;
  return Object.keys(kept).length ? kept : undefined;
}

// A merged event continues only where BOTH sides continue: a fresh step on either side is an attack.
// Same rule crossMerge applies to controls.
function mixedCont(step, other, start) {
  return ((start > step.start + MIX_EPS || step.cont) && (!other || start > other.start + MIX_EPS || other.cont)) || undefined;
}

// The steps of an operator's argument that can mix their triggers in: a pattern with an honest grid.
// A number, an LFO, or a within-cycle signal like irand()/choose() (whose stepsForCycle is only the
// phase-0 draw, hence `eventAt`) has no triggers of its own - it is read per event instead.
function mixableSteps(sig, cycle) {
  return sig.stepsForCycle && !sig.eventAt && !sig.pickAt ? seamedSteps(sig.stepsForCycle, cycle) : null;
}

// An operand's steps as they meet ONE event of the pattern it's applied to - `base`, a step of
// cycle `cycle`. This is where the binop modifiers (see binopModes) take effect, and it is the
// only place: every reader of an operand's grid (the value arithmetic, crossMerge's controls, the
// layers) cuts and reads `base` against what this returns, so each modifier means the same thing
// on every path.
//   mix (no modifier)  the operand's own grid: it cuts the event wherever it changes
//   in                 the operand's layers sounding at the event's onset, stretched over the whole
//                      event - nothing cuts it, and a `,`-stack still fans it out
//   squeeze            a whole cycle of the operand fitted into the event
// `cycleSteps` is mixableSteps(sig, cycle), when the caller already has it. An operand with no
// grid (a number, an LFO, irand()) returns null as it always has - it's read per event anyway.
function operandSteps(sig, cycle, base, cycleSteps) {
  const steps = cycleSteps === undefined ? mixableSteps(sig, cycle) : cycleSteps;
  if (!steps || !base || !sig.how) return steps;
  if (sig.how === 'in') {
    // `cont`: the operand never makes the event an attack - whether it is one is the event's say.
    return coveringSteps(steps, base.start).map((o) => ({ ...o, start: base.start, end: base.end, cont: true }));
  }
  const span = base.end - base.start;
  return sig.stepsForCycle(cycle)
    .filter((o) => o.value != null && o.end > MIX_EPS && o.start < 1 - MIX_EPS)
    .map((o) => {
      const from = Math.max(0, o.start);
      return { ...o, start: base.start + from * span, end: base.start + Math.min(1, o.end) * span, cont: from <= MIX_EPS ? true : o.cont };
    });
}

// A binop getter's value: the operation itself, which mixes (`.add(x)`), carrying its modifiers -
// `.add.mix(x)` (the same thing, spelled out), `.add.in(x)`, `.add.out(x)` and `.add.squeeze(x)`.
// `run(sig, xs)` performs the operation on `sig` with operands `xs`.
//   in       the events are this pattern's; x is read at each onset and cuts nothing
//   out      the events are x's; this pattern is read at each of x's onsets (every layer of it)
//   squeeze  a whole cycle of x is fitted into each of this pattern's events
// in and squeeze mark the operand (see operandSteps); out moves this pattern onto x's events
// first, after which the plain operation has nothing left to cut.
function binopModes(sig, run) {
  const plain = (...xs) => run(sig, xs);
  plain.mix = plain;
  plain.in = (...xs) => run(sig, xs.map((x) => withHow(x, 'in')));
  plain.squeeze = (...xs) => run(sig, xs.map((x) => withHow(x, 'squeeze')));
  plain.out = (...xs) => {
    const trig = onsetsOf(xs);
    return run(trig ? onEventsOf(sig, trig) : sig, xs);
  };
  return plain;
}

// A copy of operand `x` that meets its target `how`. A plain number has no events to modify, so it
// stays as it is. Copied field for field rather than through _clone, which would drop what makes
// the operand what it is (the control tag of `speed("1 2")`, the verb a layer carries).
function withHow(x, how) {
  if (!(x instanceof Sig) && typeof x !== 'string') return x;
  const sig = toSignal(x);
  if (sig.constVal !== undefined && !sig.stepsForCycle) return x;
  return Object.assign(Object.create(Sig.prototype), sig, { how });
}

// The events of the operands `xs`, merged into one grid of distinct spans (a `,`-stack is one
// event there, so it fans out once, in the operation, rather than once per layer here too).
// Null when no operand has a grid - `.add.out(12)` is then just `.add(12)`.
function onsetsOf(xs) {
  const grids = xs
    .map((x) => (x instanceof Sig || typeof x === 'string' ? toSignal(x) : null))
    .filter((g) => g?.stepsForCycle && !g.eventAt);
  if (!grids.length) return null;
  return new Sig(() => 1, {
    stepsForCycle: (cycle) => {
      const spans = new Map();
      for (const g of grids) {
        for (const o of g.stepsForCycle(cycle)) {
          if (o.value == null) continue;
          const key = `${o.start}|${o.end}`;
          if (!spans.has(key)) spans.set(key, { start: o.start, end: o.end, value: 1 });
        }
      }
      return [...spans.values()].sort((a, b) => a.start - b.start);
    },
  });
}

// `sig` re-struck on `trig`'s events: each takes every layer of `sig` sounding at its onset, whole
// (value, channels, sampler config), for its own span. .struct() keeps one layer - the right call
// for a rhythm - but `.add.out()` over a chord has to keep the chord.
function onEventsOf(sig, trig) {
  const base = sig.stepsForCycle;
  const stepsForCycle = (cycle) => {
    const src = base ? base(cycle) : null;
    const out = [];
    for (const t of trig.stepsForCycle(cycle)) {
      if (src) {
        for (const l of coveringSteps(src, t.start)) out.push({ ...l, start: t.start, end: t.end, cont: undefined });
        continue;
      }
      const ev = readEvent(sig, cycle + t.start);
      if (ev.value != null) out.push({ start: t.start, end: t.end, value: ev.value, ...(ev.locs.length ? { locs: ev.locs } : {}) });
    }
    return out;
  };
  return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...sig._meta() });
}

// A grid is cut into cycles, but a pattern that merely HOLDS - `note(-36)`, `"0.8"`, a bar of
// `<0 0 12>` that repeats the one before - has no edge at the cycle line: the line is where the
// grid is stored, not something the pattern does. Read naively it is both an end and an onset, and
// an event ringing across it (a roll note drawn over the bar, a .slow()ed one) gets cut there and,
// having no onset of its own in the next cycle, is never heard again - or is struck a second time
// where it has a tail. So the seam is closed: where a cycle's steps all span the whole cycle and
// the neighboring cycle's are the same steps, the step runs on past the line (no end to cut at)
// and arrives already sounding (`cont`, so a tie landing on it stays a tie). `.add(note(-36))` and
// `.add(-36)` then play the same, as they read. An operand that really changes at the line still
// cuts there.
function seamedSteps(stepsForCycle, cycle) {
  const steps = stepsForCycle(cycle);
  if (!holdsCycle(steps)) return steps;
  const keys = steps.map(stepKey);
  const same = (other) => holdsCycle(other) && other.length === steps.length && other.every((o, i) => stepKey(o) === keys[i]);
  const fromBefore = same(stepsForCycle(cycle - 1));
  const intoNext = same(stepsForCycle(cycle + 1));
  if (!fromBefore && !intoNext) return steps;
  return steps.map((o) => ({ ...o, ...(fromBefore ? { cont: true } : {}), ...(intoNext ? { end: Infinity } : {}) }));
}

function holdsCycle(steps) {
  return steps.length > 0 && steps.every((o) => o.value != null && !o.cont && o.start <= MIX_EPS && Math.abs(o.end - 1) < MIX_EPS);
}

// Reading a step's value as a GATE - what .mask()/.struct()/.hold() ask of a boolean pattern. Off
// is a rest (a `~` emits no step at all, so this only meets an explicit null), a `0`, or the word
// `f`/`false`, which mini keeps as a bare string and Number() would otherwise turn into a NaN that
// counts as on. Anything else that sounds is on - so a gate can just be another pattern's rhythm,
// `.mask(s("bd ~ ~ bd"))`, with no conversion in between.
const GATE_OFF_WORDS = new Set(['f', 'false', 'off', 'no']);
function gateOn(value) {
  if (value == null) return false;
  if (typeof value === 'string' && GATE_OFF_WORDS.has(value.trim().toLowerCase())) return false;
  const n = Number(value);
  return Number.isNaN(n) ? true : n !== 0;
}

/**
 * Where .struct() and .advance() take their triggers from: `{ steps(cycle), counted(cycle) }`,
 * the triggers of a cycle as `[{ start, end, value }]` - `counted` with `k` on each, which trigger
 * it is counting from cycle 0 (or, for a live button, from its first press).
 *
 *   - a step pattern: its `on` steps, as ever
 *   - a live button(): its presses, each on the next step a scheduler has not sent (triggers.mjs)
 *   - a recorded button take: the take's presses, plus the live ones not in it yet
 *   - any other signal: where it rises through 0.5, each on the next step
 *
 * `grid` is the steps per cycle an edge lands on, for everything but a step pattern, which has
 * steps of its own.
 */
function triggerSource(trig, grid) {
  const sig = toSignal(trig);
  if (sig.stepsForCycle) {
    const steps = (cycle) => sig.stepsForCycle(cycle).filter((s) => gateOn(s.value));
    const period = sig.sameEveryCycle || miniSameEveryCycle(sig.miniText) ? 1 : null;
    return countedSource(steps, period);
  }
  const g = triggerGrid(grid);
  if (sig.pressKey) noteButtonGrid(sig.pressKey, g); // a take is written at the grid it plays on
  if (sig.triggerEdges || sig.pressKey) {
    const fixed = sig.triggerEdges ? (cycle) => edgeSteps(sig.triggerEdges(cycle - 1 / g, cycle + 1), cycle, g) : () => [];
    const live = sig.pressKey ? (cycle) => pressSteps(sig.pressKey, cycle, g) : () => [];
    // A live press on a step the take already triggers is that trigger, not a second one.
    const both = (cycle) => {
      const own = fixed(cycle);
      const extra = live(cycle).filter((p) => !own.some((t) => Math.abs(t.start - p.start) < MIX_EPS));
      return { own, extra };
    };
    const steps = (cycle) => {
      const { own, extra } = both(cycle);
      return [...own, ...extra].sort((a, b) => a.start - b.start);
    };
    // The count. One stream: the take's triggers and the live presses, each trigger one more than
    // the trigger before it - so a press plays the next value the moment it is placed, whether or
    // not there is a take yet, and the take, once it plays, carries on from the last press rather
    // than starting over. Before any press the take is counted from cycle 0 (seekable); after one,
    // from the latest press (a button keeps its latest press for good).
    const before = sig.triggerEdges ? createTriggerCounter((c) => fixed(c).length, sig.triggerPeriod ?? null) : null;
    // Take triggers on steps before grid index `step`, counted from cycle 0.
    const countBefore = (count, steps, step) => {
      const cycle = Math.floor(step / g);
      const idx = step - cycle * g;
      return count(cycle) + steps(cycle).filter((t) => Math.round(t.start * g) < idx).length;
    };
    const takeBefore = (step) => (before ? countBefore(before, fixed, step) : 0);
    // ...and the same for the take as a press found it when it went down, which is what the first
    // press counts on from: with nothing recorded before it, that is 0.
    const asWas = new WeakMap(); // a remembered take -> { count, steps }
    const takeBeforeAsWas = (was, step) => {
      if (!before) return 0;
      if (!was || !sig.triggerEdgesOf) return takeBefore(step);
      let read = asWas.get(was);
      if (!read) {
        const stepsOf = (cycle) => edgeSteps(sig.triggerEdgesOf(was, cycle - 1 / g, cycle + 1), cycle, g);
        read = { steps: stepsOf, count: createTriggerCounter((c) => stepsOf(c).length, sig.triggerPeriod ?? null) };
        asWas.set(was, read);
      }
      return countBefore(read.count, read.steps, step);
    };
    // Take triggers strictly between two steps: as the take is now, or as a press found it - which
    // is what played up to that press, without the press's own pulse laid in after it.
    const between = (a, b) => Math.max(0, takeBefore(b) - takeBefore(a + 1));
    const betweenAsWas = (was, a, b) => Math.max(0, takeBeforeAsWas(was, b) - takeBeforeAsWas(was, a + 1));
    // Kept on the press itself, so an evaluation that builds this source again finds it counted
    // where it was - one count for a plain button, one for a button with a take.
    const mode = before ? 'take' : 'live';
    const pressK = (list, i) => {
      const p = list[i];
      p.at.k ??= {};
      if (p.at.k[mode] === undefined) {
        p.at.k[mode] = i === 0 ? takeBeforeAsWas(p.before, p.step) : pressK(list, i - 1) + 1 + betweenAsWas(p.before, list[i - 1].step, p.step);
      }
      return p.at.k[mode];
    };
    const kAt = (step) => {
      const list = sig.pressKey ? placedPresses(sig.pressKey, g) : [];
      let i = list.length - 1;
      while (i >= 0 && list[i].step > step) i--;
      if (i < 0) return takeBefore(step);
      const k = pressK(list, i);
      return list[i].step === step ? k : k + 1 + between(list[i].step, step);
    };
    const counted = (cycle) => steps(cycle).map((t) => ({ ...t, k: kAt(cycle * g + Math.round(t.start * g)) }));
    return { steps, counted };
  }
  const read = (pos) => sig.sample(pos, 1, pos);
  const steps = (cycle) => edgeSteps(sampledEdges(read, cycle - 1 / g, cycle + 1, g), cycle, g);
  return countedSource(steps, null);
}

// A trigger source that is the same wherever it is asked: counted from cycle 0 by
// createTriggerCounter, from one period when it has one.
function countedSource(steps, period) {
  const before = createTriggerCounter((c) => steps(c).length, period);
  return {
    steps,
    counted: (cycle) => {
      const k0 = before(cycle);
      return steps(cycle).map((t, i) => ({ ...t, k: k0 + i }));
    },
  };
}

// How many cycles .elongate() looks ahead for the next onset before calling the pattern silent.
const ELONGATE_LOOKAHEAD = 16;

// .elongate()'s steps. Its line is a run of stages - an onset of `base` with everything starting
// with it, rests included, lasting until the next onset - each held for its length and played one
// after another from cycle 0. The line is worked out stage by stage as far as it has been asked
// for and remembered. A scheduler's read (see triggers.mjs's schedulingWindow) first forgets every
// stage that starts at or after where it reads from: what has been sent stays where it was, and
// what changed since - a length, a note, the rhythm - plays from the next stage on.
function elongateSteps(base, lens) {
  const line = []; // { T, n, i, k, adv, len, group, locs }, in order of T
  let maxDur = 0; // the longest note on the line, how far back a query looks for one still ringing
  let lastWindow = null;

  // The stages of source cycle `n` in time order: each onset with everything starting with it, and
  // each stretch where nothing sounds (a rest has no step of its own, so it is found as a gap).
  const stagesOf = (n, cache) => {
    let stages = cache.get(n);
    if (stages) return stages;
    const steps = base(n);
    const groups = [];
    const onsets = steps.filter((s) => !s.cont && s.start >= 0 && s.start < 1).sort((a, b) => a.start - b.start);
    for (const s of onsets) {
      const last = groups[groups.length - 1];
      if (last && Math.abs(last[0].start - s.start) < MIX_EPS) last.push(s);
      else groups.push([s]);
    }
    stages = [];
    const rest = (from, to) => {
      if (from < to - MIX_EPS) stages.push([{ start: from, end: to, value: null }]);
    };
    // Whatever rings in from the cycle before is its stage's; a rest starts where it stops.
    const ringing = steps.filter((s) => s.cont && s.value != null && s.start <= MIX_EPS).reduce((m, s) => Math.max(m, s.end), 0);
    rest(ringing, groups.length ? groups[0][0].start : 1);
    groups.forEach((group, j) => {
      stages.push(group);
      const end = group.reduce((m, s) => (s.value == null ? m : Math.max(m, s.end)), group[0].start);
      rest(end, j + 1 < groups.length ? groups[j + 1][0].start : 1);
    });
    cache.set(n, stages);
    return stages;
  };
  // The first stage at or after stage `i` of cycle `n`, as [n, i] - null when nothing starts for
  // ELONGATE_LOOKAHEAD cycles.
  const stageFrom = (n, i, cache) => {
    if (i < stagesOf(n, cache).length) return [n, i];
    for (let m = n + 1; m <= n + ELONGATE_LOOKAHEAD; m++) if (stagesOf(m, cache).length) return [m, 0];
    return null;
  };
  // The `k`th length, from the lengths of source cycle `n` - or, for a signal with no steps of
  // its own (a number, an LFO, irand()), its value where the stage starts. Anything that is not a
  // positive number is 1.
  const lengthOf = (n, at, k) => {
    let ev;
    if (lens.stepsForCycle && !lens.eventAt) {
      const groups = [];
      const onsets = lens.stepsForCycle(n).filter((s) => s.value != null && !s.cont).sort((a, b) => a.start - b.start);
      for (const s of onsets) if (!groups.length || Math.abs(groups[groups.length - 1].start - s.start) >= MIX_EPS) groups.push(s);
      if (!groups.length) return { len: 1, locs: [] };
      const s = groups[k % groups.length];
      ev = { value: s.value, locs: stepLocs(s) };
    } else {
      ev = readEvent(lens, at);
    }
    const len = Number(ev.value);
    return { len: Number.isFinite(len) && len > 0 ? len : 1, locs: ev.locs };
  };
  const push = (n, i, k, T, cache) => {
    const group = stagesOf(n, cache)[i];
    const at = n + group[0].start;
    const next = stageFrom(n, i + 1, cache);
    const nextAt = next ? next[0] + stagesOf(next[0], cache)[next[1]][0].start : n + 1;
    const { len, locs } = lengthOf(n, at, k);
    for (const s of group) maxDur = Math.max(maxDur, (s.end - s.start) * len);
    line.push({ T, n, i, k, adv: (nextAt - at) * len, len, group, locs });
  };
  // Lays stages onto the line until one starts at or after `to`.
  const extend = (to) => {
    const cache = new Map();
    if (!line.length) {
      const first = stageFrom(0, 0, cache);
      if (!first) return;
      push(first[0], first[1], 0, first[0] + stagesOf(first[0], cache)[first[1]][0].start, cache);
    }
    while (line[line.length - 1].T < to) {
      const last = line[line.length - 1];
      const next = stageFrom(last.n, last.i + 1, cache);
      if (!next) return;
      push(next[0], next[1], last.k + 1, last.T + last.adv, cache);
    }
  };
  // The index of the first stage starting at or after `x`.
  const firstFrom = (x) => {
    let lo = 0;
    let hi = line.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (line[mid].T < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  return (cycle) => {
    const w = schedulingWindow();
    if (w && w !== lastWindow) {
      lastWindow = w;
      line.length = firstFrom(w.posAt(w.from) - MIX_EPS);
    }
    extend(cycle + 1);
    const out = [];
    for (let j = firstFrom(cycle - maxDur - MIX_EPS); j < line.length && line[j].T < cycle + 1 - MIX_EPS; j++) {
      const e = line[j];
      for (const src of e.group) {
        if (src.value == null) continue; // a rest: it takes its time and sounds nothing
        const start = e.T - cycle;
        const end = start + (src.end - src.start) * e.len;
        if (end <= MIX_EPS) continue;
        const step = start >= -MIX_EPS ? { ...src, start: Math.max(0, start), end, cont: undefined } : { ...src, start: 0, end, cont: true };
        const locs = joinLocs({ value: src.value, locs: stepLocs(src) }, e.locs);
        if (locs.length) step.locs = locs;
        else delete step.locs;
        out.push(step);
      }
    }
    return out.sort((a, b) => a.start - b.start);
  };
}

// Every step of `steps` sounding at cycle-phase `phase` (fraction of a cycle) - one for an ordinary
// sequence, several for a `,`-stack, none over a rest. _binop reads the right operand this way so a
// stacked operand fans the event out per layer (and so both operands' highlight spans survive the
// merge); with a single layer it is just "the step sounding here", the last covering match, matching
// mini.mjs's sampleStepAt.
function coveringSteps(steps, phase) {
  return steps.filter((s) => s.value != null && phase >= s.start && phase < s.end);
}

// What `sig` strikes on trigger `t` (a step of cycle `cycle`) - the steps .struct() plays.
// The source event SOUNDING at the trigger, taken WHOLE: its value plus every
// channel already merged onto it (vel/clip/nudge, and the sampler's step.cfg), so the bundle a roll
// or an .as() spec drew rides through onto the new rhythm rather than being re-sampled field by
// field. The last covering step wins, together with every layer that starts with it - a chord or
// a `,`-stack is struck whole, an older note still ringing under it is not. A structureless source
// (rand(), an LFO) has no steps to take, so it is read as one event at the onset. `srcSteps` is
// the source's steps for the cycle, null for a source with none.
function struckAt(sig, srcSteps, cycle, t) {
  const out = [];
  const cover = srcSteps ? coveringSteps(srcSteps, t.start) : [];
  const top = cover.at(-1);
  const srcs = top ? cover.filter((s) => Math.abs(s.start - top.start) < MIX_EPS) : [null];
  for (const src of srcs) {
    const ev = src ? { value: src.value, locs: stepLocs(src) } : readEvent(sig, cycle + t.start);
    if (ev.value == null) continue;
    // A fresh attack every time, never a tie: the trigger is what says "strike now".
    const step = { ...(src ?? {}), start: t.start, end: t.end, value: ev.value, cont: undefined };
    const locs = joinLocs(ev, t);
    if (locs.length) step.locs = locs;
    out.push(step);
  }
  return out;
}

// The hits of one euclid over a cycle, `[{ start, end }]`: `pulses` of `steps`, turned `rotation`
// steps later (see mini's euclidHits), each held to the next hit and the last to the end of the
// cycle, as "x.e(p,s,r)" holds them. Arguments that are not numbers lay nothing.
function euclidSlots(pulses, steps, rotation) {
  const n = Math.round(steps);
  const p = Math.round(pulses);
  const r = Number.isFinite(rotation) ? Math.round(rotation) : 0;
  if (!Number.isFinite(n) || !Number.isFinite(p) || n < 1) return [];
  const hits = euclidHits(p, n, r);
  const onsets = [];
  for (let i = 0; i < n; i++) if (hits[i]) onsets.push(i);
  return onsets.map((i, k) => ({ start: i / n, end: (onsets[k + 1] ?? n) / n }));
}

// The options .ply() takes as its second argument.
const PLY_OPTIONS = ['accel', 'ramp'];

// Where each of `count` repeats starts inside an event, as shares of it from 0 to 1 (count + 1
// edges, the last 1): each gap `ratio` times the one before, the last 8^|accel| times the first.
function plyEdges(count, accel) {
  const ratio = count > 1 ? 8 ** (accel / (count - 1)) : 1;
  const gaps = Array.from({ length: count }, (_, i) => ratio ** i);
  const total = gaps.reduce((a, b) => a + b, 0);
  const edges = [0];
  for (const g of gaps) edges.push(edges[edges.length - 1] + g / total);
  edges[count] = 1;
  return edges;
}

// The velocity of repeat `i` of `count` under a ramp, as a share of the event's: rising to full
// (ramp > 0, the first at 1 - ramp) or falling from it (ramp < 0, the last at 1 + ramp).
function plyRampAt(i, count, ramp) {
  if (count < 2) return 1;
  const x = i / (count - 1);
  return ramp > 0 ? 1 - ramp * (1 - x) : 1 + ramp * x;
}

// A count of steps (see Sig#stepCount) times `by` (a signal): a number when both hold still, a
// signal of the product when either moves, null when there is no count.
function stepCountTimes(count, by) {
  if (count == null) return null;
  const k = typeof by.constVal === 'number' ? by.constVal : null;
  if (typeof count === 'number' && k !== null) return count * Math.max(1, Math.round(k));
  const read = (x, t, cps, pos) => (typeof x === 'number' ? x : Number(x.sample(t, cps, pos)));
  return new Sig((t, cps, pos) => read(count, t, cps, pos) * Math.max(1, Math.round(read(k ?? by, t, cps, pos)) || 1));
}

// Whether a signal follows a hand in real time (see Sig#_segLive): an inline control, a midicc(),
// or anything that reads one - found by reading it once and seeing whether a live control was read.
function isLiveSource(sig) {
  if (sig.stepsForCycle || sig.lfoIR || sig.envIR) return false;
  if (sig.widgetLive || sig.ccIR) return true;
  const reads = liveReads;
  try {
    sig.sample(0, 1, 0);
  } catch {
    return false;
  }
  return liveReads !== reads;
}

// smooth() as JavaScript reads it, one time or two: a one-pole lag that gets within 60 dB of a new value
// in `rise` seconds going up and `fall` going down - the engines' formula, stepped by the time
// between reads (in seconds, `t`). A read earlier than the last one answers where it had got to.
function jsLag() {
  let y = null;
  let at = null;
  return (x, t, rise, fall) => {
    if (y === null || !Number.isFinite(t)) {
      y = x;
      at = t;
      return y;
    }
    if (t > at) {
      const time = x > y ? rise : fall;
      const dt = t - at;
      y = time > 0 ? x + (y - x) * 0.001 ** (dt / time) : x;
      at = t;
    }
    return y;
  };
}

// Binary digit `k` (1 the most significant) of a value from 0 to 1 (see Sig#bit). The value is a
// binary fraction, with 1 itself all ones - as a register's top word, all its bits set, is.
function bitOf(v, k) {
  const d = Math.round(Number(k));
  if (!Number.isFinite(v) || !(d >= 1)) return 0;
  if (v >= 1) return 1;
  if (v <= 0) return 0;
  return Math.floor(v * 2 ** d) % 2;
}

// Reads a signal as one event at an exact cycle position: `{ value, locs }`, the value together
// with the highlight spans of the source atom that produced it. Keeping the two on one read is
// what makes highlighting follow the audio automatically - whoever samples a control gets the
// spans of the atom that actually sounded, with no per-builder wiring. A signal that varies
// within the cycle supplies its own reader (Sig#eventAt); anything else resolves through the step
// covering that position (last covering step wins, as sampleViaSteps does), or is sampled bare.
export function readEvent(sig, cyclePos) {
  if (sig.eventAt) return sig.eventAt(cyclePos);
  if (sig.stepsForCycle) {
    const cycle = Math.floor(cyclePos);
    const phase = cyclePos - cycle;
    let found = null;
    for (const s of sig.stepsForCycle(cycle)) {
      if (s.value != null && phase >= s.start && phase < s.end) found = s;
    }
    return { value: found ? found.value : null, locs: found ? stepLocs(found) : [] };
  }
  return { value: sig.sample(cyclePos, 1, cyclePos), locs: [] };
}

// Carries a named-order arp's reader (Sig#pickAt) through a value mapping, as mapEventAt below.
function mapPickAt(sig, fn) {
  if (!sig.pickAt) return null;
  return (cyclePos, k) => {
    const ev = sig.pickAt(cyclePos, k);
    if (ev.value == null) return ev;
    const value = fn(ev.value);
    return { value, locs: ev.locs, step: ev.step ? { ...ev.step, value } : null };
  };
}

// Which onset of the pattern `stepsFor` each of its steps belongs to, counted from cycle 0: an
// onset is everything starting together (a chord is one), and a tie belongs to the onset it ties
// from. What a named-order arp read by this pattern counts by (see Sig#pickAt).
function hostOnsetCounter(stepsFor) {
  const startsOf = (cycle) => {
    const starts = [];
    for (const st of stepsFor(cycle)) {
      if (st.value == null || st.cont || st.start < 0 || st.start >= 1) continue;
      if (!starts.some((t) => Math.abs(t - st.start) < MIX_EPS)) starts.push(st.start);
    }
    return starts;
  };
  const before = createTriggerCounter((c) => startsOf(c).length);
  return (cycle) => {
    const k0 = before(cycle);
    const starts = startsOf(cycle);
    return (st) => k0 + starts.filter((t) => t <= st.start + MIX_EPS).length - 1;
  };
}

// The position in a chord of `n` each of .arp()'s named orders (ARP_ORDERS) takes at the k-th onset.
const warnedOrders = new Set();

// An order name as written, or (unknown) an error at evaluation for a fixed one and a warning and
// "up" for one a pattern reaches.
function arpOrderName(v, fixed = false) {
  const name = String(v).trim().toLowerCase();
  if (ARP_ORDERS.includes(name)) return name;
  const msg = `[signal] .arp("${String(v).trim()}") - an arp takes indices ("0 1 2") or an order: ${ARP_ORDERS.join(', ')}`;
  if (fixed) throw new Error(msg);
  if (!warnedOrders.has(name)) {
    warnedOrders.add(name);
    warnUser(`${msg}. Playing "up".`);
  }
  return 'up';
}

// A value's pitch, or NaN when it isn't one.
function pitchOf(v) {
  try {
    return parseNoteValue(v);
  } catch {
    return NaN;
  }
}

const wrapIndex = (a, n) => ((a % n) + n) % n;
// Up to the top and back down, the ends played once: 0 1 2 3 2 1 0 1 ...
const bounceIndex = (j, n) => {
  const p = 2 * n - 2;
  const m = wrapIndex(j, p);
  return m < n ? m : p - m;
};
// Two forward, one back: 0 1 2, 1 2 3, 2 3 4, ...
const climbIndex = (k) => Math.floor(k / 3) + wrapIndex(k, 3);

function arpOrderIndex(name, k, n, draw, walk) {
  if (n <= 1) return 0;
  switch (name) {
    case 'down': return n - 1 - wrapIndex(k, n);
    case 'updown': return bounceIndex(k, n);
    case 'downup': return n - 1 - bounceIndex(k, n);
    case 'climb': return wrapIndex(climbIndex(k), n);
    case 'climbupdown': return bounceIndex(climbIndex(k), n);
    case 'random': return Math.min(n - 1, Math.floor(draw() * n));
    case 'walk': return bounceIndex(walk(k), n);
    default: return wrapIndex(k, n);
  }
}

// "walk"'s position at onset k: a seeded step of one either way per onset from 0, remembered as
// it is worked out.
function walkPositions(seed) {
  const up = [0];
  const down = [0];
  const stepAt = (i) => (rngAtPos(i, 0, seed) < 0.5 ? -1 : 1);
  return (k) => {
    if (k >= 0) {
      while (up.length <= k) up.push(up[up.length - 1] + stepAt(up.length));
      return up[k];
    }
    while (down.length <= -k) down.push(down[down.length - 1] - stepAt(-down.length));
    return down[-k];
  };
}

// A cycle's steps as stacks: everything starting together, in time order. `cont` when every layer
// is a tie from before.
function stackGroups(steps) {
  const groups = [];
  const sounding = steps.filter((st) => st.value != null && st.start >= 0 && st.start < 1).sort((a, b) => a.start - b.start);
  for (const st of sounding) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(last.start - st.start) < MIX_EPS) last.layers.push(st);
    else groups.push({ start: st.start, layers: [st] });
  }
  for (const g of groups) g.cont = g.layers.every((st) => st.cont);
  return groups;
}

// A stack low to high, as .arp() reads a chord; written order when its values aren't all pitches.
function stackOrder(layers) {
  const keyed = layers.map((st) => ({ st, key: pitchOf(st.value) }));
  if (keyed.some((x) => !Number.isFinite(x.key))) return layers;
  return keyed.sort((a, b) => a.key - b.key).map((x) => x.st);
}

// Carries a per-onset reader (Sig#eventAt) through a value mapping, so a signal with no honest
// grid stays readable per event after .mapValue()/note()/n() have transformed it. Null - the
// common case - when the source has no reader of its own to carry.
function mapEventAt(sig, fn) {
  if (!sig.eventAt) return null;
  return (cyclePos) => {
    const ev = sig.eventAt(cyclePos);
    return ev.value == null ? ev : { value: fn(ev.value), locs: ev.locs };
  };
}

// The even trigger grid behind Sig#seg: one whole-cycle pulse sped up by n - literally how mini's
// "1*8" is built - so a patterned n inherits .fast()'s per-window semantics for free. The pulse is
// rebuilt without source spans: mini('1') is synthesized here, not written by the user, and its
// atom's [0,1] span would otherwise light the first character of their document.
function segTrigger(n) {
  const sig = n instanceof Sig ? n : null;
  const factor = sig && sig.constVal !== undefined ? sig.constVal : n;
  if (typeof factor === 'number' && !(factor > 0)) {
    throw new Error('[signal] .seg(n) takes a positive number of steps per cycle, e.g. .seg(8) or .seg("<8 16>")');
  }
  const pulse = mini('1').fast(factor);
  return new Sig(() => 1, {
    stepsForCycle: (cycle) => pulse.stepsForCycle(cycle).map((s) => ({ start: s.start, end: s.end, value: 1 })),
  });
}

const CHORD_EPS = 1e-9;

// Cuts one cycle's steps into the successive chords an arpeggiator sees (Sig#arp): a segment per
// ONSET, holding the notes sounding at that instant, low to high. Every note that has begun and
// not yet ended counts, so a chord is whatever is ringing together - a "[c,e,g]" stack, a drawn
// pianoroll() chord whose notes are all DIFFERENT lengths, a triad struck over a held pedal note.
// Segmenting by onset rather than by identical spans is what keeps the arpeggio monophonic:
// ragged note lengths would otherwise read as several one-note chords, each running its own pass
// of the index pattern on top of the others.
//
// A segment runs until the next onset, or until its own notes have all died away, whichever comes
// first - and never past the cycle end, since a chord ringing on is reported again next cycle (as
// `cont` tails) and picks the arpeggio up there.
function chordSegments(steps) {
  const sounding = steps.filter((s) => s.value != null);
  const onsets = [];
  for (const start of sounding.map((s) => s.start).sort((a, b) => a - b)) {
    if (!onsets.length || start - onsets[onsets.length - 1] > CHORD_EPS) onsets.push(start);
  }
  const segments = [];
  for (let i = 0; i < onsets.length; i++) {
    const at = onsets[i];
    const members = sounding.filter((s) => s.start <= at + CHORD_EPS && s.end > at + CHORD_EPS);
    if (!members.length) continue;
    const ringsTo = Math.max(...members.map((s) => s.end));
    const end = Math.min(onsets[i + 1] ?? Infinity, ringsTo, 1);
    if (end - at <= CHORD_EPS) continue;
    segments.push({ start: at, end, members });
  }
  return segments;
}

// The index steps .arp() reads for one cycle. The pattern runs at its OWN rate over the cycle - it
// is NOT squeezed into the chord; the caller intersects the two, so the chord's triggers and the
// index pattern's mix. A signal with no honest grid - a number, an LFO, or a within-cycle one like
// irand()/choose() - has no steps to run, so it contributes one value covering the chord, read (with
// its highlight spans) at the chord's onset: one draw per chord.
function arpIndexSteps(sig, cycle, seg) {
  if (!sig.stepsForCycle || sig.eventAt) {
    const ev = readEvent(sig, cycle + seg.start);
    return [{ start: seg.start, end: seg.end, value: ev.value, locs: ev.locs }];
  }
  return sig.stepsForCycle(cycle);
}

// ---------------------------------------------------------------------------------------------
// Chord shaping (Sig#chord/inv/voicing/spread/lead). A chord here is the notes that START
// together - a "[c3,e3,g3]" stack, a .chord() fan, a drawn pianoroll() chord whatever its note
// lengths - so a pedal held under a moving triad is not re-voiced with it, unlike .arp()'s
// "everything ringing". Tails ringing in from the last cycle (`cont`) group apart from new
// attacks at the same instant.
// ---------------------------------------------------------------------------------------------

// How many cycles back .lead() looks for the chord it leads from when it is asked for a cycle out
// of order (a seek, a jump); played in order, each cycle chains from the one before.
const LEAD_LOOKBACK = 4;
const LEAD_MEMO = 64;

// A step's pitch as a MIDI number, or NaN for a value that isn't one (a pack name).
function stepMidi(value) {
  try {
    return parseNoteValue(value);
  } catch {
    return NaN;
  }
}

// One cycle's chords: [{ start, cont, voices: [{ step, midi }] }], voices low to high, chords in
// time order (at one instant, ringing tails before new attacks).
function onsetGroups(steps) {
  const groups = [];
  for (const step of steps) {
    const midi = stepMidi(step.value);
    if (step.value == null || !Number.isFinite(midi)) continue;
    const cont = !!step.cont;
    const g = groups.find((x) => x.cont === cont && Math.abs(x.start - step.start) <= CHORD_EPS);
    if (g) g.voices.push({ step, midi });
    else groups.push({ start: step.start, cont, voices: [{ step, midi }] });
  }
  for (const g of groups) g.voices.sort((a, b) => a.midi - b.midi);
  return groups.sort((a, b) => a.start - b.start || Number(b.cont) - Number(a.cont));
}

// Re-voices one cycle's chords: `fn(group, midis)` gets a chord's pitches low to high and returns
// where each voice went (null drops it). Rests and non-pitch steps pass through. Highlight spans a
// reading left on the group (`group.locs`) join every voice it shaped.
function revoiceSteps(steps, fn) {
  const out = steps.filter((s) => s.value == null || !Number.isFinite(stepMidi(s.value)));
  for (const g of onsetGroups(steps)) {
    const midis = g.voices.map((v) => v.midi);
    const voiced = fn(g, midis) ?? midis;
    g.voices.forEach((v, i) => {
      if (voiced[i] == null) return;
      out.push(withLocs({ ...withoutChord(v.step), value: voiced[i] }, g.locs));
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

// The most voices .intone() stacks on one note: past this a stack is more notes than any of
// poptart's synths has voices for by default, many times over.
const INTONE_MOST_VOICES = 16;

// Voice k's distance from its note under .intone(amount), in semitones: the ratio 1 + k x amount
// above it, or 1 / (1 + k x |amount|) below it.
function intoneSemitones(k, amount) {
  const ratio = amount >= 0 ? 1 + k * amount : 1 / (1 + k * -amount);
  return 12 * Math.log2(ratio);
}

// A chord method's argument at one onset, `{ value, locs }` - a literal without a reading.
function chordArgAt(sig, cyclePos) {
  if (sig.constVal !== undefined) return { value: sig.constVal, locs: [] };
  return readEvent(sig, cyclePos);
}

// The values an argument shows in its first cycles - what a build-time check can see of it (a
// value that only turns up later goes unchecked and falls back quietly).
function chordArgValues(sig) {
  if (sig.constVal !== undefined) return [sig.constVal];
  if (!sig.stepsForCycle) return [];
  const seen = new Set();
  for (let cycle = 0; cycle < 8; cycle++) {
    for (const s of sig.stepsForCycle(cycle)) if (s.value != null) seen.add(s.value);
  }
  return [...seen];
}

// Whether a .chord() argument means "stack the key this high" rather than a quality name.
const isExtension = (v) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

// A chord's notes on `root`, root first - what .chord() builds and what a chord note carries
// (`step.chord`, plain data so the note can be copied anywhere) to be built again on a new root.
// `kind` is what the root is: a MIDI note, or a scale degree. A quality name on a degree has no
// semitones to add yet, so the key's own stack of the same size stands in for it until .scale()
// builds the named chord (see placeDegreeChords). A number stacks the key's thirds: on a note in
// `key`, on a degree in whatever key places it later.
function chordTones(root, { q, kind, key }) {
  if (q == null) return [root];
  const named = isExtension(q) ? null : chordIntervals(q);
  if (named && kind !== 'degree') return named.map((iv) => root + iv);
  const stack = (named ? chordExtension(named.length * 2 - 1) : isExtension(q) ? chordExtension(q) : null) ?? chordExtension(5);
  if (kind === 'degree') return stack.map((s) => root + s);
  return stack.map((s) => stepInKey(root, s, key));
}

// `a` moved `b` steps through `key`, keeping its distance from the key (an F# in C major stays a
// semitone above the degree it steps from).
function stepInKey(a, b, key) {
  const degree = midiToDegree(a, key);
  const offKey = a - degreeToMidi(degree, key);
  return degreeToMidi(Math.round(degree + b), key) + offKey;
}

// A chord note with its root swapped for `root` (of `kind`): the same note of the same chord,
// built again there. Null when the chord has no such note.
function rerootChordStep(step, root, kind) {
  const shape = { ...step.chord, kind };
  const tone = chordTones(root, shape)[step.chord.i];
  if (tone === undefined) return null;
  return { ...step, value: tone, chord: { ...shape, off: tone - root } };
}

// .scale() on degrees, with its chords built in the key: each chord note's root degree is noted
// before the values are mapped, then the chord is built again on the root's MIDI note - so a quality
// name, which degrees could only stand in for (see chordTones), becomes the named chord here, and a
// number stacks the thirds of the key that placed it.
function placeDegreeChords(sig, apply, names, scaleName) {
  const base = sig.stepsForCycle;
  if (!base) return apply(sig, 'degree');
  const marked = sig._clone({
    stepsForCycle: (cycle) => base(cycle).map((st) => (
      st.chord?.kind === 'degree' && st.value != null ? { ...st, chord: { ...st.chord, rootDegree: Number(st.value) - st.chord.off } } : st
    )),
  });
  const mapped = apply(marked, 'degree');
  const toMidi = (degree, pos) => {
    const name = names ? validScaleName(readEvent(names, pos).value) : scaleName;
    return name == null ? null : { midi: degreeToMidi(degree, name), name };
  };
  const stepsForCycle = (cycle) => mapped.stepsForCycle(cycle).map((st) => {
    if (st.chord?.rootDegree === undefined) return st;
    const { rootDegree, ...shape } = st.chord;
    const root = st.value == null ? null : toMidi(rootDegree, cycle + st.start);
    if (root == null) return { ...st, value: null, chord: shape };
    return rerootChordStep({ ...st, chord: { ...shape, key: root.name } }, root.midi, 'note') ?? { ...st, value: null, chord: shape };
  });
  // A chord arpeggiated in a named order is still read one tone per outside onset, placed in the key.
  const pickAt = sig.pickAt
    ? (cyclePos, k) => {
        const ev = sig.pickAt(cyclePos, k);
        if (ev.value == null) return ev;
        const placed = toMidi(Number(ev.value), cyclePos);
        const value = placed ? placed.midi : null;
        return { value, locs: ev.locs, step: ev.step && value != null ? withoutChord({ ...ev.step, value }) : null };
      }
    : null;
  return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, pickAt, ...mapped._meta() });
}

// A step with no chord on it - what the chord-shaping methods leave once they have fixed the notes.
function withoutChord(step) {
  if (!step.chord) return step;
  const { chord: _shape, ...rest } = step;
  return rest;
}

// ---------------------------------------------------------------------------------------------
// bite helpers (Sig#bite): the index pattern is resolved into absolute-time playhead events, and
// the source grid is collected through them twice over - by ONSET for the notes (a note plays iff
// a bite covers where it begins, and keeps its written duration) and by COVERAGE for carried
// control grids (a control holds over a window, it doesn't strike).
// ---------------------------------------------------------------------------------------------

const DEFAULT_BITE_GRID = 8;
const DEFAULT_BITE_LEN = 4;
// How many output cycles back an index event (or the ring of a note it struck) is still looked
// for. An index event held longer than this, or a bitten note ringing longer, keeps its sound
// (the scheduler triggers off the origin step, which carries the full duration) but stops being
// re-reported as a `cont` tail - the same order of bound echo() lives with.
const BITE_LOOKBACK = 8;
const BITE_EPS = 1e-9;

// The playhead events one output cycle's index steps open, in ABSOLUTE time: { onset, end, src,
// locs }, where src is the absolute source position the playhead jumps to at onset (and rolls
// forward from). Only origin steps open events - a `cont` re-report belongs to the event its
// origin cycle already opened (mini reports the full span there). The integer part of an index
// picks the bite within the len-aligned block around the event's own cycle, the remainder walks
// that far into it, and the whole thing wraps mod grid*len - all in Frac, so a bite boundary is
// the same moment however it was computed. A rest or non-numeric index opens nothing (a gap).
// An index with no honest step grid (irand/choose via eventAt, a continuous LFO) is read once per
// output grid slot instead - the arpIndexSteps convention, one draw per bite.
function biteEventsFor(idxSig, cycle, { grid, len }) {
  const total = grid * len;
  const blockBase = Frac.fromNumber(cycle).sub(Frac.fromNumber(cycle).mod(len)); // len-aligned block start
  const open = (start, end, value, locs) => {
    const v = Number(value);
    if (value == null || !Number.isFinite(v)) return null;
    const src = blockBase.add(Frac.fromNumber(v).mod(total).div(grid)).toNumber();
    return { onset: cycle + start, end: cycle + end, src, locs };
  };
  const out = [];
  if (!idxSig.stepsForCycle || idxSig.eventAt) {
    for (let k = 0; k < grid; k++) {
      const start = k / grid;
      const ev = readEvent(idxSig, cycle + start);
      const opened = open(start, (k + 1) / grid, ev.value, ev.locs);
      if (opened) out.push(opened);
    }
    return out;
  }
  for (const s of idxSig.stepsForCycle(cycle)) {
    if (s.cont) continue;
    const opened = open(s.start, s.end, s.value, stepLocs(s));
    if (opened) out.push(opened);
  }
  return out;
}

// One output cycle of bitten NOTES. Each playhead event reads the source over [src, src + span)
// and strikes every origin step whose onset falls inside; the struck note keeps its full written
// duration (`end` past the cycle line, as mini itself reports a held note) and lights both its own
// atom and the index atom that chose it. A note whose onset lands in an earlier output cycle but
// still rings here is re-reported as a `cont` tail, clamped to the cycle - which is why events up
// to BITE_LOOKBACK cycles back are walked.
function biteSteps(cycle, eventsFor, srcStepsFor) {
  const out = [];
  for (let b = cycle - BITE_LOOKBACK; b <= cycle; b++) {
    for (const ev of eventsFor(b)) {
      const w0 = ev.src;
      const w1 = ev.src + (ev.end - ev.onset);
      for (let sc = Math.floor(w0 + BITE_EPS); sc < w1 - BITE_EPS; sc++) {
        for (const st of srcStepsFor(sc)) {
          if (st.value == null || st.cont) continue;
          const so = sc + st.start;
          if (so < w0 - BITE_EPS || so >= w1 - BITE_EPS) continue;
          const outStart = ev.onset + (so - w0);
          const outEnd = outStart + (st.end - st.start);
          const locs = joinLocs(st, ev);
          if (outStart >= cycle - BITE_EPS && outStart < cycle + 1 - BITE_EPS) {
            out.push({ ...st, start: outStart - cycle, end: outEnd - cycle, cont: undefined, ...(locs.length ? { locs } : {}) });
          } else if (outStart < cycle - BITE_EPS && outEnd > cycle + BITE_EPS) {
            out.push({ ...st, start: 0, end: Math.min(outEnd - cycle, 1), cont: true, ...(locs.length ? { locs } : {}) });
          }
        }
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// One output cycle of a carried CONTROL's grid, remapped through the same playhead events by
// COVERAGE (remapGrid's convention): every part of a control step the window passes over is
// reported, clipped at the jumps. A step clipped on the left was already holding when the playhead
// landed mid-step, so it's a tie (`cont`) - unless the clip is the event's own opening edge, where
// the jump is a fresh read. Control steps don't ring, so only events overlapping this cycle count.
function biteCoverSteps(cycle, eventsFor, srcStepsFor) {
  const out = [];
  for (let b = cycle - BITE_LOOKBACK; b <= cycle; b++) {
    for (const ev of eventsFor(b)) {
      if (ev.end <= cycle + BITE_EPS || ev.onset >= cycle + 1 - BITE_EPS) continue;
      const a = Math.max(ev.onset, cycle);
      const z = Math.min(ev.end, cycle + 1);
      const s0 = ev.src + (a - ev.onset);
      const s1 = ev.src + (z - ev.onset);
      for (let sc = Math.floor(s0 + BITE_EPS); sc < s1 - BITE_EPS; sc++) {
        for (const st of srcStepsFor(sc)) {
          const absS = sc + st.start;
          const absE = sc + st.end;
          const cs = Math.max(absS, s0);
          const ce = Math.min(absE, s1);
          if (cs >= ce - 1e-12) continue;
          const clippedLeft = cs > absS + 1e-12;
          const atOpen = cs <= s0 + 1e-12 && a <= ev.onset + BITE_EPS;
          out.push({ ...st, start: a - cycle + (cs - s0), end: a - cycle + (ce - s0), cont: ((clippedLeft && !atOpen) || st.cont) || undefined });
        }
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// The bundle trigger cross-product (Step 2 of the all-signals rewrite). Cross-products a base
// trigger grid with a control pattern's grid: each overlap becomes one event and control rests
// drop events, so a patterned control (.vel()/.note()/sampler config) subdivides the events it
// overlaps. An overlap is a fresh onset (`cont` falsy) whenever EITHER side starts a fresh
// (non-`cont`) step there, and only stays a tie (`cont`) when BOTH sides are continuing - a change
// on either merged channel retriggers.
//
// With `stamp` given it also MERGES the control's value onto each overlap (right-wins: `{ ...s }`
// copies any value the base carried there, then the stamp overwrites it), so the merged step is a
// real bundle - e.g. a note step that also carries its own `vel`, or a sample event that carries its
// own `speed`. Stamping is what makes a `,`-STACKED control sound: the cross-product already fans
// one event out per layer, and the stamp gives each of those events its own layer's value instead of
// leaving the scheduler to re-sample the channel and get the same value for all of them.
// A control with no step structure (a plain number or a continuous LFO) has nothing to
// cross-product, so the base grid passes through untouched and that channel is instead sampled
// continuously at each onset.
// Stamps a merged control's value onto the event it landed on, coerced to a number - a non-numeric
// control value (a pack name, a junk token) leaves the field unset so the reader falls back to its
// default. `vel` sits directly on the step (see Sig#noteChannels); sampler config values go under
// `cfg`, keyed by their Sig#sampler key, which is where the scheduler reads them per event.
//
// Each stamp also carries the `clear` that takes its channel's value back OFF an event, which is
// what makes setting a control twice mean the second one - see crossMerge.
function stampField(name) {
  const stamp = (step, value, from) => {
    const v = Number(value);
    if (Number.isNaN(v)) return;
    step[name] = v;
    // A control step that carries its operation chain (see composedChannel) puts it on the event
    // too, under step.pend - what lets the value be recomposed as a layer (see applyStamps).
    if (from?.chain) step.pend = { ...step.pend, [name]: from.chain };
  };
  stamp.clear = (step) => {
    if (!(name in step) && !step.pend?.[name]) return step;
    const { [name]: _old, pend, ...rest } = step;
    return withKeyDropped(rest, 'pend', pend, name);
  };
  return stamp;
}

// stampField('swing'), plus the roll's stamped GROOVE table taken off the event with it. Setting
// swing on the chain replaces a roll's own feel outright rather than layering over it, the way
// setting any control replaces that channel - and the table is the other half of what the roll
// stamped, so clearing the amount without it would leave the table winning over the new amount.
function swingStampField() {
  const stamp = stampField('swing');
  const dropAmount = stamp.clear;
  stamp.clear = (step) => {
    const out = dropAmount(step);
    if (!('groove' in out)) return out;
    const { groove: _table, ...rest } = out;
    return rest;
  };
  return stamp;
}

// `rest` with `bag[key]` gone - the bag put back under `field` only if anything is left in it.
function withKeyDropped(rest, field, bag, key) {
  if (!bag || bag[key] === undefined) return bag ? { ...rest, [field]: bag } : rest;
  const { [key]: _old, ...kept } = bag;
  return Object.keys(kept).length ? { ...rest, [field]: kept } : rest;
}

// The chain a step of an arithmetic result carries: only a channel step composed against its
// resting default has one (see composedChannel), and a further operation on it extends it.
function chainWith(s, op, fn, v) {
  return s.chain ? { chain: [...s.chain, { op, fn, v }] } : {};
}

// A control operand applied to a channel's resting default - what _ctlBinop hands the channel when
// nothing was set there yet. Every reader sees the applied value; each step also carries the
// operation and the operand it was applied to (`chain`), so a layer can redo it against the value
// an event actually has in force (see Sig#pending, applyStamps).
function composedChannel(otherSig, unset, op, fn) {
  const out = otherSig.mapValue((v) => fn(unset, Number(v)));
  const inner = otherSig.stepsForCycle;
  if (!inner) return out;
  out.stepsForCycle = (cycle) =>
    inner(cycle).map((s) => (s.value == null ? s : { ...s, value: fn(unset, Number(s.value)), chain: [{ op, fn, v: Number(s.value) }] }));
  return out;
}

// A note-channel control used as an OPERAND (`.mul(vel(0.5))`) composes with whatever value is in
// force rather than replacing it - and "in force" is a per-EVENT question, because a channel is
// only one of the places the value can be. A pianoroll's drawn velocities, an .as("note:vel")
// token's field and a chord's per-note velocity all ride on the event itself, since a channel would
// have to give two events at one onset the same answer. So the left operand is read per event, in
// the order the scheduler itself reads a channel (channelAt): the event's own value first, then the
// channel, then the resting default - and the result is stamped back onto the event.
//
// An operand WITH a grid mixes its triggers in exactly as the setter's crossMerge does, so
// `.mul(vel("1 0.5"))` still subdivides, retriggers and drops what a `~` covers - only the stamp
// composes instead of replacing, and nothing is cleared off the event first (the value already
// there is this operation's LEFT operand, not stale state from a previous setting). An operand with
// no grid adds no edges, so each event just takes its own value combined with whatever the operand
// is worth at that onset. An event with NO value of its own and a continuous channel behind it is
// left alone either way: the composed channel already carries it, and reading it there keeps it a
// real-time read instead of freezing an LFO at grid-build time.
function composeOnSteps(baseStepsForCycle, otherSig, name, unset, channel, fn, op) {
  const hasChannel = channel instanceof Sig;
  const own = (step) => (typeof step[name] === 'number' && !Number.isNaN(step[name]) ? step[name] : null);
  // No `clear` on the stamp: the value already on the event is this operation's LEFT operand, not
  // stale state to take off (which is what makes SETTING a control twice mean the second one).
  if (otherSig.stepsForCycle || otherSig.eventAt) {
    const stamp = (step, value) => {
      const v = Number(value);
      if (Number.isNaN(v)) return;
      const cur = own(step);
      // Nothing on the event: a channel with a grid was already merged onto it, so a channel still
      // standing here is a continuous one - leave that to `combined`, which composed the same way
      // and gets read in real time. With no channel either, the resting default is the left side.
      if (cur === null && hasChannel) return;
      // Composed against the resting default (or extending a chain that was), the operation is
      // remembered on the event as well as done - see stampField / applyStamps. Composed against a
      // value the event really had, it is simply done.
      const chain = step.pend?.[name];
      step[name] = fn(cur ?? unset, v);
      if (cur === null || chain) step.pend = { ...step.pend, [name]: [...(chain ?? []), { op, fn, v }] };
    };
    return crossMerge(baseStepsForCycle, otherSig, stamp);
  }
  // An operand with no grid adds no edges and no fan-out, so an event carrying no value of its own
  // has nothing here that `combined` doesn't already say - and leaving it there keeps an LFO
  // operand a real-time read rather than freezing it at each onset's cycle position.
  return (cycle) =>
    baseStepsForCycle(cycle).map((s) => {
      const cur = s.value == null ? null : own(s);
      if (cur === null) return s;
      const v = Number(otherSig.sample(cycle + s.start, 1, cycle + s.start));
      if (Number.isNaN(v)) return s;
      const chain = s.pend?.[name];
      return { ...s, [name]: fn(cur, v), ...(chain ? { pend: { ...s.pend, [name]: [...chain, { op, fn, v }] } } : {}) };
    });
}

// Sig#pending's bookkeeping for _ctlBinop: `combined` already holds the operation applied to the
// channel's resting default, which is what every reader of the channel wants; the pending list
// says how to redo it against a value that is actually in force. A channel that IS set composed on
// the spot, and stays a set channel. A channel that was itself pending chains: .add(vel(-0.3))
// .mul(vel(2)) is "0.3 below, then doubled", each step reading its own operand.
function withPending(combined, current, op, fn, raw) {
  if (current instanceof Sig && !current.pending) return combined;
  combined.pending = [...(current?.pending ?? []), { op, fn, raw }];
  return combined;
}

// -----------------------------------------------------------------------------------------------
// Layers - the several-operand form of the binops (see Sig#_layers)
// -----------------------------------------------------------------------------------------------

// Whether an operand is a LAYER rather than a plain value stream: it carries configuration of its
// own (note channels, sampler channels, a sound) or a verb (Sig#pending). A bare control -
// `vel(0.5)`, `speed("-1")` - is neither: it aims at one channel and goes through _ctlBinop.
function hasConfig(x) {
  return Object.values(x.noteChannels).some(Boolean) || !!(x.sampler || x.samplerPending || x.samplerKind);
}
function isLayer(x) {
  return x instanceof Sig && (!!x.pending || hasConfig(x));
}
function isBareControl(x) {
  return x instanceof Sig && !!x.ctl && !hasConfig(x);
}

// The resting default of a sampler channel, by the key the config carries it under. Looked up
// rather than tabled: SAMPLER_CONTROLS is declared further down the module.
function samplerUnsetByKey(key) {
  return Object.values(SAMPLER_CONTROLS).find((spec) => spec.key === key)?.unset ?? 0;
}

// What one layer says: its pieces, each { kind, sig, pending, ...where it lands }, and the channels
// to read off its own events. kind is 'pitch' (the layer's own values, landing on the event value
// or a sampler's repitch note), 'pack' (a sound layer's source names - always a set), 'note' (a
// note channel, by name) or 'sampler' (a sampler channel, by key). pending is the piece's verb:
// its own Sig#pending where it named one, else the binop's.
//
// A channel with a GRID is not a piece: its values are already on the layer's own events - the
// stamp a setter merged, a roll's drawn velocities, an .as() field - paired with the pitch they
// belong to, and where the channel was composed against nothing (`.mul(vel(1.3))` on a layer with
// no velocity) the event carries the operation itself (step.pend, see composedChannel). Reading
// the channel signal instead would cross its layers against the pitch layers a second time. So
// only a channel with no grid (a plain number, an LFO) is a piece, sampled per event; the rest
// are stampNames/stampKeys, read off the covering event by applyStamps in the binop's verb.
function layerPlan(target, layer, op, fn) {
  const verb = [{ op, fn, raw: null }];
  const pieces = [];
  const piece = (kind, sig, extra = {}) => pieces.push({ kind, sig, pending: sig.pending ?? (kind === 'pack' ? null : verb), ...extra });
  if (layer.ctlAuto) {
    warnUser(`[signal] .${op}(): bare ${layer.ctl}() carries no value - give it one, or call .${layer.ctl}() on the result instead`);
  } else if (layer.ctl) {
    if (NOTE_CONTROLS[layer.ctl]) piece('note', layer, { name: layer.ctl, unset: NOTE_CONTROLS[layer.ctl].unset });
    else if (!target.sampler) warnUser(`[signal] .${op}(): ${layer.ctl}() is a sampler control and this pattern has no sampler - skipping it`);
    else piece('sampler', layer, { key: SAMPLER_CONTROLS[layer.ctl].key, unset: SAMPLER_CONTROLS[layer.ctl].unset });
  } else if (layer.samplerKind) {
    if (!target.sampler) warnUser(`[signal] .${op}(): a sound layer (s/sp/se/sr) can only land on a sampler pattern - skipping its sound; put .s() before .${op}()`);
    else piece('pack', layer);
  } else {
    piece('pitch', layer);
  }
  const stampNames = [];
  for (const name of Object.keys(NOTE_CONTROLS)) {
    if (layer.ctl === name) continue; // the head control's own values are the piece above
    const ch = layer.noteChannels[name];
    if (ch instanceof Sig && !ch.stepsForCycle) piece('note', ch, { name, unset: NOTE_CONTROLS[name].unset });
    else stampNames.push(name);
  }
  const cfg = layer.sampler ?? layer.samplerPending ?? {};
  const stampKeys = [];
  if (Object.keys(cfg).length && !target.sampler && !layer.samplerKind) {
    warnUser(`[signal] .${op}(): the layer carries sampler controls and this pattern has no sampler - skipping them`);
  }
  for (const [ctl, spec] of Object.entries(SAMPLER_CONTROLS)) {
    if (layer.ctl === ctl) continue;
    const src = cfg[spec.key];
    if (src === 'auto') {
      warnUser(`[signal] .${op}(): bare fit() carries no value - call .fit() on the result instead`);
      continue;
    }
    if (src instanceof Sig && !src.stepsForCycle) {
      if (target.sampler) piece('sampler', src, { key: spec.key, unset: spec.unset });
    } else {
      stampKeys.push(spec.key);
    }
  }
  return { op, fn, pieces, stampNames, stampKeys };
}

// Every reading of `sig` at cycle-phase `at`: one per covering step for a gridded pattern (several
// for a `,`-stack, a single null over a rest), one bare read for anything else. `step` is the
// covering step itself, for the merged event's continuation test and for the values it carries.
function readingsAt(sig, cycle, at, base = null) {
  const steps = operandSteps(sig, cycle, base);
  if (steps) {
    const covering = coveringSteps(steps, at);
    return covering.length ? covering.map((b) => ({ value: b.value, locs: stepLocs(b), step: b })) : [{ value: null, locs: [] }];
  }
  const ev = readEvent(sig, cycle + at);
  return [{ value: ev.value, locs: ev.locs }];
}

// The operation an entry of a pending list performs on the target: in scale degrees when the
// operand holds degrees and the target holds notes (the rewrite _arith makes), else as written.
function pendingFn(target, p, entry) {
  const pitch = p.kind === 'pitch' || (p.kind === 'sampler' && p.key === 'note');
  const operand = entry.raw ?? p.sig;
  return pitch && operand.pitchKind === 'degree' && target._holdsNotes() ? target._degreeStep(entry.fn) : entry.fn;
}

// What a piece makes of one event at cycle-phase `at`, given the value in force there: a list of
// { value, locs, edges, from } - several when a stack fans out - with null for "silent here". A
// piece with no verb (a sound) yields its own reading; one with a verb folds each operation over
// the value in force, reading the recorded operand (or, with none recorded, the piece's own
// values). `from` is the piece's own covering step, whose stamped values applyStamps reads.
function pieceOutcomes(target, p, inForce, cycle, at, base = null) {
  const own = readingsAt(p.sig, cycle, at, base);
  const asOutcome = (r) => (r.value == null ? null : { value: r.value, locs: r.locs, edges: r.step ? [r.step] : [], from: r.step ?? null, chain: null });
  if (!p.pending) return own.map(asOutcome);
  // A channel whose every operation recorded its operand has nothing to read off its own values -
  // they are those operands already applied to the resting default (see withPending).
  const seeds = p.pending.some((e) => !e.raw) ? own : [{ value: 0, locs: [], step: null }];
  const outs = [];
  for (const r of seeds) {
    if (r.value == null) {
      outs.push(null);
      continue;
    }
    let accs = [{ value: inForce, locs: r.locs, edges: r.step ? [r.step] : [], from: r.step ?? null, chain: [] }];
    for (const e of p.pending) {
      const fn = pendingFn(target, p, e);
      const readings = e.raw ? readingsAt(e.raw, cycle, at, base) : [r];
      const next = [];
      for (const acc of accs) {
        if (acc == null) {
          next.push(null);
          continue;
        }
        for (const q of readings) {
          if (q.value == null) {
            next.push(null);
            continue;
          }
          const v = numericValue(q.value);
          next.push({
            value: fn(acc.value, v),
            locs: e.raw ? joinLocs(acc.locs, q.locs) : acc.locs,
            edges: e.raw && q.step ? [...acc.edges, q.step] : acc.edges,
            from: acc.from,
            chain: [...acc.chain, { op: e.op, fn, v }],
          });
        }
      }
      accs = next;
    }
    outs.push(...accs);
  }
  return outs;
}

// The value a piece's channel has in force on `step` at cycle-phase `at`: the event's own value,
// else the target pattern's channel, else the channel's resting default.
function inForceOf(target, p, step, cycle, at) {
  const t = cycle + at;
  switch (p.kind) {
    case 'pitch':
      return target.sampler ? samplerInForce(target, step, 'note', DEFAULT_SYNTH_NOTE, t) : numericValue(step.value);
    case 'note':
      return channelAt(p.name, step, target.noteChannels, t, 1, t) ?? p.unset;
    case 'sampler':
      return samplerInForce(target, step, p.key, p.unset, t);
    default:
      return null; // 'pack': never combined
  }
}

function samplerInForce(target, step, key, unset, t) {
  const merged = step.cfg?.[key];
  if (typeof merged === 'number' && !Number.isNaN(merged)) return merged;
  const ch = target.sampler?.[key] ?? target.samplerPending?.[key];
  if (ch instanceof Sig) {
    const v = Number(ch.sample(t, 1, t));
    if (!Number.isNaN(v)) return v;
  }
  return unset;
}

// `step` with a piece's outcome written where the piece lands, and on a channel the chain of
// operations that produced it (step.pend / step.cfgPend) - so a verb said inside a layer,
// `note(0).set(vel(0.3))`, still holds when the result is itself a layer of `.add(...)`: the outer
// add distributes over bare values, and a recorded chain is not bare. A value that isn't a number
// (a pack name aimed at a pitch, a rest that slipped through) leaves the event as it was.
function applyPiece(target, p, step, v, chain = null) {
  switch (p.kind) {
    case 'pitch': {
      const num = numericValue(v);
      if (Number.isNaN(num)) return step;
      return target.sampler ? { ...step, cfg: { ...step.cfg, note: num } } : { ...step, value: num };
    }
    case 'pack':
      return { ...step, value: String(v) };
    case 'note': {
      const num = Number(v);
      if (Number.isNaN(num)) return step;
      return { ...step, [p.name]: num, ...(chain ? { pend: { ...step.pend, [p.name]: chain } } : {}) };
    }
    case 'sampler': {
      const num = Number(v);
      if (Number.isNaN(num)) return step;
      return { ...step, cfg: { ...step.cfg, [p.key]: num }, ...(chain ? { cfgPend: { ...step.cfgPend, [p.key]: chain } } : {}) };
    }
    default:
      return step;
  }
}

// The values a layer's own covering step carries on its gridded channels - a setter's merged value,
// a roll's drawn velocities and clips, an .as() field, a converted sampler's repitch note - applied
// to the event. A value the layer composed against nothing (step.pend / step.cfgPend, see
// composedChannel) is redone as the operations it records, against what the event has in force;
// any other is applied in the binop's verb, as a bare setter's is. Channels the layer has a
// continuous signal for are pieces, read already.
function applyStamps(target, plan, step, from, cycle, at) {
  let out = step;
  const apply = (p, v, found) => {
    const inForce = inForceOf(target, p, out, cycle, at);
    const chain = found ?? [{ op: plan.op, fn: plan.fn, v }];
    out = applyPiece(target, p, out, chain.reduce((acc, e) => e.fn(acc, e.v), inForce), chain);
  };
  for (const name of plan.stampNames) {
    const v = from[name];
    if (typeof v !== 'number' || Number.isNaN(v)) continue;
    apply({ kind: 'note', name, unset: NOTE_CONTROLS[name].unset }, v, from.pend?.[name]);
  }
  if (!target.sampler || !from.cfg) return out;
  for (const key of plan.stampKeys) {
    const v = from.cfg[key];
    if (typeof v !== 'number' || Number.isNaN(v)) continue;
    apply({ kind: 'sampler', key, unset: samplerUnsetByKey(key) }, v, from.cfgPend?.[key]);
  }
  return out;
}

// One layer applied to one incoming event, pushing what it plays onto `out`. Every grid in the
// layer cuts the event where it changes - the pieces' own and the operands recorded on pending
// channels - and within each cut the pieces apply in order, each reading what the one before it
// wrote, so two pieces on one channel compose. Stacked readings cross-product, as they do in
// _binop; a rest in any piece silences the cut, keeping the grid's shape for the highlighter.
function applyLayer(target, plan, s, cycle, out) {
  const grids = [];
  for (const p of plan.pieces) {
    for (const sig of [p.sig, ...(p.pending ?? []).map((e) => e.raw).filter(Boolean)]) {
      const steps = operandSteps(sig, cycle, s);
      if (steps) grids.push(...steps);
    }
  }
  const edges = mixEdges(s, grids);
  for (let e = 0; e + 1 < edges.length; e++) {
    const start = edges[e];
    const end = edges[e + 1];
    const at = (start + end) / 2; // read INSIDE the cut - never on a boundary
    let combos = [{ step: { ...s, start, end }, locs: stepLocs(s), edges: [] }];
    for (const p of plan.pieces) {
      const next = [];
      for (const c of combos) {
        const inForce = inForceOf(target, p, c.step, cycle, at);
        for (const o of pieceOutcomes(target, p, inForce, cycle, at, s)) {
          if (o == null) continue;
          let step = applyPiece(target, p, c.step, o.value, o.chain);
          if ((p.kind === 'pitch' || p.kind === 'pack') && o.from) step = applyStamps(target, plan, step, o.from, cycle, at);
          next.push({ step, locs: joinLocs(c.locs, o.locs), edges: [...c.edges, ...o.edges] });
        }
      }
      combos = next;
      if (!combos.length) break;
    }
    if (!combos.length) {
      out.push({ ...s, start, end, value: null });
      continue;
    }
    for (const c of combos) {
      // A merged event continues only where every side continues (the mixedCont rule).
      const cont = (start > s.start + MIX_EPS || s.cont) && c.edges.every((b) => start > b.start + MIX_EPS || b.cont);
      const step = { ...c.step, cont: cont || undefined };
      if (c.locs.length) step.locs = c.locs;
      else delete step.locs;
      out.push(step);
    }
  }
}

function stampCfg(key) {
  const stamp = (step, value, from) => {
    const v = Number(value);
    if (Number.isNaN(v)) return;
    step.cfg = { ...step.cfg, [key]: v };
    // The control step's operation chain rides along under cfgPend - see stampField.
    if (from?.chain) step.cfgPend = { ...step.cfgPend, [key]: from.chain };
  };
  stamp.clear = (step) => {
    if (step.cfg?.[key] === undefined && step.cfgPend?.[key] === undefined) return step;
    const { cfg, cfgPend, ...rest } = step;
    return withKeyDropped(withKeyDropped(rest, 'cfg', cfg, key), 'cfgPend', cfgPend, key); // the last channel off leaves no cfg at all
  };
  return stamp;
}

// Everything about a merged step that the scheduler can actually hear: when it sounds, what it
// plays, and every per-event channel merged onto it.
function stepKey(s) {
  const cfg = s.cfg
    ? Object.keys(s.cfg)
        .sort()
        .map((k) => `${k}=${s.cfg[k]}`)
        .join(',')
    : '';
  // Every note channel, not just vel: two events that agree on timing and value but carry different
  // clips or different nudges are two different sounds, and collapsing them would silently drop one.
  const channels = Object.keys(NOTE_CONTROLS)
    .map((k) => s[k] ?? '')
    .join('|');
  return `${s.start}|${s.end}|${s.value}|${s.cont ? 1 : 0}|${channels}|${cfg}`;
}

// Collapses the duplicates a RE-merge of an already-merged channel produces. Setting a stacked
// control twice - `s("x").n("0,7").add(12)`, where .add() rebuilds the whole note channel and hands
// it back to crossMerge - crosses the channel's layers against a grid that already carries them, so
// each event comes back once per old layer with the same new value. Two events that agree on
// timing, value and every stamped channel are indistinguishable, so the extras go; the atoms they
// lit move onto the survivor. Base steps that were ALREADY identical before the merge are left
// alone - `s("bd,bd")` really is two hits, and stacking a control on it must not thin it out.
function collapseRestamped(steps, keys, baseKeys) {
  const first = new Map(); // step identity -> { idx, baseKey } of the first step to claim it
  const keep = [];
  let dropped = false;
  for (let i = 0; i < steps.length; i++) {
    const seen = first.get(keys[i]);
    if (!seen) {
      first.set(keys[i], { idx: i, baseKey: baseKeys[i] });
      keep.push(true);
      continue;
    }
    if (seen.baseKey === baseKeys[i]) {
      keep.push(true);
      continue;
    }
    const survivor = steps[seen.idx];
    const locs = joinLocs(survivor, steps[i]);
    if (locs.length) survivor.locs = locs;
    keep.push(false);
    dropped = true;
  }
  return dropped ? steps.filter((_, i) => keep[i]) : steps;
}

// .note()/.n() on a synth track: the incoming notes merged onto the events as a control is (see
// crossMerge), the note being the event's own value. A note with no grid at all (a continuous
// signal) is read at each onset, as any gridless control is.
//
// A note of a chord takes the new note as its ROOT: the chord is built again there, so
// chord("m7").note("c3") is Cm7 (see chordTones).
function mergeNotes(baseStepsForCycle, noteSig) {
  const stamp = noteStamp(noteSig.pitchKind === 'degree' ? 'degree' : 'note');
  if (noteSig.stepsForCycle) return crossMerge(baseStepsForCycle, noteSig, stamp);
  return (cycle) => baseStepsForCycle(cycle).flatMap((s) => {
    if (s.value == null) return [s];
    const step = { ...s };
    stamp(step, readEvent(noteSig, cycle + s.start).value);
    return step.value == null ? [] : [step];
  });
}

function noteStamp(kind) {
  const stamp = (step, value) => {
    const root = Number(value);
    if (!step.chord || value == null || !Number.isFinite(root)) {
      step.value = value;
      if (step.chord) delete step.chord;
      return;
    }
    const rebuilt = rerootChordStep(step, root, kind);
    step.value = rebuilt ? rebuilt.value : null;
    if (rebuilt) step.chord = rebuilt.chord;
  };
  stamp.clear = (step) => step;
  return stamp;
}

function crossMerge(baseStepsForCycle, ctlSig, stamp = null) {
  if (!baseStepsForCycle) return baseStepsForCycle;
  // Setting a control REPLACES that channel, so the first thing this does is take the previous
  // control's value back off the events. Without it the stale merged value would keep winning at
  // read time (readers prefer what's on the event - see the scheduler's _velAt / _sampleConfigAt) whenever
  // the new control merges nothing over it: a control with no grid of its own (a plain number, an
  // LFO) has nothing to cross-product, and even a patterned one leaves an event untouched where its
  // own value is a rest or non-numeric. `.speed("1 2").speed(0.5)` is 0.5 twice, not 1 then 2.
  const clear = stamp?.clear ?? ((step) => step);
  if (!ctlSig?.stepsForCycle && !ctlSig?.pickAt) return (cycle) => baseStepsForCycle(cycle).map(clear);
  // A control arpeggiated in a named order ("up") plays one of its values per event, in turn (see Sig#pickAt).
  if (ctlSig.pickAt) {
    const hostK = hostOnsetCounter(baseStepsForCycle);
    return (cycle) => {
      const kOf = hostK(cycle);
      const out = [];
      for (const s of baseStepsForCycle(cycle)) {
        if (s.value == null) continue;
        const ev = ctlSig.pickAt(cycle + s.start, kOf(s));
        if (ev.value == null) continue;
        const step = clear({ ...s });
        const locs = joinLocs(s, ev);
        if (locs.length) step.locs = locs;
        if (stamp) stamp(step, ev.value);
        out.push(step);
      }
      return out;
    };
  }
  // A control that varies within the cycle (choose/irand) has no honest grid to cross-product -
  // its stepsForCycle is only the phase-0 draw - so the base keeps its own structure and the
  // control is read at each onset instead, exactly as a continuous control is. Both the merged
  // value and the lit atom then come from the same read, and so match what the scheduler plays.
  if (ctlSig.eventAt) {
    return (cycle) => {
      const out = [];
      for (const s of baseStepsForCycle(cycle)) {
        if (s.value == null) continue;
        const ev = readEvent(ctlSig, cycle + s.start);
        if (ev.value == null) continue; // a rest in the control drops the event, as below
        const step = clear({ ...s });
        const locs = joinLocs(s, ev);
        if (locs.length) step.locs = locs;
        if (stamp) stamp(step, ev.value);
        out.push(step);
      }
      return out;
    };
  }
  return (cycle) => {
    // Seamed: a control that only holds across the cycle line ("0.8") neither ends an event ringing
    // over it nor re-strikes one tied across it - it plays as the bare 0.8 does (see seamedSteps).
    const ctlSteps = seamedSteps(ctlSig.stepsForCycle, cycle).filter((c) => c.value != null);
    const out = [];
    const keys = []; // out[i]'s identity, for the collapse below
    const baseKeys = [];
    for (const s of baseStepsForCycle(cycle)) {
      if (s.value == null) continue;
      // Identity BEFORE this channel is cleared off: what tells the collapse below apart from a
      // genuine stack. `.n("0,7").add(12)` re-merges a rebuilt 2-layer note channel onto 2 events
      // that already carry note 0 and note 7 - those old values are what say "same event, restamped"
      // rather than "two events". The cleared copy is what the new value lands on.
      const baseKey = stepKey(s);
      const cleared = clear(s);
      for (const c of operandSteps(ctlSig, cycle, s, ctlSteps)) {
        const start = Math.max(s.start, c.start);
        const end = Math.min(s.end, c.end);
        if (start >= end) continue;
        const cont = (start > s.start || s.cont) && (start > c.start || c.cont);
        const step = { ...cleared, start, end, cont: cont || undefined };
        // Union both sides' highlight spans so the control's live atom lights alongside the note's:
        // note("c e g").vel("1 0.5 0.2") lights each velocity with its note, and s("x").note("0 2")
        // lights the repitch degrees. Same union _binop/.when() do for their operands.
        const locs = joinLocs(s, c);
        if (locs.length) step.locs = locs;
        if (stamp) stamp(step, c.value, c);
        // How hard a pad was hit rides on with its index (see pads.mjs).
        if (c.hitVel !== undefined) step.hitVel = c.hitVel;
        out.push(step);
        keys.push(stepKey(step));
        baseKeys.push(baseKey);
      }
    }
    return collapseRestamped(out, keys, baseKeys);
  };
}

// Phase-aware grid for rib(): builds output cycle N by walking it in sub-windows split at the loop
// band's wraps. Within a window the source advances 1:1 with output (a plain shift, no floor), so a
// fractional band (len < 1) loops several times inside one output cycle and an offset band that
// straddles a source-cycle boundary is followed across it - the note grid the scheduler reads then
// matches sample()'s continuous remap exactly. A wrap back to the band start is a fresh onset (the
// loop restarts the pattern); a note clipped by a non-wrap boundary is a continuation. t0/len are
// sampled per window at its start, so patterned whole-cycle args behave as before.
function remapGrid(N, srcStepsFor, timeSig, lenSig) {
  const out = [];
  // A short band loops the same source cycle several times over, so each is read once.
  const read = new Map();
  const stepsOf = (cyc) => {
    if (!read.has(cyc)) read.set(cyc, srcStepsFor(cyc));
    return read.get(cyc);
  };
  const end = N + 1;
  // Collect the source steps over [srcStart, srcStart+spanLen), mapped into output phase starting at
  // outBase. `restart` marks the window as beginning at a loop wrap (its leftmost partial is fresh).
  const collect = (aOut, spanLen, srcStart, restart) => {
    const s0 = srcStart;
    const s1 = srcStart + spanLen;
    const outBase = aOut - N;
    const firstCyc = Math.floor(s0 + 1e-9);
    const lastCyc = Math.floor(s1 - 1e-9);
    for (let cyc = firstCyc; cyc <= lastCyc; cyc++) {
      for (const st of stepsOf(cyc)) {
        const absStart = cyc + st.start;
        const absEnd = cyc + st.end;
        const cs = Math.max(absStart, s0);
        const ce = Math.min(absEnd, s1);
        if (cs >= ce - 1e-12) continue;
        const clippedLeft = cs > absStart + 1e-12;
        // A step clipped on the left was already sounding -> a tie, unless this window is a loop
        // restart (the pattern jumped back to t0, so it re-strikes). A step that genuinely begins
        // inside the window keeps its own cont.
        const cont = clippedLeft ? !restart && true : st.cont || false;
        out.push({ ...st, start: outBase + (cs - s0), end: outBase + (ce - s0), cont: cont || undefined });
      }
    }
  };
  let c = N;
  let guard = 0;
  while (c < end - 1e-9 && guard++ < 4096) {
    const t0 = Number(timeSig.sample(c, 1, c));
    const len = Number(lenSig.sample(c, 1, c));
    if (!Number.isFinite(t0) || !(len > 0)) {
      collect(c, end - c, c, false); // ill-defined band -> identity for the rest of the cycle
      break;
    }
    const off = Frac.fromNumber(c).sub(t0).mod(len).toNumber(); // position within the band, in [0, len)
    const rc = t0 + off; // source position at c
    const winLen = Math.min(len - off, end - c); // until the band wraps or the output cycle ends
    collect(c, winLen, rc, off < 1e-9); // off==0 -> this window opens at the band start (a wrap)
    c += winLen;
  }
  return out.sort((a, b) => a.start - b.start);
}

// Folds a patterned rib() argument (time/length) into the note grid: the arg's step edges combine
// into the trigger and its atom spans light with the note (via crossMerge, channel-less so no value
// merges - only structure + loc union). A REST in the arg drops the events it covers, which is
// crossMerge's own rule for a resting control and the grid half of remap()'s resting-band null - a
// `~` in "<29 ~ 29 34>" silences that bar. An ill-defined value ("0" length) is not a rest: it is an
// atom like any other, so the event survives here and remap plays it straight. A constant arg (no
// stepsForCycle) is returned untouched, so plain .rib(0, 2) keeps its exact old behavior.
function ribMergeArg(baseStepsForCycle, argSig) {
  return argSig.stepsForCycle ? crossMerge(baseStepsForCycle, argSig) : baseStepsForCycle;
}

/**
 * One channel's value for one event, read the same way for every channel: the value merged onto the
 * event wins (a control with a grid of its own - `.vel("1 .5")`, a chord token's `57:0.8`), else the
 * channel signal is sampled at the onset (a control with no grid - `vel(0.6)`, `clip(sine)`), else
 * the channel is unset and the caller's default stands. `time`/`cps`/`pos` are the onset, in
 * whatever clock the caller reads in - real seconds under the transport, cycles (cps 1) off-line.
 */
export function channelAt(name, step, channels, time, cps = 1, pos = undefined) {
  const merged = step[name];
  if (typeof merged === 'number' && !Number.isNaN(merged)) return merged;
  const ch = channels?.[name];
  if (ch) {
    // A channel built by .as() yields null where the token had no such field - `36` in a
    // `.as("note:vel:clip")` pattern, which a converted roll writes whenever vel and clip are both
    // the default. That's "unset", not zero, so the null is checked BEFORE coercing: Number(null)
    // is 0, and letting it through played every full-velocity note silently.
    const raw = ch.sample(time, cps, pos);
    if (raw != null) {
      const v = Number(raw);
      if (!Number.isNaN(v)) return v;
    }
  }
  return undefined;
}

// Swing lives on a subdivision grid: `swinggrid` per cycle, 16 (sixteenth notes) by default, as a
// drum machine's swing control has it. Half a slot is the most a late offbeat can move before it lands on the downbeat that
// follows it, so that is where both time controls stop: a swing of 0.5 is the whole slot's worth of
// shuffle, and a nudge of 0.5 is half the event's own step. Clamping rather than refusing keeps a
// swept control audible at its extremes (see the warn-don't-block rule); the builders warn about a
// constant that was out of range, where the number is a typo rather than the end of a sweep.
// (DEFAULT_SWING_GRID is groove.mjs's, where setgroove()'s amount form reads it too.)
const DEFAULT_SWING = 1 / 3; // bare .swing() is the triplet shuffle the word usually means
const MAX_SWING = 0.5;
const MAX_NUDGE = 0.5;
// Slot boundaries are hit exactly by fractions that don't survive binary floating point - 1/8 * 8 is
// 0.9999999999999999 as often as it is 1 - so the slot index is taken with a nudge of its own.
const SLOT_EPS = 1e-9;

const clampAbs = (v, max) => Math.max(-max, Math.min(max, v));

/**
 * The groove NAMES a signal in .swing()'s shape position yields, in order, or null where it yields
 * anything else - which is what tells `.swing(1, "samba")` (a name the transpile wrapped) apart from
 * `.swing(0.5, "<8 16>")` (the patterned subdivision it has always been).
 *
 * Only the first two cycles are read: that is enough to see a `<a b>` alternation, and a name pattern
 * long enough to need more is already past what one table can stand for.
 */
function grooveNamesIn(sig) {
  if (!sig?.stepsForCycle) return null;
  const names = [];
  const others = [];
  for (let cycle = 0; cycle < 2; cycle++) {
    for (const step of sig.stepsForCycle(cycle)) {
      if (step.value == null) continue;
      const name = typeof step.value === 'string' && grooveNameLike(step.value);
      const bag = name ? names : others;
      if (!bag.includes(step.value)) bag.push(step.value);
    }
  }
  if (!names.length) return null;
  // Names and subdivisions in one pattern: the two readings of this argument position can't be
  // alternated, since a groove brings its own grid and a subdivision is one. The names win (they are
  // the only half that can't be read any other way) and the rest is said out loud - rather than the
  // whole thing failing the name test and quietly becoming a shuffle at the default grid.
  if (others.length) {
    warnUser(`[signal] .swing() can't alternate a groove with a subdivision - playing the grooves (${names.map((n) => JSON.stringify(n)).join(', ')}) and ignoring ${others.map((n) => JSON.stringify(n)).join(', ')}. A groove carries its own grid, so write the straight bars as a rest - .swing(1, "<clave16 ~>") - or put them on their own track.`);
  }
  return names;
}

/**
 * The ONE name a signal of groove names yields everywhere, or null where it yields more than one or
 * leaves part of a cycle empty. `"samba"` as the transpile hands it over (a lone atom wrapped in
 * mini()) is this; `"<a b>"` and `"a ~"` are not.
 */
function grooveLoneName(sig) {
  let only = null;
  for (let cycle = 0; cycle < 2; cycle++) {
    const steps = sig.stepsForCycle(cycle).filter((s) => s.value != null);
    if (steps.length !== 1) return null;
    const [s] = steps;
    if (s.start > 1e-9 || s.end < 1 - 1e-9) return null; // part of the cycle has no groove
    if (only !== null && s.value !== only) return null;
    only = s.value;
  }
  return only;
}

/**
 * A groove reference that is a PATTERN of grooves rather than one: `.swing(1, "<swing16 push16>")`
 * swings one bar and pushes the next. The signal is carried as-is and read at each onset (see
 * grooveRefAt), for the same reason a table is carried as data - a reference stands for whatever it
 * resolves to at the moment it is read, and here that includes which groove it names.
 */
function groovePatternRef(sig) {
  return Object.freeze({ sig, name: null, steps: 0, time: null, vel: null });
}

// A groove is resolved by name where it is READ, so a name nothing defines can only be reported from
// there - once per name rather than once per event, and the pattern plays on straight meanwhile.
const grooveWarned = new Set();
function grooveMissing(name) {
  if (!name || grooveWarned.has(name)) return;
  grooveWarned.add(name);
  warnUser(`[signal] no groove called ${JSON.stringify(name)} - this plays straight until one is defined. The grooves that ship are ${GROOVE_NAMES.join(', ')}.`);
}

/**
 * The groove table in force at one event: the one STAMPED on it where there is one, else the
 * pattern's own (Sig#groove), resolved through the buffer's definitions and then the built-ins.
 *
 * A stamp wins for the reason every merged value wins (see channelAt): a roll played BY NAME reaches
 * the track through a selector join that carries events but not channels, so the roll's own feel
 * rides on its events (see buildPianoroll). Setting swing on the track clears that stamp, which is
 * what keeps a `.swing(...)` on the chain replacing a roll's groove rather than losing to it.
 */
export function grooveAt(step, groove = null, time = undefined, cps = 1, pos = undefined) {
  const ref = grooveRefAt(step, groove, time, cps, pos);
  return ref ? resolveGroove(ref, lookupGroove) : null;
}

/**
 * The groove REFERENCE in force at one event, before it is looked up: the stamp where there is one,
 * else the pattern's own, and for a PATTERNED groove - `.swing(1, "<swing16 push16>")` - whichever
 * name that pattern is yielding at this onset.
 *
 * A patterned reference carries the signal rather than a table (see groovePatternRef) because the
 * table it stands for changes with time, and it is read here, at the event, for the same reason
 * every other channel is: the value belongs to the onset, not to where the pattern was built.
 */
function grooveRefAt(step, groove, time, cps = 1, pos = undefined) {
  return grooveRefNow(step?.groove ?? groove, time, cps, pos);
}

/** One reference, resolved to the groove it names at this instant (see grooveRefAt). */
function grooveRefNow(ref, time, cps = 1, pos = undefined) {
  if (!ref?.sig) return ref ?? null;
  const raw = ref.sig.sample(time, cps, pos);
  // A rest in the groove pattern - or anything that isn't a name - is NO groove for that stretch,
  // which plays straight rather than holding the last one: `<swing16 ~>` is a swung bar and a
  // straight one, the reading a rest has in every other control.
  if (typeof raw !== 'string' || !grooveNameLike(raw)) return null;
  return grooveRef(raw);
}

/**
 * The depth and the groove reference in force for one event - the pattern's own, or the session
 * groove where the pattern says nothing about swing at all (see groove.mjs's setSessionGroove).
 *
 * "Says nothing" is the UNSET channel, not a zero: `.swing(0)` is a track asking to play straight,
 * and a session default that overrode it would make straight unsayable. A groove with no depth of
 * its own can't happen - .swing() always sets the amount - so a reference alone is enough to tell
 * a track that has its own feel from one that is borrowing the session's.
 */
function grooveForce(step, channels, time, cps, pos, groove) {
  const own = step?.groove ?? groove;
  const amount = channelAt('swing', step, channels, time, cps, pos);
  if (amount !== undefined || own) return { amount: amount ?? 0, ref: own ?? null };
  const sess = sessionGroove();
  if (!sess) return { amount: 0, ref: null };
  // A moving depth - setgroove(knob(0.3)) - is read at this onset, the way the swing channel is.
  if (sess.depthSig) {
    const raw = Number(sess.depthSig.sample(time, cps, pos));
    return { amount: Number.isFinite(raw) ? raw : 0, ref: sess.ref };
  }
  return { amount: sess.depth, ref: sess.ref };
}

/**
 * What a groove does to one event's velocity, as a multiplier - 1 wherever nothing applies.
 *
 * The table's velocity row says what each slot of the bar does to the note on it (see groove.mjs)
 * and the depth interpolates towards it: 0 is the velocity as written, 1 the row as drawn. Applied
 * where velocity is READ, the way the timing half is applied where the event is emitted, so nothing
 * rewrites the pattern and a `.vel()` of your own is still the value being scaled.
 *
 * The accent depth is its OWN number, `swingvel`, and is fully applied where the pattern sets none:
 * the two halves of a groove are turned down independently, so pulling the timing back towards
 * straight doesn't quietly take the accents with it.
 *
 * The swing amount still gates the whole thing, though. At zero there is no groove in force at all -
 * the timing half stops in timeShift for exactly the same reason - so a `.swing(0, …)` is silent
 * about velocity as well, and switching a groove off never leaves half of it playing.
 */
export function grooveVelScale(step, channels, time, cps = 1, pos = undefined, groove = null) {
  const force = grooveForce(step, channels, time, cps, pos, groove);
  if (!force.amount) return 1;
  const table = resolveGroove(grooveRefNow(force.ref, time, cps, pos), lookupGroove);
  if (!table?.vel) return 1;
  const own = channelAt('swingvel', step, channels, time, cps, pos);
  const depth = own === undefined ? 1 : own;
  if (!depth) return 1;
  // Never negative: past zero a velocity has stopped being quieter and started being a different
  // note. The top is left open, like vel's own is - a groove that pushes an accent above 1 is asking
  // for the loudest the instrument has, which is what an accent is.
  return Math.max(0, 1 + depth * (grooveVelAt(table, step.start) - 1));
}

/**
 * How far an event moves off its grid position, in cycles - the emit-time half of `nudge`/`swing`.
 *
 * Both controls are ordinary keys on the event (see Sig#nudge, Sig#swing), applied HERE rather than
 * by rewriting the pattern, exactly as clip is applied in soundingEnd. That is what keeps the
 * musical grid intact while the sound moves: every other reader - a `.when()` condition, an inner
 * pattern, the step positions the highlighter and the roll are drawn from - still sees the event
 * where it was written, and only the timestamp handed to the engine (and the highlight, which
 * follows the ear) carries the shift.
 *
 * `nudge` is a fraction of the event's OWN step width, like clip is a multiple of it: .nudge(0.1) is
 * a tenth of a step late whatever the subdivision. `swing` delays the offbeats of the `swinggrid`
 * by that fraction of one slot - 1/3 is the triplet feel the word usually means (an MPC's 66%; the
 * conversion from a percentage is (pct - 50) / 50). The two SUM, so a groove committed to per-event
 * nudges still swings, which is what makes "print the swing" a thing you can do halfway.
 *
 * `groove` is the pattern's own Sig#groove, where it has one: a table saying what every slot of the
 * bar does (see groove.mjs), which the `swing` channel is then the DEPTH on. It is passed rather than
 * read off the channels because a table is data, not a signal. With a groove in force the alternating
 * offbeat rule steps aside entirely - the table describes every slot, the plain swing among them -
 * and that holds even where a patterned groove names nothing for a stretch (see grooveRefAt).
 */
export function timeShift(step, channels, time, cps = 1, pos = undefined, groove = null) {
  let shift = 0;
  const nudge = channelAt('nudge', step, channels, time, cps, pos);
  // Half the event's own width is as far as a nudge reaches - past that it has swapped places with
  // its neighbor - unless the event says otherwise: a note drawn on a roll is placed in CELLS and may
  // sit half a cell off whatever its length, so a note shorter than a cell stamps the reach that
  // makes that distance sayable (see buildPianoroll). Wider than half its width, never wider than the
  // grid it was drawn on.
  if (nudge) shift += clampAbs(nudge, step.nudgeReach ?? MAX_NUDGE) * (step.end - step.start);
  // The depth and the feel this event plays by: its own, or the session's where it has none (see
  // grooveForce). `own` is the reference as the pattern carries it and `ref` what that names at THIS
  // onset - the two differ under a patterned groove, which may name nothing for a stretch.
  const { amount, ref: own } = grooveForce(step, channels, time, cps, pos, groove);
  if (amount) {
    const ref = grooveRefNow(own, time, cps, pos);
    const table = ref ? resolveGroove(ref, lookupGroove) : null;
    if (table) {
      // The table's own length is the grid it describes, and its value at this slot is what the depth
      // scales. The PRODUCT is what clamps: half a slot is as far as any slot can move whether the
      // distance was asked for as one big amount or as a small depth on a big value.
      shift += clampAbs(amount * grooveTimeAt(table, step.start), MAX_SWING) / table.steps;
    } else if (ref) {
      // A groove named but not (yet) defined plays STRAIGHT rather than falling back on the
      // alternating rule: the amount is a depth on a table that isn't there, and inventing an
      // offbeat shuffle out of it would be a feel nobody asked for. Said once, per name.
      grooveMissing(ref.name);
    } else if (own) {
      // A patterned groove naming nothing here - `"metric16 ~"` over the rest - plays straight for
      // the same reason: the pattern asked for a groove, and the alternating shuffle is not one of
      // the grooves it asked for. Nothing to warn about; a rest is a deliberate gap in a feel.
    } else {
      const raw = channelAt('swinggrid', step, channels, time, cps, pos);
      const n = Math.round(raw >= 1 ? raw : DEFAULT_SWING_GRID);
      // Which slot of the swing grid the onset falls in - floor, not a test for landing exactly on
      // one, so a sixteenth inside a swung eighth rides along with the eighth it belongs to.
      const slot = Math.floor(step.start * n + SLOT_EPS);
      if (((slot % 2) + 2) % 2 === 1) shift += clampAbs(amount, MAX_SWING) / n;
    }
  }
  return shift;
}

/**
 * The stand-in step for an event's END, at cycle-relative position `endPos`.
 *
 * Both edges of a shifted event are warped, each at its own position (see the scheduler's
 * _shiftSecAt): swing bends the time axis, so a note whose end lands on the next event's onset has
 * to move that end by whatever the next event moves by, or it rings straight into it. Its own width
 * comes along (a nudge is a fraction of that), but none of its stamped values do - a stamp belongs
 * to the event it is on, so only a channel with a grid of its own can say what happens where this
 * note stops.
 */
export function endEdgeStep(step, endPos) {
  return { start: endPos, end: endPos + (step.end - step.start) };
}

/**
 * Where an event actually stops sounding: its own step width times its `clip` (see Sig#clip).
 *
 * clip is carried as a plain key on the event and applied HERE, at the point of emission - by the
 * scheduler when it places the noteOff, by the highlighter, by .arp() when it reads how long a chord
 * rings. That's what keeps it an ordinary control: setting it just overwrites a key and arithmetic
 * just composes, with no structure to unpick. A non-positive or missing clip is 1 (ring for exactly
 * the step). The returned end is in the step's own cycle-relative coordinates, like step.end.
 */
export function soundingEnd(step, channels, time, cps = 1, pos = undefined) {
  const raw = channelAt('clip', step, channels, time, cps, pos);
  const clip = raw > 0 && !Number.isNaN(raw) ? raw : 1;
  return step.start + (step.end - step.start) * clip;
}

// One event with its clip CONSUMED: the ringing span is now the step's own, and the key is gone so a
// later emitter can't apply it twice. For readers that re-emit events rather than play them (.arp()).
export function withSoundingSpan(step, channels, cycle) {
  if (step.value == null) return step;
  const at = cycle + step.start;
  const { clip: _applied, ...rest } = step;
  return { ...rest, end: soundingEnd(step, channels, at, 1, at) };
}

// Re-merges the persistent note channels (vel, clip) onto a freshly (re)established trigger grid.
// Called by the pitch-setting builders (_noteLike) so a channel attached BEFORE the pitch survives
// the grid being replaced - "<0 1 0.5>".as("vel").note("f3") keeps its velocities. In the ordinary
// order (pitch first, then .vel()/.clip()) the channels are already merged in and noteChannels is
// empty at pitch-set time, so this is a no-op. Every channel re-merges the same way.
function applyNoteChannels(baseStepsForCycle, noteChannels) {
  let out = baseStepsForCycle;
  for (const name of Object.keys(NOTE_CONTROLS)) {
    if (noteChannels[name]) out = crossMerge(out, noteChannels[name], stampField(name));
  }
  return out;
}

// The enum controls (Sig#loopwrap, Sig#loopdir, Sig#splicemode), by sampler key: the mode names
// in order, so the index IS the number the control carries. They're ordinary patternable channels
// - the point of numbering them rather than naming them - so a value can arrive from anywhere a
// signal can: mini strings, LFOs, rand(). loopModeAt turns whatever arrives into one of these.
// Said when a document still passes .loop()'s old { wrap, dir } object. The loop plays either way;
// the modes are their own controls now (see Sig#loopwrap / Sig#loopdir).
const LOOP_OPTS_MOVED = '[signal] loop()\'s wrap/dir options are their own controls now - ignoring them. Use .loopwrap(1) (0 file, 1 window) and .loopdir(1) (0 forward, 1 pingpong).';

// Said by the top-level swing() when it is handed a subdivision as well: as an operand it is the
// amount channel alone, so the grid has to arrive as its own channel.
const SWING_GRID_OPERAND = '[signal] top-level swing() sets the amount channel only - ignoring the second argument. Use .swing(amount, grid) as a method, or swinggrid(grid) as a second operand.';

export const LOOP_MODES = {
  loopWrap: ['file', 'window'],
  loopDir: ['forward', 'pingpong'],
  spliceMode: ['repitch', 'stretch'],
  fitMode: ['repitch', 'stretch'],
  stretchMode: ['clean', 'grain'],
};

/** The index a mode name selects on a named-mode channel, or -1 for anything that isn't one. */
function modeIndex(key, v) {
  return typeof v === 'string' ? LOOP_MODES[key].indexOf(v.trim().toLowerCase()) : -1;
}

/**
 * A splicemode/fitmode value as the channel wants it: the mode names are accepted as strings
 * ('repitch', 'stretch') and become their index; anything else - a number, a mini string of
 * numbers, an LFO - goes through toSignal like every other channel and is rounded/wrapped per
 * event (loopModeAt).
 */
function modeSignal(key, v) {
  const named = modeIndex(key, v);
  return toSignal(named >= 0 ? named : v);
}

/**
 * The mode index a raw control value selects: rounded to the nearest integer and wrapped into the
 * mode count, so 0.3 -> 0, 0.7 -> 1, and 2 -> 0 again on a two-mode control. That's what makes a
 * continuous source usable directly - .loopdir(rand().range(0, 2)) is an even coin flip per event,
 * with no clamping pile-up at either end. Junk (a rest, NaN) falls back to mode 0, the default.
 */
export function loopModeAt(key, value) {
  const n = LOOP_MODES[key].length;
  const i = Math.round(Number(value));
  return Number.isFinite(i) ? ((i % n) + n) % n : 0;
}

// Merges two maps of per-onset control signals (Sig#sampler, Sig#noteChannels) across a .when():
// where the two sides differ, the key becomes ONE signal that follows the condition - the
// callback's version where it's truthy, the original where it isn't. A side that doesn't have the
// key rests (null) there, which every reader of these already treats as "unset" and resolves to the
// engine/scheduler default. Keys in `skip`, and any non-signal value (fit's 'auto'), can't be
// switched, so the callback's version stands as it always did.
function condSwitchMap(before, after, condAt, truthy, skip = new Set()) {
  const out = {};
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const off = before?.[key] ?? null;
    const on = after?.[key] ?? null;
    const switchable =
      off !== on && !skip.has(key) && (off === null || off instanceof Sig) && (on === null || on instanceof Sig);
    if (!switchable) {
      const kept = on ?? off;
      if (kept != null) out[key] = kept;
      continue;
    }
    out[key] = new Sig((t, cps, pos) => {
      const branch = truthy(condAt(pos ?? t * cps)) ? on : off;
      return branch ? branch.sample(t, cps, pos) : null;
    });
  }
  return out;
}

// How many semitones a full-scale MIDI pitch bend is worth, where nothing says otherwise. Two is
// what nearly every synth powers up on, and it is a property of the PLUGIN rather than of the
// music - .bend() is written in semitones and encoded against this on the way out (see Sig#bend).
export const DEFAULT_BEND_RANGE = 2;

// A word of mini notation that is only a word: no operator, rest, group or quote in it.
const PLAIN_WORD = /^[A-Za-z0-9_#-]+$/;

/**
 * The one value a string with a space in it stands for on a control of poptart's own `device`
 * that picks from a list - or null, where it is a pattern after all (or not such a control).
 *
 * Read as mini notation, "fm osc" is two steps, "fm" and then "osc", neither of them an option,
 * and "lowpass 24" is "lowpass" and then option 24. So, on a control with options:
 *
 *   - the whole string naming an option (any case, as every option is matched) is that option;
 *   - plain words that are each an option or an index are the pattern they spell: "clean bbd";
 *   - any other plain words are one value as written, which the engine then says it cannot take,
 *     rather than a step of it slipping through as something else.
 *
 * And on a control that takes a scale, a string that names one ("D hirajoshi") is that scale.
 * Anything with mini notation's own syntax in it ("<bbd lofi>", "'fm osc' ~") is a pattern.
 */
export function wholeOptionValue(device, name, text) {
  const literal = text.trim();
  if (!/\s/.test(literal)) return null;
  const spec = deviceParamSpec(typeof device === 'string' ? device : null, name);
  if (!spec) return null;
  const words = literal.split(/\s+/);
  const plain = words.every((w) => PLAIN_WORD.test(w));
  if (spec.takes === 'scale') {
    // One that names none is still one name, so the line about it names what was written.
    try {
      parseScaleName(literal);
      return literal;
    } catch {
      return plain ? literal : null;
    }
  }
  if (!Array.isArray(spec.options)) return null;
  const norm = (v) => String(v).trim().toLowerCase();
  const option = spec.options.find((o) => norm(o) === norm(literal));
  if (option != null) return String(option);
  if (!plain) return null;
  const isOption = (w) => /^\d+$/.test(w) || spec.options.some((o) => norm(o) === norm(w));
  return words.every(isOption) ? null : literal;
}

/**
 * Whether a track's bend goes out as MIDI pitch bend, and so has a range to run out of: a plugin
 * or anything else that reads MIDI. A sampler repitches, and poptart's own instruments (the
 * device catalog) take the bend in semitones directly, so neither has a ceiling.
 */
export function bendIsMidi(sig) {
  if (sig.sampler) return false;
  return !(typeof sig.instrument === 'string' && isCatalogDevice(sig.instrument));
}

/**
 * The one line a bend past its range gets, wherever it is noticed - the chain, the poll or the
 * piano roll's overlay. Says the number that was asked for and the number that will be heard, so
 * the fix (raise the plugin's own bend range, and tell .bend() about it) reads off the message.
 */
export function bendRangeWarning(semitones, range) {
  const at = Math.round(Math.abs(semitones) * 100) / 100;
  return `[signal] .bend() reaches ${at} semitones but this track's MIDI bend range is ${range} - the plugin can only bend ${range}, so the curve flattens off at its edge. Set the range on the plugin's own pitch-bend control and pass it as .bend(sig, ${Math.ceil(at)}); a sampler track is unaffected (it repitches, so it bends as far as you ask).`;
}

// What each track-level channel-strip control reads as when nothing sets it - the neutral values
// the scheduler snaps a dropped control back to, and the "off" side of a .when() that only sets
// one on the truthy branch. out = stereo pair (Sig#o), 1-based; dry = direct-output level
// (Sig#dry); width = M/S stereo width (Sig#width), 1 = untouched; bassmono = mono-below-this-many-
// Hz (Sig#bassmono), 0 = off. gain is the level into the fx chain, postgain the level out of it.
// ...plus wet1..wet7 (Sig#wet), the per-fx-slot dry/wet mix. They are channel controls like the
// rest - real controls on the track synth, addressed at pseudo-slot -1 - rather than plugin
// parameters, which is what lets them ramp, take a modulator and reset on re-eval for free. 1 is
// the plugin's own output, so a chain nobody has called .wet() on sounds exactly as it always did.
// How many wet controls the defaults below name. Not a limit: a chain is as long as the code makes
// it, and every wetN past these rests at 1 as they do (see channelDefault).
export const MAX_FX_SLOTS = 20;
// The binops a constant can be folded into a modulator's bounds through (see _binopValues).
const LINEAR_OPS = new Set(['add', 'sub', 'mul', 'div']);

/**
 * A block whose label carries the monitor marker (`Mlead:` / `leadM:`): the same Sig with its
 * `mon` channel control on, so it plays to the headphone cue pair instead of the main output.
 * Riding a channel control means deleting the marker and re-evaluating snaps it back to 0 like
 * any dropped control, with nothing of its own to tear down.
 */
export function monitorSig(sig) {
  if (!sig || typeof sig._clone !== 'function') return sig;
  return sig._clone({ channel: { ...sig.channel, mon: toSignal(1) } });
}

/** The channel controls a granular voice reads per grain rather than per block (see the scheduler). */
export const GRAIN_CHANNELS = ['grainsize', 'grainrate', 'grainpan', 'grainpos'];
export const CHANNEL_DEFAULTS = {
  gain: 1, postgain: 1, pan: 0, width: 1, bassmono: 0, out: 1, dry: 1,
  bend: 0, bendrange: DEFAULT_BEND_RANGE,
  // Monitor (a label's `M` marker - see monitorSig): 1 sends the track to the headphone cue pair
  // and nothing to the main output, its bus sends or the DJ FX feed. Not a builder of its own.
  mon: 0,
  // The granular voice's live controls (Sig#grainsize and friends; grainpos is .begin(), streamed -
  // see the scheduler's _grainPosSig). Seconds, grains per second, -1..1, 0..1 of the file.
  grainsize: 0.08, grainrate: 20, grainpan: 0, grainpos: 0,
  ...Object.fromEntries(Array.from({ length: MAX_FX_SLOTS }, (_, i) => [`wet${i + 1}`, 1])),
};

/** What a channel control reads as when nothing sets it, or undefined for a name that is none. */
export function channelDefault(name) {
  if (name in CHANNEL_DEFAULTS) return CHANNEL_DEFAULTS[name];
  return /^wet\d+$/.test(String(name)) ? 1 : undefined;
}

// The track channel strip (Sig#gain/#pan/#width/...) across a .when(): the same switch the
// per-onset controls get above, with one difference. These are STREAMED values, not per-event
// ones, so a branch that doesn't set the control can't just rest - the engine would be left
// holding whatever the other branch last sent. It falls back to the control's neutral default
// instead, which is what the track would have read had the callback never touched it.
//
// A modulator (LFO/env/cc) switches like anything else. The switched control is polled rather
// than run natively - the engine's native path takes one whole modulator per control - but it
// is the same signal either way (see sampleEnvIR for how a note-gated one is read here).
function condSwitchChannel(before, after, condAt, truthy) {
  const out = {};
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const off = before?.[key] ?? null;
    const on = after?.[key] ?? null;
    if (off === on) {
      const kept = on ?? off;
      if (kept != null) out[key] = kept;
      continue;
    }
    const neutral = channelDefault(key) ?? 0;
    out[key] = new Sig((t, cps, pos) => {
      const branch = truthy(condAt(pos ?? t * cps)) ? on : off;
      return branch ? branch.sample(t, cps, pos) : neutral;
    });
  }
  return out;
}

// Plugin parameters (Sig#paramSignals) across a .when(): the callback's value where the condition
// holds and the one set outside it where it doesn't. A parameter set ONLY inside the callback
// answers nothing on its off side, and the scheduler reads that as "hand it back": the engine
// puts the parameter where it was before the .when() first took it (see Scheduler#_heldParams),
// so the plugin sounds as if the call were not there. A .param() AFTER the .when() replaces the
// whole entry, the way a later call always wins.
function condSwitchParams(before, after, condAt, truthy) {
  const entries = {};
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const off = before?.[key] ?? null;
    const on = after?.[key] ?? null;
    if (off === on || (off && on && off.sig === on.sig)) {
      entries[key] = on ?? off;
      continue;
    }
    const { slot, name } = on ?? off;
    entries[key] = {
      slot,
      name,
      sig: new Sig((t, cps, pos) => {
        const branch = truthy(condAt(pos ?? t * cps)) ? on : off;
        return branch ? branch.sig.sample(t, cps, pos) : null;
      }),
    };
  }
  return entries;
}

// Rests/gaps in a condition pattern count as falsy regions, not holes - without this, a cond
// like "1 ~" would silence the second half of the cycle instead of playing the original.
function fillCondGaps(steps) {
  const sorted = [...steps].sort((a, b) => a.start - b.start);
  const out = [];
  let pos = 0;
  for (const s of sorted) {
    if (s.start > pos) out.push({ start: pos, end: s.start, value: 0 });
    out.push(s);
    pos = Math.max(pos, s.end);
  }
  if (pos < 1) out.push({ start: pos, end: 1, value: 0 });
  return out;
}

// Chainable .gain()/.postgain() multiply their factors together (see Sig#gain). The engine drives one Sig per
// track-gain control, so factors fold into a single Sig. A plain-number factor folds into a
// modulator's bounds symbolically, which keeps the modulator on the engine's native path; any
// other pair is the generic product, polled like every other composed signal.
function multiplyGain(a, b) {
  const ac = a.constVal;
  const bc = b.constVal;
  const aMod = a.lfoIR || a.envIR || a.ccIR;
  const bMod = b.lfoIR || b.envIR || b.ccIR;
  if (ac != null && bc != null) return toSignal(ac * bc); // constant * constant
  if (aMod && bc != null) return a.mul(bc); // modulator * scalar -> rewrite bounds (either order)
  if (bMod && ac != null) return b.mul(ac);
  // An expression (audio, a follower, modulators combined) only has a value on the engine, so the
  // product has to be one too.
  if (a.expr || b.expr || isConnection(a) || isConnection(b)) return a.mul(b);
  return productGain(a, b);
}

// The product of two gain factors, where a *resting* factor (null - e.g. a cc/mini before its
// first value) contributes unity rather than poisoning the whole product to null. Plain
// `.mul()` propagates null (right for note patterns: a rest is a gate-off), but for a channel
// gain built from independent factors a resting one just isn't attenuating yet - so a hard
// `.gain(0)` still mutes even while a `.gain(1 - cc(...))` fader hasn't been touched. Only when
// *every* factor rests does the product rest (hold the current gain).
function productGain(a, b) {
  return new Sig((t, cps, pos) => {
    const av = a.sample(t, cps, pos);
    const bv = b.sample(t, cps, pos);
    if (av == null && bv == null) return null;
    return (av == null ? 1 : Number(av)) * (bv == null ? 1 : Number(bv));
  });
}

// Tags a freshly-built Sig as note- or degree-valued (see Sig#pitchKind / Sig#scale). The
// builders own the Sig they pass in here, so mutating it in place is safe - same pattern as
// toSignal tagging constVal below.
function withPitchKind(sig, kind) {
  sig.pitchKind = kind;
  return sig;
}

/**
 * The number a signal is worth everywhere, or null if it is not the same everywhere.
 *
 * A literal says so itself (`constVal`, the tag toSignal leaves). Anything else is read at a
 * handful of unrelated moments and accepted only if they all agree - which keeps arithmetic that
 * folds to a constant usable (`Signal(0.5).mul(2)` has no tag of its own) while still refusing
 * anything that moves. Used where a value has to be settled once and read forever, so "it happened
 * to be 0.5 at cycle zero" is not good enough.
 */
// ---------------------------------------------------------------------------------------------
// Expressions. Arithmetic that involves audio, or that combines modulators the engine runs
// natively (lfo/env/cc) with each other or with patterns, records what it computed as a tree
// beside the JavaScript that computes it. A control set to such a signal is sent to the engine as
// that tree and evaluated there every sample (see Scheduler#_controlEntries), so
// `audio("a").mul(lfo())` is a VCA, `env().mul(lfo())` is as sharp as a lone env(), and
// `audio("a").mul(0.2).add(audio("b").mul(0.1)).add(0.4)` is both sources around 0.4.
//
// Nodes: { k: 'const', v } | { k: 'src', source } (an audio source) | { k: 'leaf', sig } (any
// other signal - the engine is fed it as an input, natively when it is a single modulator and
// polled otherwise) | { k: 'op', op, a: [x, y] } | { k: 'fn', op, a: [x] } |
// { k: 'fn', op: 'env', a: [x, attack, release] } (the level of x - the follower, env("x")) |
// { k: 'fn', op: 'smooth', a: [x, time] } (x lagged - see Sig#smooth).

// The sampler envelope's options, and the amp-envelope stage each one is on a synth.
const AMP_STAGE_OF = { attack: 'attack', decay: 'decay', sustain: 'sustain', release: 'release', envScale: 'scale' };

const EXPR_OPS = new Set(['add', 'sub', 'mul', 'div', 'mod', 'gt', 'gte', 'lt', 'lte', 'eq', 'neq', 'min', 'max']);
const EXPR_FNS = new Set(['abs', 'round', 'floor', 'ceil']);

const isNativeMod = (s) => s instanceof Sig && Boolean(s.lfoIR || s.envIR || s.ccIR);
const isEnvFollowNode = (node) => node.k === 'fn' && node.op === 'env';

/** A signal that carries audio: a bare audio("x") handle, or an expression with one in it. */
function isConnection(s) {
  if (!(s instanceof Sig)) return false;
  if (s._isBareAudioHandle()) return true;
  return Boolean(s.expr && exprHasSource(s.expr));
}

/**
 * The expression a control set to `sig` has to be evaluated as, or null when `sig` is an ordinary
 * signal (polled, or a single native modulator). For the scheduler, which hands it to the engine.
 */
export function paramExpr(sig) {
  if (!(sig instanceof Sig)) return null;
  if (sig.expr) return sig.expr;
  return sig._isBareAudioHandle() ? { k: 'src', source: sig.inputSource.name } : null;
}

function exprHasSource(node) {
  // An envelope follower's level, like audio itself, exists only on the engine.
  if (node.k === 'src' || isEnvFollowNode(node)) return true;
  return Array.isArray(node.a) && node.a.some(exprHasSource);
}

/** `x` as an expression node. */
function exprOf(x) {
  if (typeof x === 'number') return { k: 'const', v: x };
  if (x instanceof Sig) {
    if (x.expr) return x.expr;
    if (x._isBareAudioHandle()) return { k: 'src', source: x.inputSource.name };
    if (!isNativeMod(x)) {
      const c = constantOf(x);
      if (c != null) return { k: 'const', v: c };
    }
    return { k: 'leaf', sig: x };
  }
  const s = toSignal(x);
  const c = constantOf(s);
  return c != null ? { k: 'const', v: c } : { k: 'leaf', sig: s };
}

/**
 * Whether `a op b` is worth an expression rather than JavaScript alone: audio is involved, an
 * expression already is, or a native modulator meets anything that isn't a constant. A modulator
 * with a constant under + - * / stays the modulator it is (its range is rewritten instead).
 */
function wantsExpr(op, a, b) {
  if (!EXPR_OPS.has(op)) return isConnection(a) || isConnection(b);
  if (isConnection(a) || isConnection(b)) return true;
  if ((a instanceof Sig && a.expr) || (b instanceof Sig && b.expr)) return true;
  const asSig = (x) => (x instanceof Sig || typeof x === 'number' ? x : toSignal(x));
  const constB = constantOf(asSig(b)) != null;
  const constA = constantOf(asSig(a)) != null;
  if (isNativeMod(a) && isNativeMod(b)) return true;
  if (isNativeMod(a)) return !constB || !['add', 'sub', 'mul', 'div'].includes(op);
  if (isNativeMod(b)) return !constA || !['add', 'sub', 'mul', 'div'].includes(op);
  return false;
}

/**
 * The values an expression swings between, by interval arithmetic: audio sources -1..1, every
 * other input 0..1. What .range() maps from on a connection.
 */
function exprSpan(node) {
  switch (node.k) {
    case 'const': return [node.v, node.v];
    case 'src': return [-1, 1];
    case 'leaf': return [0, 1];
    case 'op': {
      const [a, b] = node.a.map(exprSpan);
      const corners = (f) => { const v = [f(a[0], b[0]), f(a[0], b[1]), f(a[1], b[0]), f(a[1], b[1])]; return [Math.min(...v), Math.max(...v)]; };
      if (node.op === 'add') return [a[0] + b[0], a[1] + b[1]];
      if (node.op === 'sub') return [a[0] - b[1], a[1] - b[0]];
      if (node.op === 'mul') return corners((x, y) => x * y);
      if (node.op === 'div' && (b[0] > 0 || b[1] < 0)) return corners((x, y) => x / y);
      if (node.op === 'min') return [Math.min(a[0], b[0]), Math.min(a[1], b[1])];
      if (node.op === 'max') return [Math.max(a[0], b[0]), Math.max(a[1], b[1])];
      return [0, 1];
    }
    case 'fn':
      if (node.op === 'env') return [0, 1];
      if (node.op === 'abs') {
        const [lo, hi] = exprSpan(node.a[0]);
        return lo >= 0 ? [lo, hi] : hi <= 0 ? [-hi, -lo] : [0, Math.max(-lo, hi)];
      }
      return exprSpan(node.a[0]);
    default: return [0, 1];
  }
}

/**
 * The one value a control signal holds for all time, or undefined where it varies - or where
 * that can't be told, which is read as varying. What separates `.param("Mode", "asym")` (a
 * setting written in the code, and by the panel's own pickers) from `.param("Mode", "<asym
 * tanh>")` (a pattern that would put its own value back over anything set by hand). A number,
 * a tagged constant, a one-step mini string that reads the same for the first cycles, or a
 * continuous signal that samples the same at a few times, is steady; everything else is not.
 */
export function steadyValue(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : undefined;
  if (typeof x === 'string') return x;
  if (!(x instanceof Sig)) return undefined;
  if (Number.isFinite(x.constVal)) return x.constVal;
  if (x.lfoIR || x.envIR || x.ccIR) return undefined;
  // A control drawn in the code (a toggle, a knob) holds still only until it is touched: it is
  // never a setting, and a device window follows it as it would a pattern.
  if (x.widgetLive) return undefined;
  if (x.stepsForCycle) {
    let first;
    for (let cycle = 0; cycle < STEADY_PROBE_CYCLES; cycle++) {
      const steps = x.stepsForCycle(cycle).filter((s) => s.value != null);
      if (steps.length !== 1 || Math.abs(steps[0].start) > MIX_EPS || Math.abs(steps[0].end - 1) > MIX_EPS) return undefined;
      const v = steps[0].value;
      if (typeof v !== 'number' && typeof v !== 'string') return undefined;
      if (cycle === 0) first = v;
      else if (v !== first) return undefined;
    }
    return first;
  }
  if (typeof x.sample !== 'function') return undefined;
  const first = x.sample(0, 1, 0);
  if (typeof first !== 'number' && typeof first !== 'string') return undefined;
  for (const t of [0.37, 1.13, 2.71]) if (x.sample(t, 1, t) !== first) return undefined;
  return first;
}

// How many cycles steadyValue reads of a step pattern before calling it steady: enough to see an
// alternation of any length somebody would write by hand, cheap enough to ask on every hold.
const STEADY_PROBE_CYCLES = 8;

// How many times a live control (a macro or FX knob, an inline widget) has been read. A signal
// that reads one is never a constant, however still the control happens to be while it is probed.
let liveReads = 0;
export function noteLiveRead() { liveReads += 1; }

function constantOf(x) {
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  if (!(x instanceof Sig)) return null;
  if (Number.isFinite(x.constVal)) return x.constVal;
  // A native modulator is never a constant, and probing one would read a named lfo() shape at build
  // time - before a _shape() further down the buffer has defined it.
  if (isNativeMod(x)) return null;
  if (x.widgetLive || x.stepsForCycle || typeof x.sample !== 'function') return null;
  const reads = liveReads;
  const probed = probeConstant(x);
  return liveReads === reads ? probed : null;
}

function probeConstant(x) {
  // The POSITION moves with the time. A continuous signal is a function of its position - the
  // third argument - and probing it with that held at zero is what makes a sine look like the
  // constant 0.5, which is exactly the reading this exists to refuse.
  const first = x.sample(0, 1, 0);
  if (typeof first !== 'number' || !Number.isFinite(first)) return null;
  for (const t of [0.37, 1.13, 2.71]) {
    if (x.sample(t, 1, t) !== first) return null;
  }
  return first;
}

function toSignal(value) {
  if (value instanceof Sig) return value;
  if (typeof value === 'number') {
    // Tag plain-number constants so combinators (multiplyGain) can fold them into a Tier-2
    // modulator's bounds symbolically instead of demoting it to a generic product.
    const s = new Sig(() => value);
    s.constVal = value;
    return s;
  }
  if (typeof value === 'string') return mini(value);
  if (typeof value === 'function') {
    throw new Error('[signal] a midicc()/midikeys() device is a function - call it first: cc(12, 1), kb(1)');
  }
  throw new Error(`[signal] don't know how to turn ${JSON.stringify(value)} into a signal`);
}

// ACID_ROOT_OCTAVE and acidScale are seq.mjs's, where the editor reads them too.
export { ACID_ROOT_OCTAVE, acidScale };

/** The scale an acid() line picks from when it names none: the song's, else C minor - in the acid register either way. */
export const acidSongScale = () => scaleAtOctave(globalScale() ?? 'c minor', ACID_ROOT_OCTAVE);

/**
 * An acid() line as notes: each bar's height, 0 to 1, picks a degree of `scaleName` from its root
 * (0) to two octaves above it (1), rounded to the nearest. The steps keep the height they were picked
 * by (acidHeight) beside the note (acidNote), so .range(), .scale() and a control can read the
 * heights back (see Sig#_acidHeights).
 */
export function acidLine(heights, scaleName) {
  const top = 2 * scaleSize(scaleName);
  const noteOf = (h) => degreeToMidi(Math.round(Math.min(1, Math.max(0, Number(h) || 0)) * top), scaleName);
  return heightsAsNotes(heights, scaleName, noteOf);
}

/**
 * A seq() row as notes: each height, 0 to 1, picks a step of `scaleName` from the row's root (0,
 * see seqReach) to `span` steps above it (1), rounded to the nearest. `pick` is `{ root, span }`,
 * each a number, null for its default, or a pattern or signal read at each note's onset. As
 * acidLine's, the steps keep their heights beside their notes, and .scale() picks again - from the
 * same root and span. An acid() line is one with `pick.home`: it starts on the scale's own root
 * (in the acid register) when it gives no root.
 */
export function seqLine(heights, scaleName, pick = {}) {
  const at = (v, pos) => {
    // A seq() row's root or span read now - a head slider under the hand, else what the call says.
    if (typeof v === 'function') return at(v(), pos);
    if (!(v instanceof Sig)) return v ?? null;
    const got = readEvent(v, pos).value;
    // A note's name in a pattern of roots ("<c2 f2>") is its MIDI note.
    const n = typeof got === 'string' && !Number.isFinite(Number(got)) ? noteToMidi(got) : Number(got);
    return Number.isFinite(n) ? n : null;
  };
  const reaches = new Map();
  const reachAt = (pos) => {
    const root = at(pick.root, pos);
    const span = at(pick.span, pos);
    const key = `${root}|${span}`;
    if (!reaches.has(key)) reaches.set(key, seqReach(scaleName, { root: root == null ? null : Math.min(127, Math.max(0, Math.round(root))), span, home: !!pick.home }));
    return reaches.get(key);
  };
  const noteOf = (h, pos) => {
    const { degree, span } = reachAt(pos);
    return degreeToMidi(degree + Math.round(Math.min(1, Math.max(0, Number(h) || 0)) * span), scaleName);
  };
  return heightsAsNotes(heights, scaleName, noteOf, { seqPick: { root: pick.root ?? null, span: pick.span ?? null, home: !!pick.home } });
}

// A row of heights played as the notes `noteOf(height, pos)` picks, `pos` the cycle position the
// note begins at, each step keeping its height (acidHeight) beside its note (acidNote): acid() and
// seq() lines both.
function heightsAsNotes(heights, scaleName, noteOf, meta = {}) {
  const base = heights.stepsForCycle;
  const stepsForCycle = base
    ? (cycle) => base(cycle).map((s) => {
      if (s.value == null) return s;
      // a note played in live (a seq()'s overdub, see widgets.mjs's seqHit) is that note, not a height's
      const note = s.liveNote ?? noteOf(s.value, cycle + s.start);
      return { ...s, value: note, acidHeight: s.value, acidNote: note };
    })
    : null;
  const out = new Sig((t, cps, pos) => {
    const h = heights.sample(t, cps, pos);
    return h == null ? null : noteOf(h, pos ?? t * cps);
  }, { ...heights._meta(), stepsForCycle, pitchKind: 'note', scaleName, scaleNames: null, acidLine: true, ...meta });
  out.acidHeights = heights;
  // Read through, since a live row's loop can change whether it is (see widgets.mjs's acid).
  Object.defineProperty(out, 'sameEveryCycle', { get: () => !!heights.sameEveryCycle });
  if (heights.widgetLive) out.widgetLive = true;
  return out;
}

// A control's value: an acid() line given to a control is its bar heights, 0 to 1 (see acidLine).
function ctlSignal(value) {
  return value instanceof Sig && value.acidLine ? value._acidHeights() : toSignal(value);
}

// An LFO/env IR bound (min/max): a plain number stays a number (the fully-static fast path);
// anything else becomes a Sig the scheduler polls (see Scheduler#_sendModulator).
function toBound(value) {
  return typeof value === 'number' ? value : toSignal(value);
}

/** Samples an IR bound at a point in time; null while a signal bound is resting. */
export function sampleBound(bound, t, cps, pos) {
  if (typeof bound === 'number') return bound;
  const v = bound.sample(t, cps, pos);
  return typeof v === 'number' && !Number.isNaN(v) ? v : v == null ? null : Number(v);
}

// ---------------------------------------------------------------------------------------------
// mini-notation-backed signals: n(), note(), and the generic mini() used by .param()/.fx() when
// given a plain string.
// ---------------------------------------------------------------------------------------------

function miniStepSampler(ast, valueFn) {
  return (tSeconds, cps, pos) => {
    const cyclePos = pos ?? tSeconds * cps;
    const cycle = Math.floor(cyclePos);
    const phase = cyclePos - cycle;
    const steps = getStepsForCycle(ast, cycle);
    const step = steps.find((s) => phase >= s.start && phase < s.end);
    if (!step || step.value == null) return null;
    return valueFn ? valueFn(step.value) : step.value;
  };
}

function miniStepsForCycle(ast, valueFn) {
  return (cycle) =>
    getStepsForCycle(ast, cycle).map((s) => (s.value == null ? s : { ...s, value: valueFn ? valueFn(s.value) : s.value }));
}

// The builders below accept a number, a mini string, or an existing Sig (so transformed
// patterns compose: note("45 73".sub(24)) === note("45 73").sub(24)). Anything else is a
// user mistake - fail here, at eval time, with a message that says which builder.
function assertBuilderInput(builder, value) {
  if (typeof value === 'string' || typeof value === 'number' || value instanceof Sig) return;
  throw new Error(`[signal] ${builder}(...) takes a number, a mini-notation string, or a signal - got ${Object.prototype.toString.call(value)}`);
}

/**
 * Generic mini-notation signal of raw string/number values (used internally, and by
 * .param("x", "1 2 3")). `offset` shifts every atom's source span by that many characters, so the
 * emitted steps' spans resolve against the document rather than the bare string - the editor's
 * playback highlighter needs this, and the eval-time location transpile supplies it by rewriting a
 * pattern literal "…" into mini("…", offset) (see pattern-core/locations.mjs). Omit it everywhere
 * else; the builders that take a Sig (n/note/s) thread these spans through unchanged.
 */
// `mode` 'speech' is say()'s text (see tokenizeSpeech in mini.mjs): prose punctuation stays in
// its words, and every value stays the string it was written as - "007" is said as written.
// 'divisions' reads a division label ("1/4", "1/8.", "2 bars") as one value (see .slices()).
export function mini(str, offset = 0, mode) {
  assertBuilderInput('mini', str);
  if (str instanceof Sig) return str;
  if (mode === 'speech') {
    const ast = parseMini(String(str), offset, { speech: true });
    return new Sig(miniStepSampler(ast), { stepsForCycle: miniStepsForCycle(ast), stepCount: miniStepCount(ast) });
  }
  const ast = parseMini(String(str), offset, { divisions: mode === 'divisions' });
  const plainValue = (v) => (Number.isNaN(Number(v)) ? v : Number(v));
  // A number with a unit on it ("3x", "-6db") is the number, in the family's base unit, and the
  // signal says which unit (see units.mjs).
  const unit = mode === 'divisions' ? null : miniUnit(String(str));
  const valueFn = unit ? (v) => parseUnitValue(v)?.value ?? plainValue(v) : plainValue;
  const sig = new Sig(miniStepSampler(ast, valueFn), { stepsForCycle: miniStepsForCycle(ast, valueFn), unit, stepCount: miniStepCount(ast) });
  // The text it was written as, for the one reader that needs the literal back: a modulator's
  // rate, where the editor's location transpile hands `sine("0.5hz")` over as mini("0.5hz", …).
  sig.miniText = String(str);
  return sig;
}

/** The member of sorted `values` nearest `x`, the lower on a tie. */
function nearestOf(values, x) {
  let best = values[0];
  for (const v of values) if (Math.abs(v - x) < Math.abs(best - x)) best = v;
  return best;
}

/**
 * A .snap() set that holds still - a list, or a mini string of plain values separated by commas -
 * as `{ values, unit }`, sorted. null for one that changes as it goes (a pattern of sets).
 */
function snapSet(set) {
  // The editor hands a literal over as mini("1,2,4", …); the text is what says whether it is fixed.
  if (set instanceof Sig && typeof set.miniText === 'string') set = set.miniText;
  let parts;
  if (Array.isArray(set)) parts = set;
  else if (typeof set === 'string' && /^[\s\d.,+\-a-z]*$/i.test(set)) parts = set.split(',').filter((p) => p.trim());
  else if (typeof set === 'number') parts = [set];
  else return null;
  const values = [];
  let unit = null;
  for (const p of parts) {
    const u = typeof p === 'string' ? parseUnitValue(p) : null;
    const n = u ? u.value : Number(p);
    if (u) unit ??= u.unit;
    if (typeof p === 'string' && !u && !/^\s*-?[\d.]+\s*$/.test(p)) return null;
    if (Number.isFinite(n)) values.push(n);
  }
  return { values: [...new Set(values)].sort((a, b) => a - b), unit };
}


/** A mini string with every value as written, units and all. */
function miniAsWritten(text) {
  const ast = parseMini(text);
  const valueFn = (v) => (Number.isNaN(Number(v)) ? v : Number(v));
  return new Sig(miniStepSampler(ast, valueFn), { stepsForCycle: miniStepsForCycle(ast, valueFn) });
}

// The unit a mini string's numbers are written in, or null. Two units in one pattern can't both
// reach one control, so the first is the pattern's and the others are said.
function miniUnit(text) {
  const found = [];
  for (const token of text.split(/[\s<>[\]{}(),|!@?~;]+/)) {
    const u = parseUnitValue(token.replace(/[*/:].*$/, ''));
    if (u && !found.includes(u.unit)) found.push(u.unit);
  }
  if (found.length > 1) {
    warnUser(`[signal] ${JSON.stringify(text)} mixes units (${found.join(', ')}) - one control reads one, so its numbers are all read as ${found[0]}.`);
  }
  return found[0] ?? null;
}

/**
 * A division of the beat ("1/8", "3/16", "1/4.") as its beats, written as a string or handed over
 * by the editor as mini("1/8", …) - which as mini notation would be 1 slowed by 8. null otherwise.
 */
function divisionBeats(x) {
  const text = typeof x === 'string' ? x : x instanceof Sig && !x.unit ? x.miniText : null;
  if (typeof text !== 'string' || !DIVISION_LABEL.test(text)) return null;
  return parseUnitValue(text)?.value ?? null;
}

/** The unit `x` carries: a Sig's tag, or the one written on a string. */
function unitOfValue(x) {
  if (divisionBeats(x) != null) return 'beats';
  if (x instanceof Sig) return x.unit;
  if (typeof x === 'string') return parseUnitValue(x)?.unit ?? miniUnit(x);
  return null;
}

/** `out` tagged with the unit its operands carry, the first one that has one. */
function withUnit(out, ...from) {
  if (!(out instanceof Sig) || out.unit) return out;
  for (const x of from) {
    const u = unitOfValue(x);
    if (u) {
      out.unit = u;
      break;
    }
  }
  return out;
}

/** Scale-degree control - degrees are plain numbers until `.scale(...)` turns them into MIDI notes. */
export function n(value) {
  assertBuilderInput('n', value);
  if (value instanceof Sig) return withPitchKind(value.mapValue((v) => Number(v)), 'degree');
  if (typeof value === 'number') return new Sig(() => value, { stepsForCycle: () => [{ start: 0, end: 1, value }], pitchKind: 'degree' });
  const ast = parseMini(String(value));
  const valueFn = (v) => Number(v);
  return new Sig(miniStepSampler(ast, valueFn), { stepsForCycle: miniStepsForCycle(ast, valueFn), pitchKind: 'degree', stepCount: miniStepCount(ast) });
}

/**
 * Sampler pattern - values are sample-pack names (folders under the samples directory), one
 * event per step: `s("bd hh bd hh")`. A `:n` suffix picks the pack's nth file:
 * `s("bd:4")` = `s("bd").i(4)` (an explicit .i() overrides the suffix). Configure with
 * .i()/.begin()/.end()/.loop()/.speed()/.flip()/.stretch()/.fit()/.slice()/.attack()/.decay()/
 * .sustain()/.release()/.envscale() (or .adsr()); route through effects with .fx()/.param() as usual.
 */
export function s(value) {
  return samplerPattern('s', value, 'pack');
}

/**
 * Sampler pattern addressing ONE exact file, by its path relative to the samples folder:
 * `se("drums/kick.wav")`. Where `s("drums")` plays a folder and picks by index, `se` plays the
 * file you name - the same thing the editor's sample browser shows you.
 *
 * A path holds characters mini-notation reads as operators ("/" is slow, a space separates steps),
 * so anything beyond a bare filename goes in single quotes: `se("'drums/kick 01.wav'")`. Quoting is
 * per-atom, so a sequence still works: `se("'drums/kick.wav' 'drums/snare.wav'")`. Everything the
 * sampler can do (.begin/.slice/.speed/.fit/.loop/…) applies exactly as it does to `s`.
 */
export function se(value) {
  return samplerPattern('se', value, 'file');
}

/**
 * Sampler pattern playing a bounce from the recordings folder by name: `sr("bass")`. Names are
 * minted unique when the recording is made (see .record() and ctrl+b), so one always means one
 * file - the YYYY-MM folders on disk are filing, not part of the name. Needs no quoting.
 *
 * A bounce is a whole loop, so it wants an event as long as it is: `sr("bass").slow(8)` for eight
 * cycles - which is what the recorder writes into the buffer for you.
 */
export function sr(value) {
  return samplerPattern('sr', value, 'rec');
}

/**
 * Sampler pattern playing a NAMED pack - one you put together yourself, file by file, rather than
 * a folder on disk: `sp("kit")`. A pack is defined by a `_pack("kit", [...])` definition (the
 * editor writes those: double-click the name, or evaluate `sp("kit")` and the pack panel opens to
 * pick files), and its files are addressed by index exactly as `s()` addresses a folder's -
 * `sp("kit:3")`, `.i(3)`, or the pianoroll's index lanes - so a drum rack is a pack whose entry 0
 * is the kick. Everything the sampler can do applies unchanged. Names are plain words, so no
 * quoting is ever needed: `sp("<kit kit2>")`.
 */
export function sp(value) {
  return samplerPattern('sp', value, 'named');
}

/**
 * Sampler pattern speaking text with the computer's own voices: `say("hey, i'm glossing?")` says
 * one word per step, each rendered once and then played like any sample - .speed()/.fit()/
 * .grain()/.slice() all apply.
 *
 * The text is mini notation read as SPEECH (see tokenizeSpeech in mini.mjs): rests, brackets,
 * alternation, weights and ties work - `say("<hi@3 my name is@5 skrillex ~@10>")` - while prose
 * punctuation stays in its word: "i'm", "hey,", "ok?" and "and/or" are words, and "i", "r" and
 * "p" are words rather than functions. An operator needs its operand glued on ("hi*2", "ok?0.3").
 * Or let notes carry it: `note("c3 e3").say("hi there")` says the whole phrase on each note.
 *
 * The second argument is the voice, by the name `say -v '?'` lists it under, and is a pattern like
 * any other - `say("one two three four", "<Whisper Zarvox>")`; a name with a space is quoted,
 * `"'Bad News'"`. No voice is the system's default one. Desktop only, on macOS.
 */
export function say(text, voice) {
  const src = typeof text === 'string' ? sayWords(text) : text;
  if (voice == null) return samplerPattern('say', src, 'say');
  assertBuilderInput('say', src);
  return samplerPattern('say', withVoice(src, voice), 'say');
}

// A .scale() argument as a pattern of scale names, or null when it is one name. The spelling:
// `:` joins a scale's parts ("F2:minor", "F2:31edo:major") and mini-notation patterns them
// ("<F2:minor F2:major>"). A string with no mini-notation and no `:`-joined word next to another is
// one name as written, spaces and all, so "F minor" and "9/8 5/4 3/2 2/1" each stay one scale.
const SCALE_MINI_RE = /[<>[\]{}*!|?@,~'"]/;
function scalePattern(arg) {
  if (arg instanceof Sig) {
    if (typeof arg.constVal === 'string') return null;
    // A literal the editor wrapped as mini-notation keeps its text: a plain name is still one name,
    // and a pattern keeps the source positions that light it up as it plays.
    if (typeof arg.miniText === 'string') return isOneScaleName(arg.miniText) ? null : checkedScaleNames(arg);
    return checkedScaleNames(arg);
  }
  const text = String(arg ?? '').trim();
  return isOneScaleName(text) ? null : checkedScaleNames(mini(text));
}

function isOneScaleName(text) {
  return !SCALE_MINI_RE.test(text) && !(/:/.test(text) && /\s/.test(text));
}

// Every name the pattern holds in its first cycles, checked now, so a misspelled one is an error
// at evaluation like a single bad name is. One that only turns up later warns when it is reached.
function checkedScaleNames(sig) {
  for (let cycle = 0; cycle < 16 && sig.stepsForCycle; cycle++) {
    for (const s of sig.stepsForCycle(cycle)) if (s.value != null) parseScaleName(String(s.value));
  }
  return sig;
}

function firstScaleName(names) {
  return names.stepsForCycle?.(0).find((s) => s.value != null)?.value ?? null;
}

// The scale name in force at cycle position `pos`, or null on a rest or an unknown name.
const badScaleNames = new Set();
function scaleNameAt(names, pos) {
  return validScaleName(readEvent(names, pos).value);
}

function validScaleName(v) {
  if (v == null) return null;
  const name = String(v);
  try {
    parseScaleName(name);
    return name;
  } catch (e) {
    if (!badScaleNames.has(name)) {
      badScaleNames.add(name);
      warnUser(`[signal] .scale(): ${e.message} - those notes rest.`);
    }
    return null;
  }
}

// A pitch operation that may depend on the key (see Sig#_degreeStep): the one for position `pos`.
function fnAtPos(fn, pos) {
  return fn.keyAt ? fn.keyAt(pos) : fn;
}

// `sig`'s values through `fn(value, name)`, with the scale name the pattern `names` holds at each
// event's onset - and, read continuously, at the same moment.
function mapByScale(sig, names, fn) {
  const steps = sig.stepsForCycle
    ? (cycle) => sig.stepsForCycle(cycle).map((s) => {
      if (s.value == null) return s;
      const ev = readEvent(names, cycle + s.start);
      const name = validScaleName(ev.value);
      // The name in force lights up alongside the note it shaped.
      return withLocs({ ...s, value: name == null ? null : fn(s.value, name) }, ev);
    })
    : null;
  const eventAt = sig.eventAt
    ? (cyclePos) => {
      const ev = sig.eventAt(cyclePos);
      if (ev.value == null) return ev;
      const at = readEvent(names, cyclePos);
      const name = validScaleName(at.value);
      return { value: name == null ? null : fn(ev.value, name), locs: joinLocs(ev, at) };
    }
    : null;
  return new Sig(
    (t, cps, pos) => {
      const v = sig.sample(t, cps, pos);
      if (v == null) return null;
      const name = names.sample(t, cps, pos);
      return name == null ? null : fn(v, String(name));
    },
    { stepsForCycle: steps, eventAt, ...sig._meta() },
  );
}

// A one-word literal the editor's mini() transpile wrapped into a pattern ("nearest" in
// `.scale(name, "nearest")`): the word itself, or the value as given when it is anything else.
function literalWord(v) {
  if (!(v instanceof Sig)) return v;
  if (v.constVal !== undefined) return v.constVal;
  const steps = v.stepsForCycle?.(0) ?? [];
  return steps.length === 1 && steps[0].start === 0 && steps[0].end === 1 && typeof steps[0].value === 'string' ? steps[0].value : v;
}

// say()'s text, parsed as mini notation in speech mode (see tokenizeSpeech in mini.mjs). A string
// in pattern position never gets here - the location transpile hands it over as
// mini(text, offset, 'speech'), which parses the same way and highlights - so this is the path for
// text built at runtime.
function sayWords(text) {
  if (!String(text).trim()) throw new Error('[signal] say() needs some text to say, e.g. say("hello there")');
  return mini(String(text), 0, 'speech');
}

// What separates a step's voice from its text in the value the engine is handed (see
// osc-engine/tts.js's parseSpeech): a character no typed text contains, so "3:30" stays a time.
export const SAY_VOICE_SEP = '\u001f';

// A text pattern whose steps carry their voice in front, read at each step's onset - so a voice
// pattern adds no steps of its own.
function withVoice(textSig, voice) {
  const voiceSig = voice instanceof Sig ? voice : null;
  const fixed = voiceSig ? null : String(voice).trim();
  const tag = (v, at) => {
    const s = String(v);
    if (s.includes(SAY_VOICE_SEP)) return s;
    const name = voiceSig ? readEvent(voiceSig, at).value : fixed;
    return name == null || String(name).trim() === '' ? s : `${String(name).trim()}${SAY_VOICE_SEP}${s}`;
  };
  const stepsForCycle = textSig.stepsForCycle
    ? (cycle) => textSig.stepsForCycle(cycle).map((s) => (s.value == null ? s : { ...s, value: tag(s.value, cycle + s.start) }))
    : null;
  const eventAt = textSig.eventAt
    ? (cyclePos) => {
        const ev = textSig.eventAt(cyclePos);
        return ev.value == null ? ev : { value: tag(ev.value, cyclePos), locs: ev.locs };
      }
    : null;
  return new Sig(
    (t, cps, pos) => {
      const v = textSig.sample(t, cps, pos);
      return v == null ? null : tag(v, t);
    },
    { stepsForCycle, eventAt, ...textSig._meta() },
  );
}

// The five sampler sources differ only in how the engine turns a step's value into files (see
// OscEngine#_resolveSource); `kind` rides on Sig#samplerKind and the scheduler stamps it onto the
// ref it sends.
function samplerPattern(builder, value, kind) {
  assertBuilderInput(builder, value);
  // The head form IS its own source: the pattern's values are the names, so a grid-replacing
  // swap (see _samplerRegrid) samples them from the pattern itself.
  if (value instanceof Sig) return value._clone({ sampler: {}, samplerKind: kind, samplerSrc: value });
  const ast = parseMini(String(value));
  const out = new Sig(miniStepSampler(ast), {
    stepsForCycle: miniStepsForCycle(ast),
    sampler: {},
    samplerKind: kind,
    stepCount: miniStepCount(ast),
  });
  out.samplerSrc = out;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Sampler controls as top-level builders ("control patterns")
// ---------------------------------------------------------------------------------------------

// What a note-less synth("X") plays: MIDI 60 - one whole-cycle note per cycle. It is also the
// note at which a sample plays back at native speed: the engine's repitch anchor (the matching
// literal is in osc-engine's playSample - keep the two in step). 60 is the standard sampler root
// key, and puts a sampler's neutral note and a synth's middle on the same number, so the two
// track kinds share one register. Same value as DEFAULT_TRIG_NOTE below, for the same reason.
const DEFAULT_SYNTH_NOTE = 60;

// A transform at the HEAD of a chain - struct("1 ~ 1 1").s("bd"), hold("t*4"), seg(8), chord("m7")
// - has no pattern to transform yet, so it starts from what a note-less synth("X") plays: one
// default note per cycle. That is the same grid a gridless control at the head takes (see
// _fromHeadCtl), so vel("1!4").s("bd") and struct("1!4").s("bd") are the one idea spelled twice.
// Only the methods whose ARGUMENT supplies the structure read naturally this way; a .fast(2) or
// .ply(3) with nothing before it is a chain missing its source.
function headForm(method) {
  return (...args) => withPitchKind(note(DEFAULT_SYNTH_NOTE), 'note')[method](...args);
}
/** The default note, struck on a boolean pattern's rhythm: `struct("1 ~ 1 1").s("bd")`. */
export const struct = headForm('struct');
/** The default note, held from each trigger to the next: `hold("1 ~ 1 1").s("pad")`. */
export const hold = headForm('hold');
/** The default note, n times a cycle: `seg(8).s("hh")`. */
export const seg = headForm('seg');
/** The long spelling of seg(). */
export const segment = headForm('segment');
/** A chord built on the default note, once a cycle: `chord("m7").synth("Serum 2")`. */
export const chord = headForm('chord');

/** A euclidean rhythm on the default note, at the head of a chain: `euclid(3, 8, 2).s("bd")`. */
export const euclid = headForm('euclid');

// Every sampler channel, by the name of the method that sets it: which key it lives under in
// Sig#sampler, and what it's worth when nobody has set it - the value a combinator has to combine
// AGAINST. These are the engine's own defaults (see osc-engine's playSample), written down here
// because `x.mul(speed("-1"))` has to know that an unset speed means 1.
const SAMPLER_CONTROLS = {
  i: { key: 'index', unset: 0 },
  begin: { key: 'begin', unset: 0 },
  end: { key: 'end', unset: 1 },
  loop: { key: 'loop', unset: 0 },
  loopwrap: { key: 'loopWrap', unset: 0 },
  loopdir: { key: 'loopDir', unset: 0 },
  speed: { key: 'speed', unset: 1 },
  flip: { key: 'flip', unset: 0 },
  stretch: { key: 'stretch', unset: 1 },
  stretchmode: { key: 'stretchMode', unset: 0 },
  fit: { key: 'fit', unset: 1 },
  fitmode: { key: 'fitMode', unset: 0 },
  slice: { key: 'slice', unset: 0 },
  splice: { key: 'splice', unset: 0 },
  splicemode: { key: 'spliceMode', unset: 0 },
  attack: { key: 'attack', unset: 0 },
  decay: { key: 'decay', unset: 0 },
  sustain: { key: 'sustain', unset: 1 },
  release: { key: 'release', unset: 0.05 },
  envscale: { key: 'envScale', unset: 1 },
  grain: { key: 'grain', unset: 0 },
  note: { key: 'note', unset: DEFAULT_SYNTH_NOTE }, // reached by bare arithmetic, not a builder
};

// The note channels (Sig#noteChannels) - the same kind of thing as the sampler controls above, but
// carried on the event itself rather than under `cfg`, and read on BOTH track kinds: vel is MIDI
// velocity or sample gain, clip multiplies the ringing duration, and nudge/swing/swinggrid move the
// event in TIME (see timeShift). `unset` is the resting value an operand combines with where the
// channel isn't set yet, so `.mul(clip(2))` on a pattern with no clip of its own is 1 * 2.
const NOTE_CONTROLS = {
  vel: { key: 'vel', unset: 1 },
  clip: { key: 'clip', unset: 1 },
  // 1 on a note: it glides from the note before over the synth's Glide, its envelopes carrying on.
  slide: { key: 'slide', unset: 0 },
  // Octaves up (or down) the note plays, added as 12 semitones each when it is played.
  octave: { key: 'octave', unset: 0 },
  nudge: { key: 'nudge', unset: 0 },
  swing: { key: 'swing', unset: 0 },
  swinggrid: { key: 'swinggrid', unset: DEFAULT_SWING_GRID },
  // How much of a groove's VELOCITY row to apply (see grooveVelScale) - fully, where nothing says
  // otherwise, which is why its resting value is the same 1 a bare multiplier has.
  swingvel: { key: 'swingvel', unset: 1 },
};

// A signal's VALUES with no track metadata and no control tag attached - what a channel signal is.
// Combining controls goes through this so a merge can't drag an instrument/sampler along with it,
// and so a control operand's own tag can't re-route the merge back into itself. pitchKind is a
// property of the values (note vs degree), not of the track, so it stays.
function bareSig(sig) {
  const out = new Sig(sig.sample, {
    stepsForCycle: sig.stepsForCycle,
    eventAt: sig.eventAt,
    lfoIR: sig.lfoIR,
    envIR: sig.envIR,
    ccIR: sig.ccIR,
    pitchKind: sig.pitchKind,
    how: sig.how,
  });
  if (sig.constVal !== undefined) out.constVal = sig.constVal;
  return out;
}

/**
 * The control methods, also available as TOP-LEVEL builders - control patterns.
 * `speed("-1")` isn't a pattern whose values are -1; it's the *speed channel* carrying -1. On its
 * own that's just the longer way to write `s("bd").speed("-1")`, but as an OPERAND it lets a
 * combinator reach into one channel of a pattern it was handed, exactly as `x.add(note(3))`
 * reaches into pitch:
 *
 *   tops: s("breaks:19").fit()
 *     .when(rand().gte(0.7), x => x.add(flip(1)))       // ~30% of bars play backwards
 *     .when(rand().gte(0.5), x => x.ply("4"))
 *
 * The channel's current value is the left operand (its resting default where it isn't set yet - see
 * SAMPLER_CONTROLS / NOTE_CONTROLS), so `.mul(speed("-1"))` flips whatever speed is in force rather
 * than replacing it, and `.mul(clip(2))` doubles whatever ringing is in force. Values take anything
 * a signal takes: numbers, mini strings, LFOs, `choose()`/`irand()`.
 *
 * At the HEAD of a chain a control is that same channel plus a trigger: its steps become the events
 * and its values stay on the channel, so `vel("1!4").s("bd")` is `s("bd").vel("1!4")` - four kicks
 * at velocity 1, at the default note (60, where a sample plays as recorded). See _fromHeadCtl.
 *
 * The note channels (vel, clip, nudge, swing, swinggrid) work on any pattern; aiming a SAMPLER control
 * at a non-sampler pattern is an error (there's no channel there) - the same message the method
 * form gives.
 */
function controlBuilder(name) {
  return (value, opts) => {
    // .loop()'s old options object is gone: wrap/dir are their own controls now, and both forms
    // of those work as operands like any other channel. Warned rather than thrown, and rather than
    // quietly dropped - the loop still plays, on the default modes.
    if (name === 'loop' && opts !== undefined) warnUser(LOOP_OPTS_MOVED);
    // A control builder carries ONE channel, so top-level swing() can only be the amount - the
    // method form takes the grid as its second argument, and swinggrid() is it as an operand.
    if (name === 'swing' && opts !== undefined) warnUser(SWING_GRID_OPERAND);
    // fit() alone means "nearest power of two", which is a mode rather than a number - flag it so
    // a combinator sets the channel instead of trying to do arithmetic with it.
    if (name === 'fit' && value === undefined) {
      const auto = new Sig(() => null);
      auto.ctl = name;
      auto.ctlAuto = true;
      return auto;
    }
    const out = bareSig(ctlSignal(value === undefined ? 1 : value));
    out.ctl = name;
    return out;
  };
}

/** Which sample of the pack to play, 0-based - the top-level form of `.i()`. */
export const i = controlBuilder('i');
/** Playback start position within the sample, 0..1 - the top-level form of `.begin()`. */
export const begin = controlBuilder('begin');
/** Playback end position within the sample, 0..1 - the top-level form of `.end()`. */
export const end = controlBuilder('end');
/** Loop the sample for the event instead of one-shot - the top-level form of `.loop()`. */
export const loop = controlBuilder('loop');
/** Which region a loop repeats: 0 = the whole file, 1 = the begin..end window. Top-level `.loopwrap()`. */
export const loopwrap = controlBuilder('loopwrap');
/** What a loop does at its region's edge: 0 = restart, 1 = pingpong. Top-level `.loopdir()`. */
export const loopdir = controlBuilder('loopdir');
/** Playback rate from begin(); negative plays backward and wraps within the region - the top-level form of `.speed()`. */
export const speed = controlBuilder('speed');
/** Reverse the window into the beat (over 0.5 = on) - the top-level form of `.flip()`. */
export const flip = controlBuilder('flip');
/** Granular timestretch factor - the top-level form of `.stretch()`. */
export const stretch = controlBuilder('stretch');
/** Repitch the sample to last this many cycles - the top-level form of `.fit()`. */
export const fit = controlBuilder('fit');
/** Play the nth detected transient slice - the top-level form of `.slice()`. */
export const slice = controlBuilder('slice');
/** Slices fitted to their own events - the top-level form of `.splice()`. At the head of a chain
 * (`splice("<0 1 2>*8").s("breaks")`) it is exactly `.splice(...)`; the mode rides on
 * splicemode(), its own control. */
export const splice = controlBuilder('splice');
/** How splice() fits: 0 = repitch (default), 1 = stretch - the top-level form of `.splicemode()`. */
export const splicemode = (v = 1) => {
  const out = bareSig(modeSignal('spliceMode', v));
  out.ctl = 'splicemode';
  return out;
};
/** How a sample is stretched: 0 = clean (default), 1 = grain - the top-level form of `.stretchmode()`. */
export const stretchmode = (v = 1) => {
  const out = bareSig(modeSignal('stretchMode', v));
  out.ctl = 'stretchmode';
  return out;
};
/** How fit() reaches its length: 0 = repitch (default), 1 = stretch - the top-level form of `.fitmode()`. */
export const fitmode = (v = 1) => {
  const out = bareSig(modeSignal('fitMode', v));
  out.ctl = 'fitmode';
  return out;
};
/** Attack, in seconds - the top-level form of `.attack()`. */
export const attack = controlBuilder('attack');
/** Decay, in seconds - the top-level form of `.decay()`. */
export const decay = controlBuilder('decay');
/** Sustain level, 0..1 - the top-level form of `.sustain()`. */
export const sustain = controlBuilder('sustain');
/** Release, in seconds - the top-level form of `.release()`. */
export const release = controlBuilder('release');
/** Short for attack(). */
export const att = attack;
/** Short for decay(). */
export const dec = decay;
/** Short for sustain(). */
export const sus = sustain;
/** Short for release(). */
export const rel = release;
/** Envelope time multiplier - the top-level form of `.envscale()`. */
export const envscale = controlBuilder('envscale');
/** Granular playback (over 0.5 = on) - the top-level form of `.grain()`. */
export const grain = controlBuilder('grain');

/**
 * Per-note velocity. Called, `vel(x)` is an operand - the top-level form of `.vel()`. Bare, `vel`
 * READS it: a signal of the velocity (0..1) of the note the track is playing, held from each
 * note's start until the next one's - `.fx("Filter").param("Cutoff", vel.range(0.3, 0.9))`.
 * Assigned whole to a control (or as an input of an expression) the engines latch it natively at
 * each note-on, in the same bundle as the note; anywhere else it is read off the track's note grid.
 */
export const vel = callableSig(controlBuilder('vel'), withEnvIR({ latch: 'vel', min: 0, max: 1 }));

// A builder that is also a signal when it is not called: `fn(...)` builds as before, and
// everything a Sig has - its methods, its IR - is there on the function itself.
function callableSig(fn, sig) {
  const out = (...args) => fn(...args);
  Object.setPrototypeOf(out, Sig.prototype);
  return Object.assign(out, sig);
}
/** Duration multiplier as an operand - the top-level form of `.clip()`. */
export const clip = controlBuilder('clip');
/** Slides into a note: 1 glides from the note before with the envelopes carrying on - the top-level form of `.slide()`. */
export const slide = controlBuilder('slide');
/** Moves a note by whole octaves when it is played - the top-level form of `.octave()`. */
export const octave = controlBuilder('octave');
/** Per-event time offset as an operand - the top-level form of `.nudge()`. */
export const nudge = controlBuilder('nudge');
/** Swing amount as an operand - the top-level form of `.swing()`'s first argument. */
export const swing = controlBuilder('swing');
/** Which grid swing swings, as an operand - the top-level form of `.swing()`'s second argument. */
export const swinggrid = controlBuilder('swinggrid');
/** How much of a groove's velocity row to apply, as an operand - the top-level form of `.swingvel()`. */
export const swingvel = controlBuilder('swingvel');

/**
 * The binops as TOP-LEVEL builders - a layer's own verb (see Sig#_layers). A layer's pieces take
 * the verb of the binop they are handed to; a wrapper names a different one for the layer's own
 * values: `.set(note(30), add(note(12)))` pins one voice and transposes the other, where a bare
 * `note(12)` under .set() would pin it to 12. The argument is anything a signal takes - a control
 * builder included, so `mul(vel(0.7))` is the velocity channel with its own verb - and a chain may
 * go on after it (`add(note(12)).vel(0.7)`). As the sole plain operand of a binop the wrapper is
 * the verb: `.set(add(note(2)))` is `.add(2)`.
 */
const ARITHMETIC = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
  div: (a, b) => a / b,
  mod: (a, b) => ((a % b) + b) % b,
  set: (_a, b) => b,
};
function operatorBuilder(op) {
  return (value, ...more) => {
    if (more.length) {
      if (op === 'set') return joinLayers([value, ...more]);
      warnUser(`[signal] ${op}() names one layer's verb, so only its first argument is used - to play several layers together, write set(a, b)`);
    }
    const sig = toSignal(value);
    // A copy, not a mark on the caller's own signal - and one that keeps a control's tag, so
    // add(vel(-0.3)) is still the velocity channel.
    return sig._keepCtl(sig._clone({ pending: [{ op, fn: ARITHMETIC[op], raw: null }] }));
  };
}
/**
 * `set(a, b, ...)` with nothing before it: the layers played together, each on its own rhythm with
 * its own sound and channels - `set(s("808c").i(1).note("F3"), s("bd").i(4)).struct("x*4")` strikes
 * the 808 and the kick on every trigger. Each layer's channels are written onto its own events (the
 * .set() layer path, aimed at the layer itself), and the joined pattern keeps no channel of its
 * own, so a layer never picks up another's .i() or .note(). Anything chained after applies to all.
 */
function joinLayers(values) {
  const layers = joinParts(values.map(toSignal));
  if (layers.some((l) => !l.stepsForCycle)) {
    throw new Error('[signal] set(a, b): every layer needs events of its own, e.g. set(s("808c").note("F3"), s("bd"))');
  }
  const kinds = new Set(layers.map((l) => (l.sampler ? 'sampler' : 'notes')));
  if (kinds.size > 1) {
    throw new Error('[signal] set(a, b): a track is either samples or notes - put the synth layers and the sample layers on tracks of their own');
  }
  const baked = layers.map((l) => l.set(l));
  const stepsForCycle = (cycle) => baked.flatMap((l) => l.stepsForCycle(cycle));
  const first = layers[0];
  // The pitch kind, a row of hits and the count of steps only when every layer agrees (see
  // carryJoinMeta) - not the first layer's, which would read the others its way.
  const meta = { ...first._meta(), stepsForCycle, noteChannels: {}, pitchKind: null, hitRow: false, stepCount: null };
  if (first.sampler) meta.sampler = {};
  return carryJoinMeta(new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), meta), layers);
}

/** A layer piece that adds its values to what the event has - `add(note(12))`, `add(vel(-0.3))`. */
export const add = operatorBuilder('add');
/** A layer piece that subtracts its values from what the event has - `sub(clip(0.5))`. */
export const sub = operatorBuilder('sub');
/** A layer piece that multiplies what the event has by its values - `mul(vel(0.7))`. */
export const mul = operatorBuilder('mul');
/** A layer piece that divides what the event has by its values - `div(clip(2))`. */
export const div = operatorBuilder('div');
/** A layer piece that folds what the event has by its values - `mod(note(12))`. */
export const mod = operatorBuilder('mod');
/** A layer piece that replaces what the event has with its values - `set(note(30))`, `set(vel(0.7))`. */
export const set = operatorBuilder('set');

/** Every top-level control, by name - what the host puts in userland scope. */
export const SAMPLER_CONTROL_NAMES = [
  ...Object.keys(SAMPLER_CONTROLS).filter((k) => k !== 'note'),
  ...Object.keys(NOTE_CONTROLS),
];

// Build-time seeds for the randomised builders (choose/irand/.degrade()). Independent calls must
// draw independently, so each takes the next seed off ONE shared counter. A counter per builder
// would hand the first choose() and the first irand() the same seed, and since both read the same
// uniform hash at the same position they'd be perfectly correlated - .begin(irand(16).div(16))
// would decide .speed(choose("1","-1")).
//
// The counter only climbs, so the host must reset it before each evaluation (resetRandomSeeds):
// otherwise re-evaluating the same document re-seeds every random stream, and stop-then-play
// silently plays a different take. Seeds are therefore positional - the Nth randomised call in
// the buffer - which is what makes a document sound the same every time it's played.
//
// They start high so they can't collide with a seed a human passes explicitly (.degrade(0.3, 3)):
// those are a separate, stable namespace living down at 0, 1, 2…
const AUTO_SEED_BASE = 100000;
let randomSeedCounter = 0;
const nextAutoSeed = () => AUTO_SEED_BASE + ++randomSeedCounter;

/**
 * Rewind the build-time seed counter, so evaluating the same source builds the same random
 * streams. The host calls this once at the start of an evaluation, before any block is built.
 */
export function resetRandomSeeds() {
  randomSeedCounter = 0;
}

/**
 * `choose("0", "3", "5")` - a signal that randomly picks one of its options (uniform by
 * default). Options are anything toSignal accepts (mini strings, numbers, other signals), and
 * a `[option, weight]` pair biases the draw: `choose(["0", 3], ["3", 1], ["5", 1])` picks "0"
 * three times as often as the others. Like irand() the draw is a deterministic hash of the
 * cycle position (stable across re-queries and re-triggers within a take): as a pattern it
 * picks once per cycle, so a chosen option that is itself a pattern plays in full for that
 * cycle (mini `|` is the in-string form); sampled by an outside pattern's structure
 * (`.speed(choose(1, -1))` under a 16-step grid) it draws fresh at every onset. Drops in
 * anywhere a signal goes - `n(choose("0", "3", "7"))`, `s(choose("bd", "hh"))`.
 */
export function choose(...options) {
  if (options.length === 0) throw new Error('[signal] choose() needs at least one option');
  const weighed = options.map((o) => (Array.isArray(o) ? [o[0], Number(o[1] ?? 1)] : [o, 1]));
  const sigs = joinParts(weighed.map(([val]) => toSignal(val)));
  const entries = weighed.map(([, weight], i) => ({ sig: sigs[i], weight: weight > 0 ? weight : 0, i }));
  const total = entries.reduce((sum, e) => sum + e.weight, 0);
  if (!(total > 0)) throw new Error('[signal] choose() needs at least one positive weight');
  const seed = nextAutoSeed();
  // Keyed on the exact cycle position like irand()'s valueAt: at an integer cycle
  // (stepsForCycle) rngAtPos(cycle, 0, seed) === rng2(cycle, seed), so the per-cycle pattern
  // pick is unchanged, while sampling at an onset mid-cycle draws independently per position.
  const pick = (cyclePos) => {
    const cycle = Math.floor(cyclePos);
    let r = rngAtPos(cycle, cyclePos - cycle, seed) * total;
    for (const e of entries) {
      r -= e.weight;
      if (r < 0) return e;
    }
    return entries[entries.length - 1];
  };
  const stepsForCycle = (cycle) => {
    const e = pick(cycle);
    if (e.sig.stepsForCycle) return e.sig.stepsForCycle(cycle);
    const v = e.sig.sample(cycle + 0.5, 1); // a constant/continuous option becomes one whole-cycle step
    return v == null ? [] : [{ start: 0, end: 1, value: v }];
  };
  const sample = (t, cps, pos) => pick(pos ?? t * cps).sig.sample(t, cps, pos);
  // The draw varies within the cycle, so as a control this is read per onset (see readEvent):
  // the option drawn at that exact position supplies both the value and its spans, which is what
  // lets `.speed(choose("1", "-1"))` light the option each hit actually plays. Reading through
  // readEvent means a chosen option that is itself a mini pattern reports the atom sounding
  // there, and a nested choose() resolves the same way.
  const chosen = new Sig(sample, { stepsForCycle, eventAt: (cyclePos) => readEvent(pick(cyclePos).sig, cyclePos) });
  // As a pattern it plays one option a cycle, so what the options share - their pitch kind, being
  // rows of hits, their count of steps - is the choice's too (see carryJoinMeta).
  return carryJoinMeta(chosen, sigs, (pos) => pick(Math.floor(pos)).i);
}

// ---------------------------------------------------------------------------------------------
// Pattern-of-patterns: signals whose value at a position comes from whichever CHILD pattern is
// active there. cat() and seq() are the userland forms - one child per cycle, and children
// sharing a cycle - and both are the same join under a different slot grid (selectorJoin below,
// which a patterned pianoroll("<a b>") id list resolves through the same way).
//
// The join deliberately does NOT remap time: a child is sampled at the position the outside world
// asked for, exactly as choose() samples the option it drew. Every child runs on the transport all
// the time and the selector only decides which one you HEAR - so cat(a, b) on cycle 3 plays what
// `b` does on cycle 3, not b's own second cycle. Switching is a cut between running patterns, not
// a re-cut of them into their turns; mini's `[a b]` is what compresses.
// ---------------------------------------------------------------------------------------------

/** The selector slot covering a cycle phase - the last one covering it, as sampleStepAt does. */
function slotAt(slots, phase) {
  let found = null;
  for (const sl of slots) if (sl.value != null && phase >= sl.start && phase < sl.end) found = sl;
  return found;
}

/**
 * A Sig that delegates to whichever child `resolve` maps the active selector slot to.
 *
 * `slotsForCycle(cycle)` supplies the selector's own grid (ordinary steps: 0..1 cycle-relative
 * spans, a null value being a rest). `resolve(value)` returns that slot's child, or null for a
 * slot naming nothing - an unknown id plays silence for its turn, so a typo costs one slot rather
 * than stopping the track.
 *
 * The result carries an HONEST step grid - each child's own steps, inside the slots that child
 * holds - rather than a per-onset reader. Unlike choose()/irand() the picks are known ahead of
 * time, so the scheduler sees the real onsets and an operator can still mix its triggers in (see
 * mixableSteps, which skips anything carrying `eventAt`).
 *
 * Two rules at a slot edge, both saying "the switch is a cut":
 *   - a child step whose ONSET is outside the slot doesn't sound. A note already ringing when its
 *     slot opens is not restarted mid-flight, and one that started in the slot before is not
 *     adopted by the slot after.
 *   - a child step running past its slot's end is clipped where another child TAKES OVER - the
 *     outgoing child stops being heard the instant the next one starts. Only a switch cuts: the
 *     slot grid repeats every cycle, so with one id - the bare pianoroll("roll") - the same child
 *     "follows itself" at every bar line, and a note longer than the bar rings straight through
 *     exactly as it would played inline. The walk crosses slot and cycle edges alike, cutting at
 *     the first span the same child doesn't hold (a different id, a rest, or a gap).
 */
export function selectorJoin(slotsForCycle, resolve) {
  // Where a ring past `from` (cycle-relative to `cycle`, may exceed 1) is cut: the first point
  // before `until` not covered by a slot resolving to this same child.
  const takeoverAt = (child, cycle, from, until) => {
    let p = from;
    // Guarded: each covering slot has positive width so `p` always advances, but a pathological
    // grid shouldn't be able to spin this loop - past the guard the ring keeps its full length.
    for (let guard = 0; p < until - SLOT_EPS && guard < 128; guard++) {
      const rel = Math.floor(p + SLOT_EPS);
      const sl = slotAt(slotsForCycle(cycle + rel), p - rel);
      if (!sl || resolve(sl.value) !== child) return p;
      p = rel + sl.end;
    }
    return until;
  };
  const sample = (t, cps, pos) => {
    const cyclePos = pos ?? t * cps;
    const cycle = Math.floor(cyclePos);
    const slot = slotAt(slotsForCycle(cycle), cyclePos - cycle);
    const child = slot ? resolve(slot.value) : null;
    return child ? child.sample(t, cps, cyclePos) : null;
  };
  const stepsForCycle = (cycle) => {
    const out = [];
    for (const slot of slotsForCycle(cycle)) {
      if (slot.value == null) continue;
      const child = resolve(slot.value);
      if (!child) continue;
      if (!child.stepsForCycle) {
        // A child with no grid of its own (a constant, an lfo()) holds one value across the slot.
        const v = child.sample(cycle + slot.start, 1, cycle + slot.start);
        if (v != null) out.push({ start: slot.start, end: slot.end, value: v, locs: stepLocs(slot) });
        continue;
      }
      // The slot's own span rides along with every step the child contributes, so whatever named
      // this child - the `chorus` of pianoroll("<0 chorus>") - lights up while it plays, the same
      // union an operator makes of its operands' spans. Synthesized slots (cat/seq) have none.
      const slotLocs = stepLocs(slot);
      for (const s of child.stepsForCycle(cycle)) {
        if (s.value == null || s.start < slot.start || s.start >= slot.end) continue;
        const end = s.end > slot.end + SLOT_EPS ? takeoverAt(child, cycle, slot.end, s.end) : s.end;
        const clipped = end < s.end ? { ...s, end } : s;
        out.push(withLocs(clipped, slotLocs));
      }
    }
    return out;
  };
  return new Sig(sample, { stepsForCycle });
}

// The parts of a join (cat/seq/choose) as it plays them. Rows of hits (steps()) whose x is a hit
// worth 1, not a pitch: when every part is one the join is one too (see carryJoinMeta), and when
// only some are, those play their default note already, so a later .s() or .synth() - which reads
// the whole join one way - doesn't turn the hits into MIDI note 1 or another part's note 1 into
// the default note.
function joinParts(sigs) {
  if (!sigs.some((sg) => sg.hitRow) || sigs.every((sg) => sg.hitRow)) return sigs;
  return sigs.map((sg) => (sg.hitRow ? sg._hitsAsNotes() : sg));
}

// What a join can honestly keep of its parts' metadata: what they all share.
//   - pitch kind: a unanimous one survives, so cat(note(...), note(...)).scale(...) still knows it
//     is holding notes. A mixed set doesn't: there is no one answer, and picking one would
//     silently requantize half the options.
//   - a row of hits: when every part is one (see joinParts).
//   - the count of steps (see Sig#pace): one number when every part has the same, and when they
//     differ and `partAt(pos)` names the part playing at a cycle position (cat, choose: a part a
//     cycle), a signal of that part's count. None when any part has none, or when parts share a
//     cycle (seq) and their counts differ.
function carryJoinMeta(joined, sigs, partAt = null) {
  const kinds = new Set(sigs.map((sg) => sg.pitchKind));
  if (kinds.size === 1) joined.pitchKind = [...kinds][0];
  if (sigs.every((sg) => sg.hitRow)) joined.hitRow = true;
  const counts = sigs.map((sg) => sg.stepCount);
  if (counts.some((c) => c == null)) return joined;
  if (counts.every((c) => typeof c === 'number' && c === counts[0])) joined.stepCount = counts[0];
  else if (partAt) {
    joined.stepCount = new Sig((t, cps, pos) => {
      const at = pos ?? t * cps;
      const c = counts[partAt(at)];
      return typeof c === 'number' ? c : Number(c.sample(t, cps, at));
    });
  }
  return joined;
}

// Shared tail of cat()/seq(): validate, coerce, and carry across the metadata a join can honestly
// keep. Kept in one place because the two builders differ only in how the cycle is divided up.
function buildJoin(builder, options, slotsForCycle, partAt = null) {
  if (options.length === 0) throw new Error(`[signal] ${builder}() needs at least one pattern`);
  const sigs = joinParts(options.map(toSignal));
  const joined = selectorJoin(slotsForCycle(sigs.length), (i) => sigs[i]);
  carryJoinMeta(joined, sigs, partAt);
  // Per-option instruments are the patterned-plugin feature - one loaded instance per option -
  // which isn't built yet. Warn and keep the first chain seen so the track still sounds, rather
  // than going silent on a metadata detail nothing in the code looks wrong about.
  const chained = sigs.find((sg) => sg.instrument || sg.fxChain.length);
  if (chained) {
    warnUser(`[signal] ${builder}() options carrying their own synth()/fx() aren't patterned yet - every option plays through the first one's chain. Put the chain after ${builder}(...) instead.`);
    joined.instrument = chained.instrument;
    joined.fxChain = chained.fxChain;
    joined.fxRoute = chained.fxRoute;
    joined.slotStates = chained.slotStates;
    joined.presetPatterns = chained.presetPatterns; // travels with the chain it sets, like slotStates
    joined.slotLabels = chained.slotLabels;
  }
  return joined;
}

/**
 * `cat(a, b, c)` - alternate whole patterns, one per cycle: cycle 0 plays `a`, cycle 1 `b`, cycle
 * 2 `c`, cycle 3 `a` again. What `<a b c>` does for atoms inside a string, cat() does for patterns
 * already built - which is what lets a drawn roll, a sampler line and a chord take turns without
 * being flattened into one piece of mini-notation.
 *
 * The options are not re-cut to fit their turn: they keep running on the transport and cat() only
 * decides which one you hear, so on cycle 3 `cat(a, b)` plays what `b` itself does on cycle 3 -
 * an option that varies per cycle goes on varying while it waits. A note still ringing when the
 * turn changes is cut at the cycle line.
 *
 * Options are anything toSignal accepts - mini strings, numbers, other signals. For a random pick
 * instead of a rotation, see choose(); to hear them all at once, stack them with `,`.
 */
export function cat(...options) {
  const turn = (cycle) => ((cycle % options.length) + options.length) % options.length;
  return buildJoin('cat', options, () => (cycle) => [{ start: 0, end: 1, value: turn(cycle) }], (pos) => turn(Math.floor(pos)));
}

/**
 * `seq(a, b)` - the within-a-cycle sibling of cat(): the options split each cycle evenly, `a` over
 * its first half and `b` over its second. Like cat() (and unlike mini's `[a b]`) the options are
 * not squeezed to fit - each keeps its own tempo and you hear whichever one holds the slot, so
 * `seq(n("0 1 2 3"), n("4 5 6 7"))` plays 0 and 1 from the first, then 6 and 7 from the second.
 *
 * Only onsets inside a slot sound, and a note running past its slot is cut there: the boundary is
 * a switch between running patterns, the same cut cat() makes at the cycle line.
 */
export function seq(...options) {
  return buildJoin('seq', options, (count) => () =>
    Array.from({ length: count }, (_, i) => ({ start: i / count, end: (i + 1) / count, value: i })));
}

/**
 * `irand(8)` - a deterministic random integer in 0..n-1, one value per cycle. Like choose() the
 * draw is a hash of the cycle position (via rngAtPos), so it's stable across re-queries and replays
 * identically each time a cycle comes round, and the editor's highlighter agrees with playback -
 * the "sampled by the outside pattern, deterministic in time" contract. Drops in wherever a signal
 * goes: `n(irand(8)).scale("F minor")` walks a random scale each cycle; sample it per note with
 * arithmetic (`n("0 0 0 0").add(irand(12))`) for a fresh draw at every onset; loop a fixed band with
 * `.rib(0, 4)`. Each independent irand() call draws independently.
 *
 * The bound may be PATTERNED, and a bound that subdivides the cycle gives the result that
 * structure: `irand("8!8")` is eight draws in 0..7 per cycle, each its own event, so
 * `.begin(irand("8!8").div(8))` retriggers a sampler eight times a bar (`.seg(8)` is the same
 * thing said the other way round). A bound that stays whole-cycle - a number, `"8"`, `"<8 16>"` -
 * imposes no grid and keeps the per-onset contract above, just with a bound that moves.
 */
export function irand(n) {
  const seed = nextAutoSeed();
  const nSig = typeof n === 'string' || n instanceof Sig ? toSignal(n) : null;
  // A usable bound: a positive integer count of outcomes. Non-numeric (or resting) reads as a rest
  // rather than a NaN draw; 0/negative clamps to 1, the historical behavior for numbers.
  const bound = (v) => {
    if (v == null) return null;
    const c = Math.round(Number(v));
    return Number.isFinite(c) ? Math.max(1, c) : null;
  };
  if (!nSig && bound(n) == null) {
    throw new Error('[signal] irand(n) takes a positive integer, a mini-notation string, or a signal - e.g. irand(8), irand("8!8")');
  }
  // Keyed on the exact cycle position (integer cycle + Frac-snapped phase) so two float paths to the
  // same moment - or a rib()/hold() remap onto it - draw the identical integer.
  const drawAt = (cyclePos, count) => {
    const cycle = Math.floor(cyclePos);
    return Math.floor(rngAtPos(cycle, cyclePos - cycle, seed) * count);
  };

  // Does the bound genuinely subdivide the cycle, or is it one value per cycle? Only the former has
  // a grid worth handing on; a whole-cycle bound must NOT impose one, or `.vel(irand("<8 16>"))`
  // would freeze the bar's first draw where `.vel(irand(8))` draws per note. Probed over two cycles
  // so an alternation isn't judged on one pick (the same probe _fastPatterned validates a rate by).
  const grid = nSig?.stepsForCycle ?? null;
  const subdivides =
    grid &&
    [0, 1].some((c) => {
      const steps = grid(c);
      return steps.length > 1 || steps.some((s) => s.start > 0 || s.end < 1);
    });

  if (subdivides) {
    // Each bound step becomes one event, drawn at that step's onset. The bound's own atom rides
    // along (`{ ...s }` keeps its spans), so the "8" that shaped a draw lights when it sounds.
    const stepsForCycle = (cycle) =>
      grid(cycle).map((s) => {
        const count = bound(s.value);
        return count == null ? { ...s, value: null } : { ...s, value: drawAt(cycle + s.start, count) };
      });
    return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle });
  }

  // Varies within the cycle like choose(), so as a control it is drawn per onset rather than
  // holding the cycle's first draw: .vel(irand(2)) is a fresh coin at every note. A plain-number
  // bound has no source atom to light (irand is written as code, not mini notation); a patterned
  // one lends the spans of whichever atom set the bound there.
  const eventAt = (cyclePos) => {
    if (!nSig) return { value: drawAt(cyclePos, bound(n)), locs: [] };
    const ev = readEvent(nSig, cyclePos);
    const count = bound(ev.value);
    return { value: count == null ? null : drawAt(cyclePos, count), locs: ev.locs };
  };
  const stepsForCycle = (cycle) => {
    const ev = eventAt(cycle);
    return [{ start: 0, end: 1, value: ev.value, ...(ev.locs.length ? { locs: ev.locs } : {}) }];
  };
  return new Sig((t, cps, pos) => eventAt(pos ?? t * cps).value, { stepsForCycle, eventAt });
}

// The pitch a .midi() injection fires for a note-less (drum) source, when no { note } is given:
// middle C (c3 = 60 here). A MIDI-triggered ducker (Kickstart, LFOTool) ignores the note, so any
// fixed pitch works; a melodic source passes its own pitch through instead.
const DEFAULT_TRIG_NOTE = 60;

/**
 * Pattern starting from the instrument: synth("Serum 2") plays a default middle C every cycle until
 * notes are given - add them before or after (`n("0 2 3").scale("F minor").synth("Serum 2")`
 * and `synth("Serum 2").n("0 2 3").scale("F minor")` are equivalent). Takes the same optional
 * `{ state }` second argument as Sig#synth.
 */
export function synth(pluginId, config) {
  return note(DEFAULT_SYNTH_NOTE).synth(pluginId, config);
}

/** Explicit-note control - numbers pass through as MIDI, strings may be note names ("f4") or numbers. */
export function note(value) {
  assertBuilderInput('note', value);
  if (value instanceof Sig) return withPitchKind(value.mapValue((v) => parseNoteValue(v)), 'note');
  if (typeof value === 'number') return new Sig(() => value, { stepsForCycle: () => [{ start: 0, end: 1, value }], pitchKind: 'note' });
  const ast = parseMini(String(value));
  const valueFn = (v) => parseNoteValue(v);
  return new Sig(miniStepSampler(ast, valueFn), { stepsForCycle: miniStepsForCycle(ast, valueFn), pitchKind: 'note', stepCount: miniStepCount(ast) });
}

/**
 * A note pattern you draw. The usual spelling is the bare `lead: pianoroll().synth("Serum 2")` -
 * the editor names the roll after its track and files its notes as a definition at the foot of the
 * buffer - or `pianoroll("<lead alt>")`, a pattern of roll NAMES (see rollPattern below). Either way,
 * double-clicking the `pianoroll` name opens the roll: draw, erase, resize, set per-note velocity/
 * probability, drag the loop, play the track from the typing keyboard (⌨), record into it (● rec,
 * capture), and every change is written back into the code and re-evaluated, the code staying the
 * single source of truth exactly like lfo()'s shape editor.
 *
 * The DRAWN form the editor writes is `pianoroll("60,0,4 64,0,4", { grid: 16, len: 16 })` - a note
 * string (see pianoroll.mjs for the format) and the roll's options, which the rest of this comment
 * describes. Nothing below is something you need to type.
 *
 * Two independent dimensions: `grid` is the granularity - cells per cycle, so grid 16 is a 1/16
 * grid (this is the `*grid` multiplier of the equivalent mini-notation). `len` is the loop length
 * measured in cells (grid-th notes), so `{ grid: 16, len: 3 }` is a three-1/16-note loop. The loop
 * WINDOW is `len` cells from cell `start` (0 by default, and draggable at both ends in the editor):
 * cell `start` is the pattern's first beat, and the window repeats every `len` cells, exactly like
 * `<…len cells…>*grid`. Notes drawn outside the window stay in the roll but never sound.
 * `grid` may also be given as a bare number shorthand, `pianoroll(str, 32)` (len then defaults to a
 * full cycle). Each note carries its own velocity and probability (a note with prob < 1 fires that
 * fraction of the time, like a `?` degrade), and overlapping notes play as chords. Holds absolute
 * MIDI notes, so it chains with .synth()/.scale()/.add()/etc. just like note().
 *
 * A note written with a leading `!` - `"!60,0,4"` - is MUTED: the roll still shows it (grayed out,
 * and pressing `0` over it switches it back on) but it doesn't sound.
 *
 * Every event carries a SAMPLE INDEX as well as a pitch - `"24:3,0,1"` is the pack's fourth file,
 * struck at c2 - which is how a pack is sequenced by file:
 * `pianoroll("24:0,0,1 24:3,4,1", { grid: 8 }).s("breaks")` plays its first file, then its fourth.
 * The index goes to each event's `i` channel (exactly what `.i()` sets, and per event, so a chord
 * is several files struck together); the pitch is the note the sample is repitched to, c2 being as
 * recorded. A roll where nothing sets an index leaves the channel alone entirely, so `.i()` after
 * it still means what it always meant.
 *
 * A third field behind those two is the SLICE - `"60:0:3,0,2"` is chop 3 of the pack's first file -
 * which is what `.slice()` sets, per event. Unlike the index it is genuinely optional: an event
 * that names no slice plays the sample whole (or takes whatever `.slice()` the chain says), so one
 * roll can chop some hits and strike others in full. The slice editor's "slice to notes" writes
 * these for you, a hit per chop, where the chop actually falls.
 *
 * `mode: "index"` / `mode: "slice"` is EDITOR metadata and changes no sound: it says which of the
 * three axes the panel draws this roll on - sample indices or chops rather than the piano keyboard
 * - so reopening it puts you back where you were (see pianoroll.mjs). All three channels play
 * whichever mode the roll is in.
 *
 * A bare `pianoroll()` (or `pianoroll("")`) is a valid empty roll - silence - so typing the call to
 * open the editor and drawing into it never has to pass through an error state.
 *
 * The argument may instead be a pattern of roll IDS - `pianoroll("<0 chorus>")` - naming rolls
 * defined by roll() (see below). Drawn notes and an id pattern are told apart by shape: a note
 * always reads "midi,start,len", so anything whose first token isn't a number followed by a comma
 * is a pattern of names. Each named roll brings its own grid/len/start, so the options here belong
 * on the definitions, not on this call.
 */
export function pianoroll(str = '', opts = {}) {
  return buildPianoroll(str, opts);
}

function buildPianoroll(str, opts) {
  // A Sig here is an id pattern the location transpile already tagged for highlighting (see
  // locations.mjs) - drawn notes are only ever a bare string.
  if (str instanceof Sig) return rollPattern(str, opts);
  if (typeof str !== 'string') {
    throw new Error('[signal] pianoroll(...) takes a note string from the piano roll editor, e.g. pianoroll("60,0,4 64,0,4")');
  }
  if (str.trim() && !looksLikeNoteString(str)) return rollPattern(str, opts);
  const grid = normalizePianoRollSteps(typeof opts === 'number' ? opts : (opts.grid ?? opts.steps));
  const len = Math.max(1, Math.round(opts.len ?? grid));
  const from = Math.round(opts.start ?? 0); // may be negative - a window slid back before cell 0
  const rawMode = typeof opts === 'number' ? undefined : opts.mode;
  // The mode picks the editor's axis and nothing else, so a misspelt one costs a panel that opens
  // on the keyboard - worth a line, never a reason to stop the roll playing.
  if (rawMode !== undefined && !PIANOROLL_MODES.includes(String(rawMode).trim().toLowerCase())) {
    warnUser(`[signal] pianoroll(): unknown mode ${JSON.stringify(rawMode)} - modes are ${PIANOROLL_MODES.join(' and ')}; the editor will open this roll on the note axis.`);
  }
  const notes = parsePianoRoll(str);
  // The roll's own pitch-bend curve, drawn in the panel's bend overlay (Sig#bend is the same
  // channel written by hand). Breakpoints are in absolute roll CELLS and semitones, so the curve
  // turns where the notes do and loops with them over `len` - see bendChannelFor.
  const bendCurve = bendChannelFor(opts, grid, len, from);
  // Whether this roll has anything to say about the sample index at all. All-or-nothing per roll:
  // stamping the channel on SOME events would leave a later .i() setting only the others (the
  // stamp wins over the channel - see _sampleConfigAt), which is a roll that half-obeys.
  const anyIndex = notes.some((nt) => noteIndex(nt) !== PIANOROLL_DEFAULT_INDEX);
  // The slice channel is not all-or-nothing the way the index is, because it has no resting value
  // to stamp on the events that don't set it: an unsliced sample plays whole. So each event carries
  // its own chop where it has one, and an event with none reads whatever `.slice()` the chain says
  // - which is what lets a roll chop some hits and leave others as full hits of the sample.
  // Index onsets by their position WITHIN the loop window, cell `from` being position 0. Playback
  // walks absolute cells m = cycle*grid + j; the cell sounding is (m mod len), so a len-cell loop
  // threads seamlessly across cycles - identical to `<len cells>*grid`. dur is the note's length in
  // cycles; _prob/_seed drive the per-onset random gate (the same rng2 the `?` degrade uses, keyed
  // on the absolute cell so each loop pass is independent yet a given pass replays identically).
  const byStart = new Map();
  notes.forEach((nt, i) => {
    if (nt.mute) return; // deactivated in the roll (a `!` token) - drawn, but silent
    const cell = nt.start - from;
    if (cell < 0 || cell >= len) return; // outside the loop window - never sounds
    const list = byStart.get(cell) ?? [];
    list.push({
      value: nt.midi,
      vel: nt.vel,
      index: noteIndex(nt),
      slice: noteSlice(nt),
      dur: nt.len / grid,
      // Cells on the roll, a share of the event's own width on the step - the same conversion
      // pianoRollToMini does when it prints the roll out (see noteNudgeChannel).
      nudge: noteNudgeChannel(nt),
      // A note shorter than a cell can still be nudged half a CELL, which is more than half its own
      // width - the limit timeShift would otherwise hold it to. Its reach is stamped beside the
      // nudge in the same unit (a share of the width), so the channel's own clamp is only ever
      // relaxed as far as the roll's, never further. Notes a cell or longer are inside it already.
      reach: nt.len < 1 ? PIANOROLL_MAX_NUDGE / nt.len : null,
      prob: nt.prob,
      seed: i + 1,
    });
    byStart.set(cell, list);
  });
  // A roll carries its own swing, set on the panel beside its grid, and its division defaults to the
  // roll's own grid rather than to eighths: a roll is written on a stated resolution, and swinging
  // that resolution is what the knob on a drum machine does. Committing it writes the same offsets
  // into the notes and puts this back to 0. Read here, above the step builder, because the events
  // carry it as well as the channel below does.
  // A groove in the roll's opts replaces the alternating rule for it, the same way one in .swing()'s
  // grid position does: a name, or the table's own text. The depth is still `swing`, so the panel's
  // one slider means the same thing either way - and with a groove the amount is a depth on the
  // table rather than an offset, so it is not held to half a slot here (the product is, where it is
  // applied).
  const grooveShape = typeof opts === 'number' || opts.groove == null ? null : grooveRef(opts.groove);
  const swingAmount = typeof opts === 'number'
    ? 0
    : grooveShape
      ? Number(opts.swing) || 0
      : Math.min(MAX_SWING, Math.max(-MAX_SWING, Number(opts.swing) || 0));
  const swingGrid = Math.max(1, Math.round(Number(opts.swinggrid) || grid));
  const stepsForCycle = (cycle) => {
    const out = [];
    for (let j = 0; j < grid; j++) {
      const m = cycle * grid + j;
      const onsets = byStart.get(((m % len) + len) % len);
      if (!onsets) continue;
      const start = j / grid;
      for (const o of onsets) {
        if (o.prob < 1 && !(rng2(m, o.seed) < o.prob)) continue;
        const step = { start, end: start + o.dur, value: o.value, vel: o.vel };
        // A drawn offset rides ON the event, for the same reason the index does: a chord is several
        // events at ONE onset, and a channel sampled there could only give them all the same answer
        // - which is exactly what a splayed chord isn't. Only when it's set, so a plain roll leaves
        // the channel alone and a later .nudge()/.swing() still reads normally.
        if (o.nudge) {
          step.nudge = o.nudge;
          if (o.reach) step.nudgeReach = o.reach;
        }
        // The sample index and the chop ride ON the event (step.cfg, which the scheduler reads
        // ahead of the channel - see _sampleConfigAt) rather than as channels, because a chord is
        // two events at ONE onset and sampling a channel there could only ever tell them both the
        // same index. Each key is set on its own, so a later `.i()`/`.slice()` still answers for
        // whichever of them the roll says nothing about.
        if (anyIndex || o.slice !== null) {
          step.cfg = { ...(anyIndex ? { index: o.index } : {}), ...(o.slice === null ? {} : { slice: o.slice }) };
        }
        out.push(step);
      }
    }
    return out;
  };
  const sample = (t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos);
  const roll = new Sig(sample, {
    stepsForCycle,
    pitchKind: 'note',
    // A drawn bend is a CHANNEL, not something on the events: it is continuous, and a channel is
    // the only thing that can be read between onsets. That also makes a later `.bend()` on the
    // chain replace it outright, like setting any other control (see Sig#bend).
    ...(bendCurve ? { channel: { bend: bendCurve } } : {}),
  });
  if (!swingAmount) return roll;
  const sig = toSignal(swingAmount);
  const swung = crossMerge(roll.stepsForCycle, sig, swingStampField());
  if (grooveShape) {
    // A groove describes every slot of the bar, so there is no division that "has nothing to move"
    // to warn about and no swinggrid to set: the table's own length is the grid (see _grooveChannels).
    const out = roll._grooveChannels(sig, swung, grooveShape);
    const stamped = out._clone({ stepsForCycle: grooveStamped(out.stepsForCycle, swingAmount, grooveShape) });
    // The accent depth, only where the roll says one: unset, a groove's accents play as drawn (see
    // grooveVelScale), so there is nothing to set for the ordinary case.
    return opts.swingvel == null ? stamped : stamped.swingvel(Number(opts.swingvel));
  }
  // Same check .swing() makes, different advice: a roll's grid is the resolution it is DRAWN on, and
  // notes sitting on every other cell of it (quarter notes on a sixteenth grid) are all onbeats -
  // so a roll is if anything likelier than a written pattern to be swung by a division that has
  // nothing to move. The fix is the panel's own control, which is where the number came from.
  const { moves } = swingGridReport(swung, swingGrid);
  if (!moves) {
    // Suggested off the notes' SPACING, not off swingGridReport's step widths: in a roll a step is
    // as long as the note is, so width would answer with the drawing grid - the very number that
    // has just been shown not to move anything (see pianoRollNoteGrid).
    const on = pianoRollNoteGrid(notes, grid);
    const fix = on && on !== swingGrid ? ` Set "sw grid" to ${on} - the division this roll's notes are actually on.` : '';
    warnUser(`[signal] this roll's swing has nothing to move: every note is on an onbeat of the ${swingGrid}-per-cycle division it swings, so it plays exactly as it would straight.${fix}`);
  }
  const out = roll._swingChannels(sig, swung, swingGrid);
  // The channels alone are not enough. A roll played by NAME - pianoroll("<0 chorus>") - reaches the
  // track through a selector join, which carries the events of whichever roll a slot picked but not
  // its channels: the pick is per cycle, and one channel bundle can't answer for every roll the
  // pattern might name. So the same two numbers ride ON each event as well, exactly as a drawn nudge
  // does, and the groove a roll was filed under its name with travels with its notes.
  //
  // Stamped LAST, after both channel builders: setting a control clears that field off the events
  // first (see crossMerge), so a stamp applied any earlier would be taken straight back off. The
  // channels stay because only they can warp the far EDGE of a note as well as its onset - a stamp
  // belongs to the event it is on, and the end edge is a step of its own (see endEdgeStep). A
  // straight roll stamps nothing, and a .swing() on the TRACK clears these and replaces them, so it
  // still wins the way every other control does.
  return out._clone({ stepsForCycle: swingStamped(out.stepsForCycle, swingAmount, swingGrid) });
}

/** A roll's steps carrying its own swing, for the joins that keep events but drop channels. */
const swingStamped = (stepsForCycle, amount, grid) => (cycle) =>
  stepsForCycle(cycle).map((st) => ({ ...st, swing: amount, swinggrid: grid }));

// The same, for a roll whose feel is a TABLE: the depth and the table itself, since Sig#groove is a
// channel-side field and a selector join drops it with the rest (see the comment at the stamp site).
// The reference is stamped rather than the resolved table, so a groove named here is still looked up
// afresh at every read - what lets the panel re-file it mid-drag and be heard.
const grooveStamped = (stepsForCycle, amount, shape) => (cycle) =>
  stepsForCycle(cycle).map((st) => ({ ...st, swing: amount, groove: shape }));

// pianoroll("<0 chorus>") - the argument names rolls instead of drawing them. The ids are ordinary
// mini-notation, so the whole language applies: `<a b>` takes a roll per cycle, `a b` splits the
// cycle between two, `~` is a bar of silence. Resolution is LAZY - the registry is read when a
// cycle is built, not when the call is evaluated - so the definitions may sit anywhere in the
// buffer, above or below the pattern that names them.
/**
 * A roll's drawn pitch-bend curve as a channel signal, or null where the roll bends nothing.
 *
 * The breakpoints are in absolute roll CELLS (the same axis the notes' starts are on) and in
 * semitones. Playback walks absolute cells the way the notes do - cell `m` of the loop sounds at
 * `m mod len`, and loop position 0 is roll cell `start` - so the curve threads across cycles in
 * step with the notes however `len` and `grid` relate. A curve that is flat at zero is no curve:
 * it costs the track a polled control and an engine-side ramp for a bend of nothing, so it reads
 * as absent, which is also what the panel writes when you flatten one out.
 */
function bendChannelFor(opts, grid, len, from) {
  const raw = typeof opts === 'number' ? null : opts?.bend;
  if (raw == null || raw === '') return null;
  let points;
  try {
    points = Array.isArray(raw) ? raw.map((pt) => ({ x: Number(pt.x), y: Number(pt.y), c: Number(pt.c) || 0 })) : parseBendPoints(raw);
  } catch (err) {
    // A half-typed curve is not a reason to stop the roll playing (the panel writes these, so a
    // broken one is nearly always a hand-edit in progress) - the notes play straight instead.
    warnUser(`[signal] pianoroll(): ${err.message.replace(/^\[bend\] /, '')} - this roll plays with no bend.`);
    return null;
  }
  if (bendIsFlat(points)) return null;
  return new Sig((t, cps, pos) => {
    const cell = (pos ?? t * cps) * grid;
    return sampleBendPoints(points, from + (((cell % len) + len) % len));
  });
}

function rollPattern(str, opts) {
  if (typeof opts === 'number' || (opts && Object.keys(opts).length > 0)) {
    warnUser('[signal] pianoroll("<ids>") takes grid/len/start from each roll() definition - the options on this call are ignored.');
  }
  const selector = mini(str);
  const warned = new Set(); // one line per unknown id, not one per cycle
  const scope = defScope(); // this deck's rolls, however late a cycle asks (see rolls.mjs)
  const resolve = (id) => {
    const key = String(id);
    const found = lookupRoll(key, scope);
    if (!found && !warned.has(key)) {
      warned.add(key);
      // `_roll`, with the underscore: the definition call is the editor's own (see INTERNAL_BUILDERS
      // in server.js), and the bare `roll` this used to name is not bound to anything at all.
      warnUser(`[signal] pianoroll(): no roll called ${JSON.stringify(key)} - it plays silence until a _roll(${JSON.stringify(id)}, ...) defines it. Double-click the pianoroll name to draw one.`);
    }
    return found;
  };
  const joined = selectorJoin((cycle) => selector.stepsForCycle(cycle), resolve);
  joined.pitchKind = 'note'; // every option is a roll, so this one is never in doubt
  // A drawn pitch bend travels differently from the roll's swing beside it. Swing rides ON each
  // event, because a chord is several events at one onset and a channel sampled there could only
  // answer for all of them at once. A bend has the opposite shape: it is CONTINUOUS, one value per
  // instant for the whole track, and the events are exactly where it can't live. So the join grows
  // a bend channel that asks whichever roll is playing at this instant for its own curve - which
  // is a question a per-cycle pick can answer, unlike "which of these two notes is yours".
  //
  // It answers `null` - not 0 - until a bending roll has actually been picked. A null is a control
  // the poll skips entirely (see _pollGenericParams), so a pattern of rolls that bend nothing costs
  // nothing at all: no message, no ramp synth, no bus. Once one HAS bent, the answer becomes 0
  // instead, because by then there is something to come back from and silence would leave the
  // track parked at the last roll's bend.
  let bent = false;
  joined.channel = {
    ...joined.channel,
    bend: new Sig((t, cps, pos) => {
      const cyclePos = pos ?? t * cps;
      const cycle = Math.floor(cyclePos);
      const slot = slotAt(selector.stepsForCycle(cycle), cyclePos - cycle);
      const curve = slot ? resolve(slot.value)?.channel?.bend : null;
      if (!curve) return bent ? 0 : null;
      bent = true;
      return curve.sample(t, cps, cyclePos) ?? 0;
    }),
  };
  return joined;
}

// ---------------------------------------------------------------------------------------------
// clips() - the track whose notes come from the ARRANGEMENT.
//
// Every other track plays ONE pattern and the arrangement says when: a clip of it is a stretch of
// bars, and what sounds there is whatever the block's code says. A clips() track turns that round.
// Each clip on its row carries a drawn roll of its own (the `r` field, see arrange.mjs), so the
// row is a playlist of parts rather than a gate over one - the shape a drum track wants, where the
// verse, the fill and the last four bars are the same kit playing different notes.
//
// Everything after the head is the ordinary chain, and every clip goes through it: the instrument,
// the fx, the controls and the transforms are the track's, exactly once, and the clips supply only
// notes. `kick: clips().s("bd")` is a kit; `lead: clips().synth("Serum 2").add(12)` transposes
// every clip of the lead. That is the same division rolls have always had - rolls are data,
// transforms are patterns - drawn out along the song instead of along one bar.
//
// TIME IS CLIP-LOCAL, as it is for every painted track (see arrange.mjs's ClipClock) - but here
// the head does the placing itself, roll by roll, because each clip names a DIFFERENT roll and a
// clock can only move one pattern. A clip's roll starts where the clip starts, because a part
// dropped at bar 33 has to play from its beginning. The `o` field is what keeps a split honest:
// splitting a clip gives the second
// piece an offset into the same roll, so the cut changes where you can grab the part and nothing
// you hear.
//
// Resolution is LAZY, like every other named definition: the arrangement is read when a cycle is
// built, not when the call is evaluated. That is what lets a clips() head that has been copied
// (copy("kick")) play its source's clips, and what lets a roll drawn into live from the panel be
// heard mid-bar, exactly as a named roll is.
//
// The cycle a clips() head is asked for is already a SONG position: the scheduler and the
// highlighter read every track through the deck's song clock (see arrange.mjs's songSteps), so a
// loop region or a start from the painter's marker places the clips without the head knowing.
// ---------------------------------------------------------------------------------------------

// Which track's clips a clips() call written HERE plays - the host sets it around each block's
// evaluation, and around a copy()'s, so the head captures the row it belongs to. (The label
// alone is not enough: two decks are two songs, each with an arrangement of its own.)
let clipsOwner = { deck: 'a', label: null };
// (deck, label) -> { clips, arranged }: what that row has painted on it, and whether the buffer has
// an arrangement at all. Installed by the host, which is the only thing that can see the painted
// arrangement.
let clipsResolver = null;

/** The block a `clips()` evaluated now belongs to. Host-called, not userland. */
export function setClipsOwner(deck, label) {
  clipsOwner = { deck: deck ?? 'a', label: label ?? null };
}

/** How a clips() head finds its row's clips at build time. Host-installed once. */
export function setClipsResolver(fn) {
  clipsResolver = typeof fn === 'function' ? fn : null;
}

/** What the resolver would answer for a call evaluated right now (the host's own read-back). */
export function clipsOwnerNow() {
  return { ...clipsOwner };
}

/**
 * The same events `sig` has, moved `shift` cycles later - the one place in the language that
 * remaps a pattern's time rather than reading it where it lies (see the join's note on that).
 * Two source cycles can spill into one shifted one, so both are asked and each event is kept in
 * the cycle its ONSET lands in, which is where the step model says it belongs.
 */
function shiftCycles(sig, shift) {
  const base = sig.stepsForCycle;
  if (!base || Math.abs(shift) < SLOT_EPS) return sig;
  const stepsForCycle = (cycle) => {
    const out = [];
    const local = cycle - shift;
    const lo = Math.floor(local + SLOT_EPS);
    for (let c = lo; c <= lo + 1; c++) {
      for (const s of base(c)) {
        const start = c + s.start + shift - cycle;
        if (start < -SLOT_EPS || start >= 1 - SLOT_EPS) continue;
        out.push({ ...s, start: Math.max(0, start), end: start + (s.end - s.start) });
      }
    }
    return out.sort((a, b) => a.start - b.start);
  };
  return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), { stepsForCycle, ...sig._meta() });
}

// A shift is a float, and two clips that mean the same phase must resolve to the SAME child - the
// join cuts a ringing note where a different child takes over, and float dust would cut it at
// every bar line. Six places is finer than any grid anyone paints on.
const clipShiftKey = (v) => String(Math.round(v * 1e6) / 1e6);

/**
 * `kick: clips().s("bd")` - a track that plays the rolls painted on its arrangement row, each
 * from its own start. See the note above for what that means and why.
 *
 * Takes no arguments on purpose: which clips, which rolls and where is the arrangement's to say
 * (ctrl+A), and naming a row here would only be a second place for it to be wrong. A row with
 * nothing painted plays nothing, the same silence an emptied row means for every other track.
 */
export function clips() {
  const owner = { ...clipsOwner }; // the row this call belongs to, fixed at evaluation
  const scope = defScope(); // ...and the deck's rolls its clips name
  const warned = new Set();
  // `${id}|${shift}` -> the roll shifted to that clip's phase, kept so the join sees one child
  // per (roll, phase) and can tell a note ringing on from one a new clip has taken over. Re-made
  // when the roll behind it is redefined, which is how a live edit in the panel is heard.
  const children = new Map();
  const painted = () => (clipsResolver ? clipsResolver(owner.deck, owner.label) : null)
    ?? { clips: [], arranged: false };
  const say = (key, msg) => {
    if (warned.has(key)) return;
    warned.add(key);
    warnUser(msg);
  };
  const childFor = (id, shift) => {
    const src = lookupRoll(id, scope);
    if (!src) {
      say(`roll:${id}`, `[signal] clips(): no roll called ${JSON.stringify(id)} - that clip plays silence until a _roll(${JSON.stringify(id)}, ...) defines it. Double-click the clip in the arrangement to draw one.`);
      return null;
    }
    const key = `${id}|${clipShiftKey(shift)}`;
    const hit = children.get(key);
    if (hit && hit.src === src) return hit.sig;
    if (children.size > 512) children.clear(); // a long set walks the song many times over
    const sig = shiftCycles(src, shift);
    children.set(key, { src, sig });
    return sig;
  };
  // The selector grid: this row's clips, cut to the song cycle being built.
  const slotsForCycle = (cycle) => {
    if (owner.label == null) {
      // No row to read: a clips() outside a track's own block (in prebake, say). Every other head
      // is playable anywhere, so this is worth saying rather than being silent about.
      say('rowless', '[signal] clips() is a TRACK: it plays the clips painted on its own row, so it has to be a labeled block\'s pattern (kick: clips().s("bd")).');
      return [];
    }
    const { clips: list, arranged } = painted();
    if (!arranged) {
      say('none', '[signal] clips() plays what the arrangement paints on this track\'s row - press ctrl+A to paint one, then draw into the clips. Until then it is silent.');
      return [];
    }
    if (!list.length) return [];
    const out = [];
    for (const c of list) {
      if (!c.roll) continue; // a clip with no roll drawn for it yet - the painter fills these in
      const from = c.start;
      const a = Math.max(from, cycle);
      const b = Math.min(from + c.len, cycle + 1);
      if (b <= a + SLOT_EPS) continue;
      out.push({ start: a - cycle, end: b - cycle, value: `${c.roll}|${clipShiftKey(from - (c.off ?? 0))}` });
    }
    return out.sort((x, y) => x.start - y.start);
  };
  const resolve = (value) => {
    const at = value.lastIndexOf('|');
    return childFor(value.slice(0, at), Number(value.slice(at + 1)));
  };
  const joined = selectorJoin(slotsForCycle, resolve);
  joined.pitchKind = 'note'; // every clip is a roll, so this one is never in doubt
  joined.clipsHead = true; // ...and the rolls are already placed in the song: see Sig#clipsHead
  return joined;
}

/**
 * `roll(0, "60,0,4 64,0,4", { grid: 16 })` - a drawn piano roll kept under an id, so patterns can
 * name it rather than carry its notes: `pianoroll("<0 chorus>")` alternates two of them, and any
 * number of patterns can play the same roll at once. Ids are numbers or names, whichever you can
 * type fastest mid-set, and each definition carries its own grid/len/start (the arguments are
 * pianoroll's, and the value is that same roll - so `roll(...)` can also be played directly).
 *
 * Definitions are ordinary code and live wherever you put them, though the editor keeps them in
 * one folded block by convention. They last until the next evaluation, which redefines them from
 * the buffer; ids defined in ~/.poptart/prebake.js are a library shared by every patch, and a
 * buffer definition of the same id wins for that buffer.
 */
export function _roll(id, str = '', opts = {}) {
  return defineRoll(id, str, opts, false);
}

/**
 * The same definition, re-filed WITHOUT the "defined twice" warning - what the piano roll panel
 * pushes while a drag is still in the hand.
 *
 * The point is that resolution is lazy (see rollPattern): re-registering under the id a pattern
 * already names is enough for the next cycle to play the new notes, so a lane drag is heard
 * without the buffer being rewritten and the whole patch re-evaluated on every frame. Re-filing
 * the same id is the ENTIRE job here rather than a mistake, hence the silence; the eval at the end
 * of the gesture rebuilds this id from the code like any other, and has the last word.
 */
export function liveRoll(id, str = '', opts = {}) {
  return defineRoll(id, str, opts, true);
}

function defineRoll(id, str, opts, quiet) {
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new Error('[signal] a roll definition takes a number or a name as its id - draw one in the piano roll panel rather than writing it by hand');
  }
  const key = String(id).trim();
  if (!key || /\s/.test(key) || /[<>[\]{}(),*!?~@]/.test(key)) {
    throw new Error(`[signal] a roll id has to be one plain word - ${JSON.stringify(String(id))} can't be written inside pianoroll("<...>")`);
  }
  const sig = pianoroll(str, opts);
  // Marks this Sig as a DEFINITION rather than a track. A block of roll(...) (or shape(...))
  // calls evaluates to its last one, and without this the host would take that value as a pattern
  // to play - a definitions block would quietly become an extra voice. Cleared by _clone(), so
  // deliberately playing a definition (`lead: roll(0, "…").synth("Serum 2")`) still works.
  sig.isDef = key;
  const replaced = registerRoll(key, sig);
  if (replaced && !quiet) warnUser(replaced);
  return sig;
}

/**
 * `shape("swell", "0,0,2 0.7,1 1,0")` - files a drawn LFO shape under a name, so a pattern can say
 * the name instead of carrying the breakpoints: lfo("<swell pluck>"). The editor writes and folds
 * these away exactly as it does roll(...) definitions; `shape(` is a word you need never type.
 *
 * Returns the shape as a plain lfo() signal, so a definition is usable on its own if you want it -
 * but it is marked as a definition, so a block of them is never mistaken for a track to play.
 */
// A shape's `smooth` option: 0..1, how far its drawing is rounded off as it plays.
function smoothOpt(v, where) {
  if (v === undefined || v === null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    warnPattern(`[signal] ${where} smooth is 0 to 1 - got ${JSON.stringify(v)}, playing it ${Number.isFinite(n) ? 'at the nearest end' : 'unsmoothed'}`);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
  }
  return n;
}

export function _shape(id, str = '', opts = undefined) {
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new Error('[signal] a shape definition takes a number or a name as its id - draw one in the lfo panel rather than writing it by hand');
  }
  const key = String(id).trim();
  if (!key || /\s/.test(key) || /[<>[\]{}(),*!?~@]/.test(key)) {
    throw new Error(`[signal] a shape id has to be one plain word - ${JSON.stringify(String(id))} can't be written inside lfo("<...>")`);
  }
  // Parsed here rather than at use time so a typo in the breakpoints is reported against the line
  // that has them, not against every lfo() that happens to name it.
  const points = parseShapePoints(String(str).trim() || DEFAULT_LFO_SHAPE);
  // A control's take knows how many cycles it was recorded over (see motion.mjs): played in a
  // `.record({ cycles })` of another length it is padded or cut, not stretched.
  const cycles = opts && typeof opts === 'object' ? Number(opts.cycles) : NaN;
  // `smooth` keeps the drawn points as they are and plays them rounded off (see smoothShape) - the
  // editor draws both.
  const smoothed = smoothOpt(opts?.smooth, `_shape(${JSON.stringify(key)})`);
  const played = smoothed > 0 ? smoothShape(points, smoothed) : points;
  if (cycles > 0 && Number.isFinite(cycles)) played.cycles = cycles;
  const replaced = registerShape(key, played);
  if (replaced) warnUser(replaced);
  const sig = lfo(serializeShapePoints(played));
  sig.isDef = key; // see _roll(): a definitions block must not become an extra voice
  return sig;
}

/**
 * `_groove("samba", "0 0.3 0.1 0.3 / 1 0.8 1 0.9")` - files a groove TABLE under a name, so a
 * pattern can say `.swing(1, "samba")` instead of carrying the numbers: one time offset, and
 * optionally one velocity scale, per slot of a bar (see groove.mjs). Written and folded away by the
 * groove panel exactly as roll(...) definitions are; `_groove(` is a word you need never type.
 *
 * A name defined here shadows a built-in of the same name, which is how the grooves that ship are a
 * starting point rather than a set of reserved words - draw over `swing16` and yours is the one that
 * plays.
 */
export function _groove(id, str = '') {
  return defineGroove(id, str, false);
}

/** The same definition without the "defined twice" warning - a lane drag mid-gesture (see liveAuto). */
export function liveGroove(id, str = '') {
  return defineGroove(id, str, true);
}

function defineGroove(id, str, quiet) {
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new Error('[signal] a groove definition takes a number or a name as its id - draw one in the groove panel rather than writing it by hand');
  }
  const key = String(id).trim();
  if (!grooveNameLike(key)) {
    throw new Error(`[signal] a groove id has to be one plain word starting with a letter - ${JSON.stringify(String(id))} can't be written inside .swing(1, "...")`);
  }
  // Parsed here rather than at use time so a typo in the numbers is reported against the line that
  // has them, not against every .swing() that happens to name it - the same rule shape() follows.
  const table = parseGroove(String(str).trim() || '0');
  const replaced = registerGroove(key, table);
  if (replaced && !quiet) warnUser(replaced);
  // A table is data with no signal of its own to be - there is no "groove pattern" the way there is
  // an lfo() - so the definition is inert and marked as one, exactly as a sample pack's is.
  const sig = new Sig(() => null);
  sig.isDef = key; // see _roll(): a definitions block must not become an extra voice
  return sig;
}

/**
 * The session groove: the feel every track plays by where it sets no swing of its own.
 *
 *   setgroove("clave16")        // the whole document laid back by that groove
 *   setgroove("clave16", 0.5)   // ...halfway there
 *   setgroove("<clave16 ~>")    // one bar of it, one bar straight
 *   setgroove(0.3)              // a plain swing - what .swing(0.3) is on every track
 *   setgroove(knob(0.3))        // ...turned live
 *   setgroove(null)             // nothing; back to straight
 *
 * The shape is whatever .swing() takes in the same position - a groove name, a pattern of names, or
 * a drawn table - and the depth is how much of it to apply, 1 (as drawn) by default.
 *
 * A NUMBER in the first position - or a knob, a signal, a pattern of numbers - is the plain swing's
 * amount instead, exactly as .swing(amount) reads it: the offbeats of the default grid that fraction
 * of a slot late. It is carried as the alternating table at that grid (see plainSwingTable), which
 * moves every onset exactly as the plain swing does, so the session groove stays one kind of thing.
 *
 * A `.swing(...)` anywhere on a track replaces this outright rather than combining with it, which
 * is the controls-replace rule a level up: a track that states its own feel states all of it, and
 * `.swing(0)` is how a track plays straight under a session groove.
 */
export function setGlobalGroove(shape, depth = 1) {
  if (shape == null || shape === '') return setSessionGroove(null);
  const swingAmount = sessionSwingAmount(shape);
  if (swingAmount) {
    const fixed = swingAmount.constVal;
    return setSessionGroove({
      ref: plainSwingTable(DEFAULT_SWING_GRID),
      depth: typeof fixed === 'number' ? fixed : Number(swingAmount.sample(0, 1, 0)),
      depthSig: typeof fixed === 'number' ? null : swingAmount,
      text: `swing${DEFAULT_SWING_GRID}`,
    });
  }
  // A name, a drawn table, or - via mini - a pattern of names, which is how `"<a b>"` arrives: the
  // host builder's argument stays a plain string (see locations.mjs), so the reading that .swing()
  // gets from the transpile is done here instead.
  let ref = null;
  if (typeof shape === 'string' && !grooveNameLike(shape) && !looksLikeGrooveData(shape)) {
    const sig = mini(shape);
    const names = grooveNamesIn(sig);
    if (!names) {
      throw new Error(`[signal] setgroove(${JSON.stringify(shape)}) is neither a groove name, a pattern of names, nor a drawn table - the grooves that ship are ${GROOVE_NAMES.join(', ')}`);
    }
    ref = grooveLoneName(sig) ? grooveRef(grooveLoneName(sig)) : groovePatternRef(sig);
  } else {
    ref = grooveRef(shape);
  }
  const amount = Number(depth);
  if (!Number.isFinite(amount)) throw new Error('[signal] setgroove()\'s second argument is how much of the groove to apply - a number, 1 being as drawn');
  return setSessionGroove({ ref, depth: amount, text: typeof shape === 'string' ? shape.trim() : null });
}

/**
 * setgroove()'s first argument as a plain swing AMOUNT - a signal - or null where it is a groove.
 * A number, or any signal that yields no groove names (a knob, an lfo, `mini("<0 0.3>")`), is an
 * amount. A string is one only where it can't be a groove: a name or a table that reads as one
 * keeps the meaning it always had, so `"<0 0.3>"` is an amount and `"0 0.33"` is still a table.
 */
function sessionSwingAmount(shape) {
  if (typeof shape === 'number') return toSignal(shape);
  if (shape instanceof Sig) return grooveNamesIn(shape) ? null : shape;
  if (typeof shape !== 'string') return null;
  const text = shape.trim();
  if (grooveNameLike(text) || /[a-z]/i.test(text)) return null;
  if (looksLikeGrooveData(text)) {
    try {
      parseGroove(text);
      return null; // a table
    } catch {
      // not a table - "<0 0.3>" has brackets a table can't - so it may be a pattern of amounts
    }
  }
  let sig = null;
  try {
    sig = mini(text);
  } catch {
    return null;
  }
  return grooveNamesIn(sig) ? null : sig;
}

/** The session groove as `{ ref, depth }`, or null - what the host reports back to the editor. */
export function globalGroove() {
  return sessionGroove();
}

/**
 * Puts a session groove back exactly as it was read off globalGroove(), reference and all - which
 * setgroove() itself can't do, since what it takes is the shape a person writes. The host swaps the
 * session groove around each deck's evaluation (one deck's feel is not the other's), and this is
 * how it hands back what it saved.
 */
export function restoreGlobalGroove(entry) {
  return setSessionGroove(entry ?? null);
}

/** A named groove's table as the text it was written from - what the panel reads back. */
export function grooveText(id) {
  const table = lookupGroove(String(id).trim());
  return table ? serializeGroove(table) : null;
}

/**
 * `_auto("intro", "0,0 16,0 20,1,-2 32,0.3")` - files an AUTOMATION LANE under a name: breakpoints
 * on absolute bars (see shape.mjs parseAutoPoints), one pass over the whole arrangement where a
 * shape repeats every period. `auto("intro")` reads it back as an ordinary signal, so one lane can
 * drive any number of controls on any number of tracks. Outside its breakpoints the lane holds its
 * nearest end.
 */
export function _auto(id, str = '') {
  return defineAuto(id, str, false);
}

/** The same definition without the "defined twice" warning - a lane drag mid-gesture (see liveRoll). */
export function liveAuto(id, str = '') {
  return defineAuto(id, str, true);
}

function defineAuto(id, str, quiet) {
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new Error('[signal] an automation definition takes a number or a name as its id');
  }
  const key = String(id).trim();
  if (!key || /\s/.test(key) || /[<>[\]{}(),*!?~@]/.test(key)) {
    throw new Error(`[signal] an automation id has to be one plain word - ${JSON.stringify(String(id))} can't be read back by auto("...")`);
  }
  // Parsed here rather than at use time so a typo in the breakpoints is reported against the line
  // that has them, not against every auto() that happens to name it.
  const points = parseAutoPoints(String(str).trim() || '0,0');
  const replaced = registerAuto(key, points);
  if (replaced && !quiet) warnUser(replaced);
  const sig = auto(key);
  sig.isDef = key; // see _roll(): a definitions block must not become an extra voice
  return sig;
}

/**
 * `auto("intro")` - a named automation lane as a signal of ABSOLUTE song position: bar 20 reads
 * bar 20 of the lane wherever the pattern reading it sits, which is what makes one lane a single
 * source of truth for a whole arrangement. An ordinary signal like any other - scale it, and hand
 * it to any control: .param("Freq", auto("intro")), .gain(auto("fade").mul(0.8)). In a .param or a
 * mixer channel it is polled continuously (see Scheduler#_pollGenericParams), so the curve is
 * heard between notes too. Resolution is LAZY like pianoroll's - the registry is read every
 * sample - so the definition may sit anywhere in the buffer, and a lane being redrawn is heard
 * without a re-eval.
 *
 * "Song position" is the position it is sampled at: the scheduler reads every control through the
 * deck's song clock when the buffer has an arrangement (see Scheduler#setSongClock), so playing
 * from the painter's marker reads the lane from the marker. Without an arrangement the transport
 * cycle is the song.
 *
 * A painted track reads its pattern in CLIP time - every clip starts it over (see arrange.mjs's
 * ClipClock) - and a lane does not follow it there: the read says how far off the song it was
 * made (clipShiftNow), and that is taken back off before the lane is looked up.
 */
export function auto(id) {
  const key = String(id).trim();
  let warned = false; // one line per unknown name, not one per poll tick
  let asking = false;
  const scope = defScope();
  return new Sig((t, cps, pos) => {
    const points = lookupAuto(key, null, scope);
    if (!points) {
      // Read while the buffer is still being evaluated - `auto("x").range(...)` and the like look
      // at their operand as they are built - a lane the editor wrote at the foot of the buffer is
      // not defined YET. So whether it is missing is asked once the evaluation is over (it runs in
      // one go), and only a lane missing then is said, at the code that read it.
      if (!warned && !asking) {
        asking = true;
        const at = new Error();
        queueMicrotask(() => {
          asking = false;
          if (warned || lookupAuto(key, null, scope)) return;
          warned = true;
          warnUser(`[signal] auto(): no automation called ${JSON.stringify(key)} - it holds nothing until an _auto(${JSON.stringify(id)}, ...) defines it.`, at);
        });
      }
      return null;
    }
    return sampleAutoPoints(points, (pos ?? t * cps) - clipShiftNow());
  });
}

/**
 * `_preset("growl", "Serum 2", "<captured state>")` - files a plugin's whole program under a name,
 * so `.preset("<init growl>")` can swap the plugin between them as it plays. The editor writes
 * these: naming one in a pattern creates it empty, and auto-pin fills in the plugin and the state
 * from whatever you touch while that name is the one sounding.
 *
 * `plugin` is the plugin the state came out of. It travels with the state because a program is only
 * meaningful to the plugin that wrote it - handing Serum's program to Diva is not a quiet no-op but
 * a plugin reading someone else's file format - so the scheduler checks it before pushing one.
 * An empty `state` is a name with nothing captured yet: playing it leaves the plugin as it is.
 */
export function _preset(id, plugin = '', state = '') {
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new Error('[signal] a preset definition takes a number or a name as its id - name one in .preset("<...>") rather than writing it by hand');
  }
  const key = String(id).trim();
  if (!key || /\s/.test(key) || /[<>[\]{}(),*!?~@]/.test(key)) {
    throw new Error(`[signal] a preset id has to be one plain word - ${JSON.stringify(String(id))} can't be written inside .preset("<...>")`);
  }
  const replaced = registerPreset(key, { plugin: String(plugin ?? '').trim(), state: String(state ?? '') });
  if (replaced) warnUser(replaced);
  // A preset makes no sound of its own - it is a setting for a plugin, not a pattern - so this is
  // a silent Sig whose only job is to be marked as a definition (see _roll) and carry the id.
  const sig = new Sig(() => null);
  sig.isDef = key;
  return sig;
}

/**
 * `_pack("kit", ["drums/kick.wav", "/Volumes/lib/snare 02.wav", "hats"])` - files a hand-picked
 * SAMPLE PACK under a name, so `sp("kit")` can play it by name and index the way `s("bd")` plays a
 * folder. Each entry is a file, or a folder standing for every audio file in it (filename order);
 * a relative path is under the samples root, an absolute one is wherever it says. The order IS the
 * index: entry 0 is `sp("kit:0")` / `.i(0)`. The editor writes these - the pack panel picks files
 * from the disk and rewrites the definition - so `_pack(` is not a word you need to type.
 *
 * Plays nothing itself: a pack is a sound source for a pattern, not a pattern. Like _preset, the
 * value is a silent Sig marked as a definition so a block of them is never taken for a track.
 */
export function _pack(id, files = []) {
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new Error('[signal] a pack definition takes a number or a name as its id - pick files in the pack panel rather than writing it by hand');
  }
  const key = String(id).trim();
  if (!key || /\s/.test(key) || /[<>[\]{}(),*!?~@:]/.test(key)) {
    throw new Error(`[signal] a pack id has to be one plain word - ${JSON.stringify(String(id))} can't be written inside sp("<...>")`);
  }
  const list = (Array.isArray(files) ? files : files == null || files === '' ? [] : [files])
    .map((f) => String(f ?? '').trim())
    .filter(Boolean);
  const replaced = registerPack(key, { files: list });
  if (replaced) warnUser(replaced);
  const sig = new Sig(() => null);
  sig.isDef = key;
  return sig;
}

// The value of a `.bank()` call as a signal whose per-onset value is a bank name, or null for none.
function bankSignal(v) {
  if (v === undefined || v === null || v === '') return new Sig(() => null);
  const selector = toSignal(v);
  return new Sig((sec, cps, cycle) => {
    const value = selector.sample(sec, cps, cycle);
    const name = value == null || value === '~' ? '' : String(value).trim();
    return name || null;
  });
}

// The value of a `.slices()` call as a signal whose per-onset value is the SET - a list of
// positions, or a map of file key -> positions (see slices.mjs). Which file the map answers for is
// the engine's business: only it knows what `s("breaks").i(19)` resolved to on disk.
//
// Two spellings land here and both come out the same on the event, which is the point: a literal
// is one constant set, and anything else is a pattern of set NAMES resolved by lookup. The literal
// is not passed through toSignal - a list of numbers here is data, not a pattern to fan the event
// out over.
//
// Resolution is LAZY, exactly as rollPattern's is: the registry is read as each event is emitted,
// so a definition may sit anywhere in the buffer, and re-filing a set under a name a playing
// pattern already says is heard at the next onset with nothing re-evaluated (see liveSlices).
function slicesSignal(v) {
  // `.slices()` with nothing in it is a set not yet named - the moment between the editor writing
  // the call and naming it. No set is no error: the sample's own transients chop it, as before.
  if (v === undefined || v === null || v === '') return new Sig(() => null);
  if (Array.isArray(v) || (v && typeof v === 'object' && !(v instanceof Sig))) {
    const set = normalizeSliceSet(v);
    if (sliceSetIsEmpty(set)) {
      throw new Error('[signal] .slices([...]) takes slice start positions in the file, 0..1 - an empty list defines no slices at all');
    }
    return new Sig(() => set);
  }
  // A string is read with division labels whole, so "<1/4 1/8>" is two divisions rather than two
  // 1s slowed down (the location transpile wraps it the same way - see isPatternPosition).
  const selector = typeof v === 'string' ? mini(v, 0, 'divisions') : toSignal(v);
  const warned = new Set(); // one line per unknown name, not one per event
  const cache = new Map(); // a name's normalized set, so a per-event lookup isn't a per-event sort
  const grids = new Map(); // a number or division's grid, one object per value rather than per event
  const scope = defScope();
  const resolve = (value) => {
    if (Array.isArray(value)) return normalizeSlicePositions(value); // a Sig that yields lists
    if (value == null) return null;
    // A number is that many equal slices and a division label one per that much of the file -
    // grids the engine lays over whichever file plays (see sliceGridOf).
    if (isSliceGridLabel(value)) {
      if (!grids.has(value)) grids.set(value, sliceGridOf(value));
      const grid = grids.get(value);
      if (!grid && !warned.has(value)) {
        warned.add(value);
        warnUser(`[signal] .slices(${JSON.stringify(value)}): a number of slices has to be 1 or more - chopping on the sample's own transients instead.`);
      }
      return grid;
    }
    const key = String(value).trim();
    if (!key) return null;
    const found = lookupSlices(key, null, scope);
    if (!found) {
      if (!warned.has(key)) {
        warned.add(key);
        // Falls back rather than falling silent: the sample's own transients still chop it, so a
        // mistyped name costs you the hand-drawn markers, not the part (see warnUser's rule).
        warnUser(`[signal] .slices(): no slice set called ${JSON.stringify(key)} - chopping on the sample's own transients until a _slices(${JSON.stringify(key)}, [...]) defines it. Double-click the slice name to draw one.`);
      }
      return null;
    }
    if (!cache.has(key) || cache.get(key).from !== found) {
      cache.set(key, { from: found, set: normalizeSliceSet(found) });
    }
    return cache.get(key).set;
  };
  // No stepsForCycle: a set is a map of the file, not a rhythm, so it contributes no events of its
  // own and is simply read at the onsets the pattern already has.
  return new Sig((sec, cps, cycle) => resolve(selector.sample(sec, cps, cycle)));
}

/**
 * `_slices("break", { "breaks/amen.wav": [0, 0.131, 0.27] })` - files a set of slice positions
 * under a name, so `.slices("break")` can chop a sample where you said rather than where the
 * transient detector thinks. Positions are fractions of the file in ascending order; slice k runs
 * from its position to the next (the last to the end), which is the same shape the automatic
 * analysis produces.
 *
 * Keyed by FILE, so one name holds a chop map for each sample it was drawn on and following a
 * `.i()` between four breaks follows four sets of markers (see slices.mjs). An entry written as
 * `{ fit: 2, marks: [...] }` also says what that sample is fitted to, which the chain's own
 * `.fit()` overrides. A bare list (`_slices("break", [0, 0.5])`) is the other spelling: one map of
 * markers, for whatever plays.
 *
 * The slice editor writes these - double-click `slice` on a sampler chain and drag the markers -
 * so `_slices(` is not a word you need to type. Plays nothing itself: a slice set is a map of a
 * sample, not a pattern, so like _preset and _pack the value is a silent Sig marked as a
 * definition, and a block of them is never mistaken for a track.
 */
export function _slices(id, set = []) {
  return defineSlices(id, set, false);
}

/**
 * The same definition, re-filed WITHOUT the "defined twice" warning - what the slice editor pushes
 * while a marker is still under the hand. Resolution is lazy (see slicesSignal), so re-registering
 * under the name a pattern already says is enough for the next event to chop at the new positions,
 * with no rewrite of the buffer and no re-evaluation per frame. Same job, and same silence, as
 * liveRoll.
 */
export function liveSlices(id, set = []) {
  return defineSlices(id, set, true);
}

function defineSlices(id, set, quiet) {
  if (typeof id !== 'number' && typeof id !== 'string') {
    throw new Error('[signal] a slice-set definition takes a number or a name as its id - draw one in the slice editor rather than writing it by hand');
  }
  const key = String(id).trim();
  if (!key || /\s/.test(key) || /[<>[\]{}(),*!?~@]/.test(key)) {
    throw new Error(`[signal] a slice-set id has to be one plain word - ${JSON.stringify(String(id))} can't be written inside .slices("<...>")`);
  }
  const replaced = registerSlices(key, normalizeSliceSet(set));
  if (replaced && !quiet) warnUser(replaced);
  const sig = new Sig(() => null);
  sig.isDef = key; // see _roll(): a definitions block must not become an extra voice
  return sig;
}

/**
 * What the scheduler needs to know about one step of a .preset() pattern: the state to push and
 * whether it belongs to the plugin in that slot. Warns once per bad name rather than throwing -
 * a mistyped preset should cost you the sound change, not the track.
 */
export function resolvePreset(name, pluginInSlot, scope = undefined) {
  const key = String(name).trim();
  const found = lookupPreset(key, pluginInSlot, scope);
  if (!found) {
    // The name exists, but for other plugins - so this is a preset aimed at the wrong slot rather
    // than a typo, and saying WHICH plugins own it is the difference between a dead end and a
    // one-word fix. A preset belongs to the plugin it came from (see lookupPreset).
    const elsewhere = presetPluginsFor(key);
    if (elsewhere.length) {
      return {
        state: null,
        why: `preset ${JSON.stringify(key)} belongs to ${elsewhere.join(' / ')}, and that slot holds `
          + `${pluginInSlot || 'no plugin'} - each plugin has its own presets, so name one of ${pluginInSlot || 'its'}'s here`,
      };
    }
    return { state: null, why: `no preset called ${JSON.stringify(key)} - name it and it is created empty on the next evaluation` };
  }
  if (!found.state) return { state: null, why: null }; // named, nothing captured yet: hold what's loaded
  return { state: found.state, why: null };
}

// ---------------------------------------------------------------------------------------------
// Continuous LFO builders - sine/saw/tri/square. These carry symbolic `lfoIR` so the scheduler
// can compile them straight into a native, sample-accurate oscillator (see ARCHITECTURE.md,
// "Tier 2") instead of sampling them from JS at all.
// ---------------------------------------------------------------------------------------------

// Deterministic hash noise for perlin()'s JS-side sampling, so Tier-1 values are reproducible.
// The Tier-2 native version uses scsynth's own noise UGen, so JS values and engine values
// differ - both are random, only the rate/range contract is shared.
// Deterministic 0..1 hash of a noise-grid index, keyed on the signal's build-time seed so two
// independent perlin() calls draw different noise (see shapeSignal). The seed enters
// through its own irrational multiplier rather than as an offset on `i`, which would only shift
// one stream along the other's timeline - "decorrelated" has to mean uncorrelated, not delayed.
// Seed 0 (the default) reproduces the original single-stream hash exactly.
function hash01(i, seed = 0) {
  const s = Math.sin(i * 127.1 + seed * 78.233 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

// Deterministic 0..1 hash of two numbers - the shared RNG behind the randomised combinators
// (.degrade()/choose()) and, mirrored by the same formula in mini.mjs, the `?`/`|` mini-notation
// operators. It must stay deterministic per (cycle, seed): the scheduler and the editor's
// highlighter query stepsForCycle independently, so a coin flip has to land the same way both
// times, and a given bar has to replay identically each cycle it comes round.
function rng2(a, b) {
  const s = Math.sin(a * 12.9898 + b * 78.233 + 43.123) * 43758.5453;
  return s - Math.floor(s);
}

// Deterministic draw keyed on an absolute cycle position. `cycle` is the exact integer cycle;
// `phase` is the in-cycle position, which we snap to its exact rational before hashing so a
// moment reached by two different float paths (or after a future rib/hold remap) draws
// identically - the guarantee behind "the same time is never differentiated from itself". For a
// position that is already a clean rational this is a no-op, so existing patterns are unchanged.
// Mirrored verbatim in mini.mjs (rngAtPos) - the browser highlighter must land the same draws.
function rngAtPos(cycle, phase, seed) {
  return rng2(cycle + Frac.fromNumber(phase).toNumber(), seed);
}

// Samples a step-list-backed signal at a point in time by locating the step covering that phase -
// keeps a derived pattern's continuous sample() in agreement with its stepsForCycle. The
// randomised/structural combinators below (.degrade()/.ply()/.echo()) build their step grid first
// and sample through it, so the two views can never disagree. Last covering step wins, so
// overlapping copies (.echo()) read as the most recent onset.
// The fewest equal steps a cycle divides into with every step's start and end on one of them
// (see Sig#bits), or - for steps on no grid finer than GRID_SEARCH - null.
const GRID_SEARCH = 1024;
function stepGridOf(steps) {
  if (!steps.length) return null;
  const edges = [];
  for (const s of steps) for (const e of [s.start, s.end]) if (Number.isFinite(e)) edges.push(e - Math.floor(e));
  for (let n = 1; n <= GRID_SEARCH; n++) {
    if (edges.every((e) => Math.abs(e * n - Math.round(e * n)) < 1e-6)) return n;
  }
  return null;
}

// Whether an event's value makes a 1 for .bits(): anything but a rest, 0 or false.
function isBitOn(v) {
  if (Array.isArray(v)) return v.some(isBitOn);
  if (v == null || v === false) return false;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v.trim() !== '' && Number(v) !== 0;
  return true;
}

/**
 * The register's words for a loop of bits (0s and 1s): for each step, it and the `width - 1` steps
 * before it, wrapping round the loop, as a binary number with the step itself as the top bit. So
 * each word is the one before it shifted down a place, with the new step's bit on top.
 */
export function registerWords(bits, width = 8) {
  const n = bits.length;
  return bits.map((_, i) => {
    let word = 0;
    for (let k = 0; k < width; k++) word = word * 2 + (bits[(((i - k) % n) + n) % n] ? 1 : 0);
    return word;
  });
}

function sampleViaSteps(stepsForCycleFn, t, cps, pos) {
  const cyclePos = pos ?? t * cps;
  const cycle = Math.floor(cyclePos);
  const phase = cyclePos - cycle;
  let found = null;
  for (const s of stepsForCycleFn(cycle)) {
    if (s.value != null && phase >= s.start && phase < s.end) found = s;
  }
  return found ? found.value : null;
}

// A modulator's rate is in CYCLES by default - rate 1 is one pass per cycle, which is what a
// pattern means by "once", and what makes lfo("<a b>") play each shape exactly once. Hz is still
// there for a modulator that should ignore the tempo, written with the unit on it: rate: "0.5hz".
// A synced rate follows setbpm (the scheduler re-sends it) and is counted on the cycle grid, so
// rate 0.25 starts its pass on cycles 0, 4, 8 (see lfoPhaseCount); a free one does neither.
//
// Any other pattern or signal is a rate that moves - sine("<1 2 4>"), rate: auto("wobble") - and
// rides in the IR as `rateSig`, in cycles. Its phase is the integral of the rate (see lfo-rate.mjs).
// A patterned rate is always synced: the pattern lives on the cycle grid, so its "hz" would be a
// different number of turns at every tempo.
export function parseRate(rate) {
  // The editor hands every literal over as mini(…); a lone number or "0.5hz" is still that value.
  if (rate instanceof Sig && /^\s*-?[\d.]+\s*(hz)?\s*$/i.test(rate.miniText ?? '')) rate = rate.miniText;
  if (typeof rate === 'string') {
    const hz = /^\s*(-?[\d.]+)\s*hz\s*$/i.exec(rate);
    if (hz && Number.isFinite(Number(hz[1]))) return { rateHz: Number(hz[1]) };
    if (rate.trim() !== '' && Number.isFinite(Number(rate))) return { rateCycles: Number(rate) };
  }
  if (typeof rate === 'string' || rate instanceof Sig) {
    const sig = toSignal(rate);
    if (typeof sig.constVal === 'number' && Number.isFinite(sig.constVal)) return { rateCycles: sig.constVal };
    // A step pattern with no number in it ("quickly") is a mistake, not a rate: said now, against
    // the line that wrote it, and played at the default rate rather than silencing the track. The
    // first couple of cycles are looked at, so "<~ 2>" opening on a rest is not misjudged.
    if (sig.stepsForCycle && ![0, 1].some((c) => sig.stepsForCycle(c).some((st) => st.value != null && Number.isFinite(Number(st.value))))) {
      warnUser(`[signal] rate takes a number of cycles, a pattern of them, or a string with the unit for free-running - rate: 2, rate: "<1 2>" or rate: "0.5hz" (got ${JSON.stringify(sig.miniText ?? String(rate))}). Playing at rate 1.`);
      return { rateCycles: 1 };
    }
    return { rateSig: sig };
  }
  const n = Number(rate);
  if (!Number.isFinite(n)) {
    throw new Error(`[signal] rate takes a number of cycles, a pattern of them, or a string with the unit for free-running - rate: 2, rate: "<1 2>" or rate: "0.5hz" (got ${JSON.stringify(rate)})`);
  }
  return { rateCycles: n };
}

// One running count per rate signal, shared by every IR that carries it (a .range() copies the IR,
// not the rate), so the JS sample, the scheduler's anchors and its rate changes read one ledger.
const rateLedgers = new WeakMap();
function rateLedgerOf(sig) {
  let ledger = rateLedgers.get(sig);
  if (!ledger) {
    let warnedHz = false;
    // Read as written: a rate's "3hz" step is not the number 3 (see units.mjs), it is a mistake.
    const read = sig.unit && typeof sig.miniText === 'string' ? miniAsWritten(sig.miniText) : sig;
    ledger = rateLedger(read, (value) => {
      const hz = typeof value === 'string' && /hz\s*$/i.test(value);
      if (hz && !warnedHz) {
        warnedHz = true;
        warnUser(`[signal] a patterned rate counts in cycles - ${JSON.stringify(sig.miniText ?? value)} holds the rate before it. A free-running "hz" rate has to be a single value.`);
      }

      const n = typeof value === 'number' ? value : Number(String(value).trim());
      return Number.isFinite(n) ? n : null;
    });
    rateLedgers.set(sig, ledger);
  }
  return ledger;
}

/**
 * What a rate is worth in Hz: a free one as written, a synced one against the tempo, and a
 * patterned one as it stands at cycle position `pos`.
 */
export function lfoRateHz(ir, cps = 1, pos = 0) {
  if (ir.rateSig) return rateLedgerOf(ir.rateSig).rateAt(pos, cps) * cps;
  return ir.rateHz ?? (ir.rateCycles ?? 1) * cps;
}

/** Every point in [from, to) where a patterned rate changes, as { at, rate } in cycles. */
export function lfoRateChanges(ir, from, to, cps = 1) {
  return ir.rateSig ? rateLedgerOf(ir.rateSig).changesIn(from, to, cps) : [];
}

/** Replaces whichever rate an IR carries with a newly parsed one. */
function withRate(ir, rate) {
  return { ...ir, rateHz: undefined, rateCycles: undefined, rateSig: undefined, ...parseRate(rate) };
}

/**
 * Where a modulator is, counted in turns of its shape (whole part = passes completed, fraction =
 * phase). A synced rate counts in CYCLES, off the transport grid: rate 0.25 is one pass per four
 * cycles AND starts that pass on cycles 0, 4, 8 - phase 0 is a position in the music, not the
 * moment the process happened to boot. A free "0.5hz" rate counts seconds and ignores the grid,
 * which is the whole of what asking for Hz means.
 *
 * A patterned rate counts the integral of the rate over the cycles (see lfo-rate.mjs): the same
 * grid anchors while the rate holds, carried on from wherever the phase had got to when it moves.
 *
 * `from` ({ sec, cycle }) counts from somewhere other than the origin - the last shape swap, which
 * restarts the shape (see the scheduler's _scheduleShapeSwaps).
 *
 * The scheduler pins the native modulator to this same count (see _anchorLFOs), so the sound, the
 * JS-side value, and anything drawing a playhead all read one clock.
 */
export function lfoPhaseCount(ir, tSeconds, cps, pos, from = null) {
  let turns;
  if (ir.rateSig) {
    const ledger = rateLedgerOf(ir.rateSig);
    turns = ledger.turnsAt(pos ?? tSeconds * cps, cps) - (from ? ledger.turnsAt(from.cycle, cps) : 0);
  } else if (ir.rateHz != null) {
    turns = (tSeconds - (from?.sec ?? 0)) * ir.rateHz;
  } else {
    turns = ((pos ?? tSeconds * cps) - (from?.cycle ?? 0)) * (ir.rateCycles ?? 1);
  }
  return turns + (ir.phaseCycles ?? 0);
}

function sampleLfoIR(ir, tSeconds, cps, pos) {
  const total = lfoPhaseCount(ir, tSeconds, cps, pos);
  const phase = ((total % 1) + 1) % 1;
  let unipolar;
  switch (ir.shape) {
    case 'saw':
      unipolar = phase;
      break;
    case 'isaw':
      unipolar = 1 - phase;
      break;
    case 'tri':
      unipolar = phase < 0.5 ? phase * 2 : 2 - phase * 2;
      break;
    case 'square':
      unipolar = phase < 0.5 ? 1 : 0;
      break;
    case 'rand': {
      // True uniform noise: an INDEPENDENT draw at every position, off the same rngAtPos hash
      // choose()/irand()/.degrade()/mini's `?` draw from - so every read is its own coin and two
      // reads a step apart are uncorrelated. That's what makes .seg(8) eight real flips a bar
      // rather than eight points along one curve. Smoothed drift is perlin(); freezing a value
      // across a span is .seg()/.hold(). Position is snapped to its exact rational inside
      // rngAtPos, so two float paths to the same moment (a rib()/hold() remap, the highlighter
      // re-querying) draw identically - deterministic, not merely repeatable.
      const i = Math.floor(total);
      unipolar = rngAtPos(i, total - i, ir.seed ?? 0);
      break;
    }
    case 'perlin': {
      // Fractal value noise (fBm): smoothstep-interpolated hash noise summed over a few octaves,
      // each double the frequency and half the amplitude. This is the SMOOTH one - where rand()
      // draws afresh at every position, perlin drifts, one new target per period per octave.
      // Deterministic in `total` and the seed, so JS and any highlighter agree.
      const seed = ir.seed ?? 0;
      let sum = 0;
      let amp = 1;
      let norm = 0;
      let freq = 1;
      for (let oct = 0; oct < 4; oct++) {
        const x = total * freq + oct * 17.13; // offset per octave so they decorrelate
        const i = Math.floor(x);
        const u = x - i;
        const su = u * u * (3 - 2 * u);
        sum += amp * (hash01(i, seed) * (1 - su) + hash01(i + 1, seed) * su);
        norm += amp;
        amp *= 0.5;
        freq *= 2;
      }
      unipolar = sum / norm;
      break;
    }
    case 'custom': {
      // Read through lfoShapes, so a named shape is looked up now rather than when lfo() was built.
      const points = lfoPoints(ir);
      if (ir.mode === 'free' || ir.mode == null) {
        unipolar = sampleShape(points, phase);
        break;
      }
      // The note-gated modes run from the last note onset, exactly as the engine's Sweep does from
      // its t_trig (retrigger: loops from the onset at the LFO's rate; envelope: one pass over
      // 1/rate seconds, then holds the final level). The onset comes from the track's note grid,
      // handed in by the scheduler (see withNoteGate); with no gate in scope - nothing has played
      // yet, or the signal is being read outside a track - the shape rests at its start level.
      const onset = lastNoteOnset(pos ?? tSeconds * cps);
      if (onset == null) {
        unipolar = points[0].y;
        break;
      }
      const at = pos ?? tSeconds * cps;
      const turns = ir.rateSig
        ? rateLedgerOf(ir.rateSig).turnsAt(at, cps) - rateLedgerOf(ir.rateSig).turnsAt(onset, cps)
        : (at - onset) / cps * lfoRateHz(ir, cps);
      unipolar = ir.mode === 'envelope'
        ? sampleShape(points, Math.min(turns, 1))
        : sampleShape(points, (((turns + (ir.phaseCycles ?? 0)) % 1) + 1) % 1);
      break;
    }
    case 'sine':
    default:
      unipolar = 0.5 + 0.5 * Math.sin(phase * 2 * Math.PI);
  }
  // Bounds may be signals (see range()); a resting bound holds the range's floor of 0.
  const lo = sampleBound(ir.min, tSeconds, cps, pos) ?? 0;
  const hi = sampleBound(ir.max, tSeconds, cps, pos) ?? 1;
  return lo + unipolar * (hi - lo);
}

function withLfoIR(ir) {
  return new Sig((t, cps, pos) => sampleLfoIR(ir, t, cps, pos), { lfoIR: ir });
}

// A modulator builder's lone argument is its rate unless it is an options object: a number, a
// string ("0.5hz", or a mini pattern) or a signal (`sine(auto("wobble"))`).
function isRateShorthand(opts) {
  return typeof opts === 'number' || typeof opts === 'string' || opts instanceof Sig;
}

function shapeSignal(shape) {
  return (opts = {}) => {
    const o = isRateShorthand(opts) ? { rate: opts } : opts; // sine(2), sine("0.5hz"), sine("<1 2>")
    const { rate = 1, phase = 0 } = o;
    const ir = { shape, ...parseRate(rate), phaseCycles: phase, min: 0, max: 1 };
    // perlin is the only shape built here with a stream to decorrelate (rand() has its own builder
    // below), and it takes a build-time seed off the SAME shared counter choose()/irand()/
    // .degrade() draw from - so independent perlin() calls are independent noise, positionally
    // seeded, and re-evaluating the document replays the identical take (see nextAutoSeed /
    // resetRandomSeeds). Deterministic shapes take no seed, so they can't shift that counter out
    // from under the random builders.
    if (shape === 'perlin') ir.seed = o.seed == null ? nextAutoSeed() : Number(o.seed) + 1;
    return withLfoIR(ir);
  };
}

/** `sine({ rate: 0.3 }).range(200, 5000)` - also callable as `sine(0.3)` (rate shorthand). */
export const sine = shapeSignal('sine');
export const saw = shapeSignal('saw'); // rising 0->1 each period
export const isaw = shapeSignal('isaw'); // falling 1->0 each period
export const tri = shapeSignal('tri');
export const square = shapeSignal('square');
// What a `.param("Cutoff", rand())` runs on the server: LFDNoise0 needs SOME pace, and rand()
// itself no longer carries one (see below), so every native rand steps at this fixed rate. Only
// the Tier-2 path reads it; pattern-side sampling never does.
const NATIVE_RAND_RATE_HZ = 1;

// Said by rand() itself and by every method that would set a rate on one (.rate()/.phase()/
// .fast()). Uniform noise has no speed of its own - only the rhythm it's read on - so a rate here
// could only re-index the stream, and silently doing nothing is how "my random isn't random"
// starts.
const NO_RAND_RATE = '[signal] rand() has no rate - every read is already an independent draw. Pace it on a rhythm instead: rand().seg(8) / rand().hold("1*8"). Noise with a rate is perlin().';

/**
 * Uniform random, 0..1 - an independent draw at every position it is read at, the same hash
 * choose()/irand()/.degrade() draw from. Every event that samples it gets its own coin, so
 * `s("breaks").seg(8).when(rand().gte(0.5), x => x.flip(1))` is eight flips a bar, not one; hold a
 * value across a span with `.seg(8)`/`.hold("1*8")`, and reach for perlin() when you want smooth
 * drift instead of noise.
 *
 * There is no rate: unsmoothed noise has no speed of its own, only the rhythm you read it on, and
 * a rate argument that quietly did nothing would be worse than none. rand() takes `{ seed }` and
 * nothing else - two rand()s in a document decorrelate on their own, so
 * `.when(rand().gte(0.7), …).when(rand().gte(0.7), …)` really is two independent coins, and an
 * explicit seed is how you deliberately gate two things off ONE random.
 *
 * The native (engine-side) noise a `.param(rand())` runs is a different stream from this JS one -
 * only the range contract is shared, as it always has been - and steps at a fixed 1 Hz, since
 * there is no rate to ask for. For paced modulation of a plugin parameter, perlin(rate) drifts and
 * lfo() draws.
 */
export function rand(opts = {}) {
  // A rate here is a misunderstanding, not a catastrophe: say so and hand back a working rand()
  // rather than silencing the track over it (see "Warnings, not exceptions" above).
  if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) {
    warnUser(NO_RAND_RATE);
    opts = {};
  }
  const stray = Object.keys(opts).find((k) => k !== 'seed');
  if (stray === 'rate' || stray === 'phase') warnUser(NO_RAND_RATE);
  else if (stray) warnUser(`[signal] rand() takes only { seed } - ignoring "${stray}".`);
  // Same shared build-time counter every randomised builder draws from, so independent rand()s are
  // independent streams and re-evaluating the document replays the identical take.
  const seed = opts.seed == null ? nextAutoSeed() : Number(opts.seed) + 1;
  return withLfoIR({ shape: 'rand', rateHz: NATIVE_RAND_RATE_HZ, phaseCycles: 0, min: 0, max: 1, seed });
}
/**
 * Fractal value noise (fBm) - the smooth one: organic drift with a new target per period, where
 * rand() draws afresh at every read. Takes `{ rate, phase, seed }` (perlin(0.1) is the rate
 * shorthand) and is independently seeded like rand().
 */
export const perlin = shapeSignal('perlin');

const DEFAULT_LFO_SHAPE = '0,0 0.5,1 1,0'; // triangle - what a bare lfo() starts as

/**
 * `lfo("0,0 0.25,1,-3 1,0", { rate: 1, mode: 'free' }).range(200, 5000)` - a hand-drawn
 * modulator shape (see shape.mjs for the breakpoint format). In the editor, putting the cursor
 * inside an lfo(...) call opens the interactive shape editor, which writes this string.
 * Modes: 'free' (loops on its own clock), 'retrigger' (loops, phase resets on each note),
 * 'envelope' (plays once per note over 1/rate seconds, then holds its final level).
 * `smooth: 0..1` plays the drawing rounded off, keeping its points as drawn.
 */
export function lfo(shape, opts = {}) {
  const { rate = 1, phase = 0, mode = 'free', glide = 0, smooth } = isRateShorthand(opts) ? { rate: opts } : opts;
  if (!['free', 'retrigger', 'envelope'].includes(mode)) {
    throw new Error(`[signal] lfo() mode must be 'free', 'retrigger', or 'envelope' (got "${mode}")`);
  }
  const { names, pattern } = resolveShapeArg(shape);
  return withLfoIR({
    shape: 'custom',
    // The NAMES, not the breakpoints: what they stand for is read later, once the whole buffer has
    // been evaluated and the definitions exist (see lfoShapes).
    shapeNames: names,
    shapePattern: pattern, // null unless the argument named more than one
    glide: Math.max(0, Number(glide) || 0),
    smooth: smoothOpt(smooth, 'lfo()'),
    mode,
    ...parseRate(rate),
    phaseCycles: phase,
    min: 0,
    max: 1,
  });
}

// ---------------------------------------------------------------------------------------------
// Patterned shapes: lfo("<pluck swell>")
//
// A shape is data, not a plugin - swapping one costs nothing but a phase reset, so unlike almost
// everything else about a modulator it can genuinely change on the beat. The engine compiles every
// shape the pattern can reach up front and holds one of them; the scheduler says which, timestamped
// like a note (see _scheduleShapeSwaps).
//
// Grouping is what makes the argument a pattern - <>, [], {} or | - deliberately NOT the comma,
// which is what a breakpoint is made of. So "0,0 0.5,1 1,0" is one hand-drawn shape and
// "<pluck swell>" is two of them in turn; a drawn shape inside a pattern takes mini's quoting, as
// any atom with a space in it does: lfo("<'0,0 1,1' pluck>").
// ---------------------------------------------------------------------------------------------

const SHAPE_PATTERN_CHARS = /[<>[\]{}|]/;

// A name is looked for among the shapes this buffer defines first, then the built-in presets, and
// is otherwise read as breakpoints - the same buffer-shadows-library rule the roll registry uses,
// so redefining `pluck` in a patch means your pluck rather than the one that ships.
function shapeNamed(str, scope = undefined) {
  const name = String(str).trim();
  // Buffer first, then the built-in presets - the same shadowing rule the roll registry uses.
  const defined = lookupShape(name, scope);
  if (defined) return defined;
  // A comma is what a breakpoint is made of and what a NAME may never contain, so it settles which
  // of the two this is: drawn data, typos and all, gets parsed and reports its own bad breakpoint.
  if (name.includes(',') || SHAPE_PRESETS[name]) return parseShapePoints(name);
  // A name nothing defines - its definition deleted, prebake not run, or simply mistyped. Warn and
  // play the default shape: a modulator that throws takes the whole buffer down with it, and going
  // silent over a modulation detail is the worse failure of the two.
  warnUser(`[signal] no shape called ${JSON.stringify(name)} - playing the default shape until one is defined`);
  return parseShapePoints(DEFAULT_LFO_SHAPE);
}

// Breakpoint DATA is parsed at build time even though nothing needs the result yet, so a typo in a
// drawn shape still reports against the line it was written on. Only NAMES are deferred (see
// lfoShapes): a name has nothing to check until the registry is complete, whereas "0,0 1,notanumber"
// is wrong the moment it is typed - and finding that out later would mean finding out from inside a
// scheduler tick, which stops the track rather than failing the evaluation.
function validateShapeData(name) {
  if (String(name).includes(',')) parseShapePoints(name);
}

function resolveShapeArg(shape) {
  // The editor's transpile hands us a Sig for a name pattern (it wraps it in mini() so the
  // playing shape can be highlighted, exactly as it does a pianoroll's roll ids); a bare string is
  // what the same code means when typed anywhere the transpile doesn't reach.
  const sig = shape instanceof Sig ? shape : null;
  if (!sig) {
    const str = typeof shape === 'string' && shape.trim() ? shape : DEFAULT_LFO_SHAPE;
    if (!SHAPE_PATTERN_CHARS.test(str)) {
      validateShapeData(str.trim());
      return { names: [str.trim()], pattern: null };
    }
    return namesFrom(mini(str));
  }
  return namesFrom(sig);
}

function namesFrom(sig) {
  const names = patternNames(sig);
  if (!names.length) throw new Error('[signal] lfo() names no shape - it patterns nothing to play');
  for (const name of names) validateShapeData(name);
  // One shape is not a pattern: nothing to swap to, so it runs as the plain single-shape LFO it
  // effectively is. A rest changes nothing either - a modulator that stopped would just hold its
  // value, which is exactly what not swapping already does.
  return { names, pattern: names.length > 1 ? sig : null };
}

/**
 * The breakpoints an LFO's names stand for, resolved on FIRST READ rather than when lfo() was
 * called - the same laziness the roll registry has, and for the same reason.
 *
 * A definition lives in a `_shape(...)` block that the editor writes at the FOOT of the buffer,
 * below the patterns naming it, and blocks are evaluated in document order against a registry that
 * each evaluation clears. Looking a name up while lfo() was being built therefore asked for
 * something two lines further down that had not been registered yet: every named shape resolved to
 * the default triangle, and said so, on every evaluation. Reading them here instead puts the lookup
 * after the whole buffer has run - the scheduler resolves them on its way to the engine, and the
 * JS-side sampler when it first plays - by which time every definition is in.
 *
 * Memoised on the IR, which lives exactly one evaluation: the names cannot change under it, and
 * nothing may pay for a map lookup and a parse per sample.
 */
export function lfoShapes(ir, scope = undefined) {
  if (!ir._shapes) {
    // Non-enumerable so a spread can't carry it: .range()/.fast()/.phase() all rebuild the IR with
    // `{ ...ir, … }` at BUILD time, and a memo riding along in one of those copies would be the
    // early lookup coming back in through the side door. (It is also why this is a function rather
    // than a getter on the IR - an enumerable getter would simply be CALLED by those same spreads.)
    // An lfo()'s own `smooth` rounds off whatever it names - on top of a definition's own, if any.
    const played = (name) => (ir.smooth > 0 ? smoothShape(shapeNamed(name, scope), ir.smooth) : shapeNamed(name, scope));
    Object.defineProperty(ir, '_shapes', { value: (ir.shapeNames ?? []).map(played), writable: true });
  }
  return ir._shapes;
}

// The value of a `.grainshape()` call as a signal whose per-onset value is the shape's BREAKPOINTS -
// the grain window the engine renders into a buffer. It takes what lfo() takes (drawn data, a
// name, a pattern of names) and resolves names as lazily as lfoShapes does, for the same reason: a
// `_shape(...)` definition sits at the foot of the buffer, below the pattern naming it. Like
// .slices() it adds no structure: a window is a property of the grains an event plays, not a
// rhythm, so a `<pluck swell>` is read at the events the pattern already has.
function grainShapeSignal(v) {
  if (v === undefined || v === null || v === '') return new Sig(() => null);
  const resolved = new Map(); // name -> points, so an unknown name warns once and not per event
  const scope = defScope();
  const pointsFor = (value) => {
    if (value == null) return null;
    const name = String(value).trim();
    if (!name) return null;
    if (!resolved.has(name)) resolved.set(name, shapeNamed(name, scope));
    return resolved.get(name);
  };
  if (typeof v === 'string' && !SHAPE_PATTERN_CHARS.test(v)) {
    validateShapeData(v.trim());
    return new Sig(() => pointsFor(v));
  }
  const selector = typeof v === 'string' ? mini(v) : toSignal(v);
  return new Sig((sec, cps, cycle) => pointsFor(selector.sample(sec, cps, cycle)));
}

/** The one shape a custom LFO starts on - the first of the set it can reach. */
export const lfoPoints = (ir) => lfoShapes(ir)[0];

// How far ahead a name pattern is read. The shapes have to exist BEFORE the pattern reaches them
// (they are compiled up front, not on the fly), so they are collected from the pattern rather than
// discovered as it plays; a pattern that only reveals its third shape after 64 cycles is not
// something to compile from.
const NAME_SCAN_CYCLES = 64;

/** The distinct values a name pattern names, in the order it first names them. */
export function patternNames(sig, cycles = NAME_SCAN_CYCLES) {
  const out = [];
  for (let c = 0; c < cycles; c++) {
    const add = (v) => {
      if (v == null) return;
      const name = String(v).trim();
      if (name && !out.includes(name)) out.push(name);
    };
    if (sig.stepsForCycle) for (const step of sig.stepsForCycle(c)) add(step.value);
    else add(readEvent(sig, c).value);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Envelope generator - an ADSR gated by the track's own note on/offs. Like the LFO builders it
// carries a symbolic IR (`envIR`): assigned whole to a control, the engine runs it as a native
// EnvGen gated by the same sample-accurate note events driving the instrument (the poptart_env
// SynthDef). It is a signal like any other, though: composed into arithmetic, a .when(), a
// signal-valued bound, it samples the same ADSR in JS off the track's note grid (sampleEnvIR
// below), and the scheduler polls the result. Same shape either way; the native path is only
// the higher-resolution way of running it.
// ---------------------------------------------------------------------------------------------

function withEnvIR(ir) {
  return new Sig((t, cps, pos) => {
    const lo = sampleBound(ir.min, t, cps, pos) ?? 0;
    const hi = sampleBound(ir.max, t, cps, pos) ?? 1;
    const at = pos ?? t * cps;
    return lo + (ir.latch === 'vel' ? latchedVel(at) : sampleEnvIR(envSettingsAt(ir, t, cps, at), at, cps)) * (hi - lo);
  }, { envIR: ir });
}

/** The settings of an env() that take a signal like any other argument: its times, sustain and curve. */
export const ENV_SETTING_KEYS = Object.freeze(['attack', 'decay', 'sustain', 'release', 'curve']);

/**
 * `ir` with every signal-valued setting (a knob, a pattern, a midicc()) read at a point in time,
 * so its times are numbers. A setting resting at that point reads as `rest(key)` - the default
 * unless the caller has something better to hold (see Scheduler#_sendModulator). Returns `ir`
 * itself when every setting is already a number.
 */
export function envSettingsAt(ir, t, cps, pos, rest = (key) => ENV_DEFAULTS[key]) {
  let out = ir;
  for (const key of ENV_SETTING_KEYS) {
    const v = ir[key];
    if (v == null || typeof v === 'number') continue;
    if (out === ir) out = { ...ir };
    out[key] = sampleBound(v, t, cps, pos) ?? rest(key);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The note gate: what a note-gated modulator (env(), lfo() in retrigger/envelope mode) reads its
// timing from when it is sampled in JS.
//
// The engine gates its native modulators from the note events as they play. Those events are
// the scheduler's own output - it walks the track's step grid and emits every onset and end - so
// the same gate is a pure function of (pattern, position), and a modulator sampled here can read
// it off the grid directly. The scheduler binds the track's grid for the duration of a poll
// (withNoteGate); the samplers below read whatever gate is in scope. Outside a track (a test, a
// panel drawing a shape) there is none, and a gated modulator rests at its start level.
//
// The one note source that is NOT on the grid is live midikeys() input, which the engine plays
// by itself: a gated modulator composed with something else on such a track reads no onsets.
// ---------------------------------------------------------------------------------------------

/** How far back a sample looks for the notes that gate it, in cycles. Bounds the cost of a read;
 * a note held, or a release ringing, longer than this reads as finished. */
export const NOTE_GATE_LOOKBACK_CYCLES = 8;

let noteGate = null; // { intervalsUpTo(pos) -> [[onsetCycle, endCycle, vel?], ...] sorted by onset }

/** Runs `fn` with `gate` as the note gate every gated modulator samples against (see above). */
export function withNoteGate(gate, fn) {
  const prev = noteGate;
  noteGate = gate;
  try {
    return fn();
  } finally {
    noteGate = prev;
  }
}

// Each playing track's way of binding its gate, by deck and block label, for a read made outside
// the track's own poll - a row option such as steps()'s `{ mutate: vel }`, which the editor asks
// for as the row's pass begins (see widgets.mjs's widgetOption). The scheduler files itself here.
const trackGates = new Map();

/** Files (or, with null, drops) how the track `label` on `deck` binds its note gate: `run(fn, atCycle)`. */
export function setTrackGate(deck, label, run) {
  const key = `${deck ?? 'a'}:${label}`;
  if (run) trackGates.set(key, run);
  else trackGates.delete(key);
}

/** Runs `fn` under the note gate of the track `label` on `deck` around `atCycle`, or bare without one. */
export function withTrackGate(deck, label, atCycle, fn) {
  const run = label == null ? null : trackGates.get(`${deck ?? 'a'}:${label}`);
  return run ? run(fn, atCycle) : fn();
}

/**
 * Builds a note gate from a step grid: `stepsForCycle(cycle)` is the track's grid, `spanOf(step,
 * cycle)` its sounding interval in absolute cycles (or null for an event that doesn't sound - a
 * rest, a tie continuation, a zero-velocity note). Cycles are read once and cached, since a poll
 * reads the same few cycles thirty times a second. The gate's `since` is the cycle playback
 * began (the scheduler sets it on start): the grid is periodic and would happily report the
 * notes of cycle -1, but the engine never heard those, and neither should a release tail.
 */
export function noteGateFromGrid(stepsForCycle, spanOf) {
  const cache = new Map();
  const cycleIntervals = (cycle) => {
    let out = cache.get(cycle);
    if (!out) {
      out = [];
      for (const step of stepsForCycle(cycle)) {
        const span = spanOf(step, cycle);
        if (span) out.push(span);
      }
      out.sort((a, b) => a[0] - b[0]);
      cache.set(cycle, out);
    }
    return out;
  };
  return {
    since: -Infinity,
    intervalsUpTo(pos) {
      const last = Math.floor(pos);
      const out = [];
      for (let c = Math.max(last - NOTE_GATE_LOOKBACK_CYCLES, Math.floor(this.since)); c <= last; c++) {
        for (const span of cycleIntervals(c)) if (span[0] <= pos && span[0] >= this.since) out.push(span);
      }
      return out;
    },
  };
}

// The length, in cycles, of the sample the event being resolved plays - fitted, or natural without a
// fit - which .play() reads (see Sig#play). Only the engine knows it, once the event's file is
// resolved, so the scheduler samples the controls that read it again inside withSampleLength with
// the engine's number (see Scheduler#_sampleConfigAt). `read` records that one did.
let lengthScope = null;

/** Runs `fn` with `length` (cycles) as the sample length .play() reads; returns { value, read }. */
export function withSampleLength(length, fn) {
  const prev = lengthScope;
  const scope = { length, read: false };
  lengthScope = scope;
  try {
    return { value: fn(), read: scope.read };
  } finally {
    lengthScope = prev;
  }
}

function sampleLengthNow() {
  if (!lengthScope) return null;
  lengthScope.read = true;
  return lengthScope.length;
}

// saw().slow(L) for each length met, built once: a sampler plays a handful of files.
const sawsByLength = new Map();
function sawSlowedBy(length) {
  let sig = sawsByLength.get(length);
  if (!sig) {
    sig = saw().slow(length);
    sawsByLength.set(length, sig);
  }
  return sig;
}

// The event being emitted right now, as { onsetSec, endSec }: the scheduler binds it while it
// samples one event's config (withEventSpan), so dur() reads the length of exactly that note - a
// chord whose notes ring for different lengths included. Null outside an emission.
let eventSpan = null;

/** The event span in force (see withEventSpan), or null - for reading it again later. */
export function currentEventSpan() {
  return eventSpan;
}

/** Runs `fn` with `span` ({ onsetSec, endSec }) as the note dur() measures (see above). */
export function withEventSpan(span, fn) {
  const prev = eventSpan;
  eventSpan = span;
  try {
    return fn();
  } finally {
    eventSpan = prev;
  }
}

/**
 * `dur()` - the current note's length in seconds, as a signal. Read while an event is emitted
 * (a sampler control: `.envscale(dur())`) it is that event's sounding length, clip and swing
 * included. Anywhere else a note gate is in scope (a polled .gain() or .param()) it is the length
 * of the most recent note to start. With neither - nothing has played - it rests.
 */
export function dur() {
  return new Sig((t, cps, pos) => {
    if (eventSpan) return eventSpan.endSec - eventSpan.onsetSec;
    if (!noteGate || !(cps > 0)) return null;
    let latest = null;
    for (const span of noteGate.intervalsUpTo(pos ?? t * cps)) if (!latest || span[0] >= latest[0]) latest = span;
    return latest ? (latest[1] - latest[0]) / cps : null;
  });
}

// The velocity of the most recent note to start at or before `pos` (absolute cycles), held until
// the next one starts - what the bare `vel` reads, as the engines latch it at each note-on. Of
// notes starting together, the last one sent wins, as it does on the engines. 0 with no gate in
// scope or nothing played yet, where the engines' latch rests too.
function latchedVel(pos) {
  if (!noteGate) return 0;
  let latest = null;
  for (const span of noteGate.intervalsUpTo(pos)) if (!latest || span[0] >= latest[0]) latest = span;
  return latest ? latest[2] ?? 1 : 0;
}

// The most recent note onset at or before `pos` (absolute cycles), or null with no gate in scope
// or nothing played yet - what a retrigger/envelope lfo() shape counts its pass from.
function lastNoteOnset(pos) {
  if (!noteGate) return null;
  let onset = null;
  for (const [start] of noteGate.intervalsUpTo(pos)) if (onset == null || start > onset) onset = start;
  return onset;
}

// ---------------------------------------------------------------------------------------------
// A rhythm's hits: what strikes a device's Trigger (Scheduler#_scheduleStrikes) and what opens a
// rhythm's env() (Sig#env). A hit is a step that starts with a value; exactly 0 or false is not
// one, except in a pattern of notes or degrees (seq(), acid(), n()), where 0 is a note.
// ---------------------------------------------------------------------------------------------

/** Whether a rhythm's values are notes or degrees, so that 0 is a hit. `notes` is a control entry's own say-so. */
export function rhythmPitched(sig, notes = false) {
  return notes === true || Boolean(sig?.acidLine) || sig?.pitchKind === 'note' || sig?.pitchKind === 'degree';
}

/** Whether `step` is a hit (see above). Velocity is the caller's: a hit at velocity 0 sounds nothing. */
export function rhythmHit(step, pitched) {
  if (step.value == null || step.cont) return false;
  return pitched || (step.value !== 0 && step.value !== false);
}

// A rhythm with no steps, for an .env() asked of a signal that has none: it never opens.
const NO_HITS = new Sig(() => null, { stepsForCycle: () => [] });

// The gate a rhythm's env() reads when it is sampled here, in the rhythm's own cycles: each hit
// from its onset to the end of its step. The scheduler sends the engine the same edges, a hair
// early at the end (see NOTE_OFF_EARLY_SEC), so back-to-back hits close and reopen the gate - as
// gateSegments reads touching spans. A hit before playback began is not one, as for the notes.
const rhythmGates = new WeakMap();
function rhythmGateOf(ir) {
  let gate = rhythmGates.get(ir.hits);
  if (gate) return gate;
  const cache = new Map();
  const spans = (cycle) => {
    let out = cache.get(cycle);
    if (!out) {
      out = [];
      for (const step of ir.hits.stepsForCycle(cycle)) {
        if (!rhythmHit(step, ir.hitsPitched) || (typeof step.vel === 'number' && !(step.vel > 0))) continue;
        out.push([cycle + step.start, cycle + step.end]);
      }
      out.sort((a, b) => a[0] - b[0]);
      if (cache.size >= 64) cache.clear(); // a poll reads the same few cycles; playing on is new ones
      cache.set(cycle, out);
    }
    return out;
  };
  gate = {
    intervalsUpTo(pos) {
      const since = noteGate?.since ?? -Infinity;
      const last = Math.floor(pos);
      const out = [];
      for (let c = Math.max(last - NOTE_GATE_LOOKBACK_CYCLES, Math.floor(since)); c <= last; c++) {
        for (const span of spans(c)) if (span[0] <= pos && span[0] >= since) out.push(span);
      }
      return out;
    },
  };
  rhythmGates.set(ir.hits, gate);
  return gate;
}

// One segment of the SC envelope curve, 0..1 in x, with SuperCollider's `curve` convention:
// negative scoops (fast start), 0 is linear, positive bulges. This is Env's own formula, so a
// JS-sampled env() and the native EnvGen trace the same line.
function envCurve(x, curve) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (Math.abs(curve) < 0.001) return x;
  return (1 - Math.exp(x * curve)) / (1 - Math.exp(curve));
}

// The engine's gate is a held-note COUNT: open on the first sounding note, closed when the last
// ends. In grid terms that is the union of overlapping sounding intervals - a note starting
// exactly where the previous one ends does NOT join it (the scheduler ends notes a hair early, so
// the gate closes and reopens, and the envelope retriggers - see NOTE_OFF_EARLY_SEC).
function gateSegments(intervals) {
  const segs = [];
  for (const [start, end] of intervals) {
    const last = segs[segs.length - 1];
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else segs.push([start, end]);
  }
  return segs;
}

/**
 * The unipolar value of an ADSR `ir` at `pos` (absolute cycles) against the note gate in scope -
 * the JS reading of what poptart_env plays. Times are in seconds, so the tempo converts. A gate
 * reopening inside the previous release restarts the attack from the level the release had got
 * to, as EnvGen does, so overlapping and tightly repeated notes don't step.
 *
 * With `ir.retrigger`, every note's onset restarts the attack - from the level the envelope had
 * reached, so it does not click - even while an earlier note still holds the gate open. The gate
 * itself still closes only when the last note ends.
 */
export function sampleEnvIR(ir, pos, cps = 1) {
  const gate = ir.hits ? rhythmGateOf(ir) : noteGate;
  if (!gate) return 0;
  ir = envSettingsAt(ir, pos / cps, cps, pos);
  const intervals = gate.intervalsUpTo(pos);
  const segs = gateSegments(intervals);
  if (!segs.length) return 0;
  const secs = (cycles) => cycles / cps;
  // The level `at` reaches when an attack started at `onset` from the level `from`.
  const holdFrom = (onset, from, at) => {
    const dt = secs(at - onset);
    if (dt < ir.attack) return from + (1 - from) * envCurve(dt / ir.attack, ir.curve);
    if (dt < ir.attack + ir.decay) return 1 + (ir.sustain - 1) * envCurve((dt - ir.attack) / ir.decay, ir.curve);
    return ir.sustain;
  };
  // Where a segment's attacks start: its first note only, or every note inside it.
  const onsetsOf = (seg) => {
    if (!ir.retrigger) return [seg[0]];
    const starts = [];
    for (const [start] of intervals) if (start >= seg[0] && start < seg[1] && start !== starts[starts.length - 1]) starts.push(start);
    return starts.length ? starts : [seg[0]];
  };
  // Level reached at `at` inside a segment (up to its end), starting from the level `from`. A
  // retriggered note starts from the floor, as the engines' do.
  const holdLevel = (seg, from, at) => {
    const onsets = onsetsOf(seg);
    let level = ir.retrigger ? 0 : from;
    for (let k = 0; k < onsets.length; k++) {
      if (k + 1 < onsets.length && onsets[k + 1] <= at) {
        level = ir.retrigger ? 0 : holdFrom(onsets[k], level, onsets[k + 1]);
        continue;
      }
      return holdFrom(onsets[k], level, at);
    }
    return level;
  };
  const releaseLevel = (seg, from, at) => {
    const peak = holdLevel(seg, from, seg[1]);
    const dt = secs(at - seg[1]);
    return dt >= ir.release ? 0 : peak * (1 - envCurve(dt / ir.release, ir.curve));
  };
  // Where the attack of segment i starts from: 0, unless the previous segment's release is still
  // sounding at that moment (bounded to one look back - a release inside a release inside a
  // release is below anything audible).
  const startLevel = (i) => (i === 0 ? 0 : releaseLevel(segs[i - 1], 0, segs[i][0]));
  const i = segs.length - 1;
  const seg = segs[i];
  return pos < seg[1] ? holdLevel(seg, startLevel(i), pos) : releaseLevel(seg, startLevel(i), pos);
}

/**
 * `env({ attack: 0.03, decay: 0.3, sustain: 0.2, release: 0.15, curve: -4, min: 300, max: 6000 })` -
 * times in seconds, sustain 0..1, and the range it moves over (the same as .range(300, 6000) after it). `curve` shapes every segment (SuperCollider convention:
 * negative = exponential-ish scoop, 0 = linear, positive = bulge); also settable via .curve(c).
 * Every note restarts the attack; `retrigger: false` restarts it only on the first of a run that
 * overlaps.
 */
export function env(opts = {}, followOpts) {
  // A source - a name, or a signal - makes it the envelope follower instead (see envFollower).
  if (typeof opts === 'string' || opts instanceof Sig) return envFollower(opts, followOpts);
  if (opts == null || typeof opts !== 'object') opts = {};
  const d = ENV_DEFAULTS; // the env() editor draws a missing setting at the same value (envctl.mjs)
  const { attack = d.attack, decay = d.decay, sustain = d.sustain, release = d.release, curve = d.curve, retrigger = ENV_FLAGS.retrigger } = opts;
  const min = opts.min ?? d.min;
  const max = opts.max ?? d.max;
  // Every setting takes a signal or a pattern (a knob, "<0.1 0.4>", a midicc()) as well as a number:
  // the engine is sent the numbers they stand at, again whenever one moves (Scheduler#_sendModulator).
  return withEnvIR({ attack: toBound(attack), decay: toBound(decay), sustain: toBound(sustain), release: toBound(release), curve: toBound(curve), retrigger: retrigger !== false, min: toBound(min), max: toBound(max) });
}

// ---------------------------------------------------------------------------------------------
// Live MIDI and OSC input. midicc() and osc() signals are symbolic like the LFO builders
// (`ccIR`): assigned to a control they compile to a native engine-side binding (incoming event
// -> control bus -> parameter, see setParamCC/setParamOSC in the engine), so a hardware knob or
// a tablet fader drives its parameter with no polling and no scheduler latency. Their JS-side
// sample() reads the host-fed live-value stores (midi.mjs, osc.mjs), so a signal demoted into
// Tier-1 (used inside arithmetic, .hold(), a signal-valued bound...) still works - at poll-rate
// latency instead of the native path's. One IR shape serves both: a MIDI binding is
// { device, cc, channel, min, max }, an OSC one { osc: address, index, min, max }, and every
// bounds rewrite (.range(), linear math) is source-agnostic - only the sampler and the
// scheduler's engine call look at which it is.
// ---------------------------------------------------------------------------------------------

function withCcIR(ir) {
  return new Sig(
    (t, cps, pos) => {
      noteLiveRead(); // a hand on a knob: never a constant, and live to .seg() (see _segLive)
      const v = ir.osc ? latestOsc(ir.osc, ir.index) : latestCC(ir.device, ir.cc, ir.channel);
      if (v == null) return null; // nothing received yet - rest, so the param holds its value
      const lo = sampleBound(ir.min, t, cps, pos) ?? 0;
      const hi = sampleBound(ir.max, t, cps, pos) ?? 1;
      return lo + v * (hi - lo);
    },
    { ccIR: ir },
  );
}

function assertMidiDevice(builder, device) {
  if (typeof device !== 'string' || !device.trim()) {
    throw new Error(`[signal] ${builder}(...) takes a MIDI device name, e.g. ${builder}("Midi Fighter Twister") - names match connected devices by case-insensitive substring`);
  }
}

/**
 * `const cc = midicc("Midi Fighter Twister")` - a MIDI controller as a signal source. The
 * result is a function of (ccNumber, channel): `cc(12, 1)` is the continuous 0..1 signal of
 * CC 12 on channel 1; omit the channel to aggregate all 16 (last event on any channel wins).
 * `.range(lo, hi)` rescales it (signal-valued bounds welcome, as with LFOs), and linear math
 * (.mul/.add/...) rewrites the bounds symbolically so the binding stays native.
 *
 * Called bare - `cc()` - it is a learn: it rests until the next knob turned on the device, which
 * the editor writes into the call as `cc(12, 1)` (see midi-learn.mjs).
 */
export function midicc(device) {
  assertMidiDevice('midicc', device);
  registerMidiDevice(device, 'midicc');
  return (...args) => {
    if (args.length === 0) return new Sig(() => null, { ccLearn: { device } });
    const [cc, channel = null] = args;
    if (typeof cc !== 'number' || Number.isNaN(cc)) {
      throw new Error('[signal] midicc: the device function takes (ccNumber, channel?) - e.g. cc(12, 1); channel omitted listens on all channels');
    }
    if (channel != null && !(channel >= 1 && channel <= 16)) {
      throw new Error('[signal] midicc: channel must be 1..16 (omit it to aggregate all channels)');
    }
    return withCcIR({ device, cc, channel, min: 0, max: 1 });
  };
}

/**
 * `osc("/1/fader3")` - an incoming OSC message as a signal source: the latest value sent to that
 * address, from a tablet controller, a Max patch, or anything else that speaks OSC to poptart's
 * input port. The address is exact (a leading slash is implied), and `index` picks which of the
 * message's arguments to read - the first by default, so `osc("/xy", 1)` is an XY pad's second
 * axis. Values are taken as sent and `.range(lo, hi)` maps a 0..1 fader onto lo..hi; for a
 * sender working in other units, `.mul()`/`.add()` rewrite the bounds symbolically just as they
 * do for midicc(), so the binding stays native. Rests until the address first arrives, so a
 * parameter holds its value instead of jumping to a guess.
 */
export function osc(address, index = 0) {
  if (typeof address !== 'string' || !address.trim()) {
    throw new Error('[signal] osc(...) takes an OSC address, e.g. osc("/1/fader3") - the exact address the sender writes to');
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new Error('[signal] osc: the second argument is which of the message\'s values to read (0 = first)');
  }
  registerOscAddress(address);
  return withCcIR({ osc: normalizeOscAddress(address), index, min: 0, max: 1 });
}

/**
 * `macro(3)` - the live 0..1 value of knob 3 in the editor's Macros panel, as a continuous
 * signal. Every knob is also pre-bound in evaluated code as `macro1`..`macro8`, so the usual
 * form is `param("Filter 1 Freq", macro1.range(200, 4000))`. Tier-1: the scheduler polls the
 * knob's latest value, like any other sampled signal.
 */
export function macro(index) {
  assertMacroIndex(index);
  const sig = new Sig(() => { noteLiveRead(); return macroValue(index); });
  sig.motionSource = { key: null, range: [0, 1] }; // what .record() records (see motion.mjs)
  sig.macroIndex = index; // which knob, for the header's capture (see widgets.mjs's _at)
  return sig;
}

/**
 * `fxknob(1)` - the live 0..1 value of the DJ desk's FX knob, as a continuous signal. Bound into
 * an FX chain's code as `fx1`, which is the form it is written in:
 * `.fx("Pro-C 2").param("Threshold", fx1)`. Like macro(), the scheduler polls it.
 *
 * It is the whole point of an FX chain being code rather than a plugin name: on a player deck the
 * knob is not only a dry/wet, it works whatever the effect makes it work - a filter's cutoff, a
 * delay's feedback - and `.range()`/`.mul()` put it in that parameter's own units.
 */
export function fxknob(index) {
  assertFxKnobIndex(index);
  return new Sig(() => { noteLiveRead(); return fxKnobValue(index); });
}

/**
 * `const kb = midikeys("Arturia KeyStep 32")` - a MIDI keyboard as a live note source. The
 * result is a function of (channel): `kb(1).synth("Serum 2")` plays Serum live from channel 1
 * (omit the channel for all 16). The full performance stream - notes with velocity, pitch
 * bend, aftertouch (channel and poly), and raw CCs (mod wheel, sustain) - is routed to the
 * track's instrument entirely engine-side, bypassing the lookahead scheduler, so latency is
 * the MIDI driver's rather than the pattern clock's. Live notes gate env() modulators and
 * retrigger note-synced lfo() shapes exactly like pattern notes do.
 */
export function midikeys(device) {
  assertMidiDevice('midikeys', device);
  registerMidiDevice(device, 'midikeys');
  return (channel = null) => {
    if (channel != null && !(channel >= 1 && channel <= 16)) {
      throw new Error('[signal] midikeys: channel must be 1..16 (omit it to listen on all channels)');
    }
    return new Sig(() => null, { midiNotes: { device, channel } });
  };
}

function assertInputName(builder, name) {
  if (typeof name !== 'string' || !name.trim()) {
    const what = builder === 'audio' ? 'an audio input' : 'a MIDI device';
    throw new Error(`[signal] ${builder}(...) takes a source name - a track label or ${what}, e.g. ${builder}("kick")`);
  }
}

/**
 * Live MIDI as a track SOURCE: `midi("KeyStep 32").synth("Serum 2")` plays Serum from that input's
 * note stream. The name is a connected MIDI device (case-insensitive substring) or another track's
 * label, whose notes are re-triggered here; resolved track-first, prefix "track:"/"dev:" to force.
 * `channel` (1..16, omitted = all) narrows a hardware device to one MIDI channel. Like midikeys()
 * it schedules no notes of its own - the source's notes are routed to this track's instrument
 * engine-side, gating env()/lfo() shapes like any note. Chain .synth()/.fx()/.param() as usual.
 *
 * Value transforms follow the notes: each incoming note is an onset, so .add()/.sub()/.mul()/
 * .scale()/... ride the route as a pitch-op chain sampled at each note's own arrival time -
 * `midi("kick").sub(note(24))` plays kick two octaves down, `midi("keys").add(note(irand(8)
 * .seg(8)))` draws a fresh offset per note, and a REST in an operand silences the notes it
 * covers. Two prints of the pattern semantics differ, deliberately: a held note reads its
 * operands once, at its onset (a key is one gesture - it doesn't retrigger when an operand's
 * step passes underneath it), and a `,`-stacked operand doesn't fan a note into a chord. An
 * all-constant chain plays direct in sclang (zero added latency); a dynamic one on a hardware
 * device loops each note edge through Node (~a millisecond). STRUCTURAL transforms (.fast(),
 * .rev(), .euclid()) still mean nothing on a wire with no grid - to restructure the source,
 * copy("kick") its pattern instead. Called as a *method* after a plugin, `.midi(...)` injects
 * into that plugin instead - see
 * Sig#midi. (For a specific device, midikeys(); the computer keyboard plays through the piano
 * roll's ⌨ button - see client.js - and isn't a source in the language.)
 */
export function midi(name, channel = null) {
  assertInputName('midi', name);
  if (channel != null && !(channel >= 1 && channel <= 16)) {
    throw new Error('[signal] midi(): channel must be 1..16 (omit it for all channels)');
  }
  return new Sig(() => null, { inputSource: { io: 'midi', name: String(name).trim(), channel } });
}

/**
 * Live audio as a track SOURCE: `audio("Scarlett Input 1").fx("ValhallaRoom")` runs that input
 * through a reverb; `audio("drums").fx("Pro-C 2")` processes a copy of another track's output. The
 * name is a hardware audio input, a track label, or a named bus that other tracks feed with .bus()
 * (resolved track-first, then bus; prefix "track:"/"bus:"/"dev:" to force). Reading a bus sums
 * every track sending to it - the way to mix several tracks down and process them together. The
 * audio flows into the same chain input a synth/sampler would, so the whole .fx()/.param() chain
 * and channel strip apply; it schedules no notes of its own. Called as a *method* after a plugin,
 * `.audio(...)` injects into that plugin's sidechain instead - see Sig#audio.
 */
export function audio(name) {
  assertInputName('audio', name);
  return new Sig(() => null, { inputSource: { io: 'audio', name: String(name).trim() } });
}

// The envelope follower's defaults (env("x")), in seconds: an attack quick enough to catch a drum's
// transient within about ten milliseconds, and a release long enough that a sustained low note does
// not ripple through whatever the level drives, short enough to let go between beats.
export const ENV_FOLLOW_DEFAULTS = Object.freeze({ attack: 0.01, release: 0.25 });

/**
 * A time argument of an expression node (an envelope follower's attack and release, smooth()'s
 * time). One that never changes - `0.3`, or "0.3" as the editor passes it - is a constant of the
 * expression, so changing it later is an update in place rather than an input polled forever.
 */
function exprTime(v) {
  const steady = v instanceof Sig && !v.widgetLive ? steadyValue(v) : undefined;
  return typeof steady === 'number' ? { k: 'const', v: steady } : exprOf(v);
}

/**
 * `env("drums", { attack: 0.01, release: 0.25 })` - the level of a track, bus or hardware input
 * as a signal from 0 to 1: the source's rectified peak level, clipped at full scale (1), smoothed
 * so it rises over `attack` seconds and falls over `release`, each the time to get within 60 dB of
 * the new level. A stereo source is read by its linked peak, max(|L|, |R|), so an out-of-phase
 * pair reads its level; a source inside other arithmetic is read as audio() is there. The source
 * is named as audio() names it, or is any signal. Like audio(), it only has a value on the engine,
 * which runs it every sample: in JavaScript it reads as resting (null), so a control it reaches
 * holds its value.
 */
function envFollower(source, opts) {
  let src = source;
  if (typeof source === 'string') {
    if (!source.trim()) {
      warnPattern('[signal] env("") names no source - give a track, a bus or an audio input, e.g. env("drums") - so it reads 0');
      return toSignal(0);
    }
    src = audio(source);
  }
  const o = opts && typeof opts === 'object' && !(opts instanceof Sig) ? opts : {};
  const { attack = ENV_FOLLOW_DEFAULTS.attack, release = ENV_FOLLOW_DEFAULTS.release } = o;
  const out = new Sig(() => null, {});
  out.expr = { k: 'fn', op: 'env', a: [exprOf(src), exprTime(attack), exprTime(release)] };
  return out;
}

/**
 * Several tracks mixed down as ONE track - a group holds its members inside its braces:
 *
 *   kick: group({
 *     kickMain: s("mbd*4")             // its members, ordinary tracks in every other way
 *     kickFill: s("mbd*4").i(3)
 *   }).postgain(0.8).fx("Pro-C 2")     // the group: what the mixer and the desk show
 *
 * Every member sends its output into the group's bus and stops playing directly (an explicit
 * .dry() on a member is respected), and the group reads that bus as its chain input - so a
 * .postgain(), .fx() or .bus() written on the group is shared by everything under it, and one
 * fader, one mute and one gate take the whole family. A group block can sit inside another
 * group's braces, and a top-level bodyless `main: group()` is the root everything else reaches
 * in the end - which is where a mastering chain goes.
 *
 * The braces never reach this function: they are STRUCTURE, read by the splitter (labels.mjs),
 * which files what is inside them as ordinary blocks with this block as their parent and blanks
 * the body out of this block's own code - so what runs here is `group({})` and the chain. The bus
 * is named after the block itself (the label it carries at eval time, so a rename moves nothing):
 * `group({...})` is `audio("bus:kick")` on a block called `kick`, with the name kept in step for
 * you. No notes of its own; a group with no members reads silence.
 *
 * cmd+G over a selection writes this wrapper around the selected tracks for you.
 */
export function group(_body) {
  // `_body` is the blanked `{}` the splitter leaves behind - nothing to read; see above.
  return groupHandle(new Sig(() => null, { inputSource: { io: 'audio', name: 'bus:', group: true }, groupOps: [] }));
}

/**
 * The methods that mean the same thing on a group as on any track: its channel strip, its chain,
 * its sends and its displays - what the group's own bus does with the mix. Every OTHER method on a
 * group is an event transform, and a group has no events of its own, so it is kept and replayed on
 * each member pattern instead (see groups.mjs's applyGroupTransforms):
 *
 *   drums: group({
 *     kick: s("bd*4")
 *     hats: s("hh*8")
 *   }).fx("Pro-C 2").when(button(), x => x.ply(2))   // one compressor on the mix; one fill for both
 *
 * widgets.mjs adds its display methods (.scope(), .punchcard(), ...) to this set as it defines them.
 * A method added to Signal.prototype by userland is an event transform like any other.
 */
export const GROUP_OWN_METHODS = new Set([
  'synth', 'fx', 'split', 'bands', 'wet', 'param', 'preset', 'midi', 'audio',
  'gain', 'postgain', 'bend', 'pan', 'width', 'bassmono', 'o', 'bus', 'dry', 'bsend',
  'log', 'color', 'record',
]);

const sigProtoHas = (prop) => Object.prototype.hasOwnProperty.call(Sig.prototype, prop);

// A group() head, as the code sees it while the block is being built: methods in GROUP_OWN_METHODS
// (and the internal `_` ones the host and the transpile call) run on the group's own Sig, and every
// other Sig method is recorded onto its groupOps. The Proxy lasts only as long as the block's own
// code does - applyGroupTransforms takes the plain Sig back out (`_groupTarget`) before anything
// else reads it.
function groupHandle(sig) {
  return new Proxy(sig, GROUP_HANDLE);
}

const rewrapGroup = (v) => (v instanceof Sig && v.inputSource?.group ? groupHandle(v) : v);

const GROUP_HANDLE = {
  get(target, prop) {
    if (prop === '_groupTarget') return target;
    const own = typeof prop !== 'string' || prop === 'constructor' || prop.startsWith('_')
      || Object.prototype.hasOwnProperty.call(target, prop) || GROUP_OWN_METHODS.has(prop) || !sigProtoHas(prop);
    if (!own) return groupRecorder(target, [prop]);
    const v = Reflect.get(target, prop, target);
    // An own method runs with the plain Sig as `this`, so whatever it calls internally runs too
    // rather than being recorded; what it returns is still a group, so the chain carries on.
    if (typeof v === 'function' && sigProtoHas(prop)) return (...args) => rewrapGroup(v.apply(target, args));
    return v;
  },
};

// `.ply` on a group: callable to record the call, and its own properties reach the binop modifiers
// (`.add.in(x)` records the path ['add', 'in']).
function groupRecorder(target, path) {
  const fn = function () {};
  return new Proxy(fn, {
    apply(_fn, _this, args) {
      return groupHandle(target._clone({ groupOps: [...(target.groupOps ?? []), { path, args }] }));
    },
    get(f, prop) {
      if (typeof prop !== 'string' || prop in f) return Reflect.get(f, prop);
      return groupRecorder(target, [...path, prop]);
    },
  });
}

// How copy() reaches the rest of the buffer: the host installs a resolver for the duration of an
// evaluation (name -> that block's freshly evaluated Sig, cycle-guarded; see /api/evaluate in
// web-app's server.js). A hook rather than an import because pattern-core can't see the buffer -
// only the evaluator knows what the other blocks say.
let copyResolver = null;
export function setCopyResolver(fn) {
  copyResolver = typeof fn === 'function' ? fn : null;
}

function resolveCopy(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('[copy] copy() takes a track name - copy("kick")');
  }
  if (!copyResolver) {
    throw new Error('[copy] copy() reads another track from the buffer, so it only works inside an evaluation');
  }
  return copyResolver(name.trim());
}

/**
 * Another track's entire pattern, as if its block had been duplicated by hand:
 *
 *   kick:  s("mbd*4").ply("<1 2>").fx("Saturn 2")
 *   kick2: copy("kick").fast(2)                     // everything kick is, twice as fast
 *
 * The named block's CODE is evaluated again, fresh - notes, controls, instrument, fx chain, all of
 * it - so the copy is a full track of its own: retuning, re-effecting or muting it never touches
 * the original, and an edit to the original is picked up on the next evaluation. That is stronger
 * than audio("kick") (which taps the sound) or midi("kick") (which taps the notes): this copies
 * the PATTERN.
 *
 * To keep a track's dressing but play different notes into it, put the notes first and use the
 * method form - `kick2: pianoroll("kickB").copy("kick")` is kick's chain, channels and feel with
 * the new roll swapped in as its notes (see Sig#copy).
 *
 * A group can't be copied (it is a mixdown of other tracks, not a pattern - copy a member), and
 * copies that form a loop are refused by name.
 */
export function copy(name) {
  return resolveCopy(name);
}

/**
 * Another track's NOTES, and nothing else - copy() with the dressing left behind:
 *
 *   a: pianoroll().synth("Serum 2").fx("ValhallaRoom")
 *   b: pcopy("a").when(rand().gte(0.7), x => x.add(note(12))).synth("Sub Boombass")
 *
 * The named block is re-evaluated fresh (same resolver, loop guard and group rule as copy()),
 * then reduced to its pattern: the step grid, per-note velocities/clips, the note channels and
 * the pitch kind survive; instrument, fx, params, presets, sampler config, channel strip, buses
 * and live routes are all dropped, so what you chain on is a clean note pattern - no second
 * instrument to overlap a's, no fx stacking. Edits to a's notes are picked up on the next eval.
 *
 * A SAMPLER track copies as the notes it plays: each event's repitch (the drawn roll pitch, an
 * .n()/.note() value) becomes the note, 60 (= as recorded) where it has none - so
 * pcopy("kick") of a pianoroll("kick").s("bd") is the roll, playable on any synth.
 *
 * The complement of the method form of copy(): `pianoroll("x").copy("a")` is a's CHAIN with new
 * notes; `pcopy("a").synth(...)` is a's NOTES with a new chain. As a method, .pcopy("a") swaps
 * a's notes in as this chain's pattern, exactly as .note() would (see Sig#pcopy).
 */
export function pcopy(name) {
  return bareNotes(resolveCopy(name), name);
}

// The pattern half of a resolved track: value stream + note channels + pitch kind, all track
// metadata dropped (see pcopy above). A sampler track's steps carry pack names as values with
// the pitch riding step.cfg.note (see crossMerge stamps), so they convert to note steps here -
// the continuous fallback channel is read in cycle-time like any step-path operand (see _binop),
// and an event with no pitch anywhere is "as recorded": 60, the sampler anchor.
function bareNotes(sig, name) {
  if (!sig.stepsForCycle && !sig.eventAt) {
    warnUser(
      sig.inputSource || sig.midiNotes
        ? `[pcopy] "${name}" plays a live wire - there are no written notes to copy. Route the same source with midi()/midikeys(), or copy("${name}") the whole track.`
        : `[pcopy] "${name}" has no note pattern to copy.`,
    );
    return new Sig(() => null);
  }
  if (!sig.sampler) {
    return new Sig(sig.sample, {
      stepsForCycle: sig.stepsForCycle,
      eventAt: sig.eventAt,
      noteChannels: sig.noteChannels,
      pitchKind: sig.pitchKind,
    });
  }
  const noteSig = sig.sampler.note;
  const base = sig.stepsForCycle;
  const stepsForCycle = (cycle) =>
    base(cycle).map((st) => {
      if (st.value == null) return st; // a rest copies as a rest
      let pitch = st.cfg?.note;
      if (pitch == null && noteSig) {
        const at = cycle + (st.start + st.end) / 2; // read INSIDE the step, never on a boundary
        const v = noteSig.sample(at, 1, at);
        if (typeof v === 'number' && Number.isFinite(v)) pitch = v;
      }
      const { cfg, ...rest } = st;
      return { ...rest, value: pitch ?? 60 };
    });
  return new Sig((t, cps, pos) => sampleViaSteps(stepsForCycle, t, cps, pos), {
    stepsForCycle,
    noteChannels: sig.noteChannels,
    pitchKind: 'note', // repitch values are absolute notes around the 60 anchor
  });
}

/**
 * A hardware audio INPUT as a track source - the live-input counterpart to midi():
 *
 *   gtr:  input(3).fx("Amp Room").fx("ValhallaRoom")            // channel 3 through an amp sim
 *   vox:  input("Scarlett", 1).fx("Pro-Q 4")                     // channel 1 OF that device
 *   room: input(5, 6).fx("Pro-C 2")                              // a stereo pair
 *   bass: note("c2*8").synth("Serum 2").fx("Pro-C 2").audio(input(1))   // ducked by a live mic
 *
 * Channels are numbered from 1, matching the numbers on the interface. One channel is mono and
 * lands centered (duplicated to both sides); two make a stereo pair, in the order given - they need
 * not be adjacent. Omit them for channels 1 and 2, or for the only channel of a one-channel device.
 *
 * The optional leading device name picks which device's channels those are, matched
 * case-insensitively by substring. It's only meaningful when the booted audio device is a poptart
 * aggregate built from several interfaces (settings -> audio device): scsynth opens exactly one
 * device, so with a plain interface the numbers are already that interface's channels. A name that
 * isn't in the aggregate warns on the console and falls back to absolute numbering rather than
 * stopping playback.
 *
 * The audio flows into the same chain input a synth would, so the whole .fx()/.param() chain and
 * channel strip apply; it schedules no notes of its own. Pass an input() to `.audio(...)` after an
 * .fx(...) to feed that plugin's sidechain instead. (For another track's output or a named bus,
 * that's audio() - this builder is only ever hardware.)
 */
export function input(...args) {
  const device = typeof args[0] === 'string' ? args.shift().trim() : null;
  if (device === '') {
    throw new Error('[signal] input(): the device name can\'t be empty - use input(1) for channel 1 of the booted device');
  }
  const chans = args.map((c) => Number(c));
  if (chans.length > 2) {
    throw new Error(`[signal] input() takes at most two channels (a stereo pair) - got ${chans.length}`);
  }
  if (chans.some((c) => !Number.isFinite(c) || c < 1)) {
    throw new Error('[signal] input() channels are numbers from 1, as labeled on the interface, e.g. input(1) or input(3, 4)');
  }
  // Resolution to absolute channels is deliberately NOT done here: the device layout is a runtime
  // fact that changes when the aggregate is rebuilt, so the scheduler resolves it per eval. That
  // includes the default: omitted channels stay empty here, because whether they mean a pair or a
  // one-channel device's only channel depends on the layout.
  return new Sig(() => null, {
    inputSource: { io: 'audio', name: `dev:${device ?? ''}`, hw: { device, chans } },
  });
}

// For route.mjs, which turns a chain's split/bands tree into the engine's wiring and composes
// branch levels the way .postgain() composes its own factors.
export { toSignal, multiplyGain };

// The CSS named colors, for .color() to tell a name from a typo.
const CSS_COLOR_NAMES = new Set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue '
  + 'blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue '
  + 'darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid '
  + 'darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink '
  + 'deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold '
  + 'goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush '
  + 'lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey '
  + 'lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime '
  + 'limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen '
  + 'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin '
  + 'navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise '
  + 'palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue '
  + 'saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow '
  + 'springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen').split(' '));

/** A .color() argument as the editor draws it: a CSS color name (lower case) or a hex color, else null. */
export function trackColorOf(c) {
  if (typeof c !== 'string') return null;
  const t = c.trim().toLowerCase();
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(t)) return t;
  return CSS_COLOR_NAMES.has(t) ? t : null;
}

