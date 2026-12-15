'use strict';

// Per-plugin real-world unit conversion (200..5000 Hz -> the normalized 0..1 values VST
// parameters actually take). Parameters are always addressed by their real VST names (the
// editor's autocomplete / params panel lists them) - no alias layer.
//
// Mapping files live in <repo>/mappings/*.json, one per plugin, matched by exact plugin name:
//
//   {
//     "plugin": "Serum 2",
//     "params": { "Filter 1 Freq": { "min": 8, "max": 22050, "curve": "log" } }
//   }
//
// Rule, applied per track slot (the plugin loaded there decides which file applies): if a
// parameter has a `params` entry, values for it are interpreted in that entry's real-world
// units and converted to normalized 0..1 (clipped). No entry = values are already normalized
// 0..1.
//
// MappedEngine wraps any engine implementing pattern-core's engine interface and applies that
// rule to setParam/setParamLFO. It also resolves plugin-state chips to files (see setPluginState
// and states.js), because that translation is the same kind of job: turning what the code says
// into what the engine takes. Everything else passes straight through.

const fs = require('node:fs');
const path = require('node:path');
const { nativeDevice } = require('@poptart/osc-engine/native-devices');


const MAPPINGS_DIR = path.join(__dirname, '..', '..', 'mappings');

function loadMappings() {
  const byPlugin = new Map();
  if (!fs.existsSync(MAPPINGS_DIR)) return byPlugin;
  for (const file of fs.readdirSync(MAPPINGS_DIR).filter((f) => f.endsWith('.json'))) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(MAPPINGS_DIR, file), 'utf8'));
      if (m.plugin) byPlugin.set(m.plugin, m);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(`[poptart] ignoring bad mapping file ${file}: ${e.message}`);
    }
  }
  return byPlugin;
}

// A real value to the 0..1 position one of poptart's own device controls sits at, on that
// control's curve (the catalog's min/max/curve/curveExp - the descriptor's normalize()).
function devicePosition(param, value) {
  const { min, max } = param;
  const v = Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
  let t;
  if (param.curve === 'exp') t = Math.log(v / min) / Math.log(max / min);
  else if (param.curve === 'pow') t = Math.pow((v - min) / (max - min), 1 / (param.curveExp || 1));
  else t = (v - min) / (max - min);
  return Math.min(1, Math.max(0, t));
}

function toNormalized(value, spec) {
  const { min, max, curve = 'lin' } = spec;
  const norm = curve === 'log'
    ? Math.log(value / min) / Math.log(max / min)
    : (value - min) / (max - min);
  return Math.min(1, Math.max(0, norm));
}

// Inverse of toNormalized: a normalized 0..1 value back to the mapping's real-world units. Used
// by the "conf" capture (server.js): the plugin reports a touched parameter as normalized, but a
// mapped param's .param() call is authored in real units, so we convert before writing it back.
function toRealWorld(norm, spec) {
  const { min, max, curve = 'lin' } = spec;
  return curve === 'log' ? min * Math.exp(norm * Math.log(max / min)) : min + norm * (max - min);
}

class MappedEngine {
  constructor(engine) {
    this.engine = engine;
    this.mappings = loadMappings();
    this.chains = new Map(); // trackId -> [instrument, ...fx plugin names], set on every eval
    this.resolveTrack = null; // label -> engine track id, installed by the server (setTrackResolver)
    // Where a userland mistake this layer notices is reported: the editor console, installed by
    // the server. Unset (tests, scripts) means say nothing.
    this.warn = null;
    this._warnedWords = new Set(); // "track|slot|name" already reported, cleared on every eval
    this._exprs = new Map(); // trackId -> "slot:name" -> { original, sent } JSON of the last setParamExpr

    // A capability the wrapped engine does not have must not LOOK like one it has.
    //
    // The forwarding rule in this class is "forward everything the scheduler calls", because a
    // method missing here silently does nothing (see the note at the top of param-mapping.test.js).
    // For the handful of calls the scheduler feature-detects with
    // `typeof this.engine.X === 'function'`, forwarding unconditionally is the opposite mistake:
    // the wrapper answers yes on the engine's behalf, the scheduler wires the route, and the
    // forward lands on undefined. That turns "warn once and keep playing" into a TypeError that
    // takes the whole evaluation down. `.param(name, audio("mod"))` on the desktop did exactly
    // that - OscEngine has no connectParam, and it is the only feature-detected call it lacks.
    //
    // So an optional capability is hidden here when the engine underneath cannot do it, which
    // puts the scheduler back on its own refusal path.
    for (const name of MappedEngine.OPTIONAL) {
      if (typeof engine?.[name] !== 'function') this[name] = undefined;
    }
  }

  // Track references INSIDE arguments: audio("kick") / .audio("kick") / .midi("kick") name
  // another track by its label, but the engine knows tracks only by their opaque ids (see
  // server.js's track registry). The server installs the resolver; without one, names pass
  // through untouched (mocks, tests). The rule is syntactic, mirroring osc-engine's own
  // routing-name grammar: "dev:"/"bus:" sources aren't tracks, "track:label" is an explicit
  // track reference, and a bare name is a track (track-first resolution).
  setTrackResolver(fn) {
    this.resolveTrack = fn;
  }

  _trackRef(name, from, audio = false) {
    if (!this.resolveTrack || name == null) return name;
    const str = String(name);
    if (str.startsWith('dev:') || str.startsWith('bus:')) return name;
    if (str.startsWith('track:')) return `track:${this.resolveTrack(str.slice(6), from)}`;
    // `from` is the referencing track's engine id: the resolver scopes the lookup to that
    // track's deck first, so deck b's audio("kick") means deck b's kick.
    const id = this.resolveTrack(str, from);
    // A track reading its OWN label - `delay: audio("delay")` - means the bus of that name, not
    // itself (both engines say so; a track feeding its own input is nothing). Resolved to its id
    // the self-reference is lost: sclang would look for a bus called "#2" and find none. Said as
    // a bus outright, so the engine neither waits for a track of that name nor warns. Audio into
    // a track only: a MIDI route has no bus to mean, and audio onto a control means the track's own
    // output (see setParamExpr), so both are left as they were.
    if (audio && from != null && id === from) return `bus:${str}`;
    return id;
  }

  // What an audio source name goes down as right now - the scheduler diffs its routes on this, so
  // `audio("low")` is wired again when the track labeled low is renamed or gone and the name now
  // means the bus called low. `intoChain` false: a source patched onto a control (see setParamExpr).
  audioSourceRef(trackId, name, intoChain = true) {
    return this._trackRef(name, trackId, intoChain);
  }

  // A midi("name") track source: a track when some track has that label (track-first), and
  // otherwise a MIDI input - `midi("KeyStep")` with no track called KeyStep is the keyboard. The
  // engine only takes a device on its explicit "dev:" form, so a bare name no track answers to
  // is sent as one; left bare it would wait for a track that never comes, silently.
  _midiSourceRef(name, from) {
    const ref = this._trackRef(name, from);
    if (!this.resolveTrack || name == null) return ref;
    const str = String(name);
    if (str.startsWith('dev:') || str.startsWith('track:') || str.startsWith('bus:')) return ref;
    return ref === str ? `dev:${str}` : ref;
  }

  // Called on every eval, per track, with [instrument, ...fxChain]; also reload mapping files
  // so editing a mapping JSON mid-session takes effect on the next eval, livecoding-style.
  setChain(trackId, chain) {
    this.chains.set(trackId, chain);
    this.mappings = loadMappings();
    // Said once per evaluation rather than once per session: a word fixed and then written
    // again is a new mistake, and the scheduler sends a held value on every step.
    for (const key of this._warnedWords) if (key.startsWith(`${trackId}|`)) this._warnedWords.delete(key);
  }

  removeChain(trackId) {
    this.chains.delete(trackId);
  }

  _spec(trackId, slot, name) {
    const params = this.mappings.get(this.chains.get(trackId)?.[slot])?.params;
    if (!params) return undefined;
    // A parameter addressed by INDEX - `.param(12, 0.5)`, which the engine resolves directly - has
    // no name to look up here, and the mappings are keyed by name. Returning undefined is the same
    // answer as a name nothing maps: send the value through untouched.
    //
    // Guarded rather than assumed, because the cost of assuming was the whole evaluation: this
    // runs only for a plugin that HAS a mapping file, so `.param(12, ...)` worked everywhere until
    // it was pointed at one of those and then threw a 500 on every evaluate (2026-10-05, live).
    if (typeof name !== 'string') return undefined;
    // Accept a "Name#index" disambiguator (see the resolver in poptart.scd): a mapping may key
    // the exact "Name#index" if two same-named params need different units, otherwise the units
    // for the base "Name" apply to whichever one is addressed.
    if (params[name]) return params[name];
    const base = name.replace(/#\d+$/, '');
    return base !== name ? params[base] : undefined;
  }

  // Public view of _spec, for the conf-capture path (server.js) which needs to know whether a
  // touched parameter has real-world units to convert a normalized value back into.
  specFor(trackId, slot, name) {
    return this._spec(trackId, slot, name);
  }

  setParam(trackId, slot, name, value, targetTime) {
    const amp = this._amp(trackId, slot, name);
    if (amp === null) return;
    if (amp) {
      this.engine.setParam(trackId, slot, amp.name, amp.position(value), targetTime);
      return;
    }
    const spec = this._spec(trackId, slot, name);
    // Only a NUMBER is converted. The scheduler passes strings through now (an enum label, which
    // the browser build's devices take), and a word run through toNormalized comes back NaN -
    // which is a number, so it would sail past the engine's own type guard and be sent to sclang.
    // A plugin parameter is a number, so a word can only be a mistake here - the engine drops
    // it, and this says so on the console instead of the track quietly ignoring the line.
    // A WORD is a mistake on a plugin parameter and an ordinary argument on one of poptart's own
    // devices, which take an enum's label ("Chord") and the name of a file to play
    // ("break:2") - so what is in the slot decides whether this is worth saying.
    if (typeof value === 'string' && !nativeDevice(this.chains.get(trackId)?.[slot])) {
      const key = `${trackId}|${slot}|${name}`;
      if (!this._warnedWords.has(key)) {
        this._warnedWords.add(key);
        const plugin = this.chains.get(trackId)?.[slot];
        this.warn?.(
          `[param] ${trackId}: "${name}"${plugin ? ` on ${plugin}` : ''} was given the word ${JSON.stringify(value)}. `
          + 'A plugin parameter takes a number - a 0 to 1 position, or real units where a mapping file gives them - so it is left where it was.',
        );
      }
    }
    const mapped = spec && typeof value === 'number' ? toNormalized(value, spec) : value;
    this.engine.setParam(trackId, slot, name, mapped, targetTime);
  }

  setParamLFO(trackId, slot, name, ir) {
    const spec = this._spec(trackId, slot, name);
    const mapped = spec
      ? { ...ir, min: toNormalized(ir.min, spec), max: toNormalized(ir.max, spec) }
      : ir;
    this.engine.setParamLFO(trackId, slot, name, mapped);
  }

  clearParamLFO(trackId, slot, name) {
    this.engine.clearParamLFO(trackId, slot, name);
  }

  // A hold reads the plugin, a release writes back what it read - neither carries a value of
  // ours to convert, but both have to be real methods here for the same reason anchorParamLFO is.
  holdParam(trackId, slot, name, ...opts) {
    const amp = this._amp(trackId, slot, name);
    if (amp === null) return;
    this.engine.holdParam(trackId, slot, amp ? amp.name : name, ...opts);
  }

  releaseParamHands(trackId, slot = null, name = null) {
    this.engine.releaseParamHands?.(trackId, slot, name);
  }

  releaseParam(trackId, slot, name, targetTime) {
    const amp = this._amp(trackId, slot, name);
    if (amp === null) return;
    this.engine.releaseParam(trackId, slot, amp ? amp.name : name, targetTime);
  }

  // `@amp.decay` - the amp envelope's decay on whatever instrument is in the slot, from
  // .decay() on a synth - as that device's own control: { name, position(seconds) }. undefined
  // for any other name; null, said once, where the slot has no such control (a plugin, or a device
  // without that stage).
  _amp(trackId, slot, name) {
    if (typeof name !== 'string' || !name.startsWith('@amp.')) return undefined;
    const stage = name.slice(5);
    const plugin = this.chains.get(trackId)?.[slot];
    const param = nativeDevice(plugin)?.params?.find((p) => p.amp === stage);
    if (!param) {
      const key = `${trackId}|${slot}|${name}`;
      if (!this._warnedWords.has(key)) {
        this._warnedWords.add(key);
        const method = stage === 'scale' ? 'envscale' : stage;
        this.warn?.(`[param] ${trackId}: ${plugin ?? 'this instrument'} has no amp envelope ${stage} poptart can reach, so .${method}() does nothing on it${nativeDevice(plugin) ? '' : ' - set the plugin\'s own envelope with .param()'}.`);
      }
      return null;
    }
    return { name: param.name, position: (v) => devicePosition(param, Number(v)) };
  }

  // Which shape a patterned lfo("<a b>") is on. An index, not a value, so there is nothing to
  // convert - but like anchorParamLFO it has to be a real method here: the Scheduler
  // feature-detects it on whatever engine it is given, and this wrapper is what it is given.
  setParamShape(trackId, slot, name, index, targetTime, ...rate) {
    this.engine.setParamShape(trackId, slot, name, index, targetTime, ...rate);
  }

  // Phase-only, no unit conversion - but it must be a real method (not a missing one): the
  // Scheduler feature-detects anchorParamLFO on whatever engine it's given, and this wrapper
  // is what it's given in production. A patterned rate passes its rate in Hz after the time: a
  // rate, not a parameter value, so it too goes through unconverted.
  anchorParamLFO(trackId, slot, name, phase01, targetTime, ...rate) {
    this.engine.anchorParamLFO(trackId, slot, name, phase01, targetTime, ...rate);
  }

  setParamEnv(trackId, slot, name, ir) {
    const spec = this._spec(trackId, slot, name);
    const mapped = spec
      ? { ...ir, min: toNormalized(ir.min, spec), max: toNormalized(ir.max, spec) }
      : ir;
    this.engine.setParamEnv(trackId, slot, name, mapped);
  }

  clearParamEnv(trackId, slot, name) {
    this.engine.clearParamEnv(trackId, slot, name);
  }

  // A rhythm's env() opening or closing on its hits: a gate, not a value, so nothing to convert -
  // but a real method, since the Scheduler feature-detects it on this wrapper.
  gateParamEnv(trackId, slot, name, on, targetTime) {
    this.engine.gateParamEnv?.(trackId, slot, name, on, targetTime);
  }

  setParamCC(trackId, slot, name, ir) {
    const spec = this._spec(trackId, slot, name);
    const mapped = spec
      ? { ...ir, min: toNormalized(ir.min, spec), max: toNormalized(ir.max, spec) }
      : ir;
    this.engine.setParamCC(trackId, slot, name, mapped);
  }

  clearParamCC(trackId, slot, name) {
    this.engine.clearParamCC(trackId, slot, name);
  }

  setParamOSC(trackId, slot, name, ir) {
    const spec = this._spec(trackId, slot, name);
    const mapped = spec
      ? { ...ir, min: toNormalized(ir.min, spec), max: toNormalized(ir.max, spec) }
      : ir;
    this.engine.setParamOSC(trackId, slot, name, mapped);
  }

  clearParamOSC(trackId, slot, name) {
    this.engine.clearParamOSC(trackId, slot, name);
  }

  // --- pass-throughs ---
  start(...a) { return this.engine.start(...a); }
  stop(...a) { return this.engine.stop(...a); }
  getTime(...a) { return this.engine.getTime(...a); }
  version(...a) { return this.engine.version(...a); }
  scanPlugins(...a) { return this.engine.scanPlugins(...a); }
  getKnownPlugins(...a) { return this.engine.getKnownPlugins(...a); }
  createTrack(...a) { return this.engine.createTrack(...a); }
  destroyTrack(...a) { return this.engine.destroyTrack(...a); }
  loadInstrument(...a) { return this.engine.loadInstrument(...a); }
  loadEffect(...a) { return this.engine.loadEffect(...a); }
  unloadEffect(...a) { return this.engine.unloadEffect(...a); }
  getParams(...a) { return this.engine.getParams(...a); }
  deviceSlot(...a) { return this.engine.deviceSlot(...a); }
  getPluginState(...a) { return this.engine.getPluginState(...a); }
  setPluginStateFile(...a) { return this.engine.setPluginStateFile(...a); }

  setPluginState(...a) { return this.engine.setPluginState(...a); }
  showPluginEditor(...a) { return this.engine.showPluginEditor(...a); }
  cancelPluginState(...a) { return this.engine.cancelPluginState(...a); }
  setTempo(...a) { return this.engine.setTempo(...a); }
  noteOn(...a) { return this.engine.noteOn(...a); }
  noteOff(...a) { return this.engine.noteOff(...a); }
  notePitch(...a) { return this.engine.notePitch(...a); }
  playSample(...a) { return this.engine.playSample(...a); }
  songLoad(...a) { return this.engine.songLoad(...a); }
  songStart(...a) { return this.engine.songStart(...a); }
  songSet(...a) { return this.engine.songSet(...a); }
  songSeek(...a) { return this.engine.songSeek(...a); }
  songStop(...a) { return this.engine.songStop(...a); }
  songFree(...a) { return this.engine.songFree(...a); }
  defineSamplePacks(...a) { return this.engine.defineSamplePacks(...a); }
  forgetSamplePack(...a) { return this.engine.forgetSamplePack(...a); }
  record(...a) { return this.engine.record(...a); }
  enableMidi(...a) { return this.engine.enableMidi(...a); }
  enableOsc(...a) { return this.engine.enableOsc(...a); }
  setMidiNotes(...a) { return this.engine.setMidiNotes(...a); }
  clearMidiNotes(...a) { return this.engine.clearMidiNotes(...a); }
  setPadKeys(...a) { return this.engine.setPadKeys?.(...a); }
  setTrackRunning(...a) { return this.engine.setTrackRunning?.(...a); }
  hush(...a) { return this.engine.hush(...a); }
  // character()'s settings (see pattern-core's character.mjs), sent by the host after an evaluation.
  setCharacter(...a) { return this.engine.setCharacter?.(...a); }
  // Signal routing (midi()/audio() source builders and .midi()/.audio() injectors). No
  // parameter mapping involved, but the scheduler feature-detects each of these (typeof
  // engine.X === 'function'), so they must exist on the wrapper to be reached - and the ones
  // that carry a routing name translate track references on the way down (see _trackRef).
  setInputSource(trackId, io, name, ...a) {
    const ref = io === 'midi' ? this._midiSourceRef(name, trackId) : this._trackRef(name, trackId, io === 'audio');
    return this.engine.setInputSource(trackId, io, ref, ...a);
  }
  clearInputSource(...a) { return this.engine.clearInputSource(...a); }
  setBusSends(...a) { return this.engine.setBusSends(...a); }
  clearBusSends(...a) { return this.engine.clearBusSends(...a); }
  setBusSendAmount(...a) { return this.engine.setBusSendAmount(...a); }
  setFxSend(...a) { return this.engine.setFxSend(...a); }
  injectAudio(trackId, slot, name, ...a) { return this.engine.injectAudio(trackId, slot, this._trackRef(name, trackId, true), ...a); }
  clearAudioInject(...a) { return this.engine.clearAudioInject(...a); }
  injectMidi(trackId, slot, name, ...a) { return this.engine.injectMidi(trackId, slot, this._trackRef(name, trackId), ...a); }
  clearMidiInject(...a) { return this.engine.clearMidiInject(...a); }
  triggerRoute(...a) { return this.engine.triggerRoute(...a); }
  strikeDevice(...a) { return this.engine.strikeDevice(...a); }
  // An expression on a control (see pattern-core's Expressions): the audio sources inside it are
  // routing names, translated like the injectors above, and a plugin parameter a mapping file
  // gives real units has the whole expression converted at its root - the inputs and the math are
  // in the units the code was written in. The tree the scheduler sent is kept as it was sent, so
  // paramExprs answers in the scheduler's own spelling and an unchanged one isn't sent again.
  setParamExpr(trackId, slot, name, tree) {
    const resolve = (node) => {
      // Not as audio: a track naming itself here means its own output, which both engines read a
      // block late, not the bus of its name - so its own id goes down, as any other track's does.
      if (node.k === 'in' && node.source != null) return { ...node, source: this._trackRef(node.source, trackId) };
      return Array.isArray(node.a) ? { ...node, a: node.a.map(resolve) } : node;
    };
    let sent = resolve(tree);
    const spec = this._spec(trackId, slot, name);
    if (spec) sent = { k: 'map', min: spec.min, max: spec.max, curve: spec.curve ?? 'lin', a: [sent] };
    if (!this._exprs.has(trackId)) this._exprs.set(trackId, new Map());
    this._exprs.get(trackId).set(`${slot}:${name}`, { original: JSON.stringify(tree), sent: JSON.stringify(sent) });
    return this.engine.setParamExpr(trackId, slot, name, sent);
  }
  clearParamExpr(trackId, slot, name) {
    this._exprs.get(trackId)?.delete(`${slot}:${name}`);
    return this.engine.clearParamExpr(trackId, slot, name);
  }
  // The engine's answer is the truth (a track it dropped holds nothing); what it holds is handed
  // back in the scheduler's spelling wherever it is still what was sent from here.
  paramExprs(trackId) {
    const held = typeof this.engine.paramExprs === 'function' ? this.engine.paramExprs(trackId) : null;
    if (!held || typeof held[Symbol.iterator] !== 'function') return held;
    const ours = this._exprs.get(trackId);
    const out = new Map();
    for (const [at, json] of held) {
      const rec = ours?.get(at);
      out.set(at, rec && rec.sent === json ? rec.original : json);
    }
    return out;
  }
  // How late each slot's device is: seconds, nothing to map. The scheduler plays notes early by it.
  slotLatencies(...a) { return this.engine.slotLatencies(...a); }
  // A track's .split()/.bands() wiring (pattern-core's route.mjs): slot numbers and gain indices,
  // nothing to map - the branch levels and pans it names arrive as channel controls, and each
  // crossover's frequency as its Crossover device's own control.
  setRouting(...a) { return this.engine.setRouting(...a); }
  // How far a fresh Scheduler empties a track's trailing effect slots: a count, nothing to map.
  effectSlots(...a) { return this.engine.effectSlots(...a); }
  // Which of a slot's device controls take a list (a cycle of levels, a scale): names, nothing to map.
  listParams(...a) { return this.engine.listParams(...a); }
}

/**
 * The engine methods the scheduler asks about before it calls them, rather than simply calling.
 *
 * Only these may be hidden by the constructor, and only when the engine underneath lacks them:
 * everything else the scheduler calls outright, so hiding one would be the silent no-op this
 * whole file exists to prevent. Kept in step with the `typeof this.engine.X === 'function'`
 * checks in scheduler.mjs by a test, not by memory.
 */
MappedEngine.OPTIONAL = Object.freeze(['setParamExpr', 'clearParamExpr', 'paramExprs', 'slotLatencies', 'setRouting', 'effectSlots', 'listParams']);

module.exports = { MappedEngine, loadMappings, toNormalized, toRealWorld };
