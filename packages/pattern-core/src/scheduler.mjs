// Bridges a Sig (see signal.mjs) to an "engine" - any object implementing the interface used
// below (createTrack/loadInstrument/loadEffect/noteOn/noteOff/noteOnSlot (optional)/noteOffSlot
// (optional)/playSample/setParam/setParamLFO/clearParamLFO/anchorParamLFO (optional)/setParamEnv/
// clearParamEnv/setParamCC/clearParamCC/setParamOSC/clearParamOSC/setMidiNotes/clearMidiNotes/
// getTime, and - all optional -
// setInputSource/clearInputSource/injectAudio/clearAudioInject/injectMidi/clearMidiInject for the
// midi()/audio() source + injector routing, setTrackRunning for the devices that follow
// whether their track is playing, triggerRoute/strikeDevice for a device's Trigger, and
// gateParamEnv for a rhythm's env(), which its hits open and close).
// This class is engine-agnostic by design: anything implementing that interface works
// unchanged - the OSC engine talking to SuperCollider (see @poptart/osc-engine) is the one in
// use. Two independent mechanisms run side by side, matching the two ways a Sig can carry
// time-varying information:
//
//  - Note edges: if the top-level pattern has known step boundaries (mini-notation-derived),
//    we know exact onset/offset times ahead of playback, the same "compute deadlines slightly
//    ahead of the audio clock" lookahead model - operating on plain step objects. Sampler
//    patterns (sig.sampler set) go through
//    the same walk but emit playSample events (config signals sampled at each onset) instead of
//    noteOn/noteOff pairs.
//  - Parameter modulation: a control assigned one whole modulator (an `lfoIR`/`envIR`/`ccIR`
//    signal - the last one a midicc() or an osc()) is programmed into the engine once and runs
//    natively on its audio thread. Any other signal - a product of two modulators, a .when()
//    over one, a mini string - is polled at a fixed rate, and the engine ramps between polls
//    (see ARCHITECTURE.md's "Modulation"). The one exception is a step pattern on a device's
//    Trigger, which strikes the device at each hit, timed like a note (see _scheduleStrikes).
//    Same signal, same shape either way: a note-gated modulator sampled here reads the track's
//    own note grid (withNoteGate), which is what the engine gates the native one from too. A
//    rhythm's env() (Sig#env) is gated by its hits instead, sent like notes (_scheduleEnvHits).

import { audioReadsOf } from './bus-shadow.mjs';
import { defScopeOf, withDefDeck } from './rolls.mjs';
import { Sig, steadyValue, sampleBound, CHANNEL_DEFAULTS, channelDefault, GRAIN_CHANNELS, DEFAULT_BEND_RANGE, bendRangeWarning, bendIsMidi, LOOP_MODES, loopModeAt, channelAt, soundingEnd, timeShift, grooveVelScale, endEdgeStep, warnPattern, lfoRateHz, lfoPhaseCount, lfoShapes, resolvePreset, paramExpr, lfoRateChanges, envSettingsAt, ENV_SETTING_KEYS, withNoteGate, withEventSpan, noteGateFromGrid, withSampleLength, currentEventSpan, setTrackGate, rhythmHit, rhythmPitched } from './signal.mjs';
import { scalePitchClasses, parseScaleName, degreeToMidi, quantizeToScale, globalScale, noteToMidi } from './notes.mjs';
import { pitchSetScale, readsAsMidiNotes } from './harmony.mjs';
import { songSteps, stepsUnderShift, withClipShift } from './arrange.mjs';
import { sliceSetIsEmpty } from './slices.mjs';
import { resolveInputChannels } from './audio-inputs.mjs';
import { withLiveReads, withoutHearing, createStepReads, withStepReads, stepHeard } from './motion.mjs';
import { withPressWindow } from './triggers.mjs';
import { playsPads, withPadsNow, padPlayed } from './pads.mjs';
import { probedRows, withRowProbe, rowStep } from './row-probe.mjs';
import { setKeysTrack } from './grid-focus.mjs';
import { stepLocs } from './mini.mjs';
import { routePlan, routeLatencies, routeControlDefault, routeItems } from './route.mjs';
import { deviceParamSpec, deviceTakesScale, isCountSpec, unitConversion, unitPosition, unitTree, noteHz, midiHz, midiHzTree, takesHz, secondsPerBeat, BEATS, unitOf } from './units.mjs';
import { plainText } from './eval-errors.mjs';
import { ENV_DEFAULTS } from './envctl.mjs';

// A hit's pitch on an instrument: a number as it is, a note name ("c3", a matrix() row named so) as
// its note. A word that is neither - a matrix() row named "bd" played by a synth - plays middle C,
// as a steps() hit does, and says so once.
const WORD_NOTE = 60;
const warnedWords = new Set();
function pitchOfValue(v) {
  if (typeof v === 'number') return v;
  const n = Number(v);
  if (v !== '' && v != null && !Number.isNaN(n)) return n;
  const midi = noteToMidi(v);
  if (midi != null) return midi;
  const word = String(v);
  if (!warnedWords.has(word)) {
    warnedWords.add(word);
    warnPattern(`"${word}" is not a note: played at c3`);
  }
  return WORD_NOTE;
}

// Resolves an input()'s channel request against the booted device's live layout (see
// audio-inputs.mjs). Done here, per eval, rather than when input() is called: the layout changes
// when the audio device is rebuilt in settings, and a pattern built before that must pick up the
// new offsets on its next eval. Returns null for every other kind of audio source (a track, a bus,
// a legacy "dev:" string), which the engine keeps handling by name.
function hwChannels(hw) {
  if (!hw) return null;
  const { chans, warning } = resolveInputChannels(hw);
  if (warning) warnPattern(warning);
  return chans;
}

// One audio route as the engine will wire it - the resolved source name, hardware channels and
// gain - so two evals asking for the same thing compare equal (see setPattern's routing). `name`
// is what the engine resolves the written name to NOW (see Scheduler#_audioRef): the same words
// can mean another source after a rename, and that is a different route.
function audioRouteKey(name, hwChans, gain = 1) {
  return JSON.stringify([name, hwChans, gain]);
}

const DEFAULT_LOOKAHEAD_SEC = 0.15;
// How far back a window opening mid-pattern looks for the preset already in force (see
// _schedulePresetSwaps): enough for a slow preset pattern, cheap enough to not matter.
const PRESET_CATCH_UP_CYCLES = 64;
// How far ahead of its onset a preset swap is APPLIED. Loading a program is not instant and not
// sample-accurate: it suspends the plugin and resets its voices, in the language, while the notes
// at that same onset arrive as timestamped bundles the audio thread plays exactly on time. A swap
// applied at the onset therefore lands on top of the note written at it - which is why that note
// used to disappear. Engine-side, notes for a slot mid-load wait for it and play a moment late
// rather than not at all (see poptart.scd's waitForLoad); this head start is what usually leaves
// nothing to wait for. Small on purpose: it is also how much earlier the OUTGOING preset
// stops sounding, and 30ms is under a 64th note at any tempo anyone plays at.
const PRESET_SWAP_LEAD_SEC = 0.03;
const POLL_INTERVAL_MS = 30;
// A held note's id runs to here and starts again at 1: an id travels as a float to the desktop,
// which holds every whole number this far exactly.
const LIVE_NOTE_ID_MAX = 1 << 24;
// The smallest move of a held note's pitch worth sending, in semitones (a hundredth of a cent).
const LIVE_PITCH_EPS = 1e-4;

// Free-running Tier-2 LFOs execute on the audio device's sample clock, which ticks at a
// slightly different rate than the wall clock the note grid is scheduled against (tens of ppm
// - milliseconds of skew per minute). Left alone they audibly drift out of the groove over a
// long session, so the scheduler re-anchors each one's phase to the transport clock this
// often, via a timestamped bundle (engine.anchorParamLFO). Each correction is only the skew
// accumulated since the last anchor - microseconds - so it's inaudible; the target phase is
// the same wall-clock formula sampleLfoIR uses, so Tier-1 and Tier-2 samplings of one signal
// agree too. Note-gated shapes (retrigger/envelope lfo() modes) and rand keep their own time.
const LFO_ANCHOR_INTERVAL_SEC = 4;

// MIDI noteOffs are pulled this much earlier than the step grid says. Back-to-back events on
// the same pitch (legato lines, clip N on every-Nth-step patterns) put one event's noteOff and
// the next's noteOn at the exact same target time; they travel as separate OSC messages whose
// engine-side execution order is jitter-dependent, and off-after-on silences the new voice at
// birth. A few ms of daylight makes the ordering deterministic and is inaudible as a release.
const NOTE_OFF_EARLY_SEC = 0.005;

// --- live-route pitch ops (midi()/midikeys() + .add()/.scale()/... - see Sig#_routeBinop) ---
//
// A live source's notes are played engine-side, so the transforms chained onto it travel as a
// pitch-op chain rather than composing over this pattern's (empty) value stream. Two carriers:
// an all-constant chain folds to the engine's static route (a transpose plus at most one scale,
// applied in sclang for a hardware device - zero added latency), and anything dynamic becomes a
// note-map closure the engine calls per incoming note (see Scheduler#_buildNoteMap).
function foldPitchOps(ops) {
  let transpose = 0;
  let scaleName = null;
  for (const e of ops) {
    if (e.op === 'scale') {
      if (e.names) return null; // a scale that changes is read per note
      if (scaleName !== null) return null; // two scales can't fold into one static quantize
      scaleName = e.name;
      continue;
    }
    if (scaleName !== null) return null; // the static route quantizes LAST - a later op breaks that
    if (e.const == null) return null; // a dynamic operand needs the per-note map
    if (e.op === 'add') transpose += e.const;
    else if (e.op === 'sub') transpose -= e.const;
    else return null; // only a shift is a transpose
  }
  return { transpose, scaleName };
}

// Nearest scale degree, ties resolving downward - the one quantize rule, mirrored by the engine's
// static route (_routePitch) and sclang's device route so every path agrees on what a note becomes.
function quantizeToPcs(note, pcs) {
  if (!pcs || pcs.length === 0) return note;
  for (let d = 0; d < 12; d++) {
    if (pcs.includes((((note - d) % 12) + 12) % 12)) return note - d;
    if (pcs.includes((((note + d) % 12) + 12) % 12)) return note + d;
  }
  return note;
}


// The floor under an event pushed EARLY by .nudge()/.swing() (see pattern-core's timeShift). An
// onset enters the lookahead window at least (lookahead - one tick) ahead of its grid position, so
// that is the whole budget an early shift has to spend; the rest is margin for the trip to the
// engine. A shift past it doesn't get to move the event any further - the note plays as early as it
// can be played instead of arriving after its own timestamp, which is the difference between a
// slightly-too-small push and a note that jumps to the front of the queue. In musical terms this is
// enormous: a "rushed" feel is 5-30ms, and the budget is 100ms at any tempo.
const MAX_EARLY_SHIFT_SEC = DEFAULT_LOOKAHEAD_SEC - POLL_INTERVAL_MS / 1000 - 0.02;
// A chain where nothing is late: no slot's events move (see Scheduler#_compensation).
const NO_COMPENSATION = Object.freeze([0]);
// The last moment a message is worth timestamping for. Under it the audio thread would be handed a
// time it has already passed, and would play the note immediately - and possibly after one written
// behind it. Only an early shift can get near this; nothing else here schedules for "now".
const MIN_SEND_LEAD_SEC = 0.005;
// The shortest span an event may be handed to the engine as. Only a time shift can invert one (a
// late onset against an early end), and a backwards span would be taken literally.
const MIN_SOUNDING_SEC = 0.001;

// Track-level channel-strip controls (Sig#gain/#postgain/#pan) ride the same setParam/setParamLFO/
// setParamEnv engine calls as plugin parameters, addressed with this pseudo-slot instead of a
// chain index - the engine maps them onto the track's own output stage rather than a VST param.
const CHANNEL_SLOT = -1;
// Engine call that tears down each kind of Tier-2 modulator (persistent engine-side synth).
// midicc() and osc() share one IR (see withCcIR in signal.mjs) but are distinct KINDS here, so a
// control that moves from one to the other clears the old engine binding instead of updating a
// MIDI entry in place with an OSC address.
// How often a native rand() refreshes when a GRAIN reads it (see GRAIN_CHANNELS). rand() is an
// independent draw per read, and everywhere else the reader is a parameter, for which the engine's
// stock refresh is the right pace. A grain is a reader too, and a much faster one: at the stock
// pace every grain in a second would share one draw, which is a jump once a second and not a
// scatter. Anything at or above the engine's control rate is a fresh value every control block,
// so each grain - they cannot start closer together than a block - gets a draw of its own.
const GRAIN_RAND_HZ = 1000;

/**
 * The .begin() a granular track streams, or null. A begin with a step grid of its own makes
 * events and is read at their onsets like any sampler control; a constant needs no stream. What
 * is left - an LFO, rand(), arithmetic on those - has no onsets to be read at and is still moving
 * while a note sounds, so it goes to the engine as the `grainpos` channel control and every grain
 * reads it as it starts.
 */
export function grainPosSig(sig) {
  const begin = sig.sampler?.grain ? sig.sampler.begin : null;
  return begin && begin.constVal === undefined && !begin.stepsForCycle ? begin : null;
}

/** A _heldParams key back into its slot and name - the name may itself contain a colon. */
const splitHeldKey = (key) => {
  const at = key.indexOf(':');
  return [Number(key.slice(0, at)), key.slice(at + 1)];
};

const MODULATOR_CLEARS = { lfo: 'clearParamLFO', env: 'clearParamEnv', cc: 'clearParamCC', osc: 'clearParamOSC' };

/** Which native modulator a control signal is, or null for a polled one. */
function modulatorKind(sig) {
  if (sig.lfoIR) return 'lfo';
  if (sig.envIR) return 'env';
  if (sig.ccIR) return sig.ccIR.osc ? 'osc' : 'cc';
  return null;
}

// Everything that decides where a running LFO's phase IS: what the engine keeps its synth for
// (shape, mode, the drawn breakpoints, the swap glide) and what the anchor formula counts with
// (rate, phase offset). Two IRs that agree here are the same oscillation, so a re-eval carrying
// both leaves the modulator exactly where it was - the range is not part of it, since a bound
// moving updates the running synth in place.
// A patterned rate has no text to compare, so each one is its own key: an eval re-anchors it at
// once, which costs one message and lands it on the same phase anyway (the count is a function of
// position, not of history - see lfo-rate.mjs).
function lfoPhaseKey(ir) {
  return JSON.stringify([ir.shape, ir.mode ?? null, ir.rateHz ?? null, ir.rateCycles ?? null,
    ir.rateSig ? rateSigId(ir.rateSig) : null,
    ir.phaseCycles ?? null, ir.glide ?? null, ir.shape === 'custom' ? lfoShapes(ir) : null]);
}

const rateSigIds = new WeakMap();
let nextRateSigId = 1;
function rateSigId(sig) {
  if (!rateSigIds.has(sig)) rateSigIds.set(sig, nextRateSigId++);
  return rateSigIds.get(sig);
}

// Whether the scheduler pins this LFO's phase to the grid (see _anchorLFOs): noise has no phase to
// pin, and a note-gated shape's phase belongs to its notes.
function lfoAnchored(ir) {
  if (!ir || ir.shape === 'rand' || ir.shape === 'perlin') return false;
  return !(ir.shape === 'custom' && ir.mode != null && ir.mode !== 'free');
}

// How many effect slots a fresh Scheduler empties past its chain's end when the engine cannot say
// how many it has (see effectSlots below): as far as the old fixed chains reached.
const LEGACY_FX_SLOTS = 20;

// What a channel control reads as when nothing sets it, route controls (branch levels and pans,
// crossover frequencies - see route.mjs) included.
const channelNeutral = (name) => channelDefault(name) ?? routeControlDefault(name) ?? 0;

// ---------------------------------------------------------------------------------------------
// Sig#log() - one console line per event a flagged pattern fires.
// ---------------------------------------------------------------------------------------------

// Where those lines go. The default is this process's console (all a standalone host has);
// web-app replaces it with a sink that ships them to the browser instead, so they land in the
// editor's own console and in devtools rather than in the server's stdout (see server.js).
// eslint-disable-next-line no-console
let eventLogger = (line) => console.log(line);

/** @param {(line: string) => void | null} fn - null restores the plain console sink. */
export function setEventLogger(fn) {
  // eslint-disable-next-line no-console
  eventLogger = typeof fn === 'function' ? fn : (line) => console.log(line);
}

// Numbers a human is going to read off a moving log: enough precision to see a fit rate is 1.006
// rather than 1, no float dust.
const num = (v, digits = 4) =>
  typeof v === 'number' && Number.isFinite(v) ? String(Number(v.toFixed(digits))) : String(v);
const cyc = (v) => v.toFixed(3);

/**
 * One sampler event, as read by a human hunting silence. `cfg` is what the pattern asked for
 * (see _sampleConfigAt); `info` is what the engine resolved it to (see OscEngine#playSample) -
 * the fit rate and the window's length in seconds live only there, since they depend on the
 * sample file. An engine that reports nothing back just logs the requested config.
 *
 * The last field is the point of the whole thing: `dur=<audio>c/<event>c` is how much audio the
 * begin..end window holds against how long the event is. `gap=` means the window ran out early
 * and the rest of the event is silence; `cut` means the opposite - the window outlasts the event
 * and gets gated off at its end.
 */
function formatSampleEvent(pack, cfg, info, eventCycles) {
  // Resolved values where the engine reported them, the pattern's request (and the engine-side
  // defaults it would apply) otherwise - an engine that returns nothing still logs a full line,
  // just without the fields only it can know.
  const res = info && !info.skipped ? info : {};
  const idx = res.index ?? cfg.index ?? 0;
  const begin = res.begin ?? cfg.begin ?? 0;
  const end = res.end ?? cfg.end ?? 1;
  const speed = res.speed ?? cfg.speed ?? 1;
  const loop = res.loop ?? cfg.loop ?? 0;
  const stretch = res.stretch ?? cfg.stretch ?? 1;
  // A spoken step's voice rides in front of its text behind a control character (see say()); a
  // log line shows it as "voice:text", which is how it reads.
  const bits = [`s=${String(pack).replace(/\u001f/g, ':')}`, `i=${num(idx)}`, `begin=${num(begin)}`, `end=${num(end)}`, `speed=${num(speed)}`];
  // An enum control, by name - the modes are half of what a loop (or a splice) sounds like, so a
  // bare "loop" would leave the line ambiguous. Named rather than numbered here: the engine
  // reports names, and a mode number in a log line says nothing on its own.
  const mode = (key) => {
    const v = res[key] ?? cfg[key];
    if (v == null) return LOOP_MODES[key][0];
    return typeof v === 'string' ? v : LOOP_MODES[key][loopModeAt(key, v)];
  };
  if (loop) {
    const dir = mode('loopDir');
    bits.push(`loop=${mode('loopWrap')}${dir === 'pingpong' ? '+pingpong' : ''}`);
  }
  if ((cfg.splice ?? 0) > 0.5) bits.push(`splice=${mode('spliceMode')}`);
  // The fitted length is the one number a .fit() hides: the engine reports what 'auto' came to
  // in cycles, so the line says fit=32 and not fit=auto. A stretch fit says so.
  if (cfg.fit !== undefined && (cfg.splice ?? 0) <= 0.5) {
    const fitLen = res.fitCycles ?? cfg.fit;
    bits.push(`fit=${typeof fitLen === 'number' ? `${num(fitLen)}c` : fitLen}${mode('fitMode') === 'stretch' ? '+stretch' : ''}`);
  }
  if (stretch !== 1) bits.push(`stretch=${num(stretch)}${mode('stretchMode') === 'grain' ? '+grain' : ''}`);
  // Size and rate as the voice STARTS with them; both are live controls and may move under it.
  if (res.grain ?? ((cfg.grain ?? 0) > 0.5)) {
    bits.push(`grain=${num(res.grainSize ?? cfg.grainSize ?? CHANNEL_DEFAULTS.grainsize)}s@${num(res.grainRate ?? cfg.grainRate ?? CHANNEL_DEFAULTS.grainrate)}hz`);
  }
  if (cfg.vel !== undefined) bits.push(`vel=${num(cfg.vel)}`);
  if (cfg.note !== undefined) bits.push(`note=${num(cfg.note)}`);
  if (cfg.slice !== undefined) bits.push(`slice=${num(cfg.slice)}`);
  // The envelope as the voice gets it: seconds, .envscale() already applied - the engine reports
  // what it sent, and an engine that reports nothing gets the same product worked out here.
  const scale = Number.isFinite(cfg.envScale) ? cfg.envScale : 1;
  for (const [key, dflt] of [['attack', 0], ['decay', 0], ['sustain', 1], ['release', 0]]) {
    const v = res[key] ?? (cfg[key] === undefined ? undefined : key === 'sustain' ? cfg[key] : Math.max(0, cfg[key] * scale));
    if (v !== undefined && v !== dflt) bits.push(`${key}=${num(v)}${key === 'sustain' ? '' : 's'}`);
  }
  if (info?.skipped) {
    bits.push(`SILENT (${info.skipped})`);
    return bits.join(' ');
  }
  if (res.durSec !== undefined && cfg.secPerCycle > 0) {
    const audioCycles = res.durSec / cfg.secPerCycle;
    bits.push(`dur=${num(audioCycles, 3)}c/${num(eventCycles, 3)}c`);
    if (res.cut) bits.push('cut');
    else if (!loop && !res.grain && audioCycles < eventCycles - 1e-4) bits.push(`gap=${num(eventCycles - audioCycles, 3)}c`);
  }
  return bits.join(' ');
}

/** One synth note event. Params/LFOs/fx aren't here - they're streams, not per-event values. */
function formatNoteEvent(midiNote, vel) {
  return `note=${midiNote} vel=${num(vel)}${vel <= 0 ? ' SILENT (vel 0)' : ''}`;
}

/**
 * The shared clock: one Transport is owned by the host (web-app server) and read by every
 * Scheduler, so all tracks agree on where in the cycle grid "now" is. Tempo changes rebase
 * (baseSec/baseCycle move to the moment of change) so cycle position is continuous - no jump,
 * no re-trigger - and seconds<->cycles conversions stay piecewise-exact.
 *
 * setBpm accepts a number or any sampleable Sig; a signal tempo is polled and applied as a
 * stream of small rebases. BPM is interpreted as 4 beats per cycle (setBpm(120) -> 0.5 cps,
 * the historical default).
 */
export class Transport {
  constructor(getTime, { cps = 0.5, paused = false } = {}) {
    this.getTime = getTime;
    this.cps = cps;
    this._baseSec = getTime();
    this._baseCycle = 0;
    this._paused = paused;
    this._tempoSig = null;
    this._tempoTimer = null;
    this._rampTimer = null;
    // Fired after every effective tempo change (with the new cps). The host uses it to mirror
    // the tempo out to listeners beyond the schedulers - e.g. web-app forwards it to the
    // engine so VST-internal synced LFOs/delays follow setbpm (see server.js).
    this.onCpsChange = null;
    // Fired on every change of the clock's running state or phase that is NOT a tempo change:
    // 'start' (paused -> running), 'stop', 'rebase' (a running clock's phase moved - a song deck
    // taking the grid, a Link phase adoption). The host mirrors these to the engine's clock
    // outputs: MIDI clock's start/stop and its locate (see server.js's syncEngineClock).
    this.onStateChange = null;
    // The deck clocks riding this one (see DeckClock): told of every tempo change, phase move,
    // start and stop at the moment it happens, with the same `now` the move itself was made at.
    this._followers = new Set();
  }

  _announce(kind) {
    if (typeof this.onStateChange === 'function') this.onStateChange(kind);
  }

  cycleAt(sec) {
    if (this._paused) return this._baseCycle;
    return this._baseCycle + (sec - this._baseSec) * this.cps;
  }

  secAt(cycle) {
    return this._baseSec + (cycle - this._baseCycle) / this.cps;
  }

  get paused() {
    return this._paused;
  }

  /** Freeze the clock and rewind to cycle 0. Tempo (cps) survives; only position resets. */
  stop() {
    const wasRunning = !this._paused;
    this._paused = true;
    this._baseCycle = 0;
    this._baseSec = this.getTime();
    for (const f of this._followers) f._roomStop();
    if (wasRunning) this._announce('stop');
  }

  /**
   * Un-freeze: the clock advances again from wherever it sits (cycle 0 after stop()), reaching
   * that position at `atSec` (default: now). A start a little ahead of now is what lets whoever
   * starts it finish setting up first - the host's play-from-stop starts the clock a lookahead
   * ahead, once every track is set up. Until `atSec` the clock reads as negative time to its
   * start position; the schedulers open their windows only once it has got there (see
   * Scheduler#_tick), so nothing at the start position is ever handed to the engine already due.
   */
  start(atSec = this.getTime()) {
    if (!this._paused || !Number.isFinite(atSec)) return;
    this._baseSec = atSec;
    this._paused = false;
    for (const f of this._followers) f._roomStart();
    this._announce('start');
  }

  /**
   * Un-freeze with the grid's phase DEFINED by the caller: the clock resumes with `sec` sitting
   * at `cycle`. A DJ deck's first song does this - nothing else is on the clock, so the shared
   * cycle grid becomes that song's own bar grid, and everything joining later (the other deck's
   * song, an eval) quantizes onto its bars. Unlike start(), this rebases a clock that is
   * already running too, so the caller has to mean it.
   */
  startAt(sec, cycle = 0) {
    if (!Number.isFinite(sec) || !Number.isFinite(cycle)) return;
    const wasPaused = this._paused;
    const now = this.getTime();
    const before = this.cycleAt(now);
    this._baseSec = sec;
    this._baseCycle = cycle;
    this._paused = false;
    for (const f of this._followers) {
      if (wasPaused) f._roomStart();
      else f._roomShift(this.cycleAt(now) - before, now);
    }
    this._announce(wasPaused ? 'start' : 'rebase');
  }

  /**
   * Move a RUNNING clock's position by `delta` cycles, now, tempo untouched. This is a phase
   * jump - anything scheduled against the old position plays early or late by that much - so it
   * is for corrections the caller has decided are worth it: the host's Link follower trims
   * sub-tick drift with it silently, and adopts a session's bar phase with it once (announcing
   * that one itself, as a 'rebase', so the clock's mirrors relocate). A paused clock has no
   * phase to move.
   */
  shiftCycles(delta) {
    if (!Number.isFinite(delta) || delta === 0 || this._paused) return;
    const now = this.getTime();
    this._baseCycle = this.cycleAt(now) + delta;
    this._baseSec = now;
    for (const f of this._followers) f._roomShift(delta, now);
  }

  // `now` is for a follower re-rating itself at the very moment its room did (see DeckClock):
  // a rebase made a few microseconds later would run those microseconds at the old tempo, and a
  // tempo ramp is thirty of these a second.
  setCps(cps, now = this.getTime()) {
    if (!(cps > 0) || !Number.isFinite(cps)) return; // ignore junk (a tempo signal mid-rest, 0, NaN)
    if (cps === this.cps) return;
    this._baseCycle = this.cycleAt(now);
    this._baseSec = now;
    this.cps = cps;
    for (const f of this._followers) f._roomTempo(now);
    if (typeof this.onCpsChange === 'function') this.onCpsChange(cps);
  }

  /**
   * Migrate the tempo: glide cps to `targetCps` over `seconds` (0 = instant). Applied as a
   * stream of small setCps rebases every POLL_INTERVAL_MS - exactly how tempo signals are
   * applied - so cycle position is the exact integral of the piecewise tempo and stays
   * continuous the whole way (nothing jumps, nothing re-triggers). Linear in cps (= linear in
   * bpm, a pitch-fader ride). Cancels any tempo signal; setBpm/setCps in turn cancel the ramp.
   */
  rampCps(targetCps, seconds = 0) {
    if (!(targetCps > 0) || !Number.isFinite(targetCps)) return;
    this._clearRamp();
    if (this._tempoTimer) {
      clearInterval(this._tempoTimer);
      this._tempoTimer = null;
      this._tempoSig = null;
    }
    if (!(seconds > 0)) {
      this.setCps(targetCps);
      return;
    }
    const fromCps = this.cps;
    const t0 = this.getTime();
    this._rampTimer = setInterval(() => {
      const u = Math.min(1, (this.getTime() - t0) / seconds);
      this.setCps(fromCps + (targetCps - fromCps) * u);
      if (u >= 1) this._clearRamp();
    }, POLL_INTERVAL_MS);
  }

  /** rampCps in bpm terms (4 beats per cycle, like setBpm). */
  rampBpm(bpm, seconds = 0) {
    this.rampCps(bpm / 240, seconds);
  }

  _clearRamp() {
    if (this._rampTimer) {
      clearInterval(this._rampTimer);
      this._rampTimer = null;
    }
  }

  /** @param {number | import('./signal.mjs').Sig} bpm - beats per minute, 4 beats per cycle. */
  setBpm(bpm) {
    this._clearRamp();
    if (this._tempoTimer) {
      clearInterval(this._tempoTimer);
      this._tempoTimer = null;
    }
    if (typeof bpm === 'number') {
      this._tempoSig = null;
      this.setCps(bpm / 240);
      return;
    }
    if (typeof bpm?.sample !== 'function') {
      throw new Error('[transport] setbpm() takes a number or a signal (mini string / LFO / pattern)');
    }
    if (bpm.envIR) throw new Error("[transport] setbpm() can't take an env() - it has no JS-side value");
    this._tempoSig = bpm;
    const apply = () => {
      const now = this.getTime();
      const v = this._tempoSig.sample(now, this.cps, this.cycleAt(now));
      if (typeof v === 'number') this.setCps(v / 240);
    };
    apply(); // throws (to the caller, at eval time) if the signal can't be sampled at all
    this._tempoTimer = setInterval(() => {
      try {
        apply();
      } catch (err) {
        // Same lazy-throw hazard as Scheduler#_tick: never let a tempo signal's error escape
        // the timer and kill the host. Hold the current tempo and stop polling.
        clearInterval(this._tempoTimer);
        this._tempoTimer = null;
        // eslint-disable-next-line no-console
        console.error(`[transport] tempo signal threw - holding ${this.cps * 240} bpm: ${err.message ?? err}`);
      }
    }, POLL_INTERVAL_MS);
  }

  /** Plain-data view for clients that mirror the clock (the editor's playback highlighting). */
  snapshot() {
    return { cps: this.cps, baseSec: this._baseSec, baseCycle: this._baseCycle, paused: this._paused };
  }

  dispose() {
    if (this._tempoTimer) clearInterval(this._tempoTimer);
    this._tempoTimer = null;
    this._clearRamp();
  }
}

/**
 * A deck's own clock. Every Scheduler on the deck reads this in the shared Transport's place, so
 * the deck has a tempo and a position of its own - which is what lets it be nudged, jogged and
 * run unsynced, like a deck playing a file.
 *
 * It rides a ROOM clock (the shared Transport). Synced, its tempo is the room's and every move
 * the room makes - a tempo change, a phase trim, a rebase - is made here too, at the same
 * instant, so the deck keeps whatever place it had against the room. Unsynced, its tempo is its
 * own (`setFreeBpm`, what the deck's setbpm() declared, times `setFreeMult`, the deck's tempo
 * fader) and the room's moves pass it by. Either way the momentary bend rides on top
 * (`setBend`: the nudge and the platter), and `jog` steps the position.
 *
 * Running state is the room's: it starts on the room's position when the room starts, and stops
 * with it. `align()` puts it back on the room's position at any other time - a deck starting to
 * play under a room that is already running.
 *
 * Its tempo is derived, so setCps/setBpm/rampCps are not for the host to call on it.
 */
export class DeckClock extends Transport {
  constructor(room) {
    super(room.getTime, { cps: room.cps, paused: true });
    this.room = room;
    this.synced = true;
    this.bend = 0;
    this.freeMult = 1;
    this._freeCps = room.cps;
    this._freeSig = null;
    this._freeTimer = null;
    room._followers.add(this);
    this.align();
  }

  /** The tempo before the momentary bend: the room's when synced, the deck's own otherwise. */
  get baseCps() {
    return this.synced ? this.room.cps : this._freeCps * this.freeMult;
  }

  _retarget(now = this.getTime()) {
    super.setCps(this.baseCps * (1 + this.bend), now);
  }

  setSync(on) {
    this.synced = !!on;
    this._retarget();
  }

  /** The momentary rate offset as a fraction (0.04 = 4% fast). Position moved by it stays moved. */
  setBend(frac) {
    this.bend = Number.isFinite(frac) ? frac : 0;
    this._retarget();
  }

  setFreeMult(mult) {
    if (!(mult > 0) || !Number.isFinite(mult)) return;
    this.freeMult = mult;
    this._retarget();
  }

  /** The deck's own tempo: a number, or any sampleable Sig (polled, as Transport#setBpm polls). */
  setFreeBpm(bpm) {
    if (this._freeTimer) clearInterval(this._freeTimer);
    this._freeTimer = null;
    this._freeSig = null;
    if (typeof bpm === 'number') {
      if (bpm > 0 && Number.isFinite(bpm)) this._freeCps = bpm / 240;
      this._retarget();
      return;
    }
    if (typeof bpm?.sample !== 'function' || bpm.envIR) return; // the eval's own setbpm said why
    this._freeSig = bpm;
    const apply = () => {
      const now = this.getTime();
      const v = this._freeSig.sample(now, this.cps, this.cycleAt(now));
      if (typeof v === 'number' && v > 0) {
        this._freeCps = v / 240;
        this._retarget(now);
      }
    };
    const poll = () => {
      try {
        apply();
      } catch {
        clearInterval(this._freeTimer); // hold the tempo it had (see Transport#setBpm)
        this._freeTimer = null;
      }
    };
    poll();
    if (this._freeSig) this._freeTimer = setInterval(poll, POLL_INTERVAL_MS);
  }

  /** Step the position by `delta` cycles, now. Announced as a 'rebase': the clock's mirrors relocate. */
  jog(delta) {
    if (!Number.isFinite(delta) || delta === 0 || this._paused) return;
    this.shiftCycles(delta);
    this._announce('rebase');
  }

  /** How far ahead of the room this clock sits, in cycles. */
  get offset() {
    const now = this.getTime();
    return this.cycleAt(now) - this.room.cycleAt(now);
  }

  /** Does anything reading this clock get a different answer than it would from the room? */
  get deviates() {
    return !this.synced || this.bend !== 0 || Math.abs(this.offset) > 1e-9;
  }

  /** Take the room's position and running state, exactly. Tempo and bend are untouched. */
  align() {
    const room = this.room;
    const now = this.getTime();
    this._paused = room._paused;
    if (room._paused || this.cps === room.cps || room._baseSec > now) {
      // The same line through the same point: at one tempo the two clocks read identically from
      // here on, and a start still ahead of now is met at the instant it happens.
      this._baseSec = room._baseSec;
      this._baseCycle = room._baseCycle;
    } else {
      this._baseSec = now;
      this._baseCycle = room.cycleAt(now);
    }
  }

  // Quietly: the room announces its own tempo change, and that announcement is for every clock
  // riding it - a second one from here would have the host mirror each ramp step twice.
  _roomTempo(now) {
    if (!this.synced) return;
    const told = this.onCpsChange;
    this.onCpsChange = null;
    try {
      this._retarget(now);
    } finally {
      this.onCpsChange = told;
    }
  }

  _roomShift(delta, now) {
    if (!this.synced || this._paused) return;
    this._baseCycle = this.cycleAt(now) + delta;
    this._baseSec = now;
  }

  _roomStart() {
    this.align();
  }

  _roomStop() {
    this._paused = true;
    this._baseCycle = 0;
    this._baseSec = this.getTime();
  }

  snapshot() {
    return { ...super.snapshot(), synced: this.synced, bend: this.bend };
  }

  dispose() {
    super.dispose();
    if (this._freeTimer) clearInterval(this._freeTimer);
    this._freeTimer = null;
    this.room._followers.delete(this);
  }
}

/** The name an expression's input `i` is fed under, on the same slot as the control it belongs to. */
/**
 * Marks `step: 1` on every input the tree reads only inside what a .smooth() lags: the engine then
 * feeds it a polled value as a step rather than through its usual short ramp, so the smooth's own
 * time is the only glide and smooth(0) is a step. An input also read outside one keeps its ramp.
 */
export function markStepped(tree) {
  const inside = new Map(); // input index -> whether every reading of it is under a smooth
  const look = (node, under) => {
    if (node.k === 'in') {
      if (node.source == null) inside.set(node.i, (inside.get(node.i) ?? true) && under);
      return;
    }
    (node.a ?? []).forEach((child, j) => look(child, under || (node.k === 'fn' && node.op === 'smooth' && j === 0)));
  };
  look(tree, false);
  const mark = (node) => {
    if (node.k === 'in') return inside.get(node.i) ? { ...node, step: 1 } : node;
    return Array.isArray(node.a) ? { ...node, a: node.a.map(mark) } : node;
  };
  return mark(tree);
}

export function leafName(i, name) {
  return `~${i}~${name}`;
}

function exprHasAudio(node) {
  // An envelope follower's level is as engine-only as the audio it follows.
  if (node.k === 'src' || (node.k === 'fn' && node.op === 'env')) return true;
  return Array.isArray(node.a) && node.a.some(exprHasAudio);
}

/**
 * One cycle of a pattern as a list: the [start, end, value] triples of its steps within the cycle,
 * a rest or a non-number left out. With no steps to read, the value at `atSec` over the whole
 * cycle. A cycle with nothing in it is [] - every band at 0.
 */
export function cycleList(sig, cycle, atSec, cps) {
  const out = [];
  if (typeof sig.stepsForCycle === 'function') {
    for (const st of sig.stepsForCycle(cycle) ?? []) {
      if (st.value == null) continue;
      const v = typeof st.value === 'number' ? st.value : Number(st.value);
      if (!Number.isFinite(v)) continue;
      const start = Math.max(0, st.start);
      const end = Math.min(1, st.end);
      if (end > start) out.push(start, end, v);
    }
    return out;
  }
  const v = sig.sample(atSec, cps, cycle);
  const n = typeof v === 'number' ? v : Number(v);
  if (v != null && Number.isFinite(n)) out.push(0, 1, n);
  return out;
}

const warnedScales = new Set();

/**
 * What a scale control's text names, as `{ list, kind }` - the list [root, period, interval...]
 * and `kind` 'scale' or 'notes' - or null. In this order: a scale name ("F minor", "c3 31edo");
 * else a chord name ("Cm9"); else two or more notes ("c eb g bb", "60 63 67"), the chord or the
 * notes rooted on their lowest note (harmony.mjs's pitchSetScale). Whole numbers that read as
 * MIDI notes are notes before they are a tuning's ratios (see readsAsMidiNotes). `err` is told why
 * a text is none of them.
 */
function scaleTextList(name, err = null) {
  const text = String(name).trim();
  const asSet = () => {
    const set = pitchSetScale(text);
    return set ? { list: [set.rootMidi, set.period, ...set.intervals], kind: 'notes' } : null;
  };
  if (readsAsMidiNotes(text)) return asSet();
  try {
    const { rootMidi, intervals, period } = parseScaleName(text);
    return { list: [rootMidi, period, ...intervals], kind: 'scale' };
  } catch (e) {
    const set = asSet();
    if (!set && err) err.message = e.message ?? String(e);
    return set;
  }
}

/**
 * A scale name - or a chord name, or a list of notes (see scaleTextList) - as a list, [root,
 * period, interval...], or null, said once, for one that is none of them.
 */
export function scaleList(name, who = '') {
  const err = {};
  const found = scaleTextList(name, err);
  if (found) return found.list;
  if (who === null) return null; // only asking
  const key = `${who}|${name}`;
  if (!warnedScales.has(key)) {
    warnedScales.add(key);
    const why = err.message ?? `"${String(name).trim()}" is not a scale`;
    warnPattern(`[scheduler] ${who ? `track "${who}": ` : ''}${why}, nor a chord or a list of notes - the device stays on the scale it had.`);
  }
  return null;
}

/**
 * One cycle's degrees (see Scheduler#_pollListParams) as the part of a scale `list` they pick:
 * [root, period, interval...] with only the intervals of those degrees. 0-based; any whole number
 * wraps round the scale's length, so 7 in a seven-note scale is degree 0 again (the bands are on
 * every octave already); each degree once. `values` naming none leaves the whole scale.
 */
export function degreesOfScale(list, values) {
  const picked = degreesPicked(list, values);
  if (!picked.length) return list;
  const [root, period, ...intervals] = list;
  return [root, period, ...picked.map((d) => intervals[d])];
}

/** The degrees of scale `list` that `values` pick, wrapped, each once, in order (see degreesOfScale). */
export function degreesPicked(list, values) {
  const size = list.length - 2;
  if (!(size > 0)) return [];
  const picked = new Set();
  for (const v of values ?? []) {
    const d = typeof v === 'number' ? v : Number(v);
    if (!Number.isInteger(d)) continue;
    picked.add(((d % size) + size) % size);
  }
  return [...picked].sort((a, b) => a - b);
}

/** Whether a `.param()` name is Degrees (see Scheduler#_degreesEntry), in any case. */
export function isDegreesName(name) {
  return typeof name === 'string' && name.trim().toLowerCase() === 'degrees';
}

/** The values one cycle of a list control's pattern holds, in order (see cycleList). */
function cycleValues(sig, cycle, atSec, cps) {
  const triples = cycleList(sig, cycle, atSec, cps);
  const out = [];
  for (let i = 2; i < triples.length; i += 3) out.push(triples[i]);
  return out;
}

// Steps walked as a look ahead that sends nothing (the note gate's): a control a step reads on the
// way is not heard there (see motion.mjs's withoutHearing). Each step is still handed over inside
// the walk, so a binding the walk holds around it (see _songSteps) holds for the caller too.
function* unheardSteps(steps) {
  const it = steps[Symbol.iterator]();
  for (;;) {
    const r = withoutHearing(() => it.next());
    if (r.done) return;
    yield r.value;
  }
}

// How the scheduler reads a patterned LFO rate (see _scheduleRateChanges).
const RATE_READS = { exact: true };

export class Scheduler {
  constructor(engine, { cps = 0.5, trackId = 'default', label = null, transport = null, deck = 'a' } = {}) {
    this.engine = engine;
    // Which performance deck this track plays on: named definitions (presets, grooves) are read
    // from that deck's own (see rolls.mjs). Complete-mix moves a promoted track to 'a'.
    this.deck = deck;
    this.transport = transport ?? new Transport(() => engine.getTime(), { cps });
    this.trackId = trackId;
    this.label = label ?? trackId; // what user-facing lines call this track (trackId may be an opaque engine id)
    this.pattern = null;
    this._songClock = null; // the deck's ArrangeClock, or null: the song is the transport (see setSongClock)
    this._scheduledUntilCycle = 0;
    this._timer = null;
    this._running = false;
    this._activeModulators = new Map(); // "slot name" -> { slot, name, sig, kind: 'lfo'|'env'|'cc', dynamic }
    this._midiRouted = false; // live midikeys() route currently held engine-side
    // Channel controls set by the previous pattern, so a re-eval that drops one snaps it back to
    // its default. Seeded with every known control (not []) because the engine track outlives this
    // Scheduler: a label removed and re-added (or muted then unmuted) gets a fresh Scheduler on a
    // synth still holding the old pattern's gain/pan/dry/out, so the first setPattern must reset any
    // control the new pattern doesn't set - e.g. a track that had .bsend() (dry=0) coming back must
    // return to dry=1. Same reasoning as clearing all trailing fx slots rather than diffing.
    this._prevChannelNames = Object.keys(CHANNEL_DEFAULTS);
    // Plugin parameters the pattern is driving right now, as "slot:name" - each one held in the
    // engine (see holdParam) since its first value, so that when the pattern stops saying anything
    // about it the engine can put it back where it was (releaseParam). A parameter stops being
    // spoken for when its signal answers null - the off side of a .when() that alone sets it - or
    // when an eval drops the call, and either way the plugin should sound as if the call were
    // never there, rather than parked wherever it was last sent.
    this._heldParams = new Set();
    // What each list control was last sent (see _pollListParams): "slot:id" -> { epoch, text }.
    this._sentLists = new Map();
    // The scale each slot's device was last worked out to be on, for its window (see scaleInEffect).
    this._scalesInEffect = new Map();
    this._sentAudioInjects = new Map(); // fx slot -> audioRouteKey last wired, for diffing and teardown
    this._sentExprs = new Map();        // "slot:name" -> JSON of the expression last sent (see _expanded)
    this._sentExprRefs = new Map();     // "slot:name" -> what its audio sources resolved to when sent
    this.audioReads = [];               // bare names the last pattern reads as audio (see bus-shadow.mjs)
    this._adoptedExprs = false;         // whether the expressions the engine already held have been read in
    this._warnedNoExprs = false;        // the "this engine cannot evaluate expressions" warning, once
    this._expandedFor = null;           // the pattern _expandedCache was worked out for
    this._expandedCache = null;
    this._sentInputRoute = null; // audioRouteKey of the head audio input last wired (null: none, or MIDI)
    this._prevMidiInjectSlots = new Set(); // fx slots the previous pattern MIDI-injected (named sources)
    this._prevTriggerSlots = new Set(); // fx slots whose Trigger the previous pattern set
    this._prevInputSource = null; // live head input (midi()/audio() source) the previous pattern held
    this._busRouted = false; // track output currently diverted to a named bus (see Sig#bus)
    this._sentBusSends = null; // bus sends as last resolved and pushed, for diffing (see _syncBusSends)
    this._appliedStates = new Map(); // "slot:pluginId" -> state string already sent (see setPattern)
    this._statePending = new Map(); // same key -> the push the engine has not answered for yet (see holdPluginState)
    this._stateKnown = new Set(); // same keys, where the plugin is KNOWN to hold that state (see knownStates)
    // "pluginId\0presetName" -> a program auto-pin captured OUT of that plugin which the code does
    // not carry yet. A capture reaches the buffer through the editor's poll, a few hundred ms after
    // it was taken, and in that gap the preset's definition still describes the sound as it was
    // BEFORE the tweak. Pushing that is what made a chain edit "reset everything": dropping or
    // reordering an .fx() reopens every plugin from there on, each one then has to be given a
    // program, and the only one on offer was the stale one. Keyed by the preset the tweak belongs
    // to rather than by slot - the slot is only where the plugin sits today (see noteCapturedPreset).
    this._capturedPresets = new Map();
    this._livePresets = new Map(); // slot -> preset name currently sounding (auto-pin writes into it)
    this._presetWarned = new Set(); // "slot name" already complained about, so a bad name says it once
    this._earlyShiftWarned = false; // an over-early nudge says so once, not once per event
    this._bendWarned = false; // ...and a bend past the plugin's range, likewise once
    // Held notes whose pitch keeps moving (a step's livePitch, see Sig#intone): id -> what the poll
    // needs to send each one its pitch again while it sounds (see _pollLivePitches).
    this._livePitches = new Map();
    this._noteId = 0;
    this._presetHold = new Map(); // slot -> preset the editor is holding it on (see holdPreset)
    this._stateHold = new Set(); // slots being edited by hand right now (see holdPluginState)
    this._channelHold = new Map(); // channel control -> value a mixer control is holding it at (see holdChannel)
    this._handParams = new Set(); // "slot:name" (lower-cased) of device controls set by hand (see takeParamByHand)
    this._heldSteady = new Map(); // "slot:name" -> whether the engine was last told its value is steady (see holdParam)
  }

  /**
   * A device control turned in its window: the poll stops sending the code's value for it, so the
   * one set by hand stays. Lasts until the next pattern, which is the code the window has written
   * the new value into. `names` are the control's spellings (its id and its display name), since
   * the pattern may name it by either.
   */
  takeParamByHand(slot, names) {
    const want = new Set(names.filter((n) => n != null).map((n) => String(n).trim().toLowerCase()));
    // A pattern keeps the control: a hand in a plugin's own window can reach one, and the engine
    // leaves it mapped to the pattern (see the desktop's takeHand).
    for (const [key, steady] of this._heldSteady) {
      const [s, name] = splitHeldKey(key);
      if (!steady && s === Number(slot) && want.has(String(name).trim().toLowerCase())) return false;
    }
    for (const name of want) this._handParams.add(`${slot}:${name}`);
    return true;
  }

  /** Gives a control taken by hand back to the code: the poll sets it again from the next tick. */
  releaseParamByHand(slot, names) {
    for (const name of names) if (name != null) this._handParams.delete(`${slot}:${String(name).trim().toLowerCase()}`);
    for (const name of names) if (name != null) this.engine.releaseParamHands?.(this.trackId, slot, name);
  }

  /**
   * Holds one channel-strip control (gain/postgain/pan/width/bassmono/out/dry) at a value while a mixer
   * control is being dragged. `value` null releases it back to the pattern. Returns the reason it
   * couldn't be taken, or null.
   *
   * This is what makes the mixer's faders mixable. A fader writes `.postgain(x)` into the code, and
   * the code only *sounds* once it is evaluated - so without a hold, riding a fader is silent
   * until you let go and the debounced eval lands. The engine side is already continuous (the
   * track SynthDef lags these controls, and _pollGenericParams re-sends them every tick), so all
   * a hold has to do is put the fader's value where the pattern's would have gone. Nothing else
   * stops: the notes play, every other control and every other track carry on.
   *
   * The value REPLACES the pattern's rather than scaling it. Every .postgain() on a track composes
   * into one output gain (see multiplyGain), so there is no separate trim factor to scale -
   * the fader's number IS the whole control, which is what it already shows.
   *
   * A control driven by a Tier-2 modulator is refused. Those don't go through the poll at all -
   * the engine runs them as a persistent synth on a control bus MAPPED onto this control, and a
   * scalar set would unmap the bus and silently kill the modulator until the next eval. The
   * caller falls back to writing the code (see the web app's mixer), which re-establishes the
   * modulator with new bounds instead of destroying it.
   */
  holdChannel(name, value) {
    if (value == null) {
      if (!this._channelHold.delete(name)) return null;
      // The poll only re-sends controls the pattern actually carries, so releasing a hold on one
      // it doesn't (a block with no .pan(), or a lease that expired without an eval behind it)
      // would leave the track pinned at the held value forever. Put it back by hand.
      if (!(name in (this.pattern?.channel ?? {}))) {
        this.engine.setParam(this.trackId, CHANNEL_SLOT, name, channelNeutral(name),
          this.engine.getTime() + DEFAULT_LOOKAHEAD_SEC);
      }
      return null;
    }
    if (channelDefault(name) === undefined) return `"${name}" is not a channel control`;
    const sig = this.pattern?.channel?.[name];
    if (sig && (sig.lfoIR || sig.envIR || sig.ccIR)) {
      return `${name} is driven by a native modulator (env/lfo/midicc/osc) - edit the code instead`;
    }
    this._channelHold.set(name, value);
    return null;
  }

  /**
   * Holds one chain slot on a named preset - and loads it now, so you hear what you are editing.
   * `name` null releases the slot back to its pattern.
   *
   * This is what makes editing a patterned preset possible at all. A preset is edited by turning
   * the plugin's own knobs while it is loaded, and `.preset("<a b>")` changes which one is loaded
   * every cycle - so without a hold, "pick a, turn a knob" lands the knob in whichever preset the
   * pattern happened to be on, and a and b drift together instead of apart. The editor holds the
   * slot for as long as its preset panel is open. Only this slot stops swapping: the notes, the
   * other slots and every other track carry on.
   */
  holdPreset(slot, name, { force = false } = {}) {
    if (name == null) {
      this._presetHold.delete(slot);
      return null;
    }
    this._presetHold.set(slot, name);
    // A plugin being edited by hand holds a program nothing else has yet, so loading anything over
    // it would throw that edit away (see holdPluginState). The panel still takes the slot - it is
    // the preset the knobs belong to - it just doesn't reload it here. `force` is the one thing
    // that gets through: picking a preset in the panel is a deliberate "let me hear this one", and
    // the server captures what your hands did before it asks (see its /api/presetHold route).
    if (this._stateHold.has(slot) && !force) return null;
    const nowSec = this.engine.getTime();
    const why = this._applyPreset(slot, name, nowSec);
    // Loaded, so it is what the slot is on from now until the pattern's next swap, and what a
    // capture taken after the hold is let go belongs to. A slot held by hand has nothing else to
    // say so: the pattern queues nothing for it (see _schedulePresetSwaps), and a preset picked
    // in its window would otherwise leave livePreset naming the one it was on when the window
    // opened.
    if (!why) {
      const queue = this._presetQueue(slot).filter((e) => e.atSec > nowSec);
      this._livePresets.set(slot, [{ atSec: nowSec, name }, ...queue]);
    }
    return why;
  }

  /**
   * Freezes (or thaws) one chain slot's plugin PROGRAM while it is being edited by hand.
   *
   * A plugin whose own window you are turning knobs in holds a sound that nothing else has yet:
   * not this pattern, not the preset store, not the buffer. Every whole-program push into that
   * slot meanwhile - a `.preset("<a b>")` swap coming round, a pinned `{ state }` re-sent by an
   * eval - overwrites what you just did with a program that is now out of date, and auto-pin's
   * capture lands a moment later and puts yours back: the slot audibly flips to the old sound for
   * a cycle and then to the new one. So while a slot is frozen, whole-program pushes are simply
   * not made. Nothing else stops: the notes play, the params modulate, the rest of the chain and
   * every other track carry on, and this slot keeps sounding exactly as your hands left it.
   *
   * Who freezes and what thaws them is the server's business (see its hand-editing section): a
   * slot taken over by hand until the code is touched again, and a capture not yet in the code.
   */
  holdPluginState(slot, on) {
    if (!on) {
      this._stateHold.delete(slot);
      return;
    }
    if (this._stateHold.has(slot)) return; // already frozen - freezing again cancels nothing new
    this._stateHold.add(slot);
    // Swaps are SENT up to a lookahead before their onset and wait engine-side, so the one due in
    // the next moment was already on its way when your hands reached the plugin. Not cancelling it
    // is the difference between "the pattern stops swapping" and "the pattern stops swapping after
    // one more swap" - which is the whole symptom, just later (see OscEngine#cancelPluginState).
    if (typeof this.engine.cancelPluginState === 'function') {
      this.engine.cancelPluginState(this.trackId, slot);
    }
    // A cancelled swap never reached the plugin, so what _appliedStates believes about it is now a
    // guess - forget it, or the slot can be left sounding a program the cache thinks it already
    // loaded. But ONLY a push the engine has not answered for (see _noteStatePush): one it has
    // confirmed is not a guess, and forgetting it makes the first swap after the thaw re-load the
    // very program the plugin is holding. A load resets the plugin's voices, and a constant
    // `.preset("sub")` comes round every cycle - so looking at a plugin's window and clicking back
    // into the code silenced a note held across the next bar line, until that track's next onset.
    for (const key of [...this._statePending.keys()]) {
      if (key.startsWith(`${slot}:`)) this._forgetState(key);
    }
  }

  /**
   * Makes the next push into a slot unconditional: what its plugin holds is no longer what was
   * last sent. The server calls this for a hand edit that never reached the code, which is the one
   * thaw that owes the pattern its program back.
   */
  forgetAppliedState(slot) {
    for (const key of [...this._appliedStates.keys()]) {
      if (key.startsWith(`${slot}:`)) this._forgetState(key);
    }
  }

  _forgetState(key) {
    this._appliedStates.delete(key);
    this._statePending.delete(key);
    this._stateKnown.delete(key);
  }

  /**
   * The programs this track's plugins are KNOWN to hold, as "slot:pluginId" -> state: the pushes
   * the engine said landed, and the states read out of a plugin (markStateApplied). The host
   * carries them over to the Scheduler it builds for the same engine track next (a solo toggle
   * rebuilds every track it brings back), so a preset that has not changed is not loaded again -
   * a load resets the plugin's voices, and re-chews a big program.
   *
   * Left out on purpose, so the next Scheduler sends them again: a push the engine has not
   * answered for, one it said did not land (a cold open that timed out would otherwise be
   * trusted for good), one from an engine that never answers, and a slot being edited by hand,
   * whose plugin holds something newer than what was sent.
   */
  knownStates() {
    const out = new Map();
    for (const [key, state] of this._appliedStates) {
      if (!this._stateKnown.has(key) || this._statePending.has(key)) continue;
      if (this._stateHold.has(Number(key.slice(0, key.indexOf(':'))))) continue;
      out.set(key, state);
    }
    return out;
  }

  /**
   * Takes over what an earlier Scheduler of this engine track knew (see knownStates). Called
   * before the first setPattern, and only by a host that knows the track's plugins have not been
   * reopened in between: same engine, same track, nothing destroyed. A slot whose plugin the new
   * pattern changes drops its entry in setPattern, like any other replaced plugin.
   */
  adoptKnownStates(states) {
    for (const [key, state] of states ?? []) {
      if (this._appliedStates.has(key)) continue; // this Scheduler's own record is newer
      this._appliedStates.set(key, state);
      this._stateKnown.add(key);
    }
  }

  // Records one program as sent. It counts as loaded from here - a swap is sent a lookahead early
  // and the next eval must not send it twice - but it is only KNOWN to be once the engine says how
  // the load ended (`landed`, see OscEngine#setPluginState). An engine that never says leaves
  // every push in doubt, which is the cautious reading: a freeze forgets it.
  _noteStatePush(key, state, landed) {
    this._appliedStates.set(key, state);
    this._stateKnown.delete(key);
    const push = {};
    this._statePending.set(key, push);
    if (typeof landed?.then !== 'function') return;
    landed.then((ok) => {
      if (this._statePending.get(key) !== push) return;
      this._statePending.delete(key);
      if (ok === true) this._stateKnown.add(key); // only a load the engine says is IN is known
    });
  }

  /**
   * Which named preset is loaded in a chain slot right now, or null. Auto-pin asks: a state
   * captured out of a plugin that a .preset() pattern is driving belongs in THAT preset's
   * definition, not in the slot's `{ state }` argument - where the next swap would overwrite it.
   */
  livePreset(slot) {
    // A held slot is on its preset no matter what the pattern would be playing - which is the
    // point: a knob turned while the panel holds `a` belongs to `a`.
    if (this._presetHold.has(slot)) return this._presetHold.get(slot);
    const queue = this._presetQueue(slot);
    return queue[0] && queue[0].atSec <= this.engine.getTime() ? queue[0].name : null;
  }

  // One slot's queue of scheduled swaps, with everything now in the past dropped except the one
  // still sounding. Swaps are SCHEDULED up to a lookahead ahead of the sound, so "which one is
  // playing" can't be the last one queued - for ~150ms that is the next one - and the queue has to
  // be walked rather than replaced. Pruned on BOTH sides, because the only reader is a plugin-edit
  // gesture: a set that plays for an hour and is never touched would otherwise pile up a swap per
  // cycle per slot with nothing ever taking them off.
  _presetQueue(slot) {
    const queue = this._livePresets.get(slot) ?? [];
    const nowSec = this.engine.getTime();
    while (queue.length > 1 && queue[1].atSec <= nowSec) queue.shift();
    return queue;
  }

  /** Every control signal the pattern carries: plugin params by slot, channel strip as slot -1. */
  _controlEntries(sig) {
    return [
      ...Object.values(sig.paramSignals)
        // Degrees on a device tuned to a scale is read with the scale, never sent as a control
        // (see _degreesEntry): not polled, held or run as a modulator.
        .filter(({ slot, name }) => !(isDegreesName(name) && deviceTakesScale(slot === 0 ? sig.instrument : sig.fxChain?.[slot - 1])))
        .map(({ slot, name, sig: s, notes }) => (notes ? { slot, name, sig: s, notes } : { slot, name, sig: s })),
      ...Object.entries(this._channelSigs(sig)).map(([name, s]) => ({ slot: CHANNEL_SLOT, name, sig: s })),
    ];
  }

  /**
   * The control entries as the engine is sent them. A control whose value is an expression
   * (audio in it, or modulators combined - see signal.mjs's Expressions) becomes the expression
   * itself, sent once with setParamExpr, plus one ordinary entry per input under the input's own
   * name (leafName): each input is then polled, or run as a native modulator, exactly as a control
   * of its own would be, and the engine adds them up. Worked out once per pattern.
   */
  /**
   * How control `c`'s values in units reach it, null when they are plain positions, or false when
   * they cannot (said once): a unit of another kind, or a control that has no unit.
   */
  _unitConversion(sig, c) {
    if (c.slot === CHANNEL_SLOT || typeof c.name !== 'string') return null;
    const unit = c.sig?.unit;
    const device = c.slot === 0 ? sig.instrument : sig.fxChain?.[c.slot - 1];
    const spec = deviceParamSpec(typeof device === 'string' ? device : null, c.name);
    if (!spec) return null; // a plugin: a mapping file is what gives its numbers units
    if (!unit) {
      // A knob or slider drawn over the control's range reads in the control's own units: 600 on a
      // cutoff is 600 Hz, where a bare 600 would be a position (see widgets.mjs's rangedWidget).
      if (c.sig?.ownUnits && unitOf(spec.unit)) return { spec, divide: 1 };
      // A count's number is the count (see units.mjs's isCountSpec): the engine reads a value sent
      // to it as one, and anything the engine runs - a modulator, an expression - is converted to
      // the position it drives the control at, as a value in units is.
      if (isCountSpec(spec)) return { spec, divide: 1, count: true };
      // A note on a control in hertz is that note's frequency.
      return takesHz(spec) ? { spec, divide: 1, notes: true } : null;
    }
    // A division of the beat on a switch is the option's label, sent as written.
    if (unit === BEATS && spec.options) return null;
    const conv = unitConversion(spec, unit);
    if (typeof conv === 'object') return conv;
    const key = `${c.slot}:${c.name}:${unit}`;
    if (!this._warnedUnits) this._warnedUnits = new Set();
    if (!this._warnedUnits.has(key)) {
      this._warnedUnits.add(key);
      warnPattern(`[scheduler] "${c.name}" on ${device} can't take a value in ${unit}: ${conv}. It is left where it was; everything else on ${this.label ?? this.trackId} plays.`);
    }
    return false;
  }

  /** The seconds one beat lasts at the tempo, as a signal: the input a value in beats is scaled by. */
  _perBeatSig() {
    if (!this._perBeat) this._perBeat = new Sig((t, cps) => secondsPerBeat(cps ?? this.transport.cps));
    return this._perBeat;
  }

  _expanded(sig) {
    if (this._expandedFor === sig && this._expandedCache) return this._expandedCache;
    const entries = [];
    const exprs = new Map();
    const canEval = typeof this.engine.setParamExpr === 'function';
    for (const raw of this._controlEntries(sig)) {
      // A value in units ("3x", sine.range("1x", "8x")) reaches the control as its position: a
      // plain value converted as it is sent, anything the engine runs - a modulator, an expression
      // - as an expression with the conversion at its root (see units.mjs).
      const conv = this._unitConversion(sig, raw);
      if (conv === false) continue;
      const engineSide = Boolean(paramExpr(raw.sig) || raw.sig.lfoIR || raw.sig.envIR || raw.sig.ccIR);
      // A note pattern's numbers are MIDI notes (note("<c4 c5>")), each one its frequency here.
      // Anything else holds a note only as a name; its numbers stay positions.
      const midi = Boolean(conv?.notes) && raw.sig.pitchKind === 'note';
      let c = raw;
      if (conv?.notes) {
        if (!engineSide && (raw.sig.stepsForCycle || midi)) {
          c = { ...raw, sig: raw.sig.mapValue((v) => {
            if (typeof v === 'number') return midi ? unitPosition(conv, midiHz(v)) : v;
            const hz = noteHz(v);
            return hz == null ? v : unitPosition(conv, hz);
          }) };
        }
      } else if (conv && !conv.count) {
        // Beats are seconds at the tempo of the moment each value is sent (see units.mjs).
        const mapped = raw.sig.mapValue((v) => unitPosition(conv, v, this.transport.cps));
        // A control drawn in the code is followed as it moves, converted or not (see steadyValue).
        if (raw.sig.widgetLive) mapped.widgetLive = raw.sig.widgetLive;
        c = { ...raw, sig: mapped };
      }
      const converts = conv && (!conv.notes || midi);
      let node = paramExpr(raw.sig);
      if (converts && !node && canEval && engineSide) node = { k: 'leaf', sig: raw.sig };
      // What the engine runs in beats is multiplied by an input polled like any other, the
      // seconds a beat lasts, so a tempo that moves moves it too.
      if (converts && node) node = unitTree(conv, midi ? midiHzTree(node) : node, conv.beats ? { k: 'leaf', sig: this._perBeatSig() } : null);
      if (!node) { entries.push(c); continue; }
      if (!canEval) {
        // Without the engine's help an expression is still its JavaScript - except audio, which
        // only the engine has.
        if (!exprHasAudio(node)) entries.push(c);
        else if (!this._warnedNoExprs) {
          this._warnedNoExprs = true;
          warnPattern(`[scheduler] this engine cannot patch audio into a control, so "${c.name}" on ${this.label ?? this.trackId} is left as it was. Everything else in the track plays as written.`);
        }
        continue;
      }
      const inputs = new Map(); // the signal (or source name) -> its input index
      const wire = (n) => {
        switch (n.k) {
          case 'const': return { k: 'const', v: n.v };
          case 'src': {
            const at = `src:${n.source}`;
            if (!inputs.has(at)) inputs.set(at, inputs.size);
            return { k: 'in', i: inputs.get(at), rate: 'ar', source: n.source };
          }
          case 'leaf': {
            if (!inputs.has(n.sig)) {
              const i = inputs.size;
              inputs.set(n.sig, i);
              entries.push({ slot: c.slot, name: leafName(i, c.name), sig: n.sig });
            }
            // An envelope is fed per sample; a `vel` steps once a note, so a block's value is all of it.
            return { k: 'in', i: inputs.get(n.sig), rate: n.sig.envIR && !n.sig.envIR.latch ? 'ar' : 'kr' };
          }
          // A node's own fields (a map's range and curve) travel with it.
          default: return { ...n, a: n.a.map(wire) };
        }
      };
      exprs.set(`${c.slot}:${c.name}`, { slot: c.slot, name: c.name, tree: markStepped(wire(node)) });
    }
    this._expandedFor = sig;
    this._expandedCache = { entries, exprs };
    return this._expandedCache;
  }

  /**
   * What channel control `name` reads right now - the value the poll is sending - or its neutral
   * default when the pattern doesn't set it, or null when its signal answers nothing. A host asks
   * this to know whether a track can be heard at all (see the web app's quiet captures); a
   * midicc() driving it reads the knob's latest position, as the poll does.
   */
  channelNow(name) {
    const sig = this.pattern ? this._channelSigs(this.pattern)[name] : null;
    if (!sig) return channelDefault(name) ?? null;
    const t = this.engine.getTime();
    const cycle = this.transport.cycleAt(t);
    let v;
    try {
      v = this._readAt(cycle, (song) => sig.sample(t, this.transport.cps, song));
    } catch {
      return null;
    }
    return typeof v === 'number' && !Number.isNaN(v) ? v : null;
  }

  // The channel controls the engine is sent: the pattern's own, plus a granular track's streamed
  // position (see grainPosSig). Everything that walks the channel map goes through here, so the
  // stream is polled, runs natively and snaps back on re-eval exactly as a control set by name.
  _channelSigs(sig) {
    const pos = grainPosSig(sig);
    const route = this._routing(sig);
    if (!pos && !route) return sig.channel;
    return { ...sig.channel, ...(pos ? { grainpos: pos } : {}), ...(route?.controls ?? {}) };
  }

  // The wiring a .split()/.bands() tree asks for (see route.mjs), worked out once per pattern: the
  // plan the engine is sent, and the branch levels, pans and crossover frequencies it adds as
  // channel controls - which is what lets each of them take anything a control takes.
  _routing(sig) {
    if (!routeItems(sig)) return null;
    if (this._routingFor !== sig) {
      this._routingFor = sig;
      this._routingCache = routePlan(sig);
    }
    return this._routingCache;
  }

  // Hands the engine the wiring, when it changed. Null is sent too - a chain that lost its last
  // .split() goes back to the plain line - and always by a fresh Scheduler, since the engine track
  // outlives the one that wired it. An engine that cannot branch plays the chain as a line and the
  // console says so once: every device still sounds, in series.
  _sendRouting(sig) {
    const plan = this._routing(sig)?.plan ?? null;
    const count = sig.fxChain.length;
    if (typeof this.engine.setRouting !== 'function') {
      if (plan && !this._warnedNoRouting) {
        this._warnedNoRouting = true;
        warnPattern(`[scheduler] this engine cannot run .split()/.bands() branches, so ${this.label ?? this.trackId} plays its effects one after another.`);
      }
      return;
    }
    // The chain's length rides along: an engine with a node per effect lays out the plain line by
    // it when there is no plan.
    const json = JSON.stringify([plan, count]);
    if (json === this._sentRouting) return;
    this._sentRouting = json;
    this.engine.setRouting(this.trackId, plan, count);
  }

  // Records a state as already live in the plugin, without sending it. Auto-pin captures a state
  // *from* a plugin and writes it into the code; when that code is next evaluated the `{ state }`
  // argument looks new to setPattern, which would send it straight back and make the plugin
  // reload a state it already has. Only a just-captured state may be marked this way - anything
  // the user typed, pasted, or loaded from a URL still has to be sent.
  markStateApplied(slot, pluginId, state) {
    if (pluginId == null) return;
    this._appliedStates.set(`${slot}:${pluginId}`, state);
    this._statePending.delete(`${slot}:${pluginId}`); // read OUT of the plugin: nothing in flight to doubt
    this._stateKnown.add(`${slot}:${pluginId}`);
  }

  // What auto-pin captured out of a plugin, parked here until the editor has written it into the
  // preset definition it belongs to. Until then this is the truth about that preset and the code
  // is not (see _capturedPresets). The server calls this as each capture completes.
  noteCapturedPreset(pluginId, preset, state) {
    if (pluginId == null || !preset) return;
    this._capturedPresets.set(`${pluginId}\0${preset}`, state);
  }

  // The editor has filed that capture, so the definition speaks for the preset again.
  forgetCapturedPreset(pluginId, preset) {
    if (pluginId == null || !preset) return;
    this._capturedPresets.delete(`${pluginId}\0${preset}`);
  }

  // The program this slot's plugin was last given or last handed over - what it should still be
  // holding if nobody has touched it since. A speculative capture (see the server's
  // captureOpenEditors) has no report of an edit to go on and compares against this to decide
  // whether one happened at all.
  appliedState(slot, pluginId) {
    return pluginId == null ? undefined : this._appliedStates.get(`${slot}:${pluginId}`);
  }

  /**
   * The song clock this track's pattern is read against (pattern-core's ArrangeClock), or null for
   * none. With one, every place a transport cycle reaches the pattern - the steps it plays, the
   * channels read at their onsets, the polled controls, the preset and shape swaps - asks at the
   * SONG position instead, so a track started from the painter's marker plays the bars the song is
   * on, and a loop region replays what it played the first time round. When things happen stays
   * in transport time: the schedule window, the timestamps, and a free-running LFO's phase.
   *
   * Set by the host before setPattern, on every evaluation - the clock is swapped for a new one
   * whenever the song's length or loop regions change, and the note gate built there reads it.
   */
  setSongClock(clock) {
    this._songClock = clock ?? null;
  }

  // Where the song is at transport cycle `cycle`.
  _songAt(cycle) {
    return this._songClock ? this._songClock.posAt(cycle) : cycle;
  }

  // Runs `fn` as a read made at transport cycle `cycle`, handing it the song position to sample at.
  // A track on a clock of its own (arrange.mjs's ClipClock) reads in clip time, and the read is
  // bound with how far that is off the song, so a signal that belongs to the song - an auto()
  // lane - still finds it. Every read outside a step loop goes through here; inside one,
  // _songSteps has done the binding.
  _readAt(cycle, fn) {
    if (!this._songClock) return fn(cycle);
    return withClipShift(this._songClock.shiftAt(cycle), () => fn(this._songClock.posAt(cycle)));
  }

  // The steps a pattern plays in the transport span [from, to), each with the song cycle it came
  // from and the song-minus-transport offset in force there (see arrange.mjs's songSteps).
  //
  // Each step is handed over with ITS clip shift bound (see _readAt, and arrange.mjs's
  // stepsUnderShift) for as long as the caller's loop body holds it: everything sampled at a step
  // - velocity, clip, the sampler's config, swing - is sampled inside that body, and two steps of
  // one window can sit in different clips. So this is walked with for...of and nothing else.
  _songSteps(stepsForCycle, from, to) {
    return stepsUnderShift(songSteps(stepsForCycle, from, to, this._songClock));
  }

  setPattern(sig) {
    this.pattern = sig;
    this._handParams.clear(); // the code is in charge again (see takeParamByHand)
    this.engine.releaseParamHands?.(this.trackId); // ...and a plugin's window lets go of what a hand took there
    // The track's key, for a device tuned to it (a control that takes a 'scale'): the pattern's
    // own .scale(), else the setscale() in force when its chain was built - an evaluation's, which
    // is not always the one in force now - else the one in force now.
    this._trackScale = sig.scaleName ?? sig.buildScale ?? globalScale() ?? null;
    this._trackScales = sig.scaleNames ?? null; // a patterned .scale(), read where the list is sent
    // The note gate every JS-sampled modulator on this track reads (see withNoteGate): the same
    // sounding spans _scheduleNoteEdges emits, so a polled env() and a native one hear the same
    // notes. Rebuilt per eval, since the grid it caches is this pattern's. Kept in TRANSPORT cycles,
    // the time the notes actually sounded in - see _withNoteGate for how a song-time read finds them.
    const since = this._noteGate?.since ?? -Infinity; // a re-eval mid-play keeps where playback began
    this._noteGate = sig.stepsForCycle
      // A look ahead at a whole cycle, which sends nothing: a control it reads is not heard there.
      ? noteGateFromGrid((cycle) => unheardSteps(this._songSteps(sig.stepsForCycle, cycle, cycle + 1)), (e) => withoutHearing(() => this._soundingSpan(e)))
      : null;
    if (this._noteGate) this._noteGate.since = since;
    // ...and filed by block, for a read the editor makes outside the poll (see setTrackGate).
    if (this.label != null) setTrackGate(this.deck, this._blockLabel(), (fn, atCycle) => this._withNoteGate(fn, atCycle));
    this.engine.createTrack(this.trackId);

    if (sig.instrument) {
      this.engine.loadInstrument(this.trackId, sig.instrument);
    }
    // The wiring first: an engine that builds a node per effect lays the chain out by it, and
    // every effect below lands where that layout puts it.
    this._sendRouting(sig);
    sig.fxChain.forEach((pluginId, i) => this.engine.loadEffect(this.trackId, pluginId, i + 1));

    // An .fx(...) removed from the code must actually stop sounding (and release its plugin):
    // empty every slot past the new chain's end. All trailing slots are cleared, not a diff
    // against this Scheduler's previous pattern, because the engine-side track outlives the
    // Scheduler - a label removed and later re-added gets a fresh Scheduler on the same track,
    // stale plugins and all. Emptying an already-empty slot is a no-op engine-side. The
    // applied-state cache for a vacated slot goes too: the closed plugin lost its state, so a
    // re-added `{ state }` must be re-sent even if the string is unchanged.
    if (typeof this.engine.unloadEffect === 'function') {
      // As far as the engine has slots - a chain has no length limit - or, from an engine that
      // cannot say, as far as the old fixed chains went.
      const held = typeof this.engine.effectSlots === 'function' ? Number(this.engine.effectSlots(this.trackId)) || 0 : LEGACY_FX_SLOTS;
      for (let slot = sig.fxChain.length + 1; slot <= held; slot++) {
        this.engine.unloadEffect(this.trackId, slot);
        this.forgetAppliedState(slot);
      }
    }

    // Live MIDI keys (midikeys(...)): the device's note stream plays this track engine-side -
    // live input never goes through the lookahead clock, so latency stays at the MIDI driver's.
    // Idempotent re-sends on re-eval; dropping the midikeys() source tears the route down.
    // The controller this route listens to can pick the track and play it from its pads: the engine maps
    // the pad to a note of the keys layout on this route (see widget-lights.mjs's padKeys), so the
    // pitch ops above apply to it as to any key.
    if (sig.midiNotes) {
      const route = this._routePitchArgs(sig.midiNotes.pitchOps);
      this.engine.setMidiNotes(this.trackId, sig.midiNotes.device, sig.midiNotes.channel ?? 0, route.pcs, route.transpose, route.noteMap);
      setKeysTrack(this.deck, this.label, { device: sig.midiNotes.device, scale: sig.midiNotes.scale ?? sig.buildScale ?? globalScale() ?? null, trackId: this.trackId });
    } else {
      if (this._midiRouted) this.engine.clearMidiNotes(this.trackId);
      setKeysTrack(this.deck, this.label, null);
    }
    this._midiRouted = !!sig.midiNotes;

    // Captured plugin state (synth/fx's legacy `{ state }` argument - the editor writes named
    // presets now, but old patches carry these and must sound the same). Sent only when the string
    // (or the plugin occupying the slot) actually changed - a livecoding re-eval must not make
    // the plugin re-chew a megabyte state blob every keystroke. Removing the state from the
    // code deliberately resets nothing: the plugin just keeps sounding how it sounds.
    // A slot this pattern puts a different plugin in (or none) has closed the one its record is
    // about, and a plugin reopened later starts from its defaults: the record goes, so a `{ state }`
    // or preset brought back with it is sent again rather than taken as already loaded.
    const chain = [sig.instrument, ...sig.fxChain];
    for (const key of [...this._appliedStates.keys()]) {
      const at = key.indexOf(':');
      if (`${chain[Number(key.slice(0, at))]}` !== key.slice(at + 1)) this._forgetState(key); // as the key was built
    }
    if (typeof this.engine.setPluginState === 'function') {
      for (const [slotStr, state] of Object.entries(sig.slotStates ?? {})) {
        const slot = Number(slotStr);
        // A slot a .preset(...) drives belongs to the pattern, so its pinned `{ state }` is dead
        // code - and sending it would be audible: the blob loads at eval time and the pattern
        // loads over it at the next onset, two program changes for one keystroke. Said once per
        // evaluation, because a leftover blob is megabytes of buffer that no longer does anything.
        if (slot in (sig.presetPatterns ?? {})) {
          warnPattern(`[scheduler] track "${this.label}" slot ${slot}: .preset(...) drives this plugin, so its pinned { state } is ignored - delete it.`);
          continue;
        }
        // Being edited by hand: the plugin holds a newer program than this string (see
        // holdPluginState). Not cached either - when the freeze lifts, the captured program is
        // what the code says, so this is a no-op then rather than a stale push now.
        if (this._stateHold.has(slot)) continue;
        const key = `${slot}:${chain[slot]}`;
        if (this._appliedStates.get(key) === state) continue;
        this._noteStatePush(key, state, this.engine.setPluginState(this.trackId, slot, state));
      }
    }

    // Patterned plugin state (Sig#preset). Dropping the .preset(...) from a slot deliberately
    // resets nothing - the plugin keeps sounding how it sounds, exactly as removing a `{ state }`
    // does - but the slot stops being a preset's, so auto-pin goes back to writing `{ state }`
    // there instead of into a definition. Warnings are re-armed per eval, so a name you have just
    // fixed is not still being complained about from the last one.
    for (const slot of [...this._livePresets.keys()]) {
      if (!(slot in (sig.presetPatterns ?? {}))) this._livePresets.delete(slot);
    }
    this._presetWarned.clear();
    this._presetCatchUp = true; // a changed name takes effect now, not at its next onset
    this._earlyShiftWarned = false;
    this._bendWarned = false;
    this._checkBendModulator(sig);

    // A channel control the new pattern dropped (`.postgain(...)` deleted mid-session, or `.bsend()`
    // removed - which drops dry) snaps back to its default. Schedule the reset at the lookahead
    // horizon, NOT at getTime(): the last poll before this eval already queued the OLD value at
    // nowSec+lookahead, so a reset sent at "now" gets overwritten ~150ms later by that stale
    // in-flight value - for dry=0 that leaves the track silent forever. Matching the poll horizon
    // (and being sent afterwards) makes the reset land at/after the stale value and win.
    //
    // "Dropped" is not only a name that has gone. A control whose signal answers NOTHING at all has
    // dropped too, and one channel is built that way on purpose: a pattern of named rolls always
    // carries a bend channel, because which roll is playing - and so whether there is a curve to
    // read - is not known until it is asked (see rollPattern). It answers null while no roll it has
    // picked has bent, which the poll skips, so a roll that bends nothing costs nothing. The catch
    // is here: deleting a curve and re-evaluating builds a channel that is PRESENT and null, and a
    // name-only test would leave the engine parked on the bend the old curve last sent. Asking the
    // signal, rather than only the name, is what closes that.
    const resetSec = this.engine.getTime() + DEFAULT_LOOKAHEAD_SEC;
    const resetCycle = this.transport.cycleAt(resetSec);
    const channel = this._channelSigs(sig);
    const readAtReset = (name) => this._readAt(resetCycle, (resetSong) => channel[name].sample(resetSec, this.transport.cps, resetSong));
    const speaks = (name) => name in channel && this._withNoteGate(() => readAtReset(name), resetCycle) != null;
    for (const name of this._prevChannelNames) {
      if (!speaks(name)) {
        this.engine.setParam(this.trackId, CHANNEL_SLOT, name, channelNeutral(name), resetSec);
      }
    }
    this._prevChannelNames = Object.keys(channel);

    // A plugin parameter the new pattern no longer polls - its call deleted, or now driven by a
    // native modulator instead - goes back to what it was before the pattern took it.
    const expanded = this._expanded(sig);
    const polled = new Set(
      expanded.entries
        .filter((e) => e.slot !== CHANNEL_SLOT && !(e.sig.lfoIR || e.sig.envIR || e.sig.ccIR) && !this._struck(sig, e))
        .map((e) => `${e.slot}:${e.name}`),
    );
    // A control the new code sets with a steady value where it had a pattern (or the other way
    // round) is held again saying so: the engine tells a window which of the two it is.
    for (const e of expanded.entries) {
      const key = `${e.slot}:${e.name}`;
      if (!this._heldParams.has(key) || !polled.has(key)) continue;
      const steady = steadyValue(e.sig) !== undefined;
      if (this._heldSteady.get(key) === steady) continue;
      this._heldSteady.set(key, steady);
      this.engine.holdParam(this.trackId, e.slot, e.name, { steady });
    }
    for (const key of [...this._heldParams]) {
      if (polled.has(key)) continue;
      // Now an expression's: the engine hands the control over to it, and a release landing after
      // would take it back.
      if (expanded.exprs.has(key)) { this._heldParams.delete(key); this._heldSteady.delete(key); continue; }
      const [slot, name] = splitHeldKey(key);
      this.engine.releaseParam(this.trackId, slot, name, resetSec);
      this._heldParams.delete(key);
      this._heldSteady.delete(key);
    }

    // Live head input from the midi()/audio() source builders (Sig#inputSource): play a named
    // MIDI source on this track's instrument, or feed a named audio source into the chain input.
    // The engine resolves the name to a track or a device. Dropped on re-eval when it's gone.
    //
    // An audio route the engine already has is NOT sent again. Re-wiring one engine-side means
    // tearing the old bus reader down and building a new one, and the signal is cut hard between
    // the two - a click in whatever the track was passing, and for a group row that is its whole
    // sound (see groups.mjs: a group reads its bus as its head input). Every eval lands here, and
    // a knob turned on any plugin is an eval (auto-pin writes the state into the code), so without
    // this every tweak clicked the groups. Only audio is diffed: a MIDI route is a Node-side table
    // entry that costs nothing to replace, and its noteMap closes over THIS pattern's signals, so
    // it has to be. The record is per Scheduler, which is enough: a Scheduler is rebuilt whenever
    // its label comes back or the engine restarts, and a fresh one sends its route once.
    if (typeof this.engine.setInputSource === 'function') {
      const src = sig.inputSource;
      if (src) {
        const route = this._routePitchArgs(src.pitchOps);
        const hw = hwChannels(src.hw);
        const key = src.io === 'audio' ? audioRouteKey(this._audioRef(src.name), hw) : null;
        if (key == null || key !== this._sentInputRoute) {
          this.engine.setInputSource(this.trackId, src.io, src.name, src.channel ?? 0, route.pcs, hw, route.transpose, route.noteMap);
        }
        this._sentInputRoute = key;
      } else if (this._prevInputSource) {
        this.engine.clearInputSource(this.trackId);
        this._sentInputRoute = null;
      }
      this._prevInputSource = sig.inputSource ?? null;
    }

    // Output-to-bus sends (Sig#bus): feed this track's output to one or more named buses (summing
    // with any other track on the same name), read back elsewhere via audio("name"). Both halves of
    // a send take patterns, so the resolved set is re-read every tick as well - see _syncBusSends,
    // which does the actual routing. Forgetting what was last sent makes this eval push its routing
    // outright instead of diffing against a record the new pattern may have nothing to do with; the
    // teardown when a pattern drops .bus() matters because the engine track outlives the Scheduler,
    // so a stale send would keep feeding a bus the pattern no longer mentions. The dry level travels
    // separately as the 'dry' channel control above.
    this._sentBusSends = null;
    this._syncBusSends(this.engine.getTime());

    // Audio injected into a plugin's aux/sidechain input (Sig#audio, injector form): wire each
    // { slot, name } and tear down any slot the new pattern dropped. `name` is a track or a
    // hardware audio input; the engine routes the audio and orders any source track ahead of this.
    // Diffed per slot for the same reason as the head input above: a re-wire cuts the sidechain
    // signal, and a ducker keyed off it lets go for a moment. A slot whose plugin changes keeps
    // its route - the engine re-opens the plugin inside the same track synth, and the aux bus is
    // that synth's.
    if (typeof this.engine.injectAudio === 'function') {
      const next = new Map();
      for (const inj of sig.audioInjects ?? []) {
        const hw = hwChannels(inj.hw);
        const gain = inj.gain ?? 1;
        const key = audioRouteKey(this._audioRef(inj.name), hw, gain);
        next.set(inj.slot, key);
        if (this._sentAudioInjects.get(inj.slot) !== key) this.engine.injectAudio(this.trackId, inj.slot, inj.name, gain, hw);
      }
      for (const slot of this._sentAudioInjects.keys()) {
        if (!next.has(slot)) this.engine.clearAudioInject(this.trackId, slot);
      }
      this._sentAudioInjects = next;
    }

    // Audio patched straight onto a PARAMETER (Sig#param given an audio handle): another track's
    // or bus's output wired onto the parameter itself, running at the sample rate. Phase
    // modulation is the case that needs it - a value the scheduler polls every 30 ms and ramps
    // between cannot be a modulator at audio rate however finely it is interpolated.
    //
    // Diffed per parameter, and for the same reason the sidechain injects above are: re-wiring
    // cuts the signal for a moment, and a parameter being fed at audio rate is audibly part of
    // the sound. An engine that cannot do this at all says so once and keeps playing - the rest
    // of the pattern is fine, and a track that refuses to sound is the worse failure.
    const { exprs } = this._expanded(sig);
    // The bare names this pattern reads as audio, for the host's track-or-bus warning (bus-shadow.mjs).
    this.audioReads = audioReadsOf(sig, exprs);
    if (typeof this.engine.setParamExpr === 'function') {
      // What the ENGINE holds, the first time through: the engine track outlives this Scheduler
      // (a re-eval, a label removed and re-added), so an expression the new pattern dropped is
      // found by asking - and one that didn't change is left running, inputs and all.
      if (!this._adoptedExprs) {
        this._adoptedExprs = true;
        const held = typeof this.engine.paramExprs === 'function' ? this.engine.paramExprs(this.trackId) : null;
        if (held && typeof held[Symbol.iterator] === 'function') {
          for (const [at, json] of held) this._sentExprs.set(at, json);
        }
      }
      const next = new Map();
      const nextRefs = new Map();
      for (const [at, e] of exprs) {
        const json = JSON.stringify(e.tree);
        const refs = this._exprRefs(e.tree);
        next.set(at, json);
        nextRefs.set(at, refs);
        // The same tree whose sources now resolve elsewhere (a renamed track, a label gone and a
        // bus of its name left) is sent again. One adopted from the engine has no record of what
        // it resolved to, and is left as it is.
        const was = this._sentExprRefs.get(at);
        if (this._sentExprs.get(at) !== json || (was !== undefined && was !== refs)) {
          this.engine.setParamExpr(this.trackId, e.slot, e.name, e.tree);
        }
      }
      for (const at of this._sentExprs.keys()) {
        if (next.has(at)) continue;
        const cut = at.indexOf(':');
        this.engine.clearParamExpr(this.trackId, Number(at.slice(0, cut)), at.slice(cut + 1));
      }
      this._sentExprs = next;
      this._sentExprRefs = nextRefs;
    }

    // MIDI injected into a plugin from a named source (Sig#midi injector): another track's notes
    // or a MIDI device fanned into the plugin. Torn down for any slot the new pattern dropped.
    if (typeof this.engine.injectMidi === 'function') {
      const nextSlots = new Set();
      for (const inj of sig.midiInjects ?? []) {
        nextSlots.add(inj.slot);
        this.engine.injectMidi(this.trackId, inj.slot, inj.name, inj.note);
      }
      for (const slot of this._prevMidiInjectSlots) {
        if (!nextSlots.has(slot)) this.engine.clearMidiInject(this.trackId, slot);
      }
      this._prevMidiInjectSlots = nextSlots;
    }

    // A device struck by notes (a low-pass gate, a ducker) can be struck by its Trigger control
    // instead, and setting Trigger rests it as a route of notes does: closed, off the clock. The
    // device cannot tell a Trigger at rest from one nobody set, so it is told, as it is of a route.
    if (typeof this.engine.triggerRoute === 'function') {
      const expanded = this._expanded(sig);
      const nextSlots = new Set();
      const isTrigger = (slot, name) => slot !== CHANNEL_SLOT && String(name).trim().toLowerCase() === 'trigger';
      for (const e of expanded.entries) if (isTrigger(e.slot, e.name)) nextSlots.add(e.slot);
      for (const e of expanded.exprs.values()) if (isTrigger(e.slot, e.name)) nextSlots.add(e.slot);
      for (const slot of nextSlots) this.engine.triggerRoute(this.trackId, slot, true);
      for (const slot of this._prevTriggerSlots) {
        if (!nextSlots.has(slot)) this.engine.triggerRoute(this.trackId, slot, false);
      }
      this._prevTriggerSlots = nextSlots;
    }

    // Tier-2 modulators are persistent engine-side synths mapped onto the VST parameter - they
    // outlive the pattern that created them, so a re-eval must explicitly clear any that the new
    // pattern no longer carries (or whose kind changed, e.g. env -> LFO, or dropped to a Tier-1
    // polled signal, which a leftover bus mapping would fight with).
    const nextModulators = new Map();
    for (const c of this._expanded(sig).entries) {
      const kind = modulatorKind(c.sig);
      if (kind) nextModulators.set(`${c.slot} ${c.name}`, { ...c, kind });
    }
    for (const [key, prev] of this._activeModulators) {
      const next = nextModulators.get(key);
      // An env() gated by the notes and one gated by a rhythm (Sig#env) are different synths.
      if (next?.kind === prev.kind && Boolean(prev.sig.envIR?.hits) === Boolean(next.sig.envIR?.hits)) {
        // A rhythm's gate carries on: a hit already sent still has its end to send.
        if (prev.hitGate) next.hitGate = prev.hitGate;
        // Survives - updated in place below. An LFO the eval left as it was is still the same
        // running synth at the phase it had reached, so what the scheduler knows about that phase
        // goes with it: when it was last anchored, where its phase counts from (the last shape
        // swap) and which shape it holds. Starting those afresh re-anchored every LFO on the first
        // tick after every eval - the one moment the engine is busiest, and an anchor applied late
        // is a phase step - and counted a swapped shape's phase from the grid origin again, a jump
        // to a phase it never had. One the edit did change starts afresh, as it must.
        if (prev.kind === 'lfo' && lfoPhaseKey(prev.sig.lfoIR) === lfoPhaseKey(next.sig.lfoIR)) {
          next.anchoredAtSec = prev.anchoredAtSec;
          next.phaseOriginSec = prev.phaseOriginSec;
          next.phaseOriginCycle = prev.phaseOriginCycle;
          next.shapeIndex = prev.shapeIndex;
        }
        continue;
      }
      this._clearModulator(prev);
    }
    this._activeModulators = nextModulators;

    // Same set-once Tier-2 contract as always: the engine runs the modulator natively from here
    // on. The one exception is signal-valued .range() bounds, which _tick re-resolves and
    // re-sends (an in-place engine-side update - phase/gate state is preserved).
    const nowSec = this.engine.getTime();
    const nowCycle = this.transport.cycleAt(nowSec);
    this._withNoteGate(() => {
      for (const m of this._activeModulators.values()) this._sendModulator(m, nowSec, true);
    }, nowCycle);
  }

  // The block this track was evaluated from: its label, without the deck prefix a second deck's
  // tracks carry ("b:bass").
  _blockLabel() {
    const label = String(this.label);
    const prefix = `${this.deck}:`;
    return this.deck !== 'a' && label.startsWith(prefix) ? label.slice(prefix.length) : label;
  }

  /**
   * Runs `fn` with this track's note grid bound as the gate its modulators sample against, for
   * reads made around transport cycle `atCycle`.
   *
   * The gate holds when notes SOUNDED, in transport cycles, but a modulator is sampled at the song
   * position (see setSongClock). So the gate it sees is the real one moved by the song-minus-
   * transport offset in force at `atCycle`: an envelope measures from its note's real onset, which
   * is the time that passed - a note played just before a loop region wrapped is still ringing
   * just after it, however far back the song jumped.
   */
  _withNoteGate(fn, atCycle) {
    const gate = this._noteGate;
    const delta = gate && this._songClock && atCycle != null ? this._songAt(atCycle) - atCycle : 0;
    if (!delta) return withNoteGate(gate, fn);
    return withNoteGate({
      intervalsUpTo: (pos) => gate.intervalsUpTo(pos - delta).map(([a, b, vel]) => [a + delta, b + delta, vel]),
    }, fn);
  }

  // One event's sounding span in absolute transport cycles, with the velocity the engine is sent
  // for it - [onset, end, vel] - or null where nothing sounds (a rest, a tie's continuation, a note
  // at zero velocity - what _scheduleNoteEdges and the engines skip). Takes a songSteps entry and
  // reads it at its grid position like the emitter does; the nudge/swing shift is a matter of
  // milliseconds against a modulator whose times are set in tens of them.
  _soundingSpan({ step, cycle, delta }) {
    if (step.value == null || step.cont) return null;
    const songOnset = cycle + step.start;
    const onset = songOnset - delta;
    const onsetSec = this.transport.secAt(onset);
    // A note's velocity is capped at full as it is sent; a sample's gain is sent as it is.
    const vel = this._velAt(step, onsetSec, songOnset) ?? 1.0;
    if (vel <= 0) return null;
    return [onset, cycle - delta + this._soundingEnd(step, onsetSec, songOnset), this.pattern.sampler ? vel : Math.min(1, vel)];
  }

  /**
   * Clears one engine-side modulator, and never lets the clear itself fail the caller. Clearing
   * runs inside stop() and the eval diff - the paths every LATER evaluation takes - so a clear
   * the engine cannot take (state left by an eval that failed mid-apply) would otherwise abort
   * every evaluation after it, wedging the server on state only a restart could shed (found
   * 2026-10-03). The modulator is dropped from the table either way; worst case is an engine
   * synth that runs until the next eval re-programs that parameter.
   */
  _clearModulator(m) {
    try {
      this.engine[MODULATOR_CLEARS[m.kind]](this.trackId, m.slot, m.name);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[scheduler] track "${this.label}" could not clear a ${m.kind} modulator on "${m.name}": ${err.message ?? err}`);
    }
  }

  /**
   * Sends a Tier-2 modulator's IR with any signal-valued bounds resolved to numbers at
   * `nowSec`. After the initial send this only re-sends when a bound actually moved (the
   * engine updates the running synth's lo/hi in place, so the modulator stays native and
   * phase-continuous while its range wanders).
   */
  _sendModulator(m, nowSec, initial = false) {
    const ir = m.sig.lfoIR ?? m.sig.envIR ?? m.sig.ccIR;
    const cps = this.transport.cps;
    // A rate written in cycles is worth a different number of Hz at every tempo, so a synced LFO
    // has to be re-sent when setbpm moves - the same in-place update a signal-valued bound gets,
    // which keeps it native and phase-continuous rather than restarting it.
    // A rand() a grain reads refreshes per grain rather than per second (see GRAIN_RAND_HZ).
    const grainRand = ir.shape === 'rand' && m.slot === CHANNEL_SLOT && GRAIN_CHANNELS.includes(m.name);
    // A patterned rate is sent as the Hz it stands at now. Where the phase is anchored, every
    // change of it travels timestamped with its anchor instead (see _scheduleRateChanges), and this
    // send only seeds a new modulator: `rateFromAnchors` tells the engine to leave a running one's
    // rate alone, since a re-send lands at once and a change is due at its step edge.
    const nowCycle = this.transport.cycleAt(nowSec);
    const rateHz = m.sig.lfoIR ? (grainRand ? GRAIN_RAND_HZ : withLiveReads(() => lfoRateHz(ir, cps, nowCycle), RATE_READS)) : null;
    const rateFromAnchors = ir.rateSig != null && lfoAnchored(ir) && typeof this.engine.anchorParamLFO === 'function';
    const synced = m.sig.lfoIR != null && ir.rateHz == null;
    // An env()'s times, sustain and curve take signals too (a knob on the decay): the engine is
    // sent the numbers they stand at, and again whenever one moves - an in-place update, as for
    // a bound, which the notes after it play with.
    const envSettings = m.kind === 'env' && ENV_SETTING_KEYS.some((key) => ir[key] != null && typeof ir[key] !== 'number');
    m.dynamic = typeof ir.min !== 'number' || typeof ir.max !== 'number' || synced || grainRand || envSettings;
    // A resting signal bound (a mini-string bound mid-`~`) holds the last sent value; on the
    // very first send there's nothing to hold, so fall back to the unipolar default.
    // What is read here is what the engine plays from now on, so a control in a bound or a
    // setting is heard here - and recorded, like a polled one (see motion.mjs's withLiveReads).
    const [lo, hi, settings] = withLiveReads(() => this._readAt(nowCycle, (pos) => [
      sampleBound(ir.min, nowSec, cps, pos) ?? (initial ? 0 : null),
      sampleBound(ir.max, nowSec, cps, pos) ?? (initial ? 1 : null),
      // A resting setting holds what was sent last, as a bound does.
      envSettings ? envSettingsAt(ir, nowSec, cps, pos, (key) => m.lastSettings?.[key] ?? ENV_DEFAULTS[key]) : null,
    ]));
    if (lo == null || hi == null) return;
    const rateKey = rateFromAnchors ? null : rateHz;
    const settingsKey = settings ? ENV_SETTING_KEYS.map((key) => settings[key]).join(',') : null;
    if (!initial && lo === m.lastLo && hi === m.lastHi && rateKey === m.lastRateHz && settingsKey === m.lastSettingsKey) return;
    m.lastLo = lo;
    m.lastHi = hi;
    m.lastRateHz = rateKey;
    m.lastSettings = settings;
    m.lastSettingsKey = settingsKey;
    let resolved = m.dynamic ? { ...(settings ?? ir), min: lo, max: hi, ...(rateHz == null ? {} : { rateHz }) } : ir;
    if (ir.rateSig) {
      // The engine is handed numbers: the pattern stays here, where its changes are scheduled.
      resolved = { ...resolved, ...(rateFromAnchors ? { rateFromAnchors: true } : {}) };
      delete resolved.rateSig;
    }
    if (ir.hits) {
      // A rhythm's env() is gated by the hits sent on their own (see _scheduleEnvHits), not by the
      // notes: the engine is told so, and handed no pattern.
      const { hits, hitsPitched, ...rest } = resolved;
      resolved = { ...rest, hits: true };
    }
    if (m.kind === 'lfo' && lfoAnchored(ir)) {
      // A free LFO is born where the grid says it is now, as the anchors count it (see _anchorAt):
      // the engine starts it at the phase it is sent and runs it from there. Sent the pattern's
      // own phase offset, one added mid-play ran from that until its first anchor snapped it to
      // the grid a lookahead later - a jump in whatever it drove, on every eval that added one.
      // A note-gated shape keeps its offset: each note restarts it from there.
      const from = m.phaseOriginSec == null ? null : { sec: m.phaseOriginSec, cycle: m.phaseOriginCycle };
      const total = withLiveReads(() => lfoPhaseCount(ir, nowSec, cps, nowCycle, from), RATE_READS);
      resolved = { ...resolved, phaseCycles: ((total % 1) + 1) % 1 };
    }
    if (m.kind === 'lfo' && ir.shape === 'custom') {
      // A drawn shape reaches the engine as breakpoints, and this is where its NAME becomes them
      // (see lfoShapes): the engine is deliberately ignorant of pattern-core, and by the time a
      // modulator is being sent the whole buffer has evaluated, so a `_shape(...)` written below
      // the pattern that names it is in the registry. `points` is the shape it starts on and
      // `shapes` the set compiled up front, both spelled as the engine has always read them.
      const shapes = m.liveShapes ?? lfoShapes(ir, defScopeOf(this.deck));
      resolved = { ...resolved, points: shapes[0], shapes };
    }
    if (m.kind === 'lfo') {
      this.engine.setParamLFO(this.trackId, m.slot, m.name, resolved);
    } else if (m.kind === 'env') {
      this.engine.setParamEnv(this.trackId, m.slot, m.name, resolved);
    } else if (m.kind === 'osc') {
      this.engine.setParamOSC(this.trackId, m.slot, m.name, resolved);
    } else {
      this.engine.setParamCC(this.trackId, m.slot, m.name, resolved);
    }
  }

  /**
   * A drawn shape being dragged in the editor: every running modulator playing the breakpoints
   * `from` plays `to` instead, from the phase it is at, without an evaluation (the engine updates
   * a drawing in place). The code catches up when the drag ends; until the next evaluation the
   * modulator keeps the dragged drawing, so a re-send in between doesn't put the old one back.
   * Returns how many modulators took it.
   */
  liveShape(from, to) {
    const was = JSON.stringify(from);
    let took = 0;
    const nowSec = this.engine.getTime();
    for (const m of this._activeModulators.values()) {
      const ir = m.sig.lfoIR;
      if (m.kind !== 'lfo' || ir?.shape !== 'custom') continue;
      const shapes = m.liveShapes ?? lfoShapes(ir, defScopeOf(this.deck));
      if (!shapes.some((sh) => JSON.stringify(sh) === was)) continue;
      m.liveShapes = shapes.map((sh) => (JSON.stringify(sh) === was ? to : sh));
      this._withNoteGate(() => this._sendModulator(m, nowSec, true), this.transport.cycleAt(nowSec));
      took += 1;
    }
    return took;
  }

  /**
   * `fromCycle` is where the schedule window OPENS - pass the transport position from before
   * the caller's own work (web-app captures it before un-freezing the clock and evaluating).
   * Without it, the window opens wherever the clock has crept to by now, and everything at
   * exactly the boundary is quietly dropped: play-from-stop started the clock a few ms before
   * the schedulers, so the events at cycle 0.0 - the downbeat, and a `.preset()`'s FIRST
   * application (leaving the synth on init until its second onset a whole cycle later) - fell
   * just behind the window (found 2026-08-24).
   */
  start(fromCycle = null) {
    if (this._running) return;
    this._running = true;
    this._presetCatchUp = true; // the window may open mid-pattern (see _schedulePresetSwaps)
    this._scheduledUntilCycle = fromCycle ?? this.transport.cycleAt(this.engine.getTime());
    if (this._noteGate) this._noteGate.since = this._scheduledUntilCycle; // nothing before this played
    this._timer = setInterval(() => this._tick(), POLL_INTERVAL_MS);
    playsPads(this, true); // a pad hit plays through here at once (see playNow)
    // The track's devices hear that it plays from the moment its first cycle does: a looper comes
    // back in on the bar, not a start lead early.
    if (typeof this.engine.setTrackRunning === 'function') {
      this.engine.setTrackRunning(this.trackId, true, this.transport.secAt(this._scheduledUntilCycle));
    }
  }

  /**
   * The clock this plays by has just been stepped `delta` cycles on purpose (a deck's jog). What
   * the window already sent stays sent - it is in the engine - and the window picks up at the
   * same moment in time, which is `delta` further on in the pattern. Without this a step forward
   * would send everything it stepped over at once, already late, and a step back would send
   * nothing until the clock had walked the distance again.
   */
  relocate(delta) {
    if (!this._running || !Number.isFinite(delta)) return;
    this._scheduledUntilCycle += delta;
    if (this._noteGate) this._noteGate.since += delta;
  }

  /** Whether start() has run without a stop() since - what a per-deck stop checks to know if
   * anything is still playing elsewhere before it freezes the shared clock. */
  get running() {
    return this._running;
  }

  stop() {
    const was = this._running;
    this._running = false;
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._livePitches.clear();
    playsPads(this, false);
    // And its devices that it has stopped, now: a looper plays out the pass it is on.
    if (was && typeof this.engine.setTrackRunning === 'function') this.engine.setTrackRunning(this.trackId, false, null);
    // Nothing here silences what the engine is still sounding for the track: every event already
    // sent carries its own gate-off and plays on to it, and that is a feature - long notes and top
    // loops running on after a stop, a show's last notes ringing out. It is the PLAY that hushes:
    // the host releases a stopped track's voices when it starts it again (engine.hush, see the
    // evaluate route), so the top of the bar never plays over the old copy's middle.
    // A live midikeys() route plays notes engine-side with no scheduler tick involved, so
    // stopping the track (mute, stop-all, label removal) must tear it down explicitly or the
    // keyboard keeps sounding. setPattern re-establishes it on the next eval.
    if (this._midiRouted) {
      this.engine.clearMidiNotes(this.trackId);
      this._midiRouted = false;
    }
    setKeysTrack(this.deck, this.label, null);
    // The same goes for a head MIDI route, midi("a"): another track's notes, played into this
    // one's instrument engine-side. Left up, a muted or deleted b: midi("a").synth(...) went on
    // playing a's notes. Clearing it releases what it holds, and setPattern sends it again on the
    // evaluation that brings the track back. A head AUDIO route stays, for the reason the bus
    // sends below do: it is a group row's whole sound, and cutting it cuts the ring-out.
    if (this._prevInputSource?.io === 'midi' && typeof this.engine.clearInputSource === 'function') {
      this.engine.clearInputSource(this.trackId);
      this._prevInputSource = null;
      this._sentInputRoute = null;
    }
    // Bus sends stay up. A group member plays nothing directly - its whole sound goes through its
    // send into the group's bus - and clearing that send here swapped the send's output bus on
    // one sample: the hit that was ringing out simply vanished from the group, a click on every
    // stop of a grouped track while an ungrouped one rang on. The sends outlive the tick loop
    // like the voices do, and get the same treatment: the play that brings the track back hushes
    // it, and the next eval diffs the sends against the pattern (setPattern forgets what was
    // sent, so it pushes or clears outright). A track that is gone for good is destroyed
    // engine-side (see the host's dropTrack), sends and all.
    this._sentBusSends = null;
    // Tier-2 modulators run as persistent engine-side synths, independent of the tick loop. Muting
    // or removing the track must clear them or a leftover LFO/env keeps modulating the param after
    // unmute - the fresh Scheduler an unmute creates never saw them and so can't clear them itself.
    // setPattern re-establishes any the pattern still carries on the next eval.
    for (const m of this._activeModulators.values()) {
      this._clearModulator(m);
    }
    this._activeModulators = new Map();
    // Expressions are modulators too, and go the same way.
    for (const at of this._sentExprs.keys()) {
      const cut = at.indexOf(':');
      try {
        this.engine.clearParamExpr(this.trackId, Number(at.slice(0, cut)), at.slice(cut + 1));
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[scheduler] track "${this.label}" could not clear the expression on "${at}": ${err.message ?? err}`);
      }
    }
    this._sentExprs = new Map();
    this._adoptedExprs = true;
    // Held parameters are NOT handed back here. Stopping leaves the sound as it is - a stopped
    // track's plugins keep the settings the pattern gave them, as they keep their voices ringing
    // (see the note at the top of stop()). The holds are forgotten, and the engine keeps its first
    // reading, so the Scheduler that plays next takes over from where this one left things.
    this._heldParams.clear();
    this._heldSteady.clear();
    this._handParams.clear();
    // Nothing is sounding, so no slot is "on" a preset any more: a capture off one of these
    // plugins now belongs in its `{ state }` argument, not in a definition (see livePreset).
    this._livePresets.clear();
    this._presetHold.clear();
    // A stopped track's plugins are no longer playing anything to protect; the server re-asserts
    // any live hand edit on the evaluation that brings the track back (see its eval route).
    this._stateHold.clear();
    // Nothing is sounding for a mixer control to hold either. Dropped rather than released: the
    // release path would push a value at a track that is on its way out, and the server's lease
    // re-takes the hold on the Scheduler that comes back (see setChannelHold).
    this._channelHold.clear();
  }

  _tick() {
    withDefDeck(this.deck, () => this._tickOnDeck());
  }

  // How early each slot's events go out, in seconds, by slot: the delay of that slot's device and
  // of every one after it, since its output passes through all of them (the engines'
  // slotLatencies). Index 0 is the whole chain - what a note is played early by. Plugin delay
  // compensation, the way a DAW does it, except that the late track moves rather than the others:
  // the rest of the song stays on the clock, so sync to other gear and to the decks is untouched.
  //
  // What moves: notes, samples and preset swaps. What does not: polled controls and modulators,
  // which reach the device on time and so run ahead of the sound by the device's delay.
  _compensation() {
    if (typeof this.engine.slotLatencies !== 'function') return NO_COMPENSATION;
    const per = this.engine.slotLatencies(this.trackId);
    if (!Array.isArray(per) || !per.some((s) => s > 0)) return NO_COMPENSATION;
    // Branches: the longest way from each slot to the output, since the sum is heard when its
    // latest term arrives (see route.mjs).
    const plan = this._routing(this.pattern)?.plan;
    if (plan) return routeLatencies(plan, per);
    const out = new Array(per.length + 1).fill(0);
    for (let i = per.length - 1; i >= 0; i--) out[i] = out[i + 1] + (Number(per[i]) > 0 ? Number(per[i]) : 0);
    return out;
  }

  _tickOnDeck() {
    if (!this.pattern) return;
    try {
      const nowSec = this.engine.getTime();
      // A chain with a device that is late by design (a spectral pitch shifter) has its events
      // played that much early - so this track looks that much further ahead, and every note
      // still reaches the engine a full lookahead before it is sent to sound.
      this._comp = this._compensation();
      const targetCycle = this.transport.cycleAt(nowSec + DEFAULT_LOOKAHEAD_SEC + this._comp[0]);

      // The window only ever moves forward. A clock started a little ahead of now (play-from-stop
      // starts it a lookahead ahead - see Transport#start) reads as negative time until it gets
      // there, and a window that followed it would open in cycle -1, which a cyclic pattern is
      // happy to answer for with the tail of a bar that never was. The same holds for a running
      // clock shifted backwards (a Link trim): what the old position already sent is in the
      // engine, and is not sent again.
      if (targetCycle > this._scheduledUntilCycle) {
        // Preset swaps go out FIRST, before the notes of the same window. A note is handed to the
        // audio thread as a timestamped bundle the moment the engine handles its message - nothing
        // can hold it back after that - so whether it should wait for a program load is decided
        // then, from what the engine has already been told. Send the notes first and the swap is
        // still news when the note at its onset has been committed to play straight through it,
        // which is exactly the note that was being eaten (see poptart.scd's waitForLoad).
        this._schedulePresetSwaps(this._scheduledUntilCycle, targetCycle);
        // The controls the steps read as they are sent are heard there (see motion.mjs's withStepReads).
        this._stepReads ??= createStepReads();
        withStepReads(this._stepReads, this._scheduledUntilCycle, () => this._scheduleNoteEdges(this._scheduledUntilCycle, targetCycle, nowSec));
        this._probeRows(this._scheduledUntilCycle, targetCycle);
        this._scheduleStrikes(this._scheduledUntilCycle, targetCycle);
        this._scheduleEnvHits(this._scheduledUntilCycle, targetCycle);
        this._scheduleShapeSwaps(this._scheduledUntilCycle, targetCycle);
        this._scheduleRateChanges(this._scheduledUntilCycle, targetCycle);
        this._scheduledUntilCycle = targetCycle;
      }

      this._withNoteGate(() => {
        this._pollGenericParams(nowSec);
        this._pollLivePitches(nowSec);
        this._syncBusSends(nowSec); // patterned .bus() names / signal send levels
        for (const m of this._activeModulators.values()) {
          if (m.dynamic) this._sendModulator(m, nowSec); // signal-valued .range() bounds
        }
      }, targetCycle);
      this._anchorLFOs(nowSec);
    } catch (err) {
      // Patterns evaluate lazily, so a bad value can first throw here, inside the timer -
      // uncaught, that would take down the whole host process. Stop just this track (also
      // avoids re-throwing every 30ms) and report; other tracks keep playing.
      this.stop();
      // eslint-disable-next-line no-console
      console.error(`[scheduler] track "${this.label}" stopped - pattern threw during playback: ${err.message ?? err}`);
      // ...and on the editor's console, pointing at the code that threw when a frame of it is on
      // the stack (a callback written in the block), since the terminal is not where anyone looks.
      warnPattern(`track "${this.label}" stopped - ${plainText(err?.message ?? err)}`, err);
    }
  }

  // A live route's pitch-op chain as the engine wants it: folded to { pcs, transpose } when the
  // whole chain is static, a { noteMap } closure otherwise (never both). See foldPitchOps.
  /**
   * What the engine resolves an audio source name to right now: a track's engine id, a bus, a
   * hardware input. The written name alone cannot say whether a route changed - `audio("low")`
   * reads the track labeled low while there is one, and the bus called low once that track is
   * renamed or gone - so the routes are diffed on this. An engine that cannot say leaves the name.
   * `intoChain` false is a source patched onto a control, where a track naming itself means itself.
   */
  _audioRef(name, intoChain = true) {
    return this.engine.audioSourceRef?.(this.trackId, name, intoChain) ?? name;
  }

  /** The resolved audio sources of an expression tree, in order, as one comparable string. */
  _exprRefs(tree) {
    const out = [];
    const walk = (node) => {
      if (node?.k === 'in' && node.source != null) out.push(this._audioRef(node.source, false));
      if (Array.isArray(node?.a)) node.a.forEach(walk);
    };
    walk(tree);
    return JSON.stringify(out);
  }

  _routePitchArgs(pitchOps) {
    const ops = pitchOps ?? [];
    if (ops.length === 0) return { pcs: null, transpose: 0, noteMap: null };
    const folded = foldPitchOps(ops);
    // A tuning can't fold: its pitches sit between the keys, which the engine-side quantize (whole
    // keys, pitch classes) has no way to say. The per-note map plays it instead - see _buildNoteMap.
    if (folded && !(folded.scaleName && parseScaleName(folded.scaleName).tuned)) {
      return { pcs: folded.scaleName ? scalePitchClasses(folded.scaleName) : null, transpose: folded.transpose, noteMap: null };
    }
    return { pcs: null, transpose: 0, noteMap: this._buildNoteMap(ops) };
  }

  // The pitch-op chain as one closure, (incomingNote, engineTimeSec) -> note | null. The note's
  // arrival is the onset: each operand is sampled at that instant, with both clocks on offer the
  // way _sampleConfigAt reads a channel (steps and per-onset readers key off the cycle position,
  // LFOs off real seconds) - so `.add(note(irand(8).seg(8)))` draws per note, deterministically by
  // position, and `.add(sine(0.1).mul(12))` reads the LFO where the note lands. A REST in an
  // operand returns null - it silences the note it covers, exactly as a rest on the right of a
  // pattern operator silences the events it covers (one caveat: a live note reads its operands
  // once, at its onset - it does not retrigger when an operand's step boundary passes underneath
  // it, because a held key is one gesture, not a grid). A `,`-stack in an operand reads as one of
  // its layers rather than fanning the note into a chord.
  _buildNoteMap(pitchOps) {
    // A 12-tone scale snaps each key to its nearest pitch class. A TUNING maps keys to steps instead:
    // the root's key plays the root and each key up plays the next step - a keyboard has 12 keys an
    // octave and 31-EDO has 31 steps, so snapping would leave most of the tuning out of reach - unless
    // the scale asked for "nearest", which snaps each key to the tuning's nearest pitch.
    const resolve = (name, keys) => {
      const tuning = parseScaleName(name);
      if (!tuning.tuned) return { pcs: scalePitchClasses(name) ?? [] };
      return keys === 'nearest' ? { nearest: name } : { tuned: name, rootKey: Math.round(tuning.rootMidi) };
    };
    // A patterned scale is resolved per note, from the name in force where the note lands.
    const byName = new Map();
    const resolved = pitchOps.map((e) => {
      if (e.op !== 'scale') return e;
      return e.names ? { names: e.names, keys: e.keys } : resolve(e.name, e.keys);
    });
    // Read as the note arrives, which is when it is heard: a control read here records (see motion.mjs).
    return (noteIn, sec) => withLiveReads(() => this._readAt(this.transport.cycleAt(sec), (cycle) => {
      let v = noteIn;
      for (let e of resolved) {
        if (e.names) {
          const name = e.names.sample(sec, this.transport.cps, cycle);
          if (name == null) return null;
          const key = `${name}|${e.keys}`;
          if (!byName.has(key)) {
            try { byName.set(key, resolve(String(name), e.keys)); } catch { byName.set(key, null); }
          }
          e = byName.get(key);
          if (!e) return null;
        }
        if (e.tuned) {
          v = degreeToMidi(Math.round(v) - e.rootKey, e.tuned);
          continue;
        }
        if (e.nearest) { // .scale(tuning, "nearest"): the key's own pitch, snapped into the tuning
          v = quantizeToScale(v, e.nearest);
          continue;
        }
        if (e.pcs) {
          v = quantizeToPcs(Math.round(v), e.pcs);
          continue;
        }
        const b = e.sig.sample(sec, this.transport.cps, cycle);
        if (b == null) return null;
        v = e.fn(v, Number(b));
      }
      // Kept to a thousandth of a semitone, as roll data is: poptart's own instruments play a pitch
      // between the keys exactly, and the engine rounds it for a plugin.
      return Number.isFinite(v) ? Math.min(127, Math.max(0, Math.round(v * 1000) / 1000)) : null;
    }));
  }

  // `nowSec` is the tick's own clock reading, passed in so every event of one tick is measured
  // against the same instant; it only matters to an EARLY time shift, which is the one thing here
  // that can ask to be scheduled in the past (see _timeShiftSec).
  /**
   * A hit of the pads at `padsKey` (see pads.mjs), played now rather than on the next step through
   * the lookahead: the track read once more at this moment with `hits` in it, and whatever that read
   * adds sent straight to the engine - by _scheduleNoteEdges, so the chain does to the hit exactly
   * what it does to any event. A track that does not read these pads adds nothing.
   */
  playNow(padsKey, hits) {
    if (!this._running || !this.pattern?.stepsForCycle) return;
    withDefDeck(this.deck, () => {
      const nowSec = this.engine.getTime();
      const c = this.transport.cycleAt(nowSec);
      if (!Number.isFinite(c)) return;
      // A hair either side, so the hit's own position is inside whatever rounding it takes.
      const from = c - 1e-9;
      const to = c + 1e-6;
      const id = ({ step, cycle }) => `${cycle}|${step.start}|${JSON.stringify(step.value)}|${JSON.stringify(step.cfg ?? null)}`;
      const had = new Set([...this._songSteps(this.pattern.stepsForCycle, from, to)].map(id));
      const steps = [...withPadsNow({ key: padsKey, pos: this._songAt(c), hits }, () => this._songSteps(this.pattern.stepsForCycle, from, to))]
        .filter((x) => !had.has(id(x)));
      if (steps.length) this._scheduleNoteEdges(from, to, nowSec, steps);
    });
  }

  /**
   * Where the rows a controller shows are, over the window just sent (see row-probe.mjs): the track
   * read once more with those rows' cells all filled in, and each event carrying a cell's span
   * reported with its time - the time this window's notes were given, by the same clock. Reads only;
   * nothing is sent to the engine.
   */
  _probeRows(fromCycle, toCycle) {
    const rows = probedRows().filter((r) => r.deck === this.deck);
    if (!rows.length || !this.pattern?.stepsForCycle) return;
    const cellOf = new Map();
    for (const r of rows) for (const [a, b, item] of r.spans) cellOf.set(`${a}|${b}`, { key: r.key, item });
    if (!cellOf.size) return;
    let steps;
    try {
      steps = withRowProbe(new Set(rows.map((r) => r.key)), () => [...this._songSteps(this.pattern.stepsForCycle, fromCycle, toCycle)]);
    } catch {
      return; // the tick says what is wrong with the pattern
    }
    // At the time it is HEARD: a chain that is late by design has its notes sent early, and heard here.
    for (const { step, cycle, delta } of steps) {
      if (step.value == null || step.cont) continue;
      const seen = new Set();
      for (const loc of stepLocs(step)) {
        const hit = cellOf.get(`${loc[0]}|${loc[1]}`);
        if (!hit || seen.has(hit.key)) continue;
        seen.add(hit.key);
        const start = this.transport.secAt(cycle + step.start - delta);
        const end = this.transport.secAt(cycle + step.end - delta);
        rowStep(hit.key, hit.item, start, end);
      }
    }
  }

  _scheduleNoteEdges(fromCycle, toCycle, nowSec = this.engine.getTime(), given = null) {
    if (!this.pattern.stepsForCycle) return; // top-level pattern has no note structure (e.g. a bare LFO)
    // How early the chain needs its notes (see _compensation). Everything below is worked out at
    // the time the note is HEARD; only what goes to the engine moves, at the very end.
    const comp = this._comp?.[0] ?? 0;

    // Only onsets newly entering the lookahead window - each tick advances `fromCycle` to the
    // previous tick's `toCycle`, so this never double-fires. The window is tested against the GRID
    // position, never the nudged one: an event belongs to the tick its written position falls in,
    // and moving that test would either double-fire an event or drop one whenever a shift carried
    // it across a window edge. Each step comes with its SONG position (see setSongClock): that is
    // where the pattern has it and where every channel is read, while the transport position, one
    // offset away, is when it plays.
    // Read as the window being sent, so a live button's press not yet placed lands on a step this
    // window or a later one sends (see triggers.mjs). The steps are read here, before the loop.
    const window = { deck: this.deck, from: fromCycle, to: toCycle, posAt: (c) => this._songAt(c) };
    // `given`: the steps of a pad hit played now (see playNow), read already.
    const steps = given ?? withPressWindow(window, () => this._songSteps(this.pattern.stepsForCycle, fromCycle, toCycle));
    for (const { step, cycle, delta } of steps) {
      stepHeard(cycle + step.start, cycle + step.end, delta); // what was read for it is what is heard
      if (step.value == null) continue; // rest
      if (step.cont) continue; // tie/hold: the sounding event's onset was in an earlier step

      const songStart = cycle + step.start;
      const stepStartCycle = songStart - delta;

      const gridSec = this.transport.secAt(stepStartCycle);
      // How long it rings: the step's own width times its clip channel. This is where clip is
      // applied - it's a key on the event like any other (see soundingEnd), so the noteOff simply
      // lands later, possibly cycles later, with nothing about the pattern's structure changed.
      const songEnd = cycle + this._soundingEnd(step, gridSec, songStart);
      const stepEndCycle = songEnd - delta;

      // Where it actually plays: its grid position plus whatever .nudge()/.swing() move it by
      // (see timeShift), the other control read at the point of emission. Every channel above and
      // below is sampled at the GRID position, shift included - the event's musical position is
      // where it was written, and swing moves the sound, not the note.
      // The floor is measured from the moment the note is SENT to sound, which compensation moves
      // earlier - hence `nowSec + comp`.
      const shiftSec = this._timeShiftSec(step, songStart, delta, gridSec, nowSec + comp);
      const onsetSec = gridSec + shiftSec;
      // The END is warped too, and at ITS OWN grid position rather than the onset's - swing bends
      // the time axis, so both edges of the note follow the bend they each sit on. Translating the
      // whole event by the onset's shift instead would have a swung note ring straight through the
      // straight note that follows it: a default (clip 1) note ends exactly where the next one
      // begins, and moving only one of those two apart by a third of a slot puts one event's
      // noteOff a long way inside the next event's note - which on a repeated pitch (a swung
      // bassline on one note) silences every second note partway through. Warping both edges keeps
      // the gap between consecutive events exactly as it was written, and leaves the noteOff and
      // the next noteOn coincident, which is the case NOTE_OFF_EARLY_SEC already handles.
      const endGridSec = this.transport.secAt(stepEndCycle);
      const endStep = endEdgeStep(step, songEnd - Math.floor(songEnd));
      const endSec = endGridSec + this._shiftSecAt(endStep, songEnd, delta, endGridSec);
      // A note can't end before it starts - reachable only by mixing a late onset nudge with an
      // early one at the end position, but the engine would take a backwards span literally.
      const offsetSec = Math.max(onsetSec + MIN_SOUNDING_SEC, endSec);

      // Velocity is one note channel now, read uniformly for both track kinds (see _velAt): the
      // merged step.vel wins, else the channel is sampled at the onset, else it's unset.
      const velocity = this._velAt(step, gridSec, songStart);
      // .log() prints where the event is HEARD - a swung note reads at the position it plays, not
      // the one it was written at. Unshifted events skip the round trip so their positions stay
      // the exact fractions the grid produced.
      const logAt = !this.pattern.logging
        ? null
        : shiftSec === 0
          ? [stepStartCycle, stepEndCycle]
          : [this.transport.cycleAt(onsetSec), this.transport.cycleAt(offsetSec)];
      if (this.pattern.sampler) {
        // dur() reads the note being emitted: the span the engine will actually gate it for.
        const cfg = withEventSpan({ onsetSec, endSec: offsetSec }, () => this._sampleConfigAt(step, gridSec, songStart));
        if (velocity !== undefined) cfg.vel = velocity; // scales the sample's gain; unset = engine default
        // What the engine resolves to files: a bare name is a pack (a folder), "sp:" a named
        // pack (a _pack() definition), "file:"/"rec:"/"say:" one exact file (se/sr/say). Only the two packs
        // take the index suffix - the other two address a single file, so a ":" in one of those
        // values belongs to the name.
        const kind = this.pattern.samplerKind ?? 'pack';
        let pack = String(step.value);
        if (kind === 'pack' || kind === 'named') {
          // Index shorthand: s("bd:4") = s("bd").i(4). An explicit .i() wins over the suffix.
          const m = /^(.+):(-?\d+)$/.exec(pack);
          if (m) {
            pack = m[1];
            if (cfg.index === undefined) cfg.index = Number(m[2]);
          }
          if (kind === 'named') pack = `sp:${pack}`;
        } else {
          pack = `${kind === 'rec' || kind === 'say' ? kind : 'file'}:${pack}`;
        }
        // The engine reports back what it resolved the config down to (fit -> rate, slice ->
        // window, and the window's length in seconds) - that's what .log() prints, since none
        // of it can be known here: it depends on the sample file's own length.
        const info = this.engine.playSample(this.trackId, pack, cfg, onsetSec - comp, offsetSec - comp);
        // A pad's hit is a note played by hand, as a key is: logged for the roll's record and capture.
        if (step.hitVel !== undefined) {
          padPlayed(this, {
            note: Number.isFinite(cfg.note) ? cfg.note : 60,
            index: Number.isFinite(cfg.index) ? cfg.index : null,
            slice: Number.isFinite(cfg.slice) ? cfg.slice : null,
            vel: step.hitVel,
            start: this.transport.cycleAt(onsetSec),
            end: this.transport.cycleAt(offsetSec),
          });
        }
        if (logAt) {
          this._logEvent(logAt[0], logAt[1], formatSampleEvent(pack, cfg, info, stepEndCycle - stepStartCycle));
        }
      } else {
        // Not rounded: a fractional note is a microtone, and an instrument that can play one
        // should get it. Whatever speaks MIDI rounds on its own side (see the OSC engine).
        // Whole octaves on top of whatever the chain made of the pitch (see Sig#octave).
        const octaves = Math.round(Number(channelAt('octave', step, this.pattern.noteChannels, gridSec, this.transport.cps, songStart)) || 0);
        const midiNote = pitchOfValue(step.value) + 12 * octaves;
        const vel = velocity ?? 1.0; // unset velocity on a synth note is full
        if (logAt) {
          this._logEvent(logAt[0], logAt[1], formatNoteEvent(midiNote, vel));
        }
        if (vel <= 0) continue;
        if (step.hitVel !== undefined) {
          padPlayed(this, { note: midiNote, index: null, slice: null, vel: step.hitVel, start: this.transport.cycleAt(onsetSec), end: this.transport.cycleAt(offsetSec) });
        }
        // A note marked to slide (see Sig#slide) says so; an engine that can't slide plays it plainly.
        const slide = Number(channelAt('slide', step, this.pattern.noteChannels, gridSec, this.transport.cps, songStart)) > 0;
        const offSec = Math.max(onsetSec + 0.001, offsetSec - NOTE_OFF_EARLY_SEC) - comp;
        // A note whose pitch keeps moving goes with an id, so the engine can move its voice while
        // it is held (see _pollLivePitches) and end that voice and no other.
        if (typeof step.livePitch === 'function' && typeof this.engine.notePitch === 'function') {
          this._noteId = this._noteId >= LIVE_NOTE_ID_MAX ? 1 : this._noteId + 1;
          const id = this._noteId;
          this.engine.noteOn(this.trackId, midiNote, Math.min(1, vel), onsetSec - comp, slide ? { slide: true, id } : { id });
          this.engine.noteOff(this.trackId, midiNote, offSec, { id });
          this._livePitches.set(id, { note: midiNote, sent: midiNote, livePitch: step.livePitch, onSec: onsetSec - comp, offSec });
          continue;
        }
        if (slide) this.engine.noteOn(this.trackId, midiNote, Math.min(1, vel), onsetSec - comp, { slide: true });
        else this.engine.noteOn(this.trackId, midiNote, Math.min(1, vel), onsetSec - comp);
        this.engine.noteOff(this.trackId, midiNote, offSec);
      }
    }
  }

  // One .log() line: which track, the event's onset and end as absolute cycle positions (so it
  // lines up with the transport and with the other tracks), then the event itself.
  _logEvent(fromCycle, toCycle, body) {
    eventLogger(`[${this.label}] ${cyc(fromCycle)} -> ${cyc(toCycle)}  ${body}`);
  }

  // The velocity of one note event, read uniformly (all-signals model): the value merged onto the
  // step by a discrete vel channel wins (step.vel, from .vel("1 0.5")/.as("note:vel")/pianoroll);
  // otherwise a continuous vel channel (vel(sine)/vel(0.6)) is sampled at the onset; otherwise it's
  // unset (undefined) and the caller supplies the default (full on a synth, engine default gain on a
  // sampler). Maps to MIDI velocity or sample gain depending on the track kind - one read either way.
  /**
   * Whether control `c` of `sig` is a device's Trigger driven by a rhythm: a step pattern (seq(),
   * steps(), a mini string, n()) on the Trigger of a device struck by notes (a low-pass gate, a
   * ducker). That is struck on each hit (see _scheduleStrikes) and never polled. Anything else on
   * Trigger - a button(), a 0/1 signal, a modulator - is polled, and strikes as it rises past a half.
   */
  _struck(sig, c) {
    if (typeof this.engine.strikeDevice !== 'function' || c.slot === CHANNEL_SLOT) return false;
    if (typeof c.sig?.stepsForCycle !== 'function' || c.sig.lfoIR || c.sig.envIR || c.sig.ccIR) return false;
    const device = c.slot === 0 ? sig.instrument : sig.fxChain?.[c.slot - 1];
    return deviceParamSpec(typeof device === 'string' ? device : null, String(c.name))?.id === 'trigger';
  }

  // A rhythm on a device's Trigger (see _struck): each hit strikes the device in that slot at its
  // step's onset, timestamped like a note and as early as a note reaching that slot is (see
  // _compensation). A rest does not strike, and neither does a step of exactly 0 or false - except
  // in a pattern of notes or degrees, where 0 is a note and every step that sounds strikes. The
  // strike's velocity is the step's own, else full; the device scales it by its Level.
  _scheduleStrikes(fromCycle, toCycle) {
    const sig = this.pattern;
    for (const c of this._expanded(sig).entries) {
      if (!this._struck(sig, c)) continue;
      const pitched = rhythmPitched(c.sig, c.notes);
      for (const { step, cycle, delta } of this._songSteps(c.sig.stepsForCycle, fromCycle, toCycle)) {
        if (!rhythmHit(step, pitched)) continue;
        const songStart = cycle + step.start;
        const atSec = this.transport.secAt(songStart - delta);
        const vel = channelAt('vel', step, c.sig.noteChannels, atSec, this.transport.cps, songStart) ?? 1;
        if (!(vel > 0)) continue;
        this.engine.strikeDevice(this.trackId, c.slot, Math.min(1, vel), atSec - (this._comp?.[c.slot] ?? 0));
      }
    }
  }

  // A rhythm's env() (Sig#env): its gate opens at each hit's onset and closes at the end of the
  // hit's step, timestamped like a note and as early as a note reaching that slot is. The hits are
  // walked as edges in time order, so the gate is a held count as the notes' is: a hit inside an
  // open gate restarts the attack only with `retrigger`, and the gate closes when the last hit
  // ends. An end lands a hair early (NOTE_OFF_EARLY_SEC), so back-to-back hits close and reopen
  // it, as back-to-back notes do. A rest, a 0 or false (but for notes) or velocity 0 opens nothing.
  _scheduleEnvHits(fromCycle, toCycle) {
    if (typeof this.engine.gateParamEnv !== 'function') return;
    const cps = this.transport.cps;
    const untilSec = this.transport.secAt(toCycle);
    for (const m of this._activeModulators.values()) {
      const ir = m.sig.envIR;
      if (m.kind !== 'env' || !ir?.hits) continue;
      const gate = (m.hitGate ??= { held: 0, ends: [] });
      const edges = [];
      for (const { step, cycle, delta } of this._songSteps(ir.hits.stepsForCycle, fromCycle, toCycle)) {
        if (!rhythmHit(step, ir.hitsPitched)) continue;
        const songStart = cycle + step.start;
        const onSec = this.transport.secAt(songStart - delta);
        const vel = channelAt('vel', step, ir.hits.noteChannels, onSec, cps, songStart);
        if (vel != null && !(vel > 0)) continue;
        const endSec = this.transport.secAt(cycle + step.end - delta);
        edges.push({ atSec: onSec, on: true });
        gate.ends.push(Math.max(onSec + 0.001, endSec - NOTE_OFF_EARLY_SEC));
      }
      gate.ends.sort((a, b) => a - b);
      while (gate.ends.length && gate.ends[0] < untilSec) edges.push({ atSec: gate.ends.shift(), on: false });
      // An end before an onset at the same moment: the gate closes, then opens again.
      edges.sort((a, b) => a.atSec - b.atSec || Number(a.on) - Number(b.on));
      const early = this._comp?.[m.slot] ?? this._comp?.[0] ?? 0;
      for (const e of edges) {
        if (e.on) {
          if (gate.held === 0 || ir.retrigger) this.engine.gateParamEnv(this.trackId, m.slot, m.name, true, e.atSec - early);
          gate.held += 1;
        } else if (gate.held > 0) {
          gate.held -= 1;
          if (gate.held === 0) this.engine.gateParamEnv(this.trackId, m.slot, m.name, false, e.atSec - early);
        }
      }
    }
  }

  // Patterned lfo("<pluck swell>"): the engine compiles every named shape up front and holds one
  // of them; this schedules WHICH, on the shape pattern's own step grid, timestamped like a note.
  // A swap restarts the new shape from its beginning - a modulator that changed shape mid-rise and
  // carried on at the old phase would be neither shape - so the anchor clock (see _anchorLFOs) is
  // re-based to the swap as well.
  _scheduleShapeSwaps(fromCycle, toCycle) {
    if (typeof this.engine.setParamShape !== 'function') return;
    for (const m of this._activeModulators.values()) {
      const ir = m.sig.lfoIR;
      if (!ir?.shapePattern?.stepsForCycle) continue;
      for (const { step, cycle, delta } of this._songSteps(ir.shapePattern.stepsForCycle, fromCycle, toCycle)) {
        if (step.value == null || step.cont) continue; // a rest holds the shape that is playing
        const at = cycle + step.start - delta; // transport: the phase below counts in it
        const index = ir.shapeNames.indexOf(String(step.value).trim());
        // A modulator this scheduler has not tracked (a fresh one, or an LFO the eval changed)
        // asserts the shape at its first step rather than assuming it: the engine may be holding
        // any shape, and a scheduler that assumed the first would skip the message that puts it
        // right. The engine no-ops when it already agrees. An LFO the eval left alone carries its
        // index over (see setPattern), so its phase origin is not re-based to a swap that the
        // engine never made.
        if (index < 0 || index === m.shapeIndex) continue;
        m.shapeIndex = index;
        const atSec = this.transport.secAt(at);
        if (ir.rateSig) {
          // The new shape starts at the rate in force at the swap. The engine's own idea of the
          // rate is whatever was last scheduled, which may be a change further on in the window.
          const rateHz = withLiveReads(() => lfoRateHz(ir, this.transport.cps, at), RATE_READS);
          this.engine.setParamShape(this.trackId, m.slot, m.name, index, atSec, rateHz);
        } else {
          this.engine.setParamShape(this.trackId, m.slot, m.name, index, atSec);
        }
        // Phase restarts at the swap, so that is where the anchor's phase formula counts from -
        // in both units, since a synced rate counts the swap's cycle and a Hz one its second.
        // In the note-gated modes the engine defers the swap to the next gate and keeps its own
        // time anyway - those are never anchored (see _anchorLFOs).
        m.phaseOriginSec = atSec;
        m.phaseOriginCycle = at;
      }
    }
  }

  // Patterned plugin state (Sig#preset): `.preset("<init growl>")` reads its names on their own
  // step grid and pushes each preset's captured program into the slot at that step's onset,
  // timestamped like a note. A rest holds whatever is loaded - a slot with nothing in it would be
  // a plugin reset to its defaults, which is not what a gap in a pattern has ever meant.
  //
  // Whether anything is actually sent is decided by the same _appliedStates cache the `{ state }`
  // argument uses, so a state the plugin already holds costs nothing: a re-eval that changed no
  // preset sends nothing, and neither does the eval right after auto-pin captured a state OUT of
  // the plugin (see markStateApplied) - which would otherwise make it reload what it just gave us.
  //
  // A window that opens MID-pattern - a deck started against a clock that is already running
  // (DJ mode's deck B coming in while deck A plays), or a re-eval that changed a name - has
  // missed the onset of the preset that is in force right now, and would leave the plugin on
  // whatever it holds (init, on a freshly opened one) until the pattern's next onset came round,
  // up to a whole cycle later. So the first window after a start or a setPattern also applies
  // the most recent name at or before its opening edge, immediately (an untimed push, which on
  // a cold plugin also holds the notes until the program is in - see the engine's
  // setPluginState). The window's own onsets follow as usual. Never reaches back past cycle 0:
  // a cyclic pattern would happily answer for cycle -1, and nothing was in force before the
  // downbeat.
  _schedulePresetSwaps(fromCycle, toCycle) {
    if (typeof this.engine.setPluginState !== 'function') return;
    const catchUp = this._presetCatchUp;
    this._presetCatchUp = false;
    for (const [slotStr, sig] of Object.entries(this.pattern.presetPatterns ?? {})) {
      if (!sig.stepsForCycle) continue; // a preset name has to come from a step grid to have an onset
      const slot = Number(slotStr);
      // Held by the editor: the panel owns this slot until it closes (see holdPreset), or its
      // plugin is being edited by hand and holds a program no swap may overwrite (see
      // holdPluginState). Nothing is queued either, so livePreset goes on naming the preset that
      // is really sounding - which is the one a knob turned now belongs to.
      if (this._presetHold.has(slot) || this._stateHold.has(slot)) continue;
      if (catchUp) {
        // Looked for in SONG time, which is where the pattern has its names (see setSongClock); the
        // queue wants seconds, so the name's distance back from the window's song edge is carried
        // back from its transport edge.
        const songFrom = this._songAt(fromCycle);
        const inForce = this._presetInForceBefore(sig, songFrom);
        if (inForce) {
          const queue = this._presetQueue(slot);
          queue.push({ atSec: this.transport.secAt(fromCycle - (songFrom - inForce.at)), name: inForce.name });
          this._livePresets.set(slot, queue);
          const why = this._applyPreset(slot, inForce.name, null);
          if (why && !this._presetWarned.has(`${slot} ${inForce.name}`)) {
            this._presetWarned.add(`${slot} ${inForce.name}`);
            warnPattern(`[scheduler] track "${this.label}" slot ${slot}: ${why}`);
          }
        }
      }
      for (const { step, cycle, delta } of this._songSteps(sig.stepsForCycle, fromCycle, toCycle)) {
        if (step.value == null || step.cont) continue;
        const name = String(step.value).trim();
        if (!name) continue;
        const atSec = this.transport.secAt(cycle + step.start - delta);
        // Recorded whether or not a state is pushed: this name IS the one sounding from here,
        // so it is where a capture off that plugin belongs even if nothing has been captured
        // into it yet. That empty case is the whole authoring loop - see Sig#preset.
        const queue = this._presetQueue(slot);
        queue.push({ atSec, name });
        this._livePresets.set(slot, queue);
        // Applied a hair before the onset it belongs to, so the program is in by the time the
        // notes at that onset play (see PRESET_SWAP_LEAD_SEC). The QUEUE still carries the true
        // onset: which preset a knob you turn belongs to is a question about the music, not
        // about how long a plugin takes to swallow a program.
        // Early by the delay of this slot and everything after it (see _compensation): a swap on
        // the instrument is heard through the whole chain, one on the last effect through itself.
        const why = this._applyPreset(slot, name, atSec - PRESET_SWAP_LEAD_SEC - (this._comp?.[slot] ?? 0));
        if (why && !this._presetWarned.has(`${slot} ${name}`)) {
          this._presetWarned.add(`${slot} ${name}`);
          warnPattern(`[scheduler] track "${this.label}" slot ${slot}: ${why}`);
        }
      }
    }
  }

  // The latest named step strictly before song position `fromCycle` (the one whose program should
  // be in when a window opens there), or null. Null too when a named step sits exactly ON the opening edge:
  // the window itself applies that one, and the previous program would only be loaded to be
  // replaced in the same breath. Looks back a bounded number of cycles, never below cycle 0.
  _presetInForceBefore(sig, fromCycle) {
    const named = (step) => step.value != null && !step.cont && String(step.value).trim();
    const first = Math.floor(fromCycle);
    for (let cycle = first; cycle >= Math.max(0, first - PRESET_CATCH_UP_CYCLES); cycle--) {
      let best = null;
      for (const step of sig.stepsForCycle(cycle)) {
        const at = cycle + step.start;
        const name = named(step);
        if (!name) continue;
        if (at === fromCycle) return null;
        if (at < fromCycle && (!best || at > best.at)) best = { at, name };
      }
      if (best) return best;
    }
    return null;
  }

  // Puts one named preset into a slot at `atSec` (null = now), unless the plugin already holds
  // exactly that program (see _appliedStates) or the preset has nothing to say. Returns the reason it didn't,
  // or null - the caller decides whether that is worth a line, since the pattern's swaps come
  // round every cycle and the editor's hold happens once.
  _applyPreset(slot, name, atSec) {
    if (typeof this.engine.setPluginState !== 'function') return null;
    const plugin = [this.pattern?.instrument, ...(this.pattern?.fxChain ?? [])][slot] ?? null;
    const { state: inCode, why } = resolvePreset(name, plugin, defScopeOf(this.deck));
    // A capture that has not reached the buffer yet outranks the definition: it came out of this
    // very plugin, and the definition is still a poll or two behind (see _capturedPresets). Without
    // this, the eval after a chain edit hands the plugin it just reopened the pre-tweak program.
    const state = this._capturedPresets.get(`${plugin}\0${name}`) ?? inCode;
    if (!state) return why;
    const key = `${slot}:${plugin}`;
    if (this._appliedStates.get(key) === state) return null;
    this._noteStatePush(key, state, this.engine.setPluginState(this.trackId, slot, state, atSec));
    return null;
  }

  // Velocity, with a groove's accent row folded in where the pattern has one (see grooveVelScale).
  // Scaled HERE rather than written into the pattern, for the same reason swing is applied at emit
  // time: `.vel()` keeps the values it was given, and the accents come off again the moment the
  // groove does. Returns undefined where nothing sets velocity at all - the callers' own default
  // stands - so a groove that says nothing about accents leaves that untouched.
  _velAt(step, onsetSec, onsetCycle) {
    const vel = channelAt('vel', step, this.pattern.noteChannels, onsetSec, this.transport.cps, onsetCycle);
    // A pad's hit scales it by how hard the pad was hit (see pads.mjs).
    const scale = grooveVelScale(step, this.pattern.noteChannels, onsetSec, this.transport.cps, onsetCycle, this.pattern.groove)
      * (Number.isFinite(step.hitVel) ? step.hitVel : 1);
    return scale === 1 ? vel : (vel ?? 1) * scale;
  }

  // Where this event stops sounding, in cycle-relative coordinates (see soundingEnd): the step's own
  // width times its clip channel. Read in transport time, so a continuous clip lines up with the
  // clock the note is actually played against.
  _soundingEnd(step, onsetSec, onsetCycle) {
    return soundingEnd(step, this.pattern.noteChannels, onsetSec, this.transport.cps, onsetCycle);
  }

  // How far off its grid position this event plays, in SECONDS: what .nudge()/.swing() ask for (see
  // pattern-core's timeShift, which works in cycles) converted through the transport, so a shift
  // means the same fraction of a step whatever the tempo is doing.
  //
  // Only the early direction has a limit, and it isn't musical: the note has to reach the engine
  // before it is due (see MAX_EARLY_SHIFT_SEC). Late shifts have no ceiling at all - the timestamp
  // is simply later - which is why swing, shuffle and every traditional groove, all of which only
  // ever delay, are unaffected by any of this. A shift that would land in the past is pulled up to
  // the earliest playable moment and warned about once per track: the note plays a touch late
  // rather than jumping the queue, and the console says which track asked for the impossible.
  // The shift asked for at one grid position, in seconds and with nothing clamped - the shared half
  // of the two edges. For the onset that is the event itself, stamped values and all; for the end it
  // is a stand-in step at the end's own position, so the time channels are read THERE. That is what
  // makes an end landing on the next event's onset pick up the same shift that event will play with,
  // and what a per-step stamp can't answer for: a stamp belongs to the event it is on, so a channel
  // with a grid of its own is the only thing that can say what happens where this note stops.
  // `songCycle` is where the channels are read and `delta` the song-minus-transport offset that puts
  // the shifted position back on the transport (see setSongClock).
  _shiftSecAt(step, songCycle, delta, atSec) {
    const shift = timeShift(step, this.pattern.noteChannels, atSec, this.transport.cps, songCycle, this.pattern.groove);
    if (!shift) return 0;
    return this.transport.secAt(songCycle - delta + shift) - atSec;
  }

  _timeShiftSec(step, songCycle, delta, onsetSec, nowSec) {
    let shiftSec = this._shiftSecAt(step, songCycle, delta, onsetSec);
    if (!shiftSec) return 0;
    // The budget is a fixed number of seconds rather than "however much lead this event happened to
    // be found with": the same note must move by the same amount on every pass, or an event sitting
    // near the window's edge would be pushed a different distance each cycle and jitter.
    if (shiftSec < -MAX_EARLY_SHIFT_SEC) {
      shiftSec = -MAX_EARLY_SHIFT_SEC;
      if (!this._earlyShiftWarned) {
        this._earlyShiftWarned = true;
        warnPattern(`[scheduler] track "${this.label}": an early nudge asks for more than ${Math.round(MAX_EARLY_SHIFT_SEC * 1000)}ms, which is as far ahead as a note can be scheduled - playing it ${Math.round(MAX_EARLY_SHIFT_SEC * 1000)}ms early instead. Late shifts (swing, shuffle) have no such limit.`);
      }
    }
    // The absolute floor the budget above normally keeps well clear of: a timestamp in the past
    // plays immediately and out of order, which is worse than playing a hair late.
    return Math.max(shiftSec, nowSec + MIN_SEND_LEAD_SEC - onsetSec);
  }

  /**
   * The slice set this track's sampler chops by at `sec` - what `.slices()` resolves to then, read
   * exactly as an event's is (see _sampleConfigAt) - or null where the pattern defines none and the
   * engine falls back to the file's own transients. For an audition of a chop from outside the
   * pattern (the piano roll's slice rows), which has to cut where the pattern would.
   */
  sliceSetAt(sec) {
    const sampler = this.pattern?.sampler;
    const slices = sampler?.slices;
    if (!slices) return null;
    const cycle = this.transport.cycleAt(sec);
    const set = slices.sample(sec, this.transport.cps, cycle);
    if (!set || sliceSetIsEmpty(set)) return null;
    // A division is laid over the file's FITTED length, and an audition carries no fit of its own
    // (it plays at the panel's rate) - so the chain's fit rides on the grid, and row 3 auditions
    // the chop an event on row 3 plays.
    if (set.grid?.every > 0 && sampler.fit) {
      const fit = sampler.fit === 'auto' ? 'auto' : Number(sampler.fit.sample(sec, this.transport.cps, cycle));
      if (fit === 'auto' || fit > 0) return { grid: { ...set.grid, fit } };
    }
    return set;
  }

  // Sampler config signals evaluated at one event's onset. `fit: 'auto'` passes through as-is
  // (the engine resolves it against the sample's length); everything else becomes a number or
  // stays undefined for the engine's default.
  //
  // A value merged onto the step wins over sampling the channel - exactly as step.vel does in
  // _velAt. That's what a `,`-stacked control needs: `.speed("1.1,0.9")` fans one hit out into two
  // events that sound TOGETHER, so there is no onset time at which sampling the channel could tell
  // them apart; each event carries the layer that made it (step.cfg, see crossMerge). Channels
  // with no step grid of their own (a plain number, an LFO) stamp nothing and are sampled here.
  _sampleConfigAt(step, onsetSec, onsetCycle) {
    const cfg = { secPerCycle: 1 / this.transport.cps };
    const at = (sig) => {
      const v = sig.sample(onsetSec, this.transport.cps, onsetCycle);
      return typeof v === 'number' ? v : v == null ? undefined : Number(v);
    };
    const src = this.pattern.sampler;
    const merged = step.cfg;
    const deferred = [];
    // vel is not here - it's a note channel (see _velAt), read the same way as on a synth track.
    for (const key of ['index', 'begin', 'end', 'loop', 'loopWrap', 'loopDir', 'speed', 'flip', 'stretch', 'stretchMode', 'fitMode',
      'slice', 'splice', 'spliceMode', 'note', 'attack', 'decay', 'sustain', 'release', 'envScale', 'grain']) {
      // A control that reads the sample's length (.play() - see withSampleLength) has no value
      // until the engine knows which file plays: it is read again there, with that length, through
      // cfg.atLength. Every control is read inside the scope that finds out.
      const read = src[key] ? withSampleLength(undefined, () => at(src[key])) : null;
      if (read?.read) {
        deferred.push(key);
      } else if (merged && merged[key] !== undefined) {
        cfg[key] = merged[key];
      } else if (read) {
        const v = read.value;
        if (v !== undefined && !Number.isNaN(v)) cfg[key] = v;
      }
    }
    if (deferred.length) {
      // The engine calls this with the event's sample length in cycles - the fitted length, or the
      // natural one - and takes the numbers it answers, read at this event's onset.
      // Read later, outside this event's emission, so the event's span goes with it: a control
      // that mixes the length with dur() reads the dur() it would read here.
      const span = currentEventSpan();
      cfg.atLength = (length) => {
        const out = {};
        for (const key of deferred) {
          const v = withEventSpan(span, () => withSampleLength(length, () => at(src[key]))).value;
          if (v !== undefined && !Number.isNaN(v)) out[key] = v;
        }
        return out;
      };
    }
    // .loopwrap()/.loopdir()/.splicemode() carry mode NUMBERS rather than amounts, so whatever
    // the channel produced picks a mode by rounding and wrapping (see loopModeAt) - that's what
    // lets a continuous signal drive them. Done here so the engine and the .log() line agree.
    for (const key of ['loopWrap', 'loopDir', 'spliceMode', 'fitMode', 'stretchMode']) {
      if (cfg[key] !== undefined) cfg[key] = loopModeAt(key, cfg[key]);
    }
    // The slice SET is the odd one out: its value is a positions array (or a map of them, keyed by
    // file), not a number, so it can't go through at() with the rest. Sampled here like any channel
    // (a `<tight loose>` of names resolves per onset - see slicesSignal) and passed on whole: which
    // file the map answers for is the engine's to decide, since only it knows what the source and
    // index resolved to on disk. Left off the event where the pattern defines none, which is what
    // makes the engine fall back to the file's own transients.
    if (src.slices) {
      const set = src.slices.sample(onsetSec, this.transport.cps, onsetCycle);
      if (set && !sliceSetIsEmpty(set)) cfg.slices = set;
    }
    // .bank() names a pack family, not an amount: passed on as the name, and the engine resolves it
    // against the packs it has (see OscEngine#_bankRef).
    if (src.bank) {
      const bank = src.bank.sample(onsetSec, this.transport.cps, onsetCycle);
      if (bank != null) cfg.bank = bank;
    }
    if (cfg.grain > 0.5) this._grainConfigAt(cfg, onsetSec, onsetCycle);
    if (src.fit === 'auto') {
      cfg.fit = 'auto';
    } else if (merged && merged.fit !== undefined) {
      cfg.fit = merged.fit;
    } else if (src.fit) {
      const v = at(src.fit);
      if (v !== undefined && !Number.isNaN(v)) cfg.fit = v;
    }
    return cfg;
  }

  // What a granular event carries beyond the ordinary sampler config. The window is per event, like
  // a slice set: breakpoints, which the engine renders. The live controls are the odd ones - the
  // voice reads them off the track for as long as it sounds (see GRAIN_CHANNELS), so an event has no
  // need of them EXCEPT at its very first grain, which fires with the voice and would otherwise
  // read whatever the last poll left there, or nothing at all on the first event after play. So
  // the onset's own values ride along and the engine seeds the track with them as the voice starts.
  _grainConfigAt(cfg, onsetSec, onsetCycle) {
    const at = (sig) => {
      const v = sig?.sample(onsetSec, this.transport.cps, onsetCycle);
      return typeof v === 'number' && !Number.isNaN(v) ? v : undefined;
    };
    const channel = this.pattern.channel;
    cfg.grainSize = at(channel.grainsize);
    cfg.grainRate = at(channel.grainrate);
    cfg.grainPan = at(channel.grainpan);
    const shape = this.pattern.sampler.grainShape?.sample(onsetSec, this.transport.cps, onsetCycle);
    if (shape) cfg.grainShape = shape;
    // A streamed position is the voice's position, and cfg.begin - sampled off the same signal a
    // moment ago - is where it starts. Otherwise the voice stays on the event's own begin, which is
    // the engine's to resolve (a .slice() lands there too).
    if (grainPosSig(this.pattern)) cfg.grainPosLive = 1;
  }

  // Pins every free-running LFO's phase to the transport clock (see LFO_ANCHOR_INTERVAL_SEC).
  // Anchors are sent lookahead-ahead like note events, so the engine applies them at the exact
  // target time; one sent while the engine is still setting the modulator up is dropped there
  // and the next periodic one locks it. Engines without anchorParamLFO just stay free-running.
  _anchorLFOs(nowSec) {
    if (typeof this.engine.anchorParamLFO !== 'function') return;
    const cps = this.transport.cps;
    for (const m of this._activeModulators.values()) {
      const ir = m.sig.lfoIR;
      if (!lfoAnchored(ir)) continue;
      // A patterned rate is sent in Hz with its anchor, so a tempo move is due at once rather
      // than at the next periodic anchor (see _sendModulator's rateFromAnchors).
      const tempoMoved = ir.rateSig != null && m.anchoredCps !== cps;
      if (!tempoMoved && m.anchoredAtSec != null && nowSec - m.anchoredAtSec < LFO_ANCHOR_INTERVAL_SEC) continue;
      const targetSec = nowSec + DEFAULT_LOOKAHEAD_SEC;
      this._anchorAt(m, targetSec, this.transport.cycleAt(targetSec));
      m.anchoredAtSec = nowSec;
    }
  }

  // Sends one anchor: sampleLfoIR's own phase count (lfoPhaseCount: cycles for a synced rate,
  // seconds for a Hz one, the integral for a patterned one), measured from the last shape swap
  // where there has been one - the swap restarted the shape, so counting from the grid origin
  // would immediately drag it back to a phase it never had. Both origins are carried, since which
  // one is read depends on the rate's unit. A patterned rate's anchor carries the rate in force
  // from that moment too, so the native modulator runs the same piecewise rate the count does.
  _anchorAt(m, atSec, atCycle) {
    const ir = m.sig.lfoIR;
    const cps = this.transport.cps;
    const from = m.phaseOriginSec == null ? null : { sec: m.phaseOriginSec, cycle: m.phaseOriginCycle };
    const total = withLiveReads(() => lfoPhaseCount(ir, atSec, cps, atCycle, from), RATE_READS);
    const phase01 = ((total % 1) + 1) % 1;
    if (ir.rateSig) {
      this.engine.anchorParamLFO(this.trackId, m.slot, m.name, phase01, atSec, withLiveReads(() => lfoRateHz(ir, cps, atCycle), RATE_READS));
      m.anchoredCps = cps;
    } else {
      this.engine.anchorParamLFO(this.trackId, m.slot, m.name, phase01, atSec);
    }
  }

  // A patterned rate (sine("<1 2 4>"), lfo(...).fast("<1 2>")): each change in the window goes out
  // as an anchor timestamped at the change, carrying the new rate and the phase the integral has
  // reached there - so the native modulator changes rate exactly on the step, from the phase the
  // JS count says, rather than on whichever poll noticed. A change that coincides with a shape
  // swap is the swap's: that restarts the shape at the rate in force (see _scheduleShapeSwaps).
  // Unanchored LFOs (noise, note-gated shapes) take their rate from _sendModulator's re-sends.
  //
  // A rate is read once per stretch of the grid and kept (see lfo-rate.mjs's rateLedger): a
  // control in it - `lfo(shape, { rate: knob(1) })` - plays the value it had when the stretch was
  // first read, and the scheduler, reading ahead of the clock, is what reads it first. So every
  // read of a rate here is heard, and a control in it is recorded (see motion.mjs's withLiveReads),
  // at exactly the stretch it was read for (RATE_READS).
  _scheduleRateChanges(fromCycle, toCycle) {
    if (typeof this.engine.anchorParamLFO !== 'function') return;
    const cps = this.transport.cps;
    for (const m of this._activeModulators.values()) {
      const ir = m.sig.lfoIR;
      if (!ir?.rateSig || !lfoAnchored(ir)) continue;
      for (const { at } of withLiveReads(() => lfoRateChanges(ir, fromCycle, toCycle, cps), RATE_READS)) {
        if (m.phaseOriginCycle != null && at <= m.phaseOriginCycle + 1e-9) continue;
        this._anchorAt(m, this.transport.secAt(at), at);
      }
    }
  }

  // The bus sends in force right now (Sig#bus). A send's name may be a PATTERN of names
  // (.bus("<reverb delay>"): where the output goes changes as the pattern turns over) and its
  // amount a SIGNAL (.bus("reverb", sine())), so this runs every tick, not just per eval. Sampled at
  // the time the values land, like every other polled control.
  //
  // The two halves go out by different routes because they cost very different things. A changed
  // set of NAMES is a re-route: buses acquired and released, the node tree reordered so a writer
  // runs before its readers. So names are diffed as a set and only pushed when they actually
  // change. A changed AMOUNT is one .set on a control the SynthDef already lags, which is what a
  // level polled at 30ms wants - sent per index, and only where it moved.
  _syncBusSends(nowSec) {
    if (typeof this.engine.setBusSends !== 'function') return;
    const applySec = nowSec + DEFAULT_LOOKAHEAD_SEC;
    const sends = [];
    this._readAt(this.transport.cycleAt(applySec), (applyCycle) => {
      (this.pattern?.busSends ?? []).forEach((send, i) => {
        // A patterned name resting (a `~` step, or a value the pattern doesn't cover) means no send
        // at all for as long as the rest lasts - the send drops out of the set, which frees the bus
        // if nothing else feeds it, rather than sending to it at zero.
        let name = send.name;
        if (typeof name !== 'string') {
          const v = name.sample(applySec, this.transport.cps, applyCycle);
          if (v == null) return;
          name = String(v).trim();
          if (!name) return;
        }
        let amount = send.amount;
        if (typeof amount !== 'number') {
          const v = Number(amount.sample(applySec, this.transport.cps, applyCycle));
          // A resting/non-numeric level holds the last one sent, same as a polled param (see
          // _pollGenericParams) - the send is still routed, so silently dropping to 0 would be a
          // louder mistake than staying where it was.
          amount = Number.isNaN(v) ? this._sentAmountFor(sends.length, name) : v;
        }
        // `i` is the send's index among the pattern's: what the routing plan names a send written
        // inside the chain by (see route.mjs), so the engine can tap it where it is written.
        sends.push({ name, amount, i });
      });
    });

    if (sends.length === 0) {
      if (this._busRouted) this.engine.clearBusSends(this.trackId);
      this._busRouted = false;
      this._sentBusSends = [];
      return;
    }
    const prev = this._sentBusSends;
    const rerouted = !prev || prev.length !== sends.length || sends.some((s, k) => s.name !== prev[k].name || s.i !== prev[k].i);
    if (rerouted) {
      // setBusSends carries the levels with it, so nothing more is needed this tick.
      this.engine.setBusSends(this.trackId, sends);
    } else if (typeof this.engine.setBusSendAmount === 'function') {
      for (let i = 0; i < sends.length; i++) {
        if (sends[i].amount !== prev[i].amount) this.engine.setBusSendAmount(this.trackId, i, sends[i].amount, applySec);
      }
    }
    this._busRouted = true;
    this._sentBusSends = sends;
  }

  // The level index `i` is currently sending at, if it is still the same bus - what a resting
  // signal level holds at. Falls back to unity for a send that has only just appeared.
  _sentAmountFor(i, name) {
    const prev = this._sentBusSends?.[i];
    return prev && prev.name === name ? prev.amount : 1;
  }

  // A whole modulator on bend - `.bend(lfo("saw").range(0, 9))`, which is the most natural way to
  // write one - runs NATIVELY: the engine is handed the shape once and drives the control itself,
  // so the poll below never sees a value and never gets to check it. Its reach is known without
  // sampling anything, though, which makes this the better place to notice it anyway: the line
  // arrives when the pattern is evaluated rather than when the sweep first goes too far.
  _checkBendModulator(sig) {
    if (!bendIsMidi(sig)) return;
    const bend = sig.channel.bend;
    const ir = bend?.lfoIR ?? bend?.envIR ?? bend?.ccIR;
    if (!ir) return;
    // Signal-valued bounds are skipped rather than guessed at: where a range wanders there is no
    // one number to compare, and the poll re-resolves those anyway.
    const ends = [ir.min, ir.max].filter((v) => typeof v === 'number').map(Math.abs);
    if (!ends.length) return;
    const reach = Math.max(...ends);
    const range = sig.channel.bendrange?.constVal ?? DEFAULT_BEND_RANGE;
    if (!(reach > range)) return;
    this._bendWarned = true; // said once, here - the poll must not say it again
    warnPattern(`[scheduler] track "${this.label}": ${bendRangeWarning(reach, range).replace(/^\[signal\] /, '')}`);
  }

  // A bend the plugin can't reach (Sig#bend): MIDI pitch bend is 14 bits against a range the
  // PLUGIN sets, so a curve drawn past it is heard flattened off at the edge rather than as drawn.
  // A constant is checked here too where it was written before the instrument was. Only where the
  // bend goes out as MIDI (bendIsMidi): a sampler repitches and poptart's own instruments take
  // semitones, so both bend however far they are asked to. Once per eval:
  // the poll runs 33 times a second, and a swept bend would otherwise fill the console.
  _checkBendRange(value, applySec, applyCycle) {
    if (this._bendWarned || !bendIsMidi(this.pattern)) return;
    const range = this.pattern.channel.bendrange?.sample(applySec, this.transport.cps, applyCycle) ?? DEFAULT_BEND_RANGE;
    if (!(Math.abs(value) > range)) return;
    this._bendWarned = true;
    warnPattern(`[scheduler] track "${this.label}": ${bendRangeWarning(value, range).replace(/^\[signal\] /, '')}`);
  }

  /**
   * The controls that take a LIST (a device's takes 'list' or 'scale' - the engine says which,
   * see listParams), sent as `{ list }` rather than polled as numbers. Returns the "slot:name" keys
   * of the pattern's entries this has handled, for the poll to leave alone.
   *
   *   'list'   one CYCLE of the pattern, as the [start, end, value] triples of its steps (a rest,
   *            or a word that is not a number, is a gap), due at the cycle's start: the levels of
   *            a filter bank's bands, stepped cycle by cycle. A signal with no steps is its value
   *            at the cycle's start across the whole of it.
   *   'scale'  the scale the pattern names on the control, or else the track's key, as
   *            [root, period, interval...] - what a device tuned to a scale is tuned to.
   *
   * A list is sent when it changes (or the device in the slot does), never every poll.
   */
  _pollListParams(applySec, songPos) {
    if (typeof this.engine.listParams !== 'function') return null;
    const sig = this.pattern;
    const handled = new Set();
    const norm = (k) => String(k).trim().toLowerCase();
    for (let slot = sig.instrument ? 0 : 1; slot <= sig.fxChain.length; slot++) {
      const wants = this.engine.listParams(this.trackId, slot);
      if (!wants?.length) continue;
      for (const w of wants) {
        const entry = Object.values(sig.paramSignals).find((e) => e.slot === slot && (norm(e.name) === norm(w.id) || norm(e.name) === norm(w.name)));
        if (entry) handled.add(`${slot}:${entry.name}`);
        let list = null;
        let at = applySec;
        // What the window prints on the control: the scale's name, or that a pattern is laying it.
        let label = 'pattern';
        if (w.takes === 'list') {
          if (!entry) continue;
          const cycle = Math.floor(songPos);
          at = this.transport.secAt(this.transport.cycleAt(applySec) - (songPos - cycle));
          list = cycleList(entry.sig, cycle, at, this.transport.cps);
        } else if (w.takes === 'scale') {
          // A scale name with a space in it is one name, not a two-step pattern: the literal as
          // written. So is a list of notes ("c eb g bb"), which would otherwise be four steps.
          const literal = typeof entry?.sig?.miniText === 'string' && scaleList(entry.sig.miniText, null) ? entry.sig.miniText : null;
          const named = literal ?? (entry ? entry.sig.sample(applySec, this.transport.cps, songPos) : null);
          const patterned = this._trackScales ? this._trackScales.sample(applySec, this.transport.cps, songPos) : null;
          // Degrees pick some of the scale (see degreesOfScale); with no scale anywhere, of the
          // chromatic one the device is on by itself.
          const degrees = this._degreesEntry(slot);
          if (degrees) handled.add(`${slot}:${degrees.name}`);
          const name = typeof named === 'string' && named.trim() ? named : patterned != null ? String(patterned) : this._trackScale ?? (degrees ? 'chromatic' : null);
          if (!name) continue;
          const found = scaleTextList(name);
          list = found?.list ?? scaleList(name, this.label ?? this.trackId);
          if (!list) continue;
          // As written: a scale's name with its colons as spaces, a chord or notes untouched.
          label = found?.kind === 'scale' ? String(name).trim().replace(/:/g, ' ') : String(name).trim();
          let picked = null;
          if (degrees) {
            // One cycle of the pattern, as a list control is read: the degrees that cycle holds,
            // due at its start.
            const cycle = Math.floor(songPos);
            at = this.transport.secAt(this.transport.cycleAt(applySec) - (songPos - cycle));
            picked = cycleValues(degrees.sig, cycle, at, this.transport.cps);
          }
          const full = list;
          if (picked) list = degreesOfScale(full, picked);
          // What a window showing this slot reads (see scaleInEffect).
          this._scalesInEffect.set(slot, { list: full, label, degrees: picked && list !== full ? degreesPicked(full, picked) : null });
        }
        if (!list) continue;
        const key = `${slot}:${w.id}`;
        const text = `${label}|${list.join(',')}`;
        const sent = this._sentLists.get(key);
        if (sent && sent.epoch === w.epoch && sent.text === text) continue;
        this._sentLists.set(key, { epoch: w.epoch, text });
        this.engine.setParam(this.trackId, slot, w.id, { list, label }, at);
      }
    }
    return handled;
  }

  /**
   * The pattern's `.param("Degrees", ...)` on `slot`, or null. Degrees is the scheduler's own word,
   * not a control of the device's: it picks which degrees of the scale a device tuned to one is
   * sent (see _pollListParams), and is never sent to the engine itself.
   */
  _degreesEntry(slot) {
    const signals = this.pattern?.paramSignals;
    if (!signals) return null;
    return Object.values(signals).find((e) => e.slot === slot && isDegreesName(e.name)) ?? null;
  }

  /**
   * The scale a device in `slot` was last sent, for a window to draw: `{ list, label, degrees }` -
   * the whole scale [root, period, interval...] whatever Degrees picks of it, the label its
   * control shows, and the degrees picked (0-based, each once, in order), or null for all of them.
   * Null when no scale has been worked out for the slot.
   */
  scaleInEffect(slot) {
    const held = this._scalesInEffect.get(Number(slot));
    return held ? { list: [...held.list], label: held.label, degrees: held.degrees ? [...held.degrees] : null } : null;
  }

  /**
   * Every held note whose pitch keeps moving (see _scheduleNoteEdges), sent its pitch again
   * whenever it has changed: read where the poll's values are applied, a lookahead ahead, and
   * sent to land then - early by the chain's compensation, as the note itself was. The voice
   * glides there over the poll interval (web-engine's dsp/livepitch.mjs), so a knob turned while
   * a chord is held moves each voice without starting it again. A note is forgotten once its off
   * has been reached.
   */
  _pollLivePitches(nowSec) {
    if (!this._livePitches.size) return;
    const applySec = nowSec + DEFAULT_LOOKAHEAD_SEC;
    const comp = this._comp?.[0] ?? 0;
    const at = applySec - comp;
    this._readAt(this.transport.cycleAt(applySec), (applyCycle) => {
      for (const [id, n] of this._livePitches) {
        if (at >= n.offSec) { this._livePitches.delete(id); continue; }
        if (at <= n.onSec) continue;
        const moved = n.livePitch(applySec, this.transport.cps, applyCycle);
        if (moved == null || !Number.isFinite(moved)) continue;
        const pitch = n.note + moved;
        if (Math.abs(pitch - n.sent) < LIVE_PITCH_EPS) continue;
        n.sent = pitch;
        this.engine.notePitch(this.trackId, id, pitch, at);
      }
    });
  }

  _pollGenericParams(nowSec) {
    // Sample each signal at the time the value will actually be applied (the engine schedules
    // setParam in a timestamped bundle at applySec) - sampling at nowSec instead would put
    // every polled control a constant lookahead (150ms) behind the note grid.
    const applySec = nowSec + DEFAULT_LOOKAHEAD_SEC;
    // Read in song time (see setSongClock) - which on a painted track is the clip's own, with the
    // way back to the song bound for the lanes that want it (see _readAt).
    this._readAt(this.transport.cycleAt(applySec), (applyCycle) => {
      const lists = this._pollListParams(applySec, applyCycle);
      for (const c of this._expanded(this.pattern).entries) {
        if (c.sig.lfoIR || c.sig.envIR || c.sig.ccIR) continue; // runs natively, programmed once in setPattern()
        if (this._struck(this.pattern, c)) continue; // struck on its steps (see _scheduleStrikes)
        if (lists?.has(`${c.slot}:${c.name}`)) continue; // sent whole, above
        // A mixer control being dragged holds this one at the value under your finger (see
        // holdChannel); the pattern's own value is what it returns to when you let go. Read with a
        // conditional rather than `&&` so a plugin param can't come out as `false ?? sample`.
        const held = c.slot === CHANNEL_SLOT ? this._channelHold.get(c.name) : undefined;
        // A device control turned by hand keeps that value until the code that says it is played.
        if (c.slot !== CHANNEL_SLOT && this._handParams.size && this._handParams.has(`${c.slot}:${String(c.name).trim().toLowerCase()}`)) continue;
        // The read that is applied - the one a control's .record() records from (see motion.mjs).
        const value = held ?? withLiveReads(() => c.sig.sample(applySec, this.transport.cps, applyCycle));
        if (c.slot !== CHANNEL_SLOT) {
          // The first value the pattern sends a plugin parameter takes it over; a null after that
          // hands it back (see _heldParams). A channel control needs neither: its off side is a
          // neutral default the pattern itself answers (see condSwitchChannel).
          const key = `${c.slot}:${c.name}`;
          const speaks = typeof value === 'number' || typeof value === 'string';
          if (speaks && !this._heldParams.has(key)) {
            // Whether the value is one the code SETS (a number, a name - what the panel's own
            // pickers write) or a pattern that keeps putting its value back: the engine tells a
            // window the difference, so a setting stays editable there and a pattern is named.
            const steady = steadyValue(c.sig) !== undefined;
            this.engine.holdParam(this.trackId, c.slot, c.name, { steady });
            this._heldParams.add(key);
            this._heldSteady.set(key, steady);
          } else if (!speaks && this._heldParams.has(key)) {
            this.engine.releaseParam(this.trackId, c.slot, c.name, applySec);
            this._heldParams.delete(key);
            this._heldSteady.delete(key);
          }
        }
        if (typeof value === 'number') {
          if (c.name === 'bend' && c.slot === CHANNEL_SLOT) this._checkBendRange(value, applySec, applyCycle);
          this.engine.setParam(this.trackId, c.slot, c.name, value, applySec);
        } else if (typeof value === 'string' && c.slot !== CHANNEL_SLOT) {
          // A word reaches a device parameter as written: an enum's label, or the name of a
          // sample for a parameter that takes one. A channel control is always a number.
          this.engine.setParam(this.trackId, c.slot, c.name, value, applySec);
        }
      }
    });
    // Held controls the pattern doesn't carry at all - a block with no .pan() still has a pan knob,
    // and grabbing it has to sound. The loop above only walks what the pattern set.
    for (const [name, value] of this._channelHold) {
      if (name in this.pattern.channel) continue; // already sent (or Tier-2, which a hold won't touch)
      this.engine.setParam(this.trackId, CHANNEL_SLOT, name, value, applySec);
    }
  }
}
