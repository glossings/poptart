'use strict';

// Plain Node HTTP server - serves the browser UI from public/ and exposes engine, transport,
// and file operations as JSON-over-HTTP endpoints (see `routes`). Everything is request/reply
// (no push updates needed), so plain HTTP is enough - no WebSocket dependency.

const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { poptartHome, describeHome } = require('@poptart/osc-engine/home');
const fs = require('node:fs');
const os = require('node:os');
const { MappedEngine, toRealWorld } = require('./param-mapping');
const { blockReason, isLoopbackHostname, embedRefusal } = require('./request-guard');
const { preferVst3 } = require('./plugin-filter');
const { deviceRows, deviceParamRows, nativeDevice, nativeDevices, shippedPresets } = require('@poptart/osc-engine/native-devices');
const { SNAPSHOT_DIR, putSnapshot, getSnapshot, pruneSnapshots } = require('./snapshots');
const blobs = require('./blobs');
const { deviceSources, withLoadedTables } = require('./device-sources');
const filePreview = require('./file-preview');
const { StateCarry } = require('./state-carry');
const pinnedDefs = require('./pinned-defs');
const snippets = require('./snippets');
const { locateDroppedFile, verifyDroppedPath } = require('./sample-locate');
const { createDroppedFiles, locateDrops, addDroppedSample, DROPPED_FILES_PACK } = require('./dropped-files');
const { readPasteboardFiles } = require('./pasteboard');
const recordings = require('@poptart/osc-engine/recordings');
const analysis = require('@poptart/osc-engine/analysis');

const PORT = process.env.PORT ? Number(process.env.PORT) : 4000;
// Loopback-only by default: this server evals arbitrary JS (/api/evaluate), so binding
// 0.0.0.0 would hand code execution to anyone on the same network. POPTART_HOST exists for
// a deliberate LAN bind (e.g. a collaborative jam) - that opt-out also relaxes the
// browser-level guards below, which only make sense for a loopback-only server.
const HOST = process.env.POPTART_HOST || '127.0.0.1';
const LOOPBACK_ONLY = isLoopbackHostname(HOST);
const PUBLIC_DIR = path.join(__dirname, 'public');
// The projector feed flattens a frame per subscriber, with the editor's own shaping code rather
// than a second copy of it - the window and the feed must never disagree about what the code
// says. Loaded from public/ like pattern-meta.js, for the same reason: both sides run it.
const { flattenProjectorFrame } = require('./public/projector-frame.js');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  // The browser engine's files, for the guide's examples (see serveEmbed).
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
};

// CodeMirror (v5: plain script files, no build step) is served under /vendor/codemirror/
// straight out of node_modules - see resolveStaticPath(). pattern-core's dependency-free ESM
// sources are served under /pattern-core/ so the browser can run the same mini-notation parser
// and label splitter the server uses (playback highlighting needs identical step math).
const CODEMIRROR_DIR = path.dirname(require.resolve('codemirror/package.json'));
// Resolved by package name like CodeMirror, not as a sibling folder: in the desktop build
// pattern-core is a real folder under node_modules, not a neighbor (desktop/stage.js).
const PATTERN_CORE_SRC_DIR = path.join(path.dirname(require.resolve('@poptart/pattern-core/package.json')), 'src');
// The JavaScript parser that finds where a syntax error is (see pattern-core's eval-errors.mjs) -
// here, and served to the page under /vendor/acorn/ for the browser build's evaluator.
const acorn = require('acorn');
const ACORN_DIST_DIR = path.join(path.dirname(require.resolve('acorn/package.json')), 'dist');
// The real builder and method names, which "did you mean" suggests from.
const { BUILDERS: API_BUILDERS, METHODS: API_METHODS } = require('./public/api-docs.js');
const API_NAMES = { builder: API_BUILDERS, method: API_METHODS };

const DEFAULT_CPS = 0.5; // 120 bpm at 4 beats/cycle - overridable from code via setbpm()

let patternCore = null; // loaded via dynamic import() since it's an ESM package
let widgetLights = null; // the controls' lights on their controllers (see the engine's start)
let knobLights = null; // the rings of a knob controller (see pattern-core's knob-lights.mjs)
let stopPerformanceWatch = null; // tells the editors when performance mode or the open track changes
// Grid controllers switched into their programmer mode while controls are bound to their notes
// (pattern-core's controller-modes.mjs), through whichever engine is up. Synced on learn and on
// every evaluation, and switched back when the server stops.
let controllerModes = null;
function syncControllerModes() {
  controllerModes ??= patternCore.createControllerModes({
    outputs: async () => (engine ? (await engine.getMidiDestinations()) ?? [] : []),
    send: (name, bytes) => engine?.midiSysexTo(name, bytes),
    say: (text, level) => eventLogQueue.push(level === 'warn' ? { level: 'warn', text: `[midi] ${text}` } : `[midi] ${text}`),
  });
  return controllerModes.sync(patternCore.programmerModeWanted()).catch(() => {});
}
let engine = null; // raw OscEngine (introspection/record endpoints talk to this directly)
let mappedEngine = null; // alias + unit-conversion wrapper (see param-mapping.js) - what the scheduler drives
let engineError = null;
let engineErrorCode = null; // 'BOOT_TIMEOUT' when the engine simply did not come up in time
let transport = null; // the ROOM's tempo clock (pattern-core Transport): songs sync to it, Link and MIDI clock mirror it
// Each deck's own clock (pattern-core DeckClock), which is what that deck's schedulers read.
// Synced it rides the room clock exactly; a nudge, a jog or sync off takes it somewhere of its
// own (see "the deck clocks" below). Anything about ONE deck's code - its position, its tempo,
// its arrangement playhead - is asked of clockOf(deck); the room's grid is asked of `transport`.
const deckClocks = { a: null, b: null };
const clockOf = (deck) => deckClocks[deck] ?? transport;
const schedulers = new Map(); // pattern label -> Scheduler (one engine track per label)
// What a stopped track's plugins are known to hold, for the Scheduler its return builds (see
// state-carry.js): a solo toggle must not reload every preset it brings back.
const stateCarry = new StateCarry();
// The scheduler-side record of a slot, whether its track is playing or parked: auto-pin and the
// hand-edit expiry reach a track stopped by a solo too, and what they learn must survive to the
// Scheduler its return builds.
function forgetSlotState(label, slot) {
  const sch = schedulers.get(label);
  if (sch) sch.forgetAppliedState(slot);
  else stateCarry.forgetSlot(engineTrack(label), slot);
}
function markSlotState(label, slot, pluginId, state) {
  const sch = schedulers.get(label);
  if (sch) sch.markStateApplied(slot, pluginId, state);
  else stateCarry.markApplied(engineTrack(label), slot, pluginId, state, mappedEngine);
}
function slotState(label, slot, pluginId) {
  const sch = schedulers.get(label);
  return sch ? sch.appliedState(slot, pluginId) : stateCarry.applied(engineTrack(label), slot, pluginId);
}
// The keys inside a real GROUP (written inside a `group({ ... })` body - see groups.mjs): their
// audio goes into the group's bus and the group's track is the one the desk shows and gates - so
// these never get a fader or a swap gate of their own. Reaching only the implicit `main` root
// doesn't count (or a mastered buffer would have one strip). Refilled per deck by each evaluation.
//
// Each maps to the KEY OF THE GROUP it plays through, so the tree can be walked upward: the desk
// unfolds a group into its members (they are gateable - a member's DJ fader rides its send into
// the group's bus, see the track SynthDef), and a solo has to leave every group above the stem it
// is auditioning open, or the stem has nowhere to come out.
const groupMembers = new Map();
// Every group `key` plays through, innermost first. Empty for a track that is nobody's member.
function mixGroupChain(key) {
  const out = [];
  for (let at = groupMembers.get(key); at != null && !out.includes(at); at = groupMembers.get(at)) out.push(at);
  return out;
}

// Engine tracks are keyed by opaque ids ("#1", "#2", ...), not labels, so a track can be
// re-labeled (deck promotion, in the performance-mixing work - see TODO.md) without any engine
// churn. Everything client-facing stays in label space; translation happens only at the engine
// boundary (engineTrack) and at engine-callback entry (trackLabel, applied in wireEngine).
// Ids start with '#', which no block label can contain, so an unknown label passed through
// verbatim can't collide with a real track. Like the engine tracks they name, ids live for the
// server's life - there is no destroyTrack, and an engine restart recreates tracks under the
// same ids (each Scheduler re-sends createTrack with the id it was built with).
const trackIds = new Map(); // label -> engine track id
const trackLabels = new Map(); // engine track id -> label
let nextTrackNum = 1;
// Tracks come into being in exactly two places - the eval loop, and /api/song/load (the song
// decks' fixed '#song' keys) - so those are the only callers allowed to mint an id; everything
// else must use engineTrack, or a typo'd label would allocate a ghost track.
function claimEngineTrack(label) {
  let id = trackIds.get(label);
  if (!id) {
    id = `#${nextTrackNum++}`;
    trackIds.set(label, id);
    trackLabels.set(id, label);
  }
  return id;
}
// Non-minting: a label no eval has seen passes through verbatim, and the engine ignores it the
// same way it has always ignored notes aimed at tracks that don't exist.
const engineTrack = (label) => trackIds.get(label) ?? label;
const trackLabel = (id) => trackLabels.get(id) ?? id;
// The engine id a routing name - audio("low"), .audio("kick"), midi("lead") - reaches, or null
// when no track goes by that name in the code now. A label renamed away, or deleted with its track
// kept warm for its return, names nothing: `audio("low")` then reads the bus called low. The
// desk's own tracks ('#song', '#fx') are never in a buffer and always answer.
function routableTrack(key) {
  const id = trackIds.get(key);
  if (!id) return null;
  return key.includes('#') || bufferKeys[deckOfKey(key)]?.has(key) ? id : null;
}

// The two performance decks (see TODO.md). 'a' is the main editor; 'b' is the queued song a mix
// brings in. A deck-b eval keys its schedulers "b:<label>" (a block label can't contain ':', so
// the namespace can't collide), and its song-level facts - the key setscale() left in force, the
// tempo setbpm() asked for - are recorded HERE rather than applied globally: deck b plays in its
// own key but at the main deck's tempo until the mix migrates it (phase 5). The process-global
// scale holds deck a's key at rest; a deck's eval borrows it and puts it back. The feel setgroove()
// left in force is a song-level fact on exactly the same terms (see restoreGlobalGroove).
//
// character() is one more such fact, with one difference: it colors the room's one output, so only
// the main deck's reaches the engine (see applyCharacter). Deck b's is recorded and goes no further,
// exactly as its setbpm does while the desk holds the clock.
const decks = {
  a: { scale: null, bpm: null, groove: null, character: null },
  b: { scale: null, bpm: null, groove: null, character: null },
};
const deckOfKey = (key) => (key.includes(':') ? key.slice(0, key.indexOf(':')) : 'a');

// A panel's live re-file of a definition (roll, lane, groove, slice set) lands in the deck whose
// buffer it is editing - each deck has its own names (see pattern-core's rolls.mjs). Body: { deck? },
// deck A when absent.
function liveOnDeck(body, fn) {
  patternCore.setDefOwner(body?.deck === 'b' ? 'b' : 'a');
  try {
    return fn();
  } finally {
    patternCore.setDefOwner('a');
  }
}

// A deck's native tempo as the DESK sees it: what its track declared (setbpm, a song file's
// tags, the pane's bpm field), or the 120 default an unspecified track gets - the same tempo it
// would play at loaded outside dj mode. Only a signal-driven setbpm has no single number, and
// that reads as null (there is nothing for the migration slider to ride to).
function deckNativeBpm(deck) {
  const bpm = decks[deck].bpm;
  if (typeof bpm === 'number') return bpm;
  return bpm == null ? DEFAULT_CPS * 240 : null;
}

// Signal.prototype is SHARED between decks by design: extensions from one song are available to
// the other. The collision case - both songs defining the same name differently - gets a console
// warning rather than isolation, and the later eval wins for both. Tracked by diffing the
// prototype after every eval against the baseline captured after prebake (built-ins and the
// prebake library are nobody's).
const protoOwners = new Map(); // prop -> { deck, value }
let protoBaseline = null; // own props of Sig.prototype before any buffer extended it
function noteProtoOwnership(deck) {
  if (!protoBaseline || !patternCore?.Sig) return;
  const proto = patternCore.Sig.prototype;
  for (const prop of Object.getOwnPropertyNames(proto)) {
    if (protoBaseline.has(prop)) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    const value = desc.get ?? desc.value;
    const prev = protoOwners.get(prop);
    if (prev && prev.value === value) continue;
    if (prev && prev.deck !== deck) {
      eventLogQueue.push({ level: 'warn', text: `[deck] Signal.prototype.${prop} is defined by both decks' code - deck ${deck}'s later definition now wins for both` });
    }
    protoOwners.set(prop, { deck, value });
  }
}

// ---------------------------------------------------------------------------------------------
// Performance-mix state (the DJ layer - see TODO.md). EPHEMERAL by design: none of this is ever
// written into song code (deliberately unlike the ctrl+g mixer's .postgain() edits) - it belongs to
// the mix session and dies with it. The engine side is the DJ stage baked into every track
// SynthDef (trim / eqlo / eqmid / eqhi / djf / djres / fader / deck - see sc/poptart.scd): all are
// channel controls on pseudo-slot -1, so applying a value is one setParam. What's stored here is
// re-applied to a track every time an eval (re)creates it, which is what makes a queued deck
// arrive SILENT: the mix UI sets deck b's `deck` gain to 0 before its first eval, and every
// track that eval births wears that gain before its scheduler starts.
// ---------------------------------------------------------------------------------------------
// djf is the filter's cutoff (its center detent is 0); djres is that filter's resonance
// AMOUNT, deliberately a control of its own - see the DJ stage in sc/poptart.scd.
const DJ_NEUTRAL = { trim: 1, eqlo: 1, eqmid: 1, eqhi: 1, djf: 0, djres: require('@poptart/osc-engine/synthdef/defs').DJ_RES_DEFAULT, fader: 1, deck: 1, cue: 0 };
const mixState = {
  // Dj mode, as the CLIENT reports it (POST /api/mix/dj): the mixer is open and the decks are
  // being played as decks. While it is on the clock belongs to the DESK - whichever deck took
  // the grid, the tempo sliders, the detents - and setbpm() is metadata (see clockHeldByDesk).
  // The server cannot infer this and must be told: a deck can be loaded and playing in ordinary
  // single-deck livecoding too, where setbpm() has to go on driving the transport as it always
  // has. Off at startup, so a server that never hears from a mixer behaves exactly as before.
  dj: false,
  swap: false, // swap mode: gating a stem in throws the SAME-NAMED stem on the other deck out
  // Solo, per deck: the SET of soloed stems (cmd+click a gate; cmd+shift+click adds another) and
  // the faders as they stood before the first solo, restored when the last soloed stem leaves -
  // a solo is an audition, not an edit, so ending it returns the deck to what it was.
  solo: { a: new Set(), b: new Set() },
  soloPrev: { a: null, b: null }, // key -> fader snapshot while solo is on, else null
  perDeck: { a: new Map(), b: new Map() }, // deck-broadcast values (the crossfader's `deck`, a deck-wide djf)
  perTrack: new Map(), // key -> Map(name -> value): faders, per-track EQ, trim
  // Crossfader position (-1 = hard at deck A, 0 = the center detent, 1 = hard at B) - the source
  // of the two `deck` gains. The desk OPENS centered, like a mixer whose crossfader is parked in
  // the middle and mixed on the channel faders.
  xf: 0,
  // The channel faders (one per deck, like a hardware desk's, on top of the crossfader): each
  // deck's engine-side `deck` gain is xf-curve x its fader. NOT broadcast as `fader` - that
  // synth control belongs to the per-stem gates and mini-faders, and a deck-wide write to it
  // would clobber them all at once.
  //
  // BOTH rest UP. Deck B's rested down for one build, on the reasoning that a queued deck should
  // arrive silent - but with the crossfader centered that is a deck that plays into a fader at
  // zero and makes no sound at all, which reads as a broken deck rather than a cued one (and it
  // was reported as one). Silence while cueing is a move the hand makes, not a state the desk
  // opens in; the headphone cue is what auditions a deck that is not in the mix.
  faders: { a: 1, b: 1 },
  // Tempo migration (phase 5): once the mix desk touches the clock (a livecode deck's pitch
  // fader - see deckTempoApply), this holds the bpm it asked for and the MAIN deck's setbpm
  // stops driving the transport (it still records the song's native tempo) - otherwise
  // re-evaling deck a mid-ride would snap the clock back to its declared bpm. Cleared by eject
  // (deck a's declared tempo is restored) and
  // by complete (the promoted song's own setbpm takes over on its promotion re-eval).
  tempoOverride: null,
  // The per-deck tempo sliders (/api/mix/decktempo): frac is the fader's throw (-1..1, + =
  // faster), range the selected % window (±6/10/16/100, a player's usual detents). What it
  // scales depends on the deck: an unsynced song's own rate, the shared clock when the deck
  // holds the grid (or plays code), nothing while a synced song follows another deck (the
  // slider is inert there, as on hardware - the throw is remembered and lands on sync-off).
  deckTempo: { a: { frac: 0, range: 6 }, b: { frac: 0, range: 6 } },
  // The per-deck performance loop (/api/mix/loop): how long the next loop will be, in beats of
  // that deck's own time. Whether one is RUNNING is not kept here - it is the deck's own truth
  // (a song deck's window, a livecoded deck's clock hold), and deckLoopState reads it from there.
  deckLoop: { a: { beats: 16 }, b: { beats: 16 } },
  // How far one press of a deck's jog buttons steps it, in beats of that deck's own time
  // (/api/mix/jogsize): one beat to fix a bar, a phrase at a time to move about in a track.
  deckJog: { a: { beats: 1 }, b: { beats: 1 } },
  // The DJ FX unit (see the FX section below): one named CHAIN switched in as an insert per
  // deck. `chain` is the loaded chain's name, `assign` which decks it is inserted on
  // ('a' | 'ab' | 'b'), `knob` the 0..1 FX knob (the chain's `fx1`), `on` the latched pad and
  // `held` the momentary one (either switches the unit in). Ephemeral like the rest of the desk;
  // the chains themselves live in settings.djFx, so they are there for every session.
  fx: { chain: null, on: false, held: false, knob: 0, assign: 'ab' },
};

// ---------------------------------------------------------------------------------------------
// Song decks: a real audio file (a bought track, a bounce) playing on a DJ deck, mixed through
// the same desk as the pattern decks. The song is ONE ordinary engine track - key '#song'
// (deck a) or 'b:#song' - whose input is a persistent player synth (sc/poptart.scd's
// poptart_song_*) instead of a scheduler, which is what makes the whole strip (crossfader, EQ,
// filter, faders, meters, cue, per-deck stop) apply to it unchanged. '#' can't appear in a
// block label, so the key can never collide with user code. Node owns the musical bookkeeping:
// position, quantized starts, and the end-of-file pause (the engine-side Phasor would wrap and
// replay). See TODO.md's song-deck phases for what's still to come (waveform pane, tempo sync,
// nudge, metadata).
// ---------------------------------------------------------------------------------------------
const { resolveSongFile, classifySongFile } = require('@poptart/osc-engine/songs');
const { readSongTags } = require('@poptart/osc-engine/song-tags');
const songSync = require('./song-sync');
const { browseSongDir, statSongPaths, walkSongFiles, defaultSongDir } = require('./song-files');
const SONG_KEYS = { a: '#song', b: 'b:#song' };
const SONG_START_LEAD_SEC = 0.15; // enough for the timestamped start bundle to arrive early
// How near the end counts AS the end when deciding whether a press should rewind. The end timer
// fires a release early, so a spent deck's playhead can land a hair short of the duration.
const SONG_END_EPS_SEC = 0.1;
const songDecks = { a: null, b: null };
// What the hand last set quantize/sync to on each deck, applied to the NEXT song it loads: a
// player's Q and sync are desk settings in practice, not per-record facts, and resetting them
// on every load meant re-pressing Q after each track of a set (reported 2026-10-06). In-memory
// on purpose - a fresh server starts from the defaults.
const deckSongPrefs = { a: {}, b: {} };
// each: { path, title, duration, sampleRate, channels, frames, decoded, rate,
//         playing, posSec ("the playhead as of startSec" while playing; the resting playhead
//         while paused), startSec (engine-clock moment posSec was current), endTimer }

// Waveform analyses already computed, keyed by the analyzed file's identity (path + mtime +
// size - a .wav plays from its source path, so the path alone wouldn't notice an edit). A set
// that re-queues a song re-sends bytes, not work; bounded because the payloads are ~1MB each.
const songWaveCache = new Map();

// The slice editor's detections, keyed the same way plus the sensitivity they were run at (see
// /api/sampleSlices). Small entries - a few dozen numbers - so this holds more of them.
const sampleSliceCache = new Map();

const songKeysLive = () => ['a', 'b'].filter((d) => songDecks[d]).map((d) => SONG_KEYS[d]);
// The desk's full population: every scheduler-driven track plus any song tracks - what deck
// broadcasts, per-track mix sets and the strip's track list enumerate. A song is a stem too.
const isMixKey = (key) => schedulers.has(key) || songKeysLive().includes(key);
// One stem's DJ fader (the gate's control): remembered per track so a re-eval re-applies it.
function mixSetFader(key, value) {
  let per = mixState.perTrack.get(key);
  if (!per) mixState.perTrack.set(key, (per = new Map()));
  per.set('fader', value);
  engine.setParam(engineTrack(key), -1, 'fader', value, 0);
}

// The plain gate gesture on one stem. Outside solo it is just the fader.
//
// A plain click on a SOLOED stem means "done auditioning": the whole solo ends and the deck
// returns to the faders it had before it started - and nothing else. It deliberately does not
// also toggle the stem that was clicked; the gesture asked to leave the solo, not to make an
// edit on the way out, and a stem that vanished as you dismissed the audition would be a
// surprise. Leaving one stem of a solo at a time is cmd+click's job.
//
// Gating a stem that ISN'T soloed while a solo runs is a real edit, and goes into the snapshot
// too, so it survives the solo's end.
function mixGateSet(key, on) {
  const deck = deckOfKey(key);
  if (mixState.solo[deck].has(key)) {
    mixSoloEnd(deck);
    return;
  }
  mixSetFader(key, on ? 1 : 0);
  mixState.soloPrev[deck]?.set(key, on ? 1 : 0);
}

// End a deck's solo: every stem back to the fader it had before the first solo (stems born
// during the solo have no entry - they come in at 1, like any fresh stem).
function mixSoloEnd(deck) {
  const prev = mixState.soloPrev[deck];
  mixState.solo[deck].clear();
  mixState.soloPrev[deck] = null;
  if (!prev) return;
  for (const k of mixDeskKeys(deck)) mixSetFader(k, prev.get(k) ?? 1);
}

/**
 * The faders a deck wears while its solo runs, key -> value. A solo is "let me hear this one
 * part", which over a TREE of tracks is three answers rather than one:
 *   - the soloed stems play, at full;
 *   - every group they play THROUGH stays open, or there is nothing to hear - a member's audio
 *     leaves through its group's bus and never through its own output;
 *   - what is INSIDE a soloed group keeps the balance it had, so soloing a group sounds like the
 *     group did rather than like every part of it slammed to unity;
 * ...and everything else on the deck is out.
 *
 * Derived from the solo set each time rather than patched incrementally, so taking a multi-solo
 * apart one stem at a time closes the groups that are no longer needed on the way.
 */
function mixSoloFaders(deck) {
  const solo = mixState.solo[deck];
  const prev = mixState.soloPrev[deck];
  const open = new Set();
  for (const k of solo) for (const g of mixGroupChain(k)) open.add(g);
  const out = new Map();
  for (const key of mixDeskKeys(deck)) {
    if (solo.has(key) || open.has(key)) out.set(key, 1);
    else if (mixGroupChain(key).some((g) => solo.has(g))) out.set(key, prev?.get(key) ?? 1);
    else out.set(key, 0);
  }
  return out;
}

// Every gate on one deck OUT in a single gesture (the deck head's `mute all`). Named for what it
// is FOR, not for what it holds: there is no mute state here and no unmute, it is the gate click
// you would have made on every stem, made on all of them at once. What it is for is the blank canvas - empty the deck, then
// bring parts back one gate at a time as the mix builds - so it takes out the stems that exist
// at the moment it is pressed and has no opinion about anything evaled afterwards.
//
// A solo on that deck ends first, or its snapshot would put back the very stems this took out.
// And it goes through mixGateSet rather than the /api/mix/gate route, so swap mode's counter
// never runs: emptying deck A must not throw all of deck B's stems in.
function mixGateAll(deck) {
  mixSoloEnd(deck);
  const gated = [...mixKeys()].filter((k) => deckOfKey(k) === deck);
  for (const key of gated) mixGateSet(key, false);
  return gated;
}

function* mixKeys() {
  for (const key of schedulers.keys()) if (!groupMembers.has(key)) yield key;
  yield* songKeysLive();
}

// Every stem there is, the ones inside groups included - what the strip lists (folding the members
// away under their group until you unfold it), what a solo reasons over, and what a desk reset has
// to put back to neutral. mixKeys is the CHANNELS; these are the tracks.
const mixAllKeys = () => [...mixKeys(), ...[...groupMembers.keys()].filter(isMixKey)];
const mixDeskKeys = (deck) => mixAllKeys().filter((k) => deckOfKey(k) === deck);

/** The playhead in song-seconds at engine time `at` (defaults to now). */
function songPlayheadSec(deck, at = null) {
  const s = songDecks[deck];
  if (!s) return 0;
  const t = at ?? (engine ? engine.getTime() : s.startSec);
  const pos = s.playing ? s.posSec + Math.max(0, t - s.startSec) * s.rate : s.posSec;
  return Math.min(Math.max(0, pos), s.duration);
}

// Pause a deck where it stands, engine gate and bookkeeping together - what /api/song/pause,
// the per-deck stop and a cue release all want. (songMarkPaused below is the bookkeeping half
// on its own, for the callers that close the gate differently or not at all.)
//
// Two engine messages, not one. `run` 0 slews the phasor to a halt over ~20ms - the little
// turntable-style stop that makes a pause not a click. But a player halted that way is still a
// running synth reading a frozen buffer index, which is a CONSTANT SAMPLE: every paused deck
// was leaving a DC offset on its track's input bus, for as long as it stayed paused. It costs
// headroom, it lights the deck's channel meter over silence, and any later gain move (a
// crossfade, an EQ kill, the next start) steps that DC audibly. So the halted player is
// released a quarter second later, once the slew is over and it has nothing left to say - a
// resume spawns a fresh player at posSec regardless (see /api/song/play), so nothing is lost
// by letting the old one go.
const SONG_PAUSE_RELEASE_SEC = 0.25;
// The player's OWN release - sc/poptart.scd's poptart_song_* / poptart_songwarp_*, whose envelope
// is Env.asr(0.005, 1, 0.05), so a gate 0 takes this long to reach silence and free the synth.
// Node needs the number because the fade at the END of a file has to be finished by the last
// sample rather than started at it (see songEndOfFile).
const SONG_RELEASE_SEC = 0.05;
function songPause(deck, posSec = null) {
  if (!songDecks[deck]?.playing) return;
  if (engine) {
    const tid = engineTrack(SONG_KEYS[deck]);
    try {
      engine.songSet(tid, 'run', 0, 0);
      engine.songStop(tid, engine.getTime() + SONG_PAUSE_RELEASE_SEC);
    } catch { /* engine between restarts */ }
  }
  songMarkPaused(deck, posSec);
}

// Pause bookkeeping shared by pause/per-deck stop/end-of-file: fold the running playhead into
// posSec and disarm the end timer. The engine-side `run` gate is the caller's to close.
function songMarkPaused(deck, posSec = null) {
  const s = songDecks[deck];
  if (!s) return;
  s.posSec = posSec ?? songPlayheadSec(deck);
  s.playing = false;
  if (s.endTimer) clearTimeout(s.endTimer);
  s.endTimer = null;
  // The loop's WINDOW survives a pause (a player keeps its loop over one, and the button is
  // still lit); only the wrap it had scheduled is called off.
  if (s.loopTimer) clearTimeout(s.loopTimer);
  if (s.loopApplyTimer) clearTimeout(s.loopApplyTimer);
  s.loopTimer = null;
  s.loopApplyTimer = null;
  songHandGridOver(deck); // a deck that has stopped playing is not the grid any more
}

// End of file, and NOT a pause. Pausing halts the Phasor (`run` 0, ~20ms of slew) and leaves the
// player holding a frozen sample - but doing that AT the end means the Phasor is still moving as
// it arrives there, and Phasor wraps: the deck jumps from the last sample to frame 0, which is a
// click, and then plays a few ms of the track's own beginning on the way down. It was audible on
// anything that doesn't happen to end in silence.
//
// So the end is a plain gate 0, sent one release EARLY: the player's own envelope fades the last
// 50ms out, reaches zero on the final sample, and frees the synth itself (doneAction 2). There is
// nothing left holding a loud sample to click, and nothing still moving to wrap.
//
// `endAt` is the engine moment the last sample plays, worked out when the timer was ARMED rather
// than measured on arrival, so a late event loop still fades at the right sample - and _latency
// clamps a moment already past to "now", which is the worst case rather than a wrong one.
function songEndOfFile(deck, endAt) {
  const s = songDecks[deck];
  if (!s?.playing) return;
  if (engine) {
    try {
      engine.songStop(engineTrack(SONG_KEYS[deck]), endAt - SONG_RELEASE_SEC);
    } catch { /* engine between restarts */ }
  }
  // The playhead is pinned to the duration rather than measured: this is where it got to, and the
  // model must land exactly on the end, not a millisecond either side of it.
  songMarkPaused(deck, s.duration);
  mixNotify();
}

// Arm what happens NEXT on a playing deck: the end of the file, and the loop's wrap if one is
// held. Re-armed together on every start, seek and rate change, because every one of those moves
// when they fall.
function songArmTimers(deck) {
  songArmEndTimer(deck);
  songArmLoopTimer(deck);
}

// Arm the end of the file.
function songArmEndTimer(deck) {
  const s = songDecks[deck];
  if (!s) return;
  if (s.endTimer) clearTimeout(s.endTimer);
  s.endTimer = null;
  if (!s.playing || !(s.rate > 0) || !engine) return;
  const now = engine.getTime();
  const begin = Math.max(now, s.startSec); // a quantized start may not have begun yet
  const secondsLeft = (begin - now) + (s.duration - songPlayheadSec(deck, begin)) / s.rate;
  // Fired one release early, because the fade has to be OVER by the last sample rather than
  // beginning at it. songEndOfFile is handed the true end so the timer's own jitter doesn't move
  // where the fade lands.
  const endAt = now + secondsLeft;
  s.endTimer = setTimeout(() => {
    s.endTimer = null;
    songEndOfFile(deck, endAt);
  }, Math.max(0, (secondsLeft - SONG_RELEASE_SEC) * 1000));
}

// How early the wrap's seek is SENT. The seek itself is timestamped for the exact moment the
// playhead reaches the loop's end, so this only has to cover the trip to scsynth - but it is also
// the window in which a rate change (a pitch fader, a nudge) can land after the message has gone
// and leave the wrap a hair early or late, so it is as small as it can comfortably be.
const SONG_LOOP_LEAD_SEC = 0.08;

/**
 * Arm the next wrap of a song deck's loop: send the seek that closes it, timestamped, and move
 * the MODEL at the moment it lands rather than when it was sent - everything that reads the
 * playhead (the pane's mirror, the drift servo, the end timer) has to believe the loop until the
 * loop actually happens.
 *
 * The wrap re-pins the engine to the model every lap, so a looping deck cannot drift; and because
 * the model's start time moves with it, the servo's settle window covers each wrap and no report
 * measured on the far side of one is ever read as drift.
 */
function songArmLoopTimer(deck) {
  const s = songDecks[deck];
  if (!s) return;
  if (s.loopTimer) clearTimeout(s.loopTimer);
  if (s.loopApplyTimer) clearTimeout(s.loopApplyTimer);
  s.loopTimer = null;
  s.loopApplyTimer = null;
  if (!s.playing || !s.loop || !(s.rate > 0) || !engine) return;
  const now = engine.getTime();
  const begin = Math.max(now, s.startSec); // a quantized start may not have begun yet
  const pos = songPlayheadSec(deck, begin);
  // Past the end (a halved loop) it waits for the next lap point - see song-sync.js's loopWrap.
  const wrap = songSync.loopWrap(pos, s.loop.from, s.loop.to, deckLoopBeatLen(deck));
  const left = Math.max(0, (begin - now) + (wrap.atSec - pos) / s.rate);
  const wrapAt = now + left;
  s.loopTimer = setTimeout(() => {
    s.loopTimer = null;
    if (!s.playing || !s.loop || !engine) return;
    const to = wrap.toSec;
    try {
      engine.songSeek(engineTrack(SONG_KEYS[deck]), to, wrapAt);
    } catch { /* engine between restarts */ }
    s.loopApplyTimer = setTimeout(() => {
      s.loopApplyTimer = null;
      if (!s.playing || !s.loop) return;
      s.posSec = to;
      s.startSec = wrapAt;
      songArmTimers(deck); // the next lap
      mixNotify(); // the pane mirrors the playhead itself - tell it the loop came round
    }, Math.max(0, (wrapAt - engine.getTime()) * 1000));
  }, Math.max(0, (left - SONG_LOOP_LEAD_SEC) * 1000));
}

// --- tempo sync + nudge + drift servo (songs phase 4; the math lives in song-sync.js) ---

// Is anything besides this deck's song sounding - a pattern deck, the other song? That is
// what a start has to lock onto; with nothing, the start defines the grid instead.
function othersPlaying(deck) {
  return [...schedulers.values()].some((sch) => sch.running)
    || ['a', 'b'].some((d) => d !== deck && songDecks[d]?.playing);
}

// The rate a deck's song should run at before the momentary nudge: locked to the master clock
// when synced (rate = master/native), the manual rate otherwise.
function songBaseRate(deck) {
  const s = songDecks[deck];
  if (!s) return 1;
  // Paused with nothing else on the clock, a synced song will take the grid when it plays
  // (see /api/song/play: the clock adopts ITS tempo scaled by the deck's tempo slider, so it
  // runs at the slider's rate - manualRate mirrors the slider) - say so now, or the pane
  // draws the strip at master/native against a clock the play is about to replace and the
  // waveform visibly rescales on the first press. The hand's tempo override is the exception:
  // play leaves the clock where it was put.
  if (!s.playing && s.sync && s.bpm && !othersPlaying(deck) && mixState.tempoOverride == null) return s.manualRate;
  if (s.sync && s.bpm && transport) {
    return songSync.syncRate(transport.cps * 240, s.bpm, songOctave(deck)) ?? s.manualRate;
  }
  return s.manualRate;
}

// A synced deck following someone else's grid plays at the rate the room needs, so its tempo
// slider sits there too - from the moment it is loaded, not only once it leads. Left where it was,
// the slider lied about the deck's tempo, and the first touch after it inherited the lead set the
// room to the deck's own bpm times that stale position: a jump back to its native tempo, live.
// With the slider on the rate it plays at, the handover and the first touch both start from where
// the deck is. A range too narrow to show that rate widens to the first that can.
function songMirrorSlider(deck) {
  const s = songDecks[deck];
  if (!s?.sync || !s.bpm || !transport || deck === songMasterDeck) return;
  if (!s.playing && !othersPlaying(deck) && mixState.tempoOverride == null) return; // about to take the grid itself
  const rate = songSync.syncRate(transport.cps * 240, s.bpm, songOctave(deck));
  if (rate == null) return;
  const t = mixState.deckTempo[deck];
  const pct = (rate - 1) * 100;
  if (Math.abs(pct) > t.range) t.range = DECK_TEMPO_RANGES.find((r) => r >= Math.abs(pct)) ?? DECK_TEMPO_RANGES.at(-1);
  t.frac = Math.max(-1, Math.min(1, pct / t.range));
  s.manualRate = Math.min(songSync.RATE_MAX, Math.max(songSync.RATE_MIN, rate));
}

// The tempo ratio a deck's sync is riding (0.5 | 1 | 2 - song tempo over clock tempo; see
// songSync.syncOctave), and the bpm its GRID counts in at that ratio: a 70 bpm song running
// half-time under a 140 clock is aligned as a 140 - its eighths are the clock's beats, its
// half-bars the clock's cycles.
//
// The deck holding the grid is the exception: its ratio is PINNED (songMasterOctave) rather than
// read off its syncMult, and its button is grayed. Pinned because the clock can be migrated a
// long way from where the master started it, and an 'auto' ratio would eventually half- or
// double-time the very record everything else in the room is matched to. It is 1 for a deck that
// took the grid at its own tempo; a deck that INHERITED the grid keeps the ratio it was already
// playing at, which is what makes the handover silent (see songHandGridOver).
let songMasterDeck = null; // the deck whose song holds the grid (see /api/song/play)
let songMasterOctave = 1; // ...and the tempo ratio it rides while it holds it
function songOctave(deck) {
  const s = songDecks[deck];
  if (!s || !s.bpm) return 1;
  if (deck === songMasterDeck) return songMasterOctave;
  return songSync.syncOctave(transport ? transport.cps * 240 : s.bpm, s.bpm, s.syncMult);
}
const songGridBpm = (deck) => (songDecks[deck]?.bpm ?? 0) / songOctave(deck);

/**
 * Hand the grid on, or give it up. Called wherever the deck holding it stops being a deck that
 * is playing: a pause, a per-deck stop, the end of the file, an unload, an eject, a song loaded
 * over it.
 *
 * A master left set on a dead deck is not cosmetic. clockHeldByDesk stops holding the clock the
 * moment that deck's song is gone, so the main deck's next setbpm drives the transport and
 * re-rates the OTHER deck's synced song underneath it - the room's tempo lurching because a
 * third track was loaded onto the deck nobody is listening to (2026-09-09). It also leaves the
 * dead deck wearing the master's pinned ratio and a grayed ratio button.
 *
 * So the grid moves to whoever is still playing to it, as it does on hardware: the other deck
 * takes over when its song is playing and knows where its bars are, and otherwise nobody holds
 * it and the buffer's own setbpm drives the clock again on the next eval.
 *
 * The TEMPO does not move with it - the clock is where the room is dancing, and an heir is
 * already locked to it. What has to survive is the heir's own RATE, and that is what pinning the
 * ratio it is playing at right now buys: songApplyRate below is a no-op by construction, and is
 * called anyway so that it stays one.
 */
function songHandGridOver(deck) {
  if (songMasterDeck !== deck) return songMasterDeck;
  const to = deck === 'a' ? 'b' : 'a';
  const heir = songDecks[to];
  const takes = !!(heir?.playing && heir.sync && heir.bpm);
  songMasterOctave = takes ? songOctave(to) : 1; // read BEFORE the flag moves, or it reads as pinned
  songMasterDeck = takes ? to : null;
  if (takes) {
    songApplyRate(to);
    songClockToGrid(to); // a deck nudged into line takes the grid where it is, not where the clock was
  }
  return songMasterDeck;
}

// What the engine's `rate` control is actually set to: the musical rate plus the drift servo's
// trim. The trim never enters Node's playhead model - it exists precisely to make the engine's
// playhead converge on that model.
function songSendRate(deck) {
  const s = songDecks[deck];
  if (!s || !engine) return;
  try { engine.songSet(engineTrack(SONG_KEYS[deck]), 'rate', s.rate + s.servo, 0); } catch { /* engine between restarts */ }
}

// Apply the current effective rate (sync x nudge), rebasing the linear playhead model at the
// same moment so it stays exact through any number of rate moves - a tempo ramp arrives as a
// step every few tens of ms, and each step re-anchors here. A quantized start that hasn't
// begun yet is left alone (its synth may not exist server-side yet); the first ramp step after
// it begins corrects the rate.
function songApplyRate(deck) {
  const s = songDecks[deck];
  if (!s) return;
  songMirrorSlider(deck);
  const eff =songSync.effectiveRate(songBaseRate(deck), s.nudge, s.bend ?? 0, mixState.deckTempo[deck].range);
  if (eff === s.rate) return;
  if (s.playing && engine && engine.getTime() >= s.startSec) {
    const now = engine.getTime();
    s.posSec = songPlayheadSec(deck, now);
    s.startSec = now;
    s.rate = eff;
    songSendRate(deck);
    songArmTimers(deck);
    // The clock follows a free song's every rate move at once - a pitch-fader ride, a nudge, a
    // jog bend - so a livecoded deck playing under it moves with it (see clockFollowSong).
    if (deck === songFollow.deck) clockFollowSong();
  } else {
    s.rate = eff;
    if (s.playing && engine && !s.pendingRateTimer) {
      // A quantized start still pending was scheduled with an older rate baked into its
      // bundle, and the player doesn't exist server-side until that timestamp - push the
      // current rate just after it begins (the servo then trims out the sliver in between).
      s.pendingRateTimer = setTimeout(() => {
        s.pendingRateTimer = null;
        if (songDecks[deck] === s && s.playing) songSendRate(deck);
      }, Math.max(0, (s.startSec - engine.getTime()) * 1000) + 80);
    }
  }
}

// The drift servo's measurement side: the player reports its actual playhead ~2/sec (see the
// song defs in sc/poptart.scd), and Node's clock and scsynth's sample clock drift apart over
// minutes. Small error: trim the engine rate a hair (never audibly) until it closes. Large
// error: that's not drift, adopt the engine's truth. Reports racing a fresh start/seek/rebase
// are ignored - the model just moved, and the report predates it.
const SONG_SERVO_SETTLE_SEC = 0.6;
function handleSongPos(trackId, pos) {
  const deck = ['a', 'b'].find((d) => songDecks[d] && engineTrack(SONG_KEYS[d]) === trackId);
  const s = deck && songDecks[deck];
  if (!s || !s.playing || !engine) return;
  const now = engine.getTime();
  if (now - s.startSec < SONG_SERVO_SETTLE_SEC) return;
  const expected = songPlayheadSec(deck, now);
  const trim = songSync.servoTrim(pos - expected);
  if (trim == null) {
    // Too far to trim. The MODEL is the one on the grid (it is what every start was quantized
    // against), so the engine is put back on it - a seek, audible as a skip, but in time -
    // rather than the model adopting the engine and every deck silently falling out of phase.
    // Loud on purpose: this should only ever follow a dropout; anything else is a bug worth
    // the line in the pane.
    // eslint-disable-next-line no-console
    console.warn(`[song] deck ${deck} servo: engine at ${pos.toFixed(3)}s, model at ${expected.toFixed(3)}s (${(pos - expected).toFixed(3)}s off, ${(now - s.startSec).toFixed(2)}s after start) - seeking the engine back onto the grid`);
    s.servo = 0;
    songSendRate(deck);
    try { engine.songSeek(engineTrack(SONG_KEYS[deck]), songPlayheadSec(deck, now + SONG_START_LEAD_SEC), now + SONG_START_LEAD_SEC); } catch { /* engine between restarts */ }
  } else if (trim !== s.servo) {
    s.servo = trim;
    songSendRate(deck);
  }
}

// One nudge gesture, shared by /api/song/nudge and the mixMidi nudge/jog buttons. `hold` is
// the momentary rate offset (press +-1, release 0); `jog` steps the phase by the deck's jog size
// in song-beats (one beat is the bar-fix after a beat-aligned start; see deckJogApply), or by
// 100ms when the song has no bpm.
function songNudge(deck, { hold, jog }) {
  const s = songDecks[deck];
  if (!s) return liveNudge(deck, { hold, jog }); // a deck playing code has a platter too
  if (hold !== undefined) {
    s.nudge = Math.sign(Number(hold) || 0);
    songApplyRate(deck);
    if (!s.nudge) songClockToGrid(deck); // let go: the room's bars follow the grid-holder
  }
  const dir = Math.sign(Number(jog) || 0);
  if (dir) {
    const to = Math.min(Math.max(0, songPlayheadSec(deck) + (s.bpm ? (60 / s.bpm) * mixState.deckJog[deck].beats : 0.1) * dir), s.duration);
    if (s.playing && engine) {
      engine.songSeek(engineTrack(SONG_KEYS[deck]), to, 0);
      s.posSec = to;
      s.startSec = engine.getTime();
      s.servo = 0;
      songArmTimers(deck);
      songClockToGrid(deck);
    } else {
      s.posSec = to;
    }
  }
  mixNotify();
  return { deck, nudge: s.nudge, pos: s.posSec, rate: s.rate };
}

// --- the cue point + the CUE gesture (the button on the song pane, and Ctrl+C) ---
//
// A deck's cue point is where the track "lives" when it isn't playing: press and HOLD cue to
// preview from it, release to drop the playhead back on it, paused and ready. That is one
// gesture, not two buttons, and it is the whole point of the control - the alternative (play,
// listen, stop, scrub back to where you meant) loses the position every time.
//
// The cue point MOVES only on a press while the deck is paused: park the playhead somewhere,
// press, and that is the new cue. Press while it is PLAYING and the position is left alone -
// that press is the "back to cue" that takes a running deck home without redefining home.
//
// Never quantized. Everything else a deck can be told to do joins the shared clock at the next
// cycle boundary; a cue preview has to answer the finger, because what it is for is hearing
// whether the finger landed in the right place.
function songCue(deck, hold) {
  const s = songDecks[deck];
  if (!s) throw new Error(`deck ${deck} has no song loaded`);
  if (!engine) throw new Error(engineError ?? 'engine not loaded');
  const tid = engineTrack(SONG_KEYS[deck]);
  if (hold) {
    const wasPlaying = s.playing;
    const before = songPlayheadSec(deck);
    // A deck that has run out is PARKED at the end, not parked somewhere new. Taking the
    // playhead as the cue there would move the cue point to the end of the record, so the one
    // press that should take you back to the top instead threw away where the top was. Same rule
    // the play press already follows (see `spent` in songPlayDeck): at the end, go home.
    const spent = before >= s.duration - SONG_END_EPS_SEC;
    if (!s.playing && !spent) {
      // Parked somewhere new: the cue is here now - on the nearest beat of the song's own grid
      // (any beat, not only a downbeat: every line the pane draws), the way a quantized player
      // places its cues. With quantize off it is taken exactly where the pane shows the
      // playhead, which is what that switch means everywhere else (see deckLoopWindow). A song
      // with no bpm has no grid, and takes the playhead too.
      //
      // The cue used to move the beatgrid ANCHOR too, on the theory that the cue point is where
      // the hand says "one" is. Decoupled 2026-10-06, deliberately: a cue is where play starts
      // from, pressed dozens of times a set, and every press was silently rewriting the grid -
      // so a grid carefully anchored once was gone by the second cue. The anchor is its own
      // gesture now (the pane's anchor button / song/meta's anchorSec), and quantized starts
      // read the grid the song actually has.
      const at = songPlayheadSec(deck);
      s.cueSec = s.quantize === false
        ? at
        : songSync.snapToGrid(at, s.bpm, s.anchorSec, s.duration - SONG_END_EPS_SEC);
    }
    // A playing deck comes home the same way a paused one previews - one songStart, which the
    // engine already handles as a swap (the old player releases exactly at the new one's start,
    // fading under it) rather than a stop followed by a start.
    const startSec = engine.getTime() + SONG_START_LEAD_SEC;
    s.nudge = 0;
    s.bend = 0;
    s.servo = 0;
    s.rate = songSync.effectiveRate(songBaseRate(deck), 0);
    engine.songStart(tid, s.cueSec, s.rate, startSec, s.keylock ? 1 : 0);
    s.posSec = s.cueSec;
    s.startSec = startSec;
    s.playing = true;
    s.cueHeld = true;
    songArmTimers(deck);
    // eslint-disable-next-line no-console
    console.log(`[song] deck ${deck} cue press: ${wasPlaying ? 'playing -> back to cue' : (spent ? 'spent -> back to cue' : 'paused -> cue set')} at ${s.cueSec.toFixed(3)}s (playhead was ${before.toFixed(3)}s, anchor ${s.anchorSec.toFixed(3)}s, bpm ${s.bpm})`);
  } else if (s.cueHeld) {
    s.cueHeld = false;
    songPause(deck);
    s.posSec = s.cueSec; // home again: the next start (cue or play) reads posSec for its entry
  }
  mixNotify();
  return { deck, cueSec: s.cueSec, playing: s.playing };
}

// --- the rest of a deck's transport, as gestures rather than endpoints ---
//
// Start, pause, seek and the facts row were written inline in their HTTP handlers, which was
// fine while a browser click was the only way to reach them. A learned MIDI button is a second
// caller for every one of them (see the mix-strip MIDI section), so each is a function here and
// the endpoint is the thin wrapper - the same shape songCue and songNudge already had, and for
// the same reason: two callers, one implementation, no chance of the pad and the button drifting
// apart.

/**
 * Start (or resume) a deck's song. `pos` overrides the entry point (the pane's playhead, which
 * is where the hand put it); `now` skips the quantize and starts at the next opportunity.
 *
 * Quantizing is the whole subtlety: with nothing else sounding, a synced song with a bpm TAKES
 * the grid - the clock adopts its tempo and its bar phase, so everything that starts later lands
 * on this record's downbeats. With something already playing, the start waits for the clock
 * position that puts this song's cue on a bar line.
 */
// Which tracks have gone out tonight, by absolute path and in the order they first played. The
// one fact about a record that no amount of metadata can carry, because it is about THIS set: a
// crate you have been digging through for an hour all looks equally unplayed otherwise. Held in
// memory deliberately - a session is not a history, and it empties when poptart restarts.
const songPlayedSession = new Map(); // abs path -> { at, deck }
// ...and the saved patterns that have, by name. A deck playing code has no play press of its own
// to count (an evaluate is also how a pattern is edited), so these are taken from the set log,
// which only writes down a track that stayed in the room (see djSetObserve).
const codePlayedSession = new Set();

function songPlayDeck(deck, { pos, rate, now: startNow } = {}) {
  if (!engine || !transport) throw new Error(engineError ?? 'engine not loaded');
  const s = songDecks[deck];
  if (!s) throw new Error(`deck ${deck} has no song loaded`);
  // A play press, not a cue preview (songCue is its own path) - auditioning a track in the
  // headphones is not playing it to the room.
  if (s.path && !songPlayedSession.has(s.path)) songPlayedSession.set(s.path, { at: Date.now(), deck });
  const r = Number(rate);
  if (Number.isFinite(r) && r > 0.01 && r <= 4) s.manualRate = r;
  const at = Number(pos);
  // Play from the top when the playhead is sitting at the end. The pane sends the position it is
  // showing for a paused deck (see the client's play call), so after a track has run out every
  // press would otherwise start AT the end and end again on the spot - the model's own resume
  // rule below had this right, and the pane's word was bypassing it (reported 2026-10-04).
  const spent = (v) => v >= s.duration - SONG_END_EPS_SEC;
  const from = Number.isFinite(at)
    ? (spent(at) ? 0 : Math.min(Math.max(0, at), s.duration))
    : (spent(s.posSec) ? 0 : s.posSec);
  // A song coming in beside a nudged deck of code locks onto where that deck IS (see the function).
  clockTakeLeaderPlace(deck);
  const nowSec = engine.getTime();
  let startSec = nowSec + SONG_START_LEAD_SEC;
  const others = othersPlaying(deck);
  // Grid-master: nothing else is on the clock, and this song knows where its bars are. When
  // it doesn't (no bpm, or sync deliberately off) it runs free and the response says so -
  // the next deck up will have nothing to lock onto, and that is worth a word.
  const takeGrid = !others && s.sync && !!s.bpm;
  // Quantize, the player-deck fact: ON (the default), a start waits for the matching grid position below;
  // OFF, every start is immediate - the `now` flag, promoted to a per-deck fact the Q button
  // and the `quant` pad toggle. Cue previews were never quantized either way.
  const quant = !startNow && s.quantize !== false;
  // Before the rate is read: the master's native tempo IS the clock - scaled by its deck's
  // tempo slider, so a track corrected to +2% takes the grid at +2%.
  if (takeGrid) {
    songMasterDeck = deck;
    songMasterOctave = 1; // this song's own tempo is about to become the clock's
    if (mixState.tempoOverride == null) transport.setBpm(s.bpm * deckTempoMult(deck));
  }
  if (others && quant) {
    const earliest = transport.cycleAt(nowSec + SONG_START_LEAD_SEC);
    let startCycle;
    if (s.sync && s.bpm) {
      // The next clock position with the cue's bar phase.
      const phase = songSync.gridPhase(from, songGridBpm(deck), s.anchorSec);
      startCycle = Math.floor(earliest - phase) + phase;
      if (startCycle < earliest) startCycle += 1;
    } else {
      const beat = 1 / songSync.BEATS_PER_CYCLE; // no grid: at least land on a beat
      startCycle = Math.ceil(earliest / beat) * beat;
    }
    startSec = transport.secAt(startCycle);
  } else if (takeGrid && quant) {
    // Nothing else on the clock, but maybe a Link session to land on: this record's bar line
    // goes on the session's, so the room and the peers hear the same downbeat. The wait is at
    // most a bar; the tempo just pushed above is where the session's bars will fall from here.
    const at = linkBarStart(songSync.gridPhase(from, songGridBpm(deck), s.anchorSec), startSec, transport.cps * 240);
    if (at != null) startSec = at;
  }
  s.nudge = 0;
  s.bend = 0;
  s.servo = 0;
  s.cueHeld = false; // a real start supersedes a preview - its release must not yank us home
  s.rate = songSync.effectiveRate(songBaseRate(deck), 0);
  engine.songStart(engineTrack(SONG_KEYS[deck]), from, s.rate, startSec, s.keylock ? 1 : 0);
  s.posSec = from;
  s.startSec = startSec;
  s.playing = true;
  if (takeGrid) {
    // The clock resumes with this song's bar position AS its cycle position, so from here the
    // shared grid is this record's grid: the other deck's song quantizes onto its downbeats,
    // and so does any eval. The entry point itself is left exactly where the hand put it -
    // it's the grid that moves to the music, not the music to the grid.
    // Cycle 1, not 0: the start is a lead ahead of `now`, and reading the clock in that
    // window (an eval landing between the two) must not come back with a negative position.
    transport.startAt(startSec, 1 + songSync.gridPhase(from, songGridBpm(deck), s.anchorSec));
    syncVstTransport(); // plugins' host transport just jumped - don't wait out the 4s timer
  }
  songArmTimers(deck);
  mixNotify();
  return {
    deck, pos: from, rate: s.rate, startSec, master: takeGrid,
    bpm: transport.cps * 240, gridless: !others && !takeGrid,
  };
}

/**
 * The PLAY BUTTON, both halves: a playing deck pauses where it stands, a paused one resumes
 * from there. What a learned play pad presses (the deck head's button does the same thing for a
 * song deck, and evaluates the buffer for a deck holding code - which is the browser's, see
 * mixMidiButton).
 */
function songTogglePlay(deck) {
  const s = songDecks[deck];
  if (!s) throw new Error(`deck ${deck} has no song loaded`);
  if (!s.playing) return songPlayDeck(deck);
  s.cueHeld = false; // a pause under a held cue wins; the release finds nothing to undo
  songPause(deck);
  mixNotify();
  return { deck, pos: s.posSec, playing: false };
}

/** Jump the playhead. Click-free while playing (the player seeks in place); paused, it just
 * moves the resume point. Returns where it landed. */
function songSeekTo(deck, posSec) {
  const s = songDecks[deck];
  if (!s) throw new Error(`deck ${deck} has no song loaded`);
  if (!Number.isFinite(posSec)) throw new Error('song/seek needs pos (seconds)');
  const to = Math.min(Math.max(0, posSec), s.duration);
  if (s.playing && engine) {
    engine.songSeek(engineTrack(SONG_KEYS[deck]), to, 0);
    s.posSec = to;
    s.startSec = engine.getTime();
    if (s.servo) {
      s.servo = 0; // the drift the trim was closing jumped away with the playhead
      songSendRate(deck);
    }
    songArmTimers(deck);
  } else {
    s.posSec = to;
  }
  mixNotify();
  return to;
}

// The PLATTER as a continuous control (the `scrub` MIDI target): a jog wheel says how far it
// just turned, not where in the track it is, so its messages are DELTAS and they arrive dozens
// a second under a moving hand. Each one is accumulated and the deck is seeked once per flush -
// a seek is an engine message plus a model rebase, a servo reset and a re-armed end timer, and
// thirty of those a second is a deck fighting itself.
const SONG_SCRUB_FLUSH_MS = 30;
const songScrubPending = { a: 0, b: 0 };
const songScrubTimer = { a: null, b: null };

/** Move the playhead by `deltaSec`, coalesced. Silent about a deck with no song - a hand on the
 *  platter of an empty deck should feel like nothing, not raise anything. */
function songScrub(deck, deltaSec) {
  if (!songDecks[deck] || !deltaSec) return;
  songScrubPending[deck] += deltaSec;
  if (songScrubTimer[deck]) return;
  songScrubTimer[deck] = setTimeout(() => {
    songScrubTimer[deck] = null;
    const by = songScrubPending[deck];
    songScrubPending[deck] = 0;
    if (!by || !songDecks[deck]) return;
    try { songSeekTo(deck, songPlayheadSec(deck) + by); } catch { /* engine between restarts */ }
  }, SONG_SCRUB_FLUSH_MS);
}

// The platter as a PITCH BEND (the `bend` MIDI target): a wheel turn while the deck plays bends
// the rate with the wheel's speed and lets go when the hand rests - the beatmatch correction
// gesture, where scrub is the needle drop. Turns are batched like the scrub's, as revolutions
// (the binding's ticksPerRev); the rate math (record-speed bend, each batch spread over two
// flushes) is song-sync.js's bendStep, and the flush keeps ticking until the bend is gone.
// The playhead model rides the bent rate (songApplyRate rebases on every step), so the phase a
// bend moved STAYS moved - on a synced deck that is the whole point, and the drift servo, which
// only measures engine-vs-model, has nothing to pull back.
const SONG_BEND_FLUSH_MS = 30;
const songBendState = {
  a: { revs: 0, carry: 0, timer: null, last: 0 },
  b: { revs: 0, carry: 0, timer: null, last: 0 },
};

/** One relative platter message's worth of bend: `ticks` signed (64-centered cc convention), of
 *  `ticksPerRev` to a revolution. */
function songBend(deck, ticks, ticksPerRev = songSync.JOG_TICKS_PER_REV) {
  const st = songBendState[deck];
  if (!songDecks[deck] && !deckRunning(deck)) return; // an empty deck's platter should feel like nothing
  st.revs += (ticks || 0) / ticksPerRev;
  if (st.timer) return;
  st.last = Date.now();
  st.timer = setInterval(() => {
    // A deck playing code bends its own clock (see liveNudge) - the same gesture, the same curve.
    const s = songDecks[deck] ?? (deckRunning(deck) ? deckLive[deck] : null);
    const now = Date.now();
    const dt = Math.max(0.001, (now - st.last) / 1000);
    st.last = now;
    const revs = st.revs;
    st.revs = 0;
    if (!s) {
      clearInterval(st.timer);
      st.timer = null;
      st.carry = 0;
      return;
    }
    const step = songSync.bendStep(st.carry, revs, dt);
    st.carry = step.carry;
    s.bend = step.bend;
    const done = !revs && !step.carry && !step.bend;
    if (done) {
      clearInterval(st.timer);
      st.timer = null;
    }
    if (s === deckLive[deck]) deckClockApply(deck);
    else {
      songApplyRate(deck);
      if (done) songClockToGrid(deck); // the platter let go: the room's bars follow the grid-holder
    }
    mixNotify(); // the pane's rate readout follows the bend (throttled like every desk frame)
  }, SONG_BEND_FLUSH_MS);
}

/**
 * The facts row (bpm, key, the beatgrid anchor, sync, the tempo ratio, keylock) as one patch.
 * Only the keys PRESENT are touched, which is what lets the pane post a single edit and a MIDI
 * button post a single toggle through the same door.
 */
function songSetMeta(deck, patch) {
  const s = songDecks[deck];
  if (!s) throw new Error(`deck ${deck} has no song loaded`);
  if ('bpm' in patch) {
    delete s.bpmDetected; // whatever the hand says, it is no longer an estimate
    if (patch.bpm == null || patch.bpm === '') {
      s.bpm = null;
      s.bpmByHand = false; // cleared - the detector is welcome to fill it in again
      s.sync = false;
      decks[deck].bpm = null; // native slot back to the 120 default
    } else {
      const bpm = Number(patch.bpm);
      if (!Number.isFinite(bpm) || bpm < 20 || bpm > 400) throw new Error('song/meta: bpm must be 20..400 (or null to clear)');
      s.bpm = bpm;
      s.bpmByHand = true; // this number stands until it is cleared - see songDetectKick
      decks[deck].bpm = bpm; // the native tempo the desk's migration slider/detents ride to
      songDetectKick(deck); // re-fit the grid around the typed tempo (which is the fit's hint)
    }
    rememberTrackEdit(s.path, { bpm: s.bpm });
  }
  if ('key' in patch) {
    s.musicalKey = String(patch.key ?? '').trim() || null;
    delete s.keyDetected;
    rememberTrackEdit(s.path, { key: s.musicalKey });
  }
  if ('anchorSec' in patch) {
    const a = Number(patch.anchorSec);
    if (!Number.isFinite(a)) throw new Error('song/meta: anchorSec must be a number (seconds)');
    s.anchorSec = Math.min(Math.max(0, a), s.duration); // as given - the pane's magnet did any snapping
    s.anchorByHand = true;
    s.gridDetected = null;
    // The grid outlives the session: the anchor goes on the track's library record, where the
    // next load of this file reads it back (imported first, so a song that came in through the
    // file browser gains a record the way any used track does).
    try {
      importTracks([s.path], { readTags: readSongTags });
      setTrackAnchor(s.path, s.anchorSec);
    } catch { /* the collection can be unwritable; the deck still holds the anchor for the session */ }
  }
  if ('sync' in patch) {
    if (patch.sync && s.bpm == null) throw new Error('sync needs a bpm - set one first (the tags had none)');
    s.sync = !!patch.sync;
    deckSongPrefs[deck].sync = s.sync; // the hand said so: the next load starts here too
  }
  if ('syncMult' in patch) {
    const m = patch.syncMult === 'auto' ? 'auto' : Number(patch.syncMult);
    if (m !== 'auto' && m !== 0.5 && m !== 1 && m !== 2) throw new Error('song/meta: syncMult must be "auto", 0.5, 1 or 2');
    s.syncMult = m;
  }
  if ('keylock' in patch && !!patch.keylock !== s.keylock) {
    s.keylock = !!patch.keylock;
    if (s.playing && engine) {
      // Swap the running player for the other def, declicked (the old one release-fades under
      // the new one, exactly like a restart) - at the place the playhead WILL be when the new
      // one starts, not where it is as this is sent. The old one plays on through the lead, so
      // a start from the present place came in that far behind it: the record dropped back
      // 150ms at every press, which at dance tempos is most of a half beat.
      const startSec = engine.getTime() + SONG_START_LEAD_SEC;
      const pos = songPlayheadSec(deck, startSec);
      engine.songStart(engineTrack(SONG_KEYS[deck]), pos, s.rate + s.servo, startSec, s.keylock ? 1 : 0);
      s.posSec = pos;
      s.startSec = startSec;
      songArmTimers(deck);
    }
  }
  if ('quantize' in patch) {
    s.quantize = !!patch.quantize; // see songPlayDeck's `quant`
    deckSongPrefs[deck].quantize = s.quantize; // ...and the next load keeps it
  }
  songApplyRate(deck); // bpm/sync edits change the effective rate; paused songs settle too
  mixNotify();
  return {
    deck, bpm: s.bpm, musicalKey: s.musicalKey, anchorSec: s.anchorSec,
    sync: s.sync, syncMult: s.syncMult, keylock: s.keylock, quantize: s.quantize !== false, rate: s.rate,
  };
}

/**
 * A tempo or key typed on a deck, kept on the track's library record as typed by hand, so the
 * next load of the file comes back with it and no analysis overwrites it. A cleared tempo leaves
 * the record without one, and the measuring welcome to fill it in again.
 */
function rememberTrackEdit(trackPath, fields) {
  try {
    importTracks([trackPath], { readTags: readSongTags });
    const track = readLibrary().tracks.find((t) => t.path === trackPath);
    if (!track) return;
    if ('bpm' in fields && fields.bpm == null) forgetTrackTempo(trackPath);
    else editTrack(track.id, fields);
  } catch { /* the collection can be unwritable; the deck still holds the edit for the session */ }
}

// --- the per-deck tempo sliders (/api/mix/decktempo and the `tempo` MIDI fader) ---
//
// One slider per deck, a player's pitch fader: frac -1..1 (+ = faster) over a selectable ±range.
// What it drives depends on what the deck holds, and the point is that the HAND never has to
// know which:
//   - a song deck that is unsynced, or that holds (or is about to take) the grid: its own rate -
//     manualRate mirrors the slider always, and the grid-holder's clock is ramped so every
//     synced follower moves with it, which is the hardware behavior ("changing the tempo of the
//     leader changes both").
//   - a synced song deck following someone else's grid: nothing, like a lit SYNC on hardware -
//     the throw is remembered and takes effect the moment sync goes off (mixDeskBody says
//     `locked` so the pane can gray it).
//   - a livecode deck that is synced and leads: the room's clock, scaled as it stands - held
//     via tempoOverride exactly like the migration slider, so a re-eval doesn't snap it back.
//     Synced and following, nothing, as for a song.
//   - a livecode deck with sync off: its own clock, at its setbpm times the slider (see
//     deckClockApply) - the room's tempo is untouched unless this deck leads it (clockFollowSong).
const DECK_TEMPO_RANGES = [6, 10, 16, 100];
const deckTempoMult = (deck) => {
  const t = mixState.deckTempo[deck];
  return 1 + (t.frac * t.range) / 100;
};

function deckTempoApply(deck, { frac, range } = {}) {
  deckLeader(); // settle any handoff first: the branch below reads who holds the grid
  const t = mixState.deckTempo[deck];
  const prev = deckTempoMult(deck); // before frac moves: what the current clock already includes
  if (range !== undefined) {
    const r = Number(range);
    if (!DECK_TEMPO_RANGES.includes(r)) throw new Error(`decktempo: range must be one of ±${DECK_TEMPO_RANGES.join('/±')}%`);
    t.range = r;
  }
  if (frac !== undefined) {
    const f = Number(frac);
    if (!Number.isFinite(f) || f < -1 || f > 1) throw new Error('decktempo: frac must be -1..1');
    t.frac = Math.abs(f) < 0.004 ? 0 : f; // a center detent, so zero is reachable from a jittery fader
  }
  const mult = deckTempoMult(deck);
  const prevMult = prev; // what the clock already includes from this fader, before this move
  const s = songDecks[deck];
  if (s) {
    s.manualRate = Math.min(songSync.RATE_MAX, Math.max(songSync.RATE_MIN, mult));
    if (deck === songMasterDeck && s.playing && s.bpm && transport) {
      // The grid-holder's slider IS the room's tempo: ramp the clock and let onCpsChange
      // re-rate every synced deck, this one included.
      transport.rampBpm(Math.min(400, Math.max(20, (s.bpm / songOctave(deck)) * mult)), 0);
    } else {
      songApplyRate(deck); // unsynced decks hear it now; a locked follower just remembers it
    }
  } else if (!deckLiveSynced(deck)) {
    deckClockApply(deck);
  } else if (transport && !deckTempoLocked(deck)) {
    // The leader scales the room AS IT STANDS, un-scaled by whatever this same fader already
    // applied (prevMult) - never from a number of its own. Scaling the 120 default was the first
    // trap: the first touch of an undeclared deck's fader yanked a room at 174 to ~120 (reported
    // 2026-10-06). Scaling the deck's declared setbpm was the same trap one step on: a deck that
    // INHERITS the lead has been playing at the room's tempo, not its own, and its first touch
    // would lurch the room to the setbpm. When the room is at the deck's own tempo the two agree.
    const base = (transport.cps * 240) / Math.max(0.01, prevMult);
    const bpm = Math.min(400, Math.max(20, base * mult));
    mixState.tempoOverride = bpm; // the desk holds the clock now, like the migration slider
    transport.rampBpm(bpm, 0);
  }
  mixNotify();
  return { deck, frac: t.frac, range: t.range, pct: Math.round((mult - 1) * 1000) / 10 };
}

// --- the LEADER: whose tempo the room is ---
//
// Every deck that is playing plays at the room's tempo, so exactly one tempo fader can mean
// anything: the leader's. The leader is the deck that has been playing longest - the first to
// start takes it, and when it stops (a pause, the end, a cue, a stop, a song loaded over it) it
// passes to whichever deck is still playing, eldest first. Song decks and livecode decks alike:
// which kind a deck holds decides HOW its fader moves the room (see deckTempoApply), not whether
// it may. Every other deck's fader is inert and drawn grayed - which is how the leader shows: the
// one slider that is not.
//
// Derived, not assigned. Decks start and stop in a dozen places (a load clears a deck, an
// arrangement runs out, complete-mix promotes one), and a handoff written into each of them is how
// the song decks' grid handoff came to be the only one there was. So each deck's playing state is
// sampled wherever the leader is asked for - every desk frame, every fader move - and the leader
// is read off the order the decks STARTED in.
const deckPlayingSince = { a: null, b: null };
const deckPlayingAt = { a: 0, b: 0 }; // wall-clock ms each deck's current run began
let deckPlayingSeq = 0;
let deckLeaderNow = null;

/** Is this deck sounding to the room - its song, or its livecoded tracks (its FX unit aside)? */
function deckAudible(deck) {
  if (songDecks[deck]?.playing) return true;
  return [...schedulers].some(([key, sch]) => key !== FX_KEYS[deck] && deckOfKey(key) === deck && sch.running);
}

function deckLeader() {
  const now = Date.now();
  for (const d of ['a', 'b']) {
    if (!deckAudible(d)) deckPlayingSince[d] = null;
    else if (deckPlayingSince[d] == null) {
      deckPlayingSince[d] = ++deckPlayingSeq;
      deckPlayingAt[d] = now;
    }
  }
  djSetObserve(now);
  const playing = ['a', 'b'].filter((d) => deckPlayingSince[d] != null)
    .sort((x, y) => deckPlayingSince[x] - deckPlayingSince[y]);
  const leader = playing[0] ?? null;
  if (leader !== deckLeaderNow) {
    deckLeaderNow = leader;
    // A synced song inheriting the lead from a livecoded deck takes the grid with it, at the ratio
    // it is already playing at - the same silent handover songHandGridOver gives a song taking
    // over from a song - or its fader would be the leader's and still move nothing.
    const s = leader && songDecks[leader];
    if (s?.playing && s.sync && s.bpm && songMasterDeck !== leader) {
      songMasterOctave = songOctave(leader); // read BEFORE the flag moves, or it reads as pinned
      songMasterDeck = leader;
      songApplyRate(leader);
    }
  }
  return leader;
}

// --- the set's tracklist (see set-log.js) ---
//
// A set is a stretch of DJ mode with music in it: it begins with the first track that plays, and
// ends when the desk closes, the app quits, or nothing has played for DJ_SET_GAP_MS (the next
// track then starts a new one). A track is a deck's RUN - from the moment it starts sounding to
// the moment it stops - read off the same per-deck sampling the leader is (deckLeader), so a song
// and a livecoded deck count alike, by whatever route they started.
//
// A run is only written once it has lasted DJ_SET_CONFIRM_MS, stamped with when it began: a cue
// held to audition, a livecode deck restarted and stopped by its cue, a play pressed by mistake,
// are not tracks of the set. And a run of the same track again on the same deck - a pause and a
// resume - is not a new line.
const DJ_SET_CONFIRM_MS = 8000;
const DJ_SET_GAP_MS = 30 * 60 * 1000;
let djSet = null; // { started: Date, entries: [], file, lastActive, logged: { a, b }, lastId: { a, b } }
let djSetTimer = null;

/** What a deck is playing, as a tracklist line says it. */
function djSetTrackOf(deck) {
  const s = songDecks[deck];
  if (s) {
    let artist = null;
    try { artist = readLibrary().tracks.find((t) => t.path === s.path)?.artist ?? null; } catch { /* no library */ }
    return { id: `song:${s.path}`, kind: 'song', title: artist ? `${artist} – ${s.title}` : s.title, bpm: s.bpm ?? null, key: s.musicalKey ?? null };
  }
  const d = decks[deck];
  const name = d.songName || null;
  const title = d.songTitle || null;
  return {
    id: `code:${name ?? title ?? ''}`,
    kind: 'livecode',
    title: name ?? title ?? 'unsaved buffer',
    subtitle: name && title && title !== name ? title : null,
    bpm: typeof d.bpm === 'number' ? d.bpm : null,
    key: typeof d.scale === 'string' ? d.scale : null,
  };
}

function djSetWrite(ended = null) {
  try {
    setLog.writeSetLog(djSet, ended);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn(`[poptart] couldn't write the set's tracklist: ${e.message}`);
  }
}

/** Closes the set in progress: end time, length, the final file name. */
function djSetFinish() {
  if (!djSet) return;
  const anyPlaying = ['a', 'b'].some((d) => deckPlayingSince[d] != null);
  if (djSet.entries.length) djSetWrite(new Date(anyPlaying ? Date.now() : djSet.lastActive));
  djSet = null;
}

/** Called with every leader sample: confirms runs into tracklist lines. */
function djSetObserve(now) {
  if (!mixState.dj) return;
  const playing = ['a', 'b'].filter((d) => deckPlayingSince[d] != null);
  if (djSet && !playing.length && now - djSet.lastActive > DJ_SET_GAP_MS) djSetFinish();
  if (!djSet && !playing.length) return;
  if (djSet && playing.length) djSet.lastActive = now;
  for (const d of playing) {
    const run = deckPlayingSince[d];
    if (djSet?.logged[d] === run || now - deckPlayingAt[d] < DJ_SET_CONFIRM_MS) continue;
    if (!djSet) djSet = { started: new Date(deckPlayingAt[d]), entries: [], file: null, lastActive: now, logged: { a: null, b: null }, lastId: { a: null, b: null } };
    djSet.logged[d] = run;
    const track = djSetTrackOf(d);
    if (track.id === djSet.lastId[d]) continue; // the same track resumed, not a new one
    djSet.lastId[d] = track.id;
    if (deckPlayingAt[d] < djSet.started.getTime()) djSet.started = new Date(deckPlayingAt[d]);
    djSet.entries.push({ at: deckPlayingAt[d], deck: d, ...track });
    if (track.kind === 'livecode' && decks[d].songName) codePlayedSession.add(decks[d].songName);
    djSetWrite();
  }
}

/** Is a deck's slider inert right now - is another deck leading the room's tempo? */
function deckTempoLocked(deck) {
  const leader = deckLeader();
  const s = songDecks[deck];
  // A song deck's own rule: synced to someone else's grid. (Unsynced, it runs at its own rate,
  // and its fader is that rate - it follows nobody.)
  if (s) return !!(s.sync && s.bpm && deck !== songMasterDeck && othersPlaying(deck));
  // A synced livecoded deck rides the room's clock, so unless it leads, its fader could only
  // ever drag the leader's tempo around. With sync off the fader is the deck's own tempo.
  if (!deckLiveSynced(deck)) return false;
  return leader != null && leader !== deck;
}

/**
 * The tempo a deck is actually RUNNING at, for the readout under its pitch fader - the number a
 * beatmatch is done by, which is otherwise only inferable from a percentage.
 *
 * A song deck: its own bpm times the rate it is playing at (sync stretch, slider, nudge and bend
 * all included - `rate` is the truth of what is sounding). Null while its tempo is unknown,
 * since a rate against no bpm is not a tempo.
 *
 * A livecode deck: its own clock (see deckClocks) - the room's tempo while it is synced, its
 * setbpm times its slider otherwise, and a nudge or a bend included either way.
 */
function deckTempoBpm(deck) {
  const s = songDecks[deck];
  if (s) return s.bpm ? s.bpm * s.rate : null;
  const clock = clockOf(deck);
  return clock ? clock.cps * 240 : null;
}

// --- the deck clocks: a deck playing CODE has a platter, a sync button and a tempo of its own ---
//
// What the hand has asked of each deck's clock. `sync` is the deck's SYNC button (on: the clock
// rides the room's; off: it runs at the deck's setbpm times its tempo fader); `nudge` is the
// held push/drag (-1 | 0 | 1) and `bend` the platter's, both momentary rate offsets with the
// same sizes and curves a song deck's have (song-sync.js). Outside dj mode there is one deck and
// its clock is the room's, whatever the button was last left at.
const deckLive = {
  a: { sync: true, nudge: 0, bend: 0 },
  b: { sync: true, nudge: 0, bend: 0 },
};
const deckLiveSynced = (deck) => !mixState.dj || deckLive[deck].sync;

// Monitor (`M`) takeovers, per deck: which block was being cued, so that once its `M` is dropped
// it is the one that keeps playing while the original is still written beside it (see
// patternCore.monitorPicker). Made on first use: patternCore is an import that lands after this
// file has run.
const monitorPickers = { a: null, b: null };
// The labeled blocks each deck's last eval saw ({ key, body }), for following a rename.
const lastEvalBlocks = { a: null, b: null };

/**
 * A track renamed - `bass:` retyped as `sub:`, or cmd+R, or the mixer's rename - would get a fresh
 * track under its new name: its plugins reopened from what the code last pinned, and an edit still
 * held in the old plugin (deferred mode, mid-set) stranded under a name the buffer no longer has.
 * So the track goes with the name, as complete-mix re-keys a deck: a key that is gone, and exactly
 * one new key whose body is byte-identical (the editor's own rule for following a hand rename into
 * the arrangement - see arFollowHandRenames), is that block under a new name. Anything less certain
 * is left alone, and a track left behind with edits still only in its plugin says so.
 *
 * `blocks` is this eval's labeled blocks as { key, body }; `fresh` a newly opened buffer, which
 * renames nothing.
 */
function followTrackRenames(deck, blocks, fresh) {
  const before = fresh ? null : lastEvalBlocks[deck];
  lastEvalBlocks[deck] = blocks;
  if (!before) return;
  const keysBefore = new Set(before.map((b) => b.key));
  const keysNow = new Set(blocks.map((b) => b.key));
  for (const old of before) {
    if (keysNow.has(old.key) || !trackIds.has(old.key)) continue;
    const cands = blocks.filter((b) => !keysBefore.has(b.key) && b.body === old.body && !trackIds.has(b.key));
    if (cands.length === 1) {
      rekeyTrack(old.key, cands[0].key);
      console.log(`[poptart] ${old.key} is ${cands[0].key} now - its track went with the name`);
    } else if ([...autoPinDirty.values()].some((d) => d.trackId === old.key)) {
      eventLogQueue.push({ level: 'warn', text: `[${old.key}] is gone from the code with plugin edits not yet written into it - undo brings the track back with them` });
    }
  }
}
const monitorPickerOf = (deck) => (monitorPickers[deck] ??= patternCore.monitorPicker());
// What each deck has already said about a name that reads a track where a bus is meant (see
// pattern-core's busShadowWarner): once, until it stops holding.
const busShadowWarners = { a: null, b: null };
const busShadowWarnerOf = (deck) => (busShadowWarners[deck] ??= patternCore.busShadowWarner());

/** Put a deck's clock where its state says: sync, the fader's share of its own tempo, the bend. */
function deckClockApply(deck) {
  const clock = deckClocks[deck];
  if (!clock) return;
  const st = deckLive[deck];
  const file = !!songDecks[deck]; // a deck holding a file keeps its rate on the song; its clock is the room's
  clock.setFreeMult(deckTempoMult(deck));
  clock.setSync(file || deckLiveSynced(deck));
  clock.setBend(file ? 0 : songSync.effectiveRate(1, st.nudge, st.bend, mixState.deckTempo[deck].range) - 1);
}

/** Let go of the platter: what a deck's stop, a load onto it and leaving dj mode all do. */
function deckLiveRelease(deck) {
  deckLive[deck].nudge = 0;
  deckLive[deck].bend = 0;
  deckClockApply(deck);
}

/**
 * Put a deck's clock back on the room's place - a deck starting to play under a room already
 * running, a file loaded onto it. Whatever of the deck's is still scheduling (its FX unit, if
 * nothing else) is carried across the step, as a jog carries it.
 */
function deckClockAlign(deck) {
  const clock = deckClocks[deck];
  if (!clock || !engine) return;
  const now = engine.getTime();
  const before = clock.cycleAt(now);
  clock.align();
  const delta = clock.cycleAt(now) - before;
  if (delta) for (const sch of deckSchedulers(deck)) sch.relocate(delta);
}

/** The schedulers reading a deck's clock: its tracks and its FX unit. */
function deckSchedulers(deck) {
  const out = [...schedulers].filter(([key]) => deckOfKey(key) === deck).map(([, sch]) => sch);
  if (fxSchedulers[deck]) out.push(fxSchedulers[deck]);
  return out;
}

// The platter of a deck playing code - songNudge's other half, reached through it. `hold` bends
// the deck's clock while held, and the place it gained or lost stays; `jog` steps the deck by
// its jog size. Both move this deck alone: the room's clock, and everything else riding it, stays put.
function liveNudge(deck, { hold, jog }) {
  const clock = deckClocks[deck];
  if (!clock) throw new Error(engineError ?? 'engine not loaded');
  const st = deckLive[deck];
  if (hold !== undefined) {
    st.nudge = Math.sign(Number(hold) || 0);
    deckClockApply(deck);
  }
  const dir = Math.sign(Number(jog) || 0);
  if (dir && deckRunning(deck)) {
    const delta = (dir * mixState.deckJog[deck].beats) / songSync.BEATS_PER_CYCLE;
    clock.jog(delta);
    for (const sch of deckSchedulers(deck)) sch.relocate(delta);
  }
  mixNotify();
  return { deck, nudge: st.nudge, offset: clock.offset };
}

/** The SYNC button of a deck playing code. Nothing jumps either way: only the tempo changes hands. */
function liveSetSync(deck, on) {
  deckLive[deck].sync = !!on;
  deckClockApply(deck);
  clockFollowSong(); // a leader going free takes the room with it from this moment
  mixNotify();
  return { deck, sync: deckLive[deck].sync };
}

// --- the per-deck performance LOOP (/api/mix/loop and the `loop` / `loophalve` / `loopdouble`
// MIDI pads) -------------------------------------------------------------------------------
//
// A player's loop button: hold the next N beats from where the playhead IS, and halve or double
// that length under the hand. Nothing to do with the arrangement's written loop regions (the
// deck head's `regions` button arms those) - this loops a deck that has no arrangement at all,
// and it loops one whose regions are switched off, which on the desk they are by default.
//
// Both kinds of deck loop, by two mechanisms, because they keep time by two different things:
//
//   - a LIVECODE deck rides the song clock, so the loop is a HOLD on that clock (see
//     ArrangeClock#setHold). The patterns are generated from clock positions, so a held clock IS
//     a looped deck, exactly as a loop region is - no audio is moved, and the editor's playhead
//     and highlighting follow because they read the same snapshot.
//   - a SONG deck is a file under a playhead, so the loop is a SEEK scheduled for the moment the
//     playhead reaches the end of the window. It is sample-accurate because the seek travels in
//     a TIMESTAMPED bundle (engine.songSeek's targetTime - the same mechanism that lands a
//     quantized start on the beat), so the wrap happens on the sample scsynth was told, not
//     whenever Node's timer happened to fire. What Node's timer decides is only when to SEND.
//
// The length is in beats, laddered the way a player's is, and the deck's own beat is what counts:
// a song deck's own bpm (so a 4-bar loop is 4 of the track's bars however it is being stretched),
// a livecoded deck's cycle (a bar is a cycle, by definition - see BEATS_PER_CYCLE).
const DECK_LOOP_BEATS = [0.25, 0.5, 1, 2, 4, 8, 16, 32, 64];
// Four bars: long enough to be a passage of the music rather than a stutter, which is what a
// loop is for most of the time it is used.
const DECK_LOOP_DEFAULT_BEATS = 16;

// The sizes a jog step comes in. One beat is the default and the fine end: below it is the
// platter's job. The rest are the lengths music is phrased in.
const DECK_JOG_BEATS = [1, 2, 4, 8, 16, 32];

/**
 * Choose a deck's jog size: `beats` names one outright, `step` (+-1) moves along the ladder and
 * comes round at either end, which is what a single button or pad needs.
 */
function deckJogApply(deck, { beats, step } = {}) {
  const want = mixState.deckJog[deck];
  if (beats !== undefined) {
    if (!DECK_JOG_BEATS.includes(Number(beats))) throw new Error(`mix/jogsize: beats must be one of ${DECK_JOG_BEATS.join(', ')}`);
    want.beats = Number(beats);
  }
  const by = Math.sign(Number(step) || 0);
  if (by) {
    const n = DECK_JOG_BEATS.length;
    want.beats = DECK_JOG_BEATS[(DECK_JOG_BEATS.indexOf(want.beats) + by + n) % n];
  }
  mixNotify();
  return { beats: want.beats };
}

/** The nearest rung of the ladder to `beats`, so a halved or doubled length lands on one. */
function deckLoopRung(beats) {
  const want = Number(beats);
  if (!Number.isFinite(want)) return DECK_LOOP_DEFAULT_BEATS;
  return DECK_LOOP_BEATS.reduce((best, b) => (Math.abs(b - want) < Math.abs(best - want) ? b : best));
}

/**
 * The window a loop armed NOW would hold, in the deck's own units - seconds into the file for a
 * song deck, cycles into the arrangement for a livecoded one - or null where the deck has no
 * beat to measure in.
 *
 * It begins at the BEAT the playhead is in, not at the playhead: a loop that starts mid-beat is
 * one that will never line up with anything else on the desk. (A song deck with quantize off
 * takes the playhead exactly, which is what that switch means everywhere else.)
 */
function deckLoopWindow(deck, beats) {
  const s = songDecks[deck];
  if (s) {
    const bpm = songGridBpm(deck);
    if (!(bpm > 0)) return null; // no grid, no beats to count
    const beatSec = 60 / bpm;
    const pos = songPlayheadSec(deck);
    // Quantized, the start is the grid point NEAREST the playhead: pressed in a beat's first half
    // it is the beat behind, in its second half the next beat, which the deck plays into before
    // the loop begins. A loop shorter than a beat snaps on its own length, so the playhead is
    // inside the loop or ahead of it, never past its end.
    const unit = Math.min(beatSec, beats * beatSec);
    const from = s.quantize === false
      ? pos
      : s.anchorSec + Math.round((pos - s.anchorSec) / unit) * unit;
    return { from: Math.max(0, from), to: Math.max(0, from) + beats * beatSec };
  }
  const clock = arrangeClocks[deck];
  if (!clock || !transport || !engine) return null;
  const beatCyc = 1 / songSync.BEATS_PER_CYCLE;
  const pos = clock.posAt(clockOf(deck).cycleAt(engine.getTime()));
  // The grid point nearest the playhead, as on a song deck: the deck plays into a start ahead.
  const unit = Math.min(beatCyc, beats * beatCyc);
  return deckLoopFit(deck, Math.max(0, Math.round(pos / unit) * unit), beats * beatCyc);
}

/**
 * A livecoded deck's loop window, trimmed to the music that actually exists.
 *
 * A clock hold holds the song inside [start, end) whatever is written there - including nothing.
 * So a four-bar loop asked for on a one-bar pattern set a four-bar window: the bar played, and
 * then the clock sat in the three bars of silence past the arrangement's end before wrapping.
 * That reads as a broken loop ("a tiny bit of audio and then a big silent gap") and it is really
 * a window asking for music the deck does not have.
 *
 * So the span is capped at the arrangement's own length, and a window that would hang off the
 * end is slid back inside it. Nothing is invented: looping a one-bar pattern gives you the bar,
 * which is what the button is for, and the length buttons are right there to ask for more of a
 * longer arrangement.
 */
function deckLoopFit(deck, from, span) {
  const end = arrangeClocks[deck]?.end ?? 0;
  if (!(end > 0)) return { from, to: from + span }; // no arrangement length to measure against
  const len = Math.min(span, end);
  const at = Math.min(from, Math.max(0, end - len));
  return { from: at, to: at + len };
}

/**
 * The loop button and its two length buttons. Body: { on? (false ends it, true arms one here),
 * beats? (a rung), scale? (2 or 0.5 - the x2 / div-2 buttons) }.
 *
 * Scaling while a loop is RUNNING keeps its start and moves its end, as a player does: the loop
 * you are hearing gets longer or shorter rather than jumping somewhere else. Scaling with no
 * loop running just picks the length the next one will be.
 */
function deckLoopApply(deck, { on, beats, scale } = {}) {
  const want = mixState.deckLoop[deck];
  if (beats !== undefined) want.beats = deckLoopRung(beats);
  if (scale !== undefined) {
    const by = Number(scale);
    if (by !== 2 && by !== 0.5) throw new Error('mix/loop: scale must be 2 or 0.5');
    const at = DECK_LOOP_BEATS.indexOf(want.beats);
    want.beats = DECK_LOOP_BEATS[Math.min(DECK_LOOP_BEATS.length - 1, Math.max(0, at + (by === 2 ? 1 : -1)))];
  }
  const live = deckLoopLive(deck);
  const arm = on === undefined ? !!live : !!on;
  if (!arm) {
    deckLoopSet(deck, null);
  } else if (live && (beats !== undefined || scale !== undefined)) {
    // Resizing the loop under the hand: the start stays where it was put, and on a livecoded
    // deck the result is trimmed to the arrangement just as arming one is - doubling a loop
    // off the end of the music is the same silence by another route.
    const span = want.beats * deckLoopBeatLen(deck);
    deckLoopSet(deck, songDecks[deck]
      ? { from: live.from, to: live.from + span }
      : deckLoopFit(deck, live.from, span));
  } else {
    const window = deckLoopWindow(deck, want.beats);
    if (!window) {
      throw new Error(songDecks[deck]
        ? `deck ${deck}'s song has no tempo to count beats in - give it a bpm in the pane`
        : `deck ${deck} has nothing to loop yet`);
    }
    deckLoopSet(deck, window);
  }
  mixNotify();
  return deckLoopState(deck);
}

/** One beat of the deck's own time, in whatever units its loop window is measured in. */
function deckLoopBeatLen(deck) {
  const bpm = songDecks[deck] ? songGridBpm(deck) : 0;
  return bpm > 0 ? 60 / bpm : 1 / songSync.BEATS_PER_CYCLE;
}

/** The loop a deck is actually holding right now, in its own units, or null. */
function deckLoopLive(deck) {
  const s = songDecks[deck];
  if (s) return s.loop ?? null;
  const hold = arrangeClocks[deck]?.hold;
  return hold ? { from: hold.start, to: hold.end } : null;
}

/** Put a loop window on a deck (null to end it), by whichever mechanism that deck loops with. */
function deckLoopSet(deck, window) {
  const s = songDecks[deck];
  if (s) {
    s.loop = window;
    songArmTimers(deck);
    return;
  }
  const clock = arrangeClocks[deck];
  if (!clock) return;
  const cycle = transport && engine && !transport.paused ? clockOf(deck).cycleAt(engine.getTime()) : 0;
  clock.setHold(window ? { start: window.from, end: window.to } : null, cycle);
}

/** What the desk frame says about a deck's loop: the button's state and the window it holds. */
function deckLoopState(deck) {
  const live = deckLoopLive(deck);
  return {
    on: !!live,
    beats: mixState.deckLoop[deck].beats,
    from: live?.from ?? null,
    to: live?.to ?? null,
  };
}

/**
 * Is the CLOCK somebody else's right now - so that the main deck's setbpm() may only RECORD its
 * native tempo rather than drive the transport?
 *
 * Two things take it. The desk's tempo migration holds it from the first touch of the slider or
 * a detent (mixState.tempoOverride), which is why re-evaling deck a mid-migration doesn't snap
 * the clock back to its declared bpm. And a SONG deck that took the grid when it started holds
 * it for as long as it plays: the room is dancing to that record's bars, and an eval that put
 * the clock back on the code's declared tempo would re-rate the synced master under itself
 * (a 128 record under a `setbpm(140)` buffer comes back 9% sharp).
 *
 * Both are ephemeral, both end the same way - the migration on eject/complete, the master when
 * its song stops (handing the grid to the other deck if that one is still playing to it - see
 * songHandGridOver) - and after either the buffer's own tempo drives again on the next eval.
 *
 * And a third, with `forDeck`: the OTHER deck playing CODE. Its patterns are generated from this
 * clock, so a setbpm that moved the clock would re-tempo the music already in the room - the same
 * harm a grid-master song is protected from, which a livecoded deck was not. Starting a second
 * track therefore snapped the first one to the newcomer's tempo (reported 2026-10-05).
 *
 * Only against a NEWCOMER, though, which is why this one needs to know who is asking. A deck
 * that is already playing to the clock may still change it - livecoding a tempo change is
 * re-evaluating the deck you are playing, and that has to go on working. So the rule is: held
 * when somebody ELSE is playing to the clock and the deck asking is not. Callers with no deck in
 * hand (Link's adopt) get the first two answers only, as they always did.
 *
 * ...and in DJ MODE the desk holds it outright, whoever is asking and whatever is playing. A
 * track's setbpm() there is metadata - the deck's native tempo, which is what it would play at
 * loaded on its own, and what the migration slider and the detents ride to - never a move on the
 * room's tempo. The newcomer rule above was not enough on its own: a livecode track loaded onto
 * a deck and STARTED is playing to the clock by the time its setbpm is read, so it passed the
 * `deckRunning(forDeck)` test and re-rated the record on the other deck (reported 2026-10-05,
 * the second time). Mixing is not the moment to let a buffer argue about tempo.
 */
/**
 * DJ mode's two exceptions to "setbpm is metadata", for a deck playing code on the room's clock:
 *
 *   - the FIRST track: nothing on either deck is sounding, so there is no room to re-rate - the
 *     deck's tempo (its setbpm, or the 120 default) becomes the room's, as a song taking the grid
 *     does, scaled by its tempo fader;
 *   - the LEADER changing its number: re-evaluating the deck the room is following with a
 *     DIFFERENT setbpm is a tempo change, livecoded. Restating the same number is not - an update
 *     with the code's tempo untouched must leave whatever the fader did alone.
 *
 * Anything else stays the desk's (see clockHeldByDesk). A signal-driven setbpm has no single
 * number to set the room to, and a deck with sync off already runs its own setbpm (setFreeBpm).
 * `fresh` is a song newly loaded onto the deck: its number is where the deck starts, not a change.
 */
const djDeclaredBpm = { a: undefined, b: undefined }; // each deck's number at its last DJ-mode eval
function djCodeTempo(deck, { fresh = false, alone = false } = {}) {
  const native = deckNativeBpm(deck);
  const before = fresh ? undefined : djDeclaredBpm[deck];
  djDeclaredBpm[deck] = native;
  if (!mixState.dj || native == null || !transport || !deckLiveSynced(deck)) return;
  const changed = before !== undefined && before !== native && deckLeader() === deck;
  if (!alone && !changed) return;
  const bpm = Math.min(400, Math.max(20, native * deckTempoMult(deck)));
  if (mixState.tempoOverride != null) mixState.tempoOverride = bpm; // the fader's hold, moved with it
  if (deck === 'a') declaredBpm = native; // what a Link session counts as restated (see declareTempo)
  transport.rampBpm(bpm, 0);
  mixNotify();
}

function clockHeldByDesk(forDeck = null) {
  if (mixState.dj) return true;
  if (mixState.tempoOverride != null) return true;
  if (songMasterDeck != null && !!songDecks[songMasterDeck]?.playing) return true;
  if (!forDeck || deckRunning(forDeck)) return false;
  return ['a', 'b'].some((d) => d !== forDeck && deckRunning(d));
}

// The tempo-ratio button's cycle, ½x -> 1x -> 2x -> auto, shared by the pane's click and the
// learned pad. The deck that set the clock has no ratio to choose (its tempo IS the clock), so
// its button is grayed and its pad does nothing.
const SONG_MULT_ORDER = ['auto', 0.5, 1, 2];
function songMultNext(deck) {
  const cur = songDecks[deck]?.syncMult ?? 'auto';
  return SONG_MULT_ORDER[(SONG_MULT_ORDER.indexOf(cur) + 1) % SONG_MULT_ORDER.length];
}

// Forget one deck's song: player released and buffer freed engine-side, Node state dropped.
// The TRACK stays warm (it's dropTrack's to take down) - a new load reuses it.
function songUnload(deck) {
  const s = songDecks[deck];
  if (!s) return;
  // Every timer the song armed goes with it, and the record is marked stopped so a callback
  // already in flight bails. Left running, a performance loop's wrap fired a lap later and
  // seeked whatever song the deck key had since been pointed at (a completed mix promotes deck
  // B's song onto deck A's key) to the OLD song's loop start.
  if (s.endTimer) clearTimeout(s.endTimer);
  if (s.loopTimer) clearTimeout(s.loopTimer);
  if (s.loopApplyTimer) clearTimeout(s.loopApplyTimer);
  s.endTimer = s.loopTimer = s.loopApplyTimer = null;
  s.playing = false;
  songDecks[deck] = null;
  deckClockApply(deck); // the deck's clock answers to its own SYNC button again
  songHandGridOver(deck); // the grid goes with the song - to the other deck, or to nobody
  if (engine) {
    try { engine.songFree(engineTrack(SONG_KEYS[deck])); } catch { /* engine between restarts */ }
  }
}

// --- bpm/key detection fallback (songs phase 5) ---
//
// When a load leaves bpm or key unknown (no tag, no playlist word), estimate them from the
// audio: onset-envelope autocorrelation for bpm, chroma + Krumhansl profiles for key (see
// osc-engine/song-detect.js), on the analysis worker. Fire-and-forget from /api/song/load; the
// results adopt into the deck's facts ONLY where they are still unset when the analysis lands -
// a typed value, a re-load, or an unload in the meantime wins by construction (the deck-state
// object's identity is the staleness token). Adopted facts carry their confidence
// (bpmDetected/keyDetected, 0..1) so the pane can show them as estimates; a manual edit clears
// the marker (see /api/song/meta). Results are cached by file identity - re-queuing the same
// untagged song re-reads a Map, not ninety seconds of audio.
const songFactsCache = new Map();

// Every load is analyzed, tags or no tags: the beatgrid (bpm to a hundredth, the downbeat
// offset) is what tempo sync stands on, and a tag only ever says "128". A tagged/typed bpm
// goes in as the hint - it pins the octave, and the fit refines it.
async function songDetectKick(deck) {
  const s = songDecks[deck];
  if (!s) return;
  const srcPath = s.path;
  const bpmHint = s.bpm;
  try {
    const st = fs.statSync(srcPath);
    const cacheKey = `${srcPath}|${Math.round(st.mtimeMs)}|${st.size}|${bpmHint ?? ''}`;
    let facts = songFactsCache.get(cacheKey);
    if (facts === undefined) {
      // Give the pane's waveform fetch first crack at the shared analysis worker - the picture
      // is what the user is waiting on; the estimate can land a beat later.
      await new Promise((r) => { setTimeout(r, 1500); });
      if (songDecks[deck] !== s) return;
      const resolved = await resolveSongFile(srcPath, { wav: true });
      facts = await analysis.songDetect(resolved.path, { bpmHint });
      songFactsCache.set(cacheKey, facts);
      while (songFactsCache.size > 24) songFactsCache.delete(songFactsCache.keys().next().value);
    }
    if (songDecks[deck] !== s || !facts) return;
    let changed = false;
    // The detector's list opens with a synthetic hit at 0:00 (its slice-0 convention); as a
    // snap target that would pull every cue placed near the top of a track onto the file
    // start rather than the first real transient just after it.
    s.onsets = facts.onsets ? facts.onsets.filter((t) => t > 0.002) : null;
    // A tempo TYPED into the pane is the last word on the tempo: the fit still runs (the typed
    // number is its hint, and its anchor is wanted either way), but refining 133 to the 132.95 the
    // audio measures at is exactly the correction the person just overrode by hand - so the edit
    // would appear to be ignored (reported 2026-08-29). Same rule anchorByHand has kept below.
    if (facts.bpm != null && s.bpm !== facts.bpm && !s.bpmByHand) {
      // Within a few percent of the hint it's the same tempo measured properly (the fit never
      // strays further - see fitBeatGrid); with no hint it's the estimate, and marked as one.
      const refining = s.bpm != null;
      if (!refining || Math.abs(facts.bpm / s.bpm - 1) < 0.03) {
        s.bpm = facts.bpm;
        if (!refining) s.bpmDetected = facts.bpmConfidence ?? 0;
        decks[deck].bpm = facts.bpm; // the native tempo slot the desk's migration slider rides to
        // The same default a tagged load gets - but never mid-play: flipping sync under a song
        // already running at manual rate would lurch it.
        if (!refining && !s.playing && !s.sync) s.sync = true;
        changed = true;
      }
    }
    if (facts.anchorSec != null && !s.anchorByHand) {
      s.anchorSec = Math.min(Math.max(0, facts.anchorSec), s.duration);
      s.gridDetected = facts.gridConfidence ?? 0;
      changed = true;
    }
    if (s.musicalKey == null && facts.key != null) {
      s.musicalKey = facts.key;
      s.keyDetected = facts.keyConfidence ?? 0;
      changed = true;
    }
    // The collection learns what the deck just measured. Loading a track is the most expensive
    // analysis there is and it has already happened here, so throwing the answer away and making
    // the library measure the same file again later would be silly. setTrackFacts keeps the
    // tag's word and anything typed by hand, so this only ever fills a blank.
    try { setTrackFacts(srcPath, { bpm: facts.bpm, key: facts.key }); } catch { /* not in the collection */ }
    if (!changed) return;
    songApplyRate(deck);
    mixNotify();
  } catch { /* detection is a fallback - a failure just leaves manual entry, as before phase 5 */ }
}

// --- mix-strip MIDI (learn + drive) ---
//
// A hardware control per desk control: `settings.mixMidi` maps a target name to the
// { device, channel, cc } that drives it, persisted in settings.json like everything else.
// Learning is a long-poll: /api/mix/midilearn arms a target, the next CC message anywhere binds
// it. A mapped (or learning) CC is CONSUMED - a knob given to the desk must not also drive a
// midicc() in song code.
//
// Three kinds of target, because a controller has three kinds of control:
//
//   KNOBS   - the desk proper (crossfader, trim, the EQ bands, the filter pair, the channel
//             faders). The CC's 0..1 lands in the control's own range (mixMidiValue) and is
//             applied continuously.
//   BUTTONS - a deck's transport and its facts row. HOLD buttons act on BOTH edges, because the
//             gesture lasts as long as the finger does (a platter push bends the rate while
//             held; cue previews while held and comes home on release). PRESS buttons act on
//             the press edge only: play, the headphone audition, sync, the tempo ratio, keylock,
//             the two jogs, and the two queue steps.
//   PLATTER - two relative encoders per deck, which is how a jog wheel drives the playhead:
//             `scrub` is the wheel at 1:1 with the record and `search` is the same wheel in its
//             coarse mode, for crossing a track rather than placing a beat. See
//             mixMidiScrubDelta for the convention and songScrub for the flush.
//
// Most targets are the SERVER's to act on, and that is the point of the mapping living here: a
// learned control drives the engine with no browser in the loop, and the on-screen desk finds
// out over the SSE mirror like any other watcher. Two things can't work that way, because the
// state they need isn't here: stepping the set's queue is the library's (the playlists and the
// pickers live in the browser), and `play` on a deck holding CODE means evaluating a buffer only
// the editor has. Those press edges are forwarded to the client as an `action` frame on the same
// channel, and it runs the gesture exactly as its own button does.
const MIX_MIDI_KNOBS = ['trim', 'eqlo', 'eqmid', 'eqhi', 'djf', 'djres', 'fader'];
const MIX_MIDI_HOLD = ['nudgedn', 'nudgeup', 'cue'];
const MIX_MIDI_PRESS = ['jogdn', 'jogup', 'jogsize', 'play', 'phones', 'sync', 'mult', 'keylock', 'quant',
  'regions', 'loop', 'loophalve', 'loopdouble', 'temporange'];
// `tempo` is the deck's pitch fader and `bend` the platter's pitch-bend mode - continuous like
// the platter pair, but dispatched to their own gestures rather than through mixMidiValue.
const MIX_MIDI_DECK_CTLS = [...MIX_MIDI_KNOBS, ...MIX_MIDI_HOLD, ...MIX_MIDI_PRESS, 'scrub', 'search', 'bend', 'tempo'];
// The FX unit's controls carry no deck prefix - the unit is one shared thing with an assign
// switch, like the crossfader. fxon latches, fxhold sounds it only while held (the two pad
// flavors hardware has); fxnext/fxprev step the chain list; fxknob is the unit's knob (`fx1`).
// --- the library browser's controls -----------------------------------------------------------
//
// Browsing is the BROWSER's: the sources, the sets, the table and its selection all live in the
// page, so not one of these can be acted on from here. They are learned here like every other
// control and forwarded as `action` frames (see mixActionNotify) - the road `next`/`prev` and a
// code deck's play button already take.
//
// Four buttons and one knob - what it takes to work the browser with no keyboard at all. The
// knob scrolls whatever has FOCUS, and two buttons move the focus in and out, the way a column
// browser works:
//   browse        the knob - one entry per tick, through whatever is focused
//   browseload    ENTER: one layer in. On the sidebar that is "open this source and show me its
//                 songs"; on the songs it is "load this one onto the active deck"
//   browseout     one layer OUT: back to the sidebar, and it LATCHES there until an enter goes
//                 back in. Learned from shift+enter on hardware that has a shift layer, which
//                 is why the learn for it settles (see the `settle` option of /api/mix/midilearn:
//                 holding shift sends a note of its own, and the first-message-wins learn bound
//                 that instead of the combination, 2026-10-05)
//   browsefilter  the tempo filter on and off
//   browseopen    opens and closes the window itself
const MIX_MIDI_BROWSE_PRESS = ['browseload', 'browseout', 'browsefilter', 'browseopen'];

// The knob. Relative, and read in either convention hardware sends; see mixMidiBrowseTicks.
const MIX_MIDI_BROWSE_KNOBS = ['browse'];

// `capture` is the header's capture button, forwarded to the page (it writes takes into the code).
const MIX_MIDI_GLOBAL_PRESS = ['fxon', 'fxnext', 'fxprev', 'fxassign', 'capture', ...MIX_MIDI_BROWSE_PRESS];
const MIX_MIDI_GLOBAL_HOLD = ['fxhold'];
// `fxassign` above is the one-BUTTON form: a press cycles A -> A+B -> B, which is what a surface
// with a single assign pad can drive. A surface with a three-position SWITCH cannot: it sends a
// different message per position, so one binding only ever hears one of the three, and flipping
// the switch cycled the unit onto whatever came next instead of the deck printed on the switch.
// These are that switch - one target per position, each saying absolutely where the unit goes.
const MIX_MIDI_FX_POS = { fxassigna: 'a', fxassignb: 'b', fxassignab: 'ab' };
// The headphone section's two knobs, shared by both decks like the crossfader (see headphonesSet).
const MIX_MIDI_PHONES_KNOBS = ['hplevel', 'hpmix'];
const MIX_MIDI_GLOBAL = new Set(['xf', 'fxknob', ...MIX_MIDI_PHONES_KNOBS, ...MIX_MIDI_BROWSE_KNOBS, ...MIX_MIDI_GLOBAL_PRESS,
  ...MIX_MIDI_GLOBAL_HOLD, ...Object.keys(MIX_MIDI_FX_POS)]);
const MIX_MIDI_TARGETS = new Set([...MIX_MIDI_GLOBAL,
  ...['a', 'b'].flatMap((d) => MIX_MIDI_DECK_CTLS.map((c) => `${d}:${c}`))]);
// { target, finish, timer, settle?, candidate?, settleTimer? } while a learn long-poll is armed.
//
// `settle` is for learning a COMBINATION. Holding shift and pressing a pad sends two messages -
// shift's own note first, then the pad's - and a learn that takes the first one bound shift
// instead of the combination (2026-10-05, the browser wizard's "out" step). With a settle window
// the arm keeps the LAST learnable message it saw and binds that once the window has passed
// quietly, which is the same shape the switch sweep above uses. A single press settles to itself,
// so the only cost is the window.
let mixMidiLearn = null;
let mixMidiMonitor = false; // while the desk's `midi` mode is on: say what the hardware sends
const mixMidiSaid = new Map(); // "kind num ch" -> when the monitor last printed it (throttle)
const mixMidiDown = new Map(); // target -> was the pad down last message: what makes an EDGE
const mixMidiLastErr = new Map(); // target -> the last complaint it made, so it makes it once

// A mapping is { device, channel, kind, num } - `kind` being 'cc' or 'note', because a cc 7 and
// a note 7 are different controls. Entries learned before the note feed existed have neither
// field and are read as the cc they were.
const midiKind = (m) => m?.kind ?? 'cc';
const midiNum = (m) => m?.num ?? m?.cc;
const midiSame = (m, device, channel, num, kind) => !!m
  && m.device === device && m.channel === channel && midiNum(m) === num && midiKind(m) === kind;
const midiSay = (channel, num, kind) => `${kind} ${num} (ch ${channel})`;

// --- high-resolution (14-bit) ccs -------------------------------------------------------------
//
// A pitch fader worth beatmatching on does not send 128 steps. The MIDI convention for a
// high-resolution control is a PAIR of ccs sent together, coarse first: the coarse half on a
// number below 32 and the fine half on that number plus 32. Ignoring the pair goes wrong twice.
//
// The fine half looks exactly like a control of its own, and it is the half that moves MOST - so
// a learn that takes the next message it likes can bind it, and the "fader" then sweeps 0..127
// over and over across an inch of travel. That is not a hypothetical: a deck's tempo slider was
// learned onto cc 32, which is the fine half of cc 0, and it jumped all over the place.
//
// And 7 bits is not enough for the control anyway. Over +-6%, 128 steps is 0.09% apiece - about
// 0.11 bpm at 120, which is an audible step when you are matching beats by ear.
//
// So a coarse message is remembered; a fine message arriving just behind its own coarse half
// REFINES that target instead of being a target. Only when the desk has a reason to care, mind:
// plenty of surfaces use cc 32..63 as ordinary controls, and those still have to reach midicc().
// The reason is either a binding already on the coarse address or a learn waiting to make one.
// The two halves of one move. A hand cannot reach two separate knobs this close together, and
// the pair is sent back-to-back by definition.
const MIDI_14_WINDOW_MS = 60;
const MIDI_14_LSB = 32;
// "device|channel|coarse num" -> { raw, at }: the coarse half, waiting for its fine half.
const midi14 = new Map();
// Targets already complained about for being bound to a fine half - said once, not per message.
const midi14Warned = new Set();
const midi14Key = (device, channel, num) => `${device}|${channel}|${num}`;
const midi14IsCoarse = (kind, num) => kind === 'cc' && num < MIDI_14_LSB;
const midi14IsFine = (kind, num) => kind === 'cc' && num >= MIDI_14_LSB && num < MIDI_14_LSB * 2;

/**
 * The coarse half this fine message belongs to, or null to leave the message alone. Null is the
 * answer whenever the desk has nothing to gain: an unbound coarse address with no learn armed
 * means cc 32..63 is somebody's ordinary knob and stays one.
 */
function midi14Partner(device, channel, num, now) {
  const coarse = num - MIDI_14_LSB;
  const seen = midi14.get(midi14Key(device, channel, coarse));
  if (!seen || now - seen.at > MIDI_14_WINDOW_MS) return null;
  const wanted = mixMidiLearn
    || Object.values(settings.mixMidi ?? {}).some((m) => midiSame(m, device, channel, coarse, 'cc'));
  return wanted ? { coarse, raw: seen.raw } : null;
}

// --- learning a multi-position SWITCH, in one gesture -----------------------------------------
//
// A switch is not three buttons, and learning it as three was a mistake worth writing down: its
// positions are in a row, so you cannot reach the far one without passing THROUGH the middle one.
// Arming a learn for "deck A" and then flipping to the deck-A position therefore binds whatever
// the switch brushed past on the way, every time, and the only way out of it is to approach each
// position from the right side - which is not something anybody should have to know.
//
// So the whole switch is learned at once: sweep it from one end to the other and poptart keeps
// the positions in the ORDER THEY ARRIVED. A sweep is one continuous movement, so that order IS
// the physical order of the positions, and passing through the middle is no longer a hazard - it
// is the middle entry. The one thing the gesture has to be told is which end to start at, which
// is what the console line says.
// A hand that has stopped moving: the sweep is over once no new position has arrived for this
// long, rather than the moment the count is reached - a switch flicked past the far position and
// back would otherwise be learned from the overshoot.
const MIX_SWITCH_SETTLE_MS = 700;
const MIX_SWITCH_TIMEOUT_MS = 20000;
// { targets, seen, finish, timer, settle } while a sweep is armed.
let mixMidiSwitch = null;

/** The state this message represents, or null for one that is not a position being ENTERED. */
function mixSwitchState(channel, num, value, kind) {
  if (kind === 'note') {
    // Note-offs are the position being LEFT - the same position, said backwards. Counting them
    // would fill the sweep with duplicates of where the switch has just been.
    return value >= 0.004 ? { key: `note:${channel}:${num}`, kind: 'note', num } : null;
  }
  // A cc switch sends one number at a different value per position, so the VALUE is the state.
  const raw = Math.round(value * 127);
  return { key: `cc:${channel}:${num}:${raw}`, kind: 'cc', num, raw };
}

/** A message while a sweep is armed. Always consumed: a switch mid-learn must not drive a desk. */
function mixMidiSwitchSaw(device, channel, num, value, kind) {
  const sw = mixMidiSwitch;
  const state = mixSwitchState(channel, num, value, kind);
  if (!state) return true;
  // Every position seen once, in the order the sweep reached them.
  if (!sw.seen.some((x) => x.key === state.key)) {
    sw.seen.push({ ...state, device, channel });
    eventLogQueue.push({ level: 'prompt', step: 'fx-switch', text: `[midi] switch position ${sw.seen.length}: ${midiSay(channel, num, kind)}`
      + (state.kind === 'cc' ? ` = ${state.raw}` : '') });
  }
  // The sweep ends when the hand stops, not when the count is reached: a switch flicked past the
  // far position and back would otherwise be learned from the overshoot.
  clearTimeout(sw.settle);
  if (sw.seen.length >= sw.targets.length) {
    sw.settle = setTimeout(() => mixMidiSwitchFinish(), MIX_SWITCH_SETTLE_MS);
  }
  return true;
}

/** Write what the sweep saw, or say why it cannot be written. */
function mixMidiSwitchFinish(reason = null) {
  const sw = mixMidiSwitch;
  if (!sw) return;
  mixMidiSwitch = null;
  clearTimeout(sw.timer);
  clearTimeout(sw.settle);
  const { targets, seen } = sw;
  if (reason || seen.length < targets.length) {
    sw.finish({
      learned: null,
      why: reason ?? `only ${seen.length} of ${targets.length} positions came through - `
        + 'sweep the switch the whole way from one end to the other',
    });
    return;
  }
  // One cc number at three values cannot be told apart by a binding, which records an address and
  // not a value. Said plainly rather than bound wrong - all three targets would fire at once.
  if (seen.every((x) => x.kind === 'cc' && x.num === seen[0].num)) {
    sw.finish({
      learned: null,
      why: `this switch sends one control (${midiSay(seen[0].channel, seen[0].num, 'cc')}) at a `
        + 'different value per position, which poptart cannot map yet - bind it as the cycling pad instead',
    });
    return;
  }
  // A stale binding on one of these addresses would win the dispatch (first match takes the
  // message), so the old mapping of these very positions goes - including the cycling `fxassign`
  // that was probably learned onto one of them.
  for (const [target, m] of Object.entries(settings.mixMidi ?? {})) {
    if (targets.includes(target)) continue;
    if (!seen.some((x) => midiSame(m, x.device, x.channel, x.num, x.kind))) continue;
    delete settings.mixMidi[target];
    eventLogQueue.push({ level: 'warn', text: `[midi] ${target} was on one of those positions - unbound` });
  }
  const learned = targets.map((target, i) => {
    const at = seen[i];
    const m = { device: at.device, channel: at.channel, kind: at.kind, num: at.num };
    settings.mixMidi = { ...(settings.mixMidi ?? {}), [target]: m };
    mixMidiDown.delete(target);
    return { target, ...m };
  });
  saveSettings();
  sw.finish({ learned, why: null });
}

// Which target names are BUTTONS - the set the learn rule below needs, and the same lists
// the dispatch reads.
const MIX_MIDI_BUTTONS = new Set([...MIX_MIDI_HOLD, ...MIX_MIDI_PRESS, ...MIX_MIDI_GLOBAL_PRESS,
  ...MIX_MIDI_GLOBAL_HOLD, ...Object.keys(MIX_MIDI_FX_POS)]);

/**
 * Is this message the one the armed target is waiting for? A learn used to bind the very next
 * message of any sort, which is wrong on a real control surface: a platter emits a stream of
 * ccs around its center whenever it is brushed, so arming a learn on a PAD and reaching for it
 * bound the jog instead - five of one deck's buttons ended up on the same jog cc (2026-09-09).
 *
 * So the rule follows the target's own nature. A knob or the platter is a cc, never a note. A
 * button is a note-on, or a cc PRESSED - and pressed means near the top, which is what a button
 * sends and what a platter drifting around its 64 center never does.
 */
function mixMidiLearnable(target, kind, value) {
  const name = MIX_MIDI_GLOBAL.has(target) ? target : target.slice(2);
  if (!MIX_MIDI_BUTTONS.has(name)) return kind === 'cc'; // knobs and the platter are continuous
  return value >= (kind === 'note' ? 0.004 : 0.9); // a note-on of any velocity; a cc at the top
}

// A CC's 0..1 into the target's own range: two-sided controls center at 0, gains at unity.
function mixMidiValue(target, v01) {
  const ctl = target === 'xf' ? 'xf' : target.slice(2);
  if (ctl === 'xf' || ctl === 'djf') return v01 * 2 - 1;
  if (ctl === 'fader' || ctl === 'djres') return v01; // one-sided 0..1, bottom to top
  return v01 * 2; // trim and the EQ bands: 0..2, unity at center
}

// A jog wheel is a RELATIVE control: it says how far it just turned, never where in the track
// it is. The convention taken here is the one DJ platters use - centered at 64, so 65 is one
// tick forward and 63 one tick back, and a fast spin sends a bigger excursion the same way.
// (The alternative convention, 1..63 forward and 65..127 back, would read a fast spin as a
// backward one; a wheel that speaks it wants its output mode switched, which every controller
// that has the mode also has the switch for.)
//
// The tick size is a record's: ~600 ticks to a revolution is the usual platter resolution and a
// revolution at 33 1/3 rpm is 1.8 seconds, which puts a tick at 3ms. Tempo-independent on
// purpose - a platter under the hand is moving the RECORD, not the grid.
//
// SEARCH is the same wheel in its coarse mode, and it exists because 1:1 is the wrong ratio for
// getting somewhere: at 3ms a tick, crossing a five-minute track is a hundred revolutions. The
// hardware answer is a second mode on the same platter, reached by holding shift - and because a
// controller sends a DIFFERENT cc while shift is held, poptart needs no modifier concept for it.
// `search` is simply a second continuous target, learned exactly like `scrub`. At 0.1s a tick a
// revolution covers about a minute, so a five-minute track is five turns.
const SONG_SCRUB_TICK_SEC = 0.003;
const SONG_SEARCH_TICK_SEC = 0.1;

// The platter's resolution in pitch-bend mode: a binding's own `ticksPerRev`, for a wheel that
// sends some other number of ticks to a turn, else the resolution song-sync.js knows for the
// binding's MIDI port (its `device`), else JOG_TICKS_PER_REV.
function mixMidiTicksPerRev(target) {
  const n = Number(settings.mixMidi?.[target]?.ticksPerRev);
  return n > 0 ? n : songSync.ticksPerRevForDevice(settings.mixMidi?.[target]?.device);
}
function mixMidiScrubDelta(v01, tickSec = SONG_SCRUB_TICK_SEC) {
  return (Math.round(v01 * 127) - 64) * tickSec;
}

/**
 * A browse encoder's tick count: how many entries it just asked to move, signed, with + meaning
 * further down the list. Relative, because a browse knob has no ends - the list has those.
 *
 * Hardware sends this in one of two incompatible conventions, and poptart reads both:
 *
 *   64-centered   65 is one tick on, 63 one back - the platter convention above.
 *   two's complement   1 is one tick on, 127 one back - the other convention relative encoders commonly ship with.
 *
 * Reading everything as 64-centered is what made one controller's browse knob scroll backwards in jumps of 24:
 * its "one tick right" of 1 came out as 1 - 64 = -63, which then saturated at the step clamp
 * (reported 2026-10-05 - "turning it right subtracts 24"). Which convention a message is in is
 * read off how far it sits from center, since a tick is a SMALL number in both: near 64 is
 * centered, near either end is two's complement. A spin fast enough to send ~32 ticks in one
 * message would be read the wrong way round, which a browse knob does not do - and the caller
 * clamps the step regardless.
 */
function mixMidiBrowseTicks(v01) {
  const raw = Math.round(v01 * 127);
  if (raw >= 32 && raw <= 96) return raw - 64;
  return raw < 32 ? raw : raw - 128;
}

function handleMixMidi(device, channel, num, value, kind) {
  // While the desk's `midi` mode is on, say what the hardware is sending - throttled per
  // control, since a platter says it eighty times a second. This is the thing that turns "the
  // pad won't learn" into "the pad sends a note and we were only listening for ccs".
  if (mixMidiMonitor) {
    const id = `${kind} ${num} ${channel}`;
    const now = Date.now();
    if (now - (mixMidiSaid.get(id) ?? 0) > 500) {
      mixMidiSaid.set(id, now);
      // The raw 0..127 as well as the fraction: a platter reads as 65/63 either side of a 64
      // center, and "0.51" hides exactly the thing you opened the monitor to see.
      eventLogQueue.push(`[midi] ${device}: ${midiSay(channel, num, kind)}`
        + ` = ${Math.round(value * 127)}/127 (${value.toFixed(3)})`);
    }
  }
  // The high-resolution pair (see above), resolved before anything else looks at the message, so
  // neither the learn nor the dispatch can see a fine half as a control. The monitor above still
  // prints what actually arrived - that is the whole point of the monitor.
  const now = Date.now();
  if (midi14IsCoarse(kind, num)) midi14.set(midi14Key(device, channel, num), { raw: Math.round(value * 127), at: now });
  else if (midi14IsFine(kind, num)) {
    const pair = midi14Partner(device, channel, num, now);
    if (pair) {
      num = pair.coarse;
      value = (pair.raw * 128 + Math.round(value * 127)) / 16383;
    } else if (midi14.has(midi14Key(device, channel, num - MIDI_14_LSB))) {
      // A binding ON the fine half, of a control whose coarse half this surface also sends: a
      // mapping made before the pair was understood, and the reason that control appears to jump
      // all over its range. Nothing can be done about it from here - the two halves are not
      // interchangeable - so it is said once, naming the fix.
      const stuck = Object.entries(settings.mixMidi ?? {})
        .find(([, m]) => midiSame(m, device, channel, num, 'cc'));
      if (stuck && !midi14Warned.has(stuck[0])) {
        midi14Warned.add(stuck[0]);
        eventLogQueue.push({ level: 'warn', text: `[midi] ${stuck[0]} is bound to ${midiSay(channel, num, 'cc')}, which is the FINE `
          + `half of cc ${num - MIDI_14_LSB} on this control - that is why it jumps. Re-learn it: arm midi, `
          + `alt+click ${stuck[0]}'s control to unbind, then click it and move the hardware again` });
      }
    }
  }
  // A switch being swept owns every message until it settles (see the sweep section above).
  if (mixMidiSwitch) return mixMidiSwitchSaw(device, channel, num, value, kind);
  if (mixMidiLearn) {
    const { target, finish, timer } = mixMidiLearn;
    // Not what this target is waiting for: consumed (a control being learned must not also play
    // a midicc() in the song) but the arm stands, so the hand can go on to the real control.
    if (!mixMidiLearnable(target, kind, value)) return true;
    const taken = Object.entries(settings.mixMidi ?? {})
      .filter(([other, m]) => other !== target && midiSame(m, device, channel, num, kind))
      .map(([other]) => other);
    if (taken.length) {
      // Two targets on one control is never what was meant, and it fails SILENTLY at play time
      // (the first match in the map wins and the rest never fire). Say so and keep listening.
      //
      // EVERY target on the address, not just the first: unbinding one and finding the control
      // still refused, with the same sentence naming a different target, is a loop with no end
      // in sight. (Which is exactly what blocked one deck's tempo fader - its coarse half had
      // two stale bindings sitting on it from an earlier session.)
      //
      // And said once per control: a fader being swept sends this fifty times, and fifty copies
      // of the reason bury everything else in the console - including the reason.
      const id = `taken:${kind} ${num} ${channel} ${target}`;
      const now = Date.now();
      if (now - (mixMidiSaid.get(id) ?? 0) > 3000) {
        mixMidiSaid.set(id, now);
        eventLogQueue.push({ level: 'prompt', step: 'midi-learn', text: `[midi] ${midiSay(channel, num, kind)} already drives `
          + `${taken.join(' and ')} - alt+click ${taken.length > 1 ? 'those controls' : 'that control'} `
          + `to unbind ${taken.length > 1 ? 'them' : 'it'}, or use another control for ${target}` });
      }
      return true;
    }
    const m = { device, channel, kind, num };
    if (mixMidiLearn.settle) {
      // Hold it and wait: a later message inside the window replaces it, so shift+pad binds the
      // pad and a lone press binds itself.
      mixMidiLearn.candidate = m;
      clearTimeout(mixMidiLearn.settleTimer);
      mixMidiLearn.settleTimer = setTimeout(() => {
        if (mixMidiLearn?.finish !== finish) return; // superseded by another arm
        mixMidiLearn = null;
        clearTimeout(timer);
        settings.mixMidi = { ...(settings.mixMidi ?? {}), [target]: m };
        saveSettings();
        finish(m);
      }, mixMidiLearn.settle);
      return true;
    }
    mixMidiLearn = null;
    clearTimeout(timer);
    settings.mixMidi = { ...(settings.mixMidi ?? {}), [target]: m };
    saveSettings();
    finish(m);
    return true;
  }
  for (const [target, m] of Object.entries(settings.mixMidi ?? {})) {
    if (!midiSame(m, device, channel, num, kind)) continue;
    mixMidiDrive(target, value);
    return true;
  }
  return false;
}

// One mapped control's message, whatever kind of control it is. Nothing in here is allowed to
// throw: a pad aimed at a deck with no song, or pressed while the engine is between restarts,
// has to do nothing rather than take the MIDI listener down with it.
function mixMidiDrive(target, value) {
  // A binding for a target this build no longer has - a control that was renamed or dropped
  // between sessions - is ignored rather than dispatched. Without this it fell through to the
  // deck-prefixed branch of mixMidiApply and was read as a CONTROL NAME with its first two
  // characters sliced off: a stale `browsesource` pad pushed a param called "owsesource" at deck
  // b on every press (found 2026-10-05 in a settings.json written by an earlier build). Said
  // once, because a mapping that silently does nothing is the thing worth being told about.
  if (!MIX_MIDI_TARGETS.has(target)) {
    if (!mixMidiLastErr.has(target)) {
      mixMidiLastErr.set(target, 'unknown target');
      eventLogQueue.push({ level: 'warn', text: `[midi] "${target}" is not a control this version has - that binding is `
        + 'being ignored. Re-learn it, or clear it from settings.json' });
    }
    return;
  }
  try {
    mixMidiApply(target, value);
    mixMidiLastErr.delete(target); // it works again: the next failure is news
  } catch (err) {
    // Worth a line rather than a silent nothing - a pad that does nothing all night because its
    // deck is empty is a mapping you want told about. Once per reason, though: the same pad
    // pressed through a whole track must not fill the console with one sentence.
    const said = err?.message ?? String(err);
    if (mixMidiLastErr.get(target) !== said) {
      mixMidiLastErr.set(target, said);
      eventLogQueue.push({ level: 'warn', text: `[midi] ${target}: ${said}` });
    }
  }
}

function mixMidiApply(target, value) {
  if (target !== 'xf' && MIX_MIDI_GLOBAL.has(target)) {
    // The FX unit's deck-less controls. The pads share the deck pads' edge detection.
    if (target === 'fxknob') {
      mixFxSet({ knob: value });
      return;
    }
    if (target === 'hplevel' || target === 'hpmix') {
      headphonesSet(target === 'hplevel' ? { level: value } : { mix: value });
      return;
    }
    // The browse knobs - the songs, and the sidebar under shift. Forwarded as a signed tick
    // count (see mixMidiBrowseTicks); what a tick MOVES is the browser's business, not this
    // knob's, so nothing here knows how long any list is.
    if (MIX_MIDI_BROWSE_KNOBS.includes(target)) {
      const ticks = mixMidiBrowseTicks(value);
      if (ticks) mixActionNotify(null, target, ticks);
      return;
    }
    // A switch POSITION, which is a state and not a press: the message says where the switch is,
    // so it is applied whenever it arrives and never edge-detected. A surface that re-sends the
    // position it is already in (and one that sends no note-off when the switch leaves a
    // position) would otherwise have its flip back to that position swallowed as "no edge".
    if (Object.hasOwn(MIX_MIDI_FX_POS, target)) {
      if (value >= 0.5) mixFxSet({ assign: MIX_MIDI_FX_POS[target] });
      return;
    }
    const down = value >= 0.5;
    if ((mixMidiDown.get(target) ?? false) === down) return;
    mixMidiDown.set(target, down);
    if (target === 'fxhold') mixFxSet({ held: down });
    else if (!down) { /* press pads act on the press edge only */ }
    // The browser's pads: the page owns the window, the selection and the active deck.
    else if (MIX_MIDI_BROWSE_PRESS.includes(target) || target === 'capture') mixActionNotify(null, target);
    else if (target === 'fxon') mixFxSet({ on: !mixState.fx.on });
    else if (target === 'fxassign') mixFxSet({ assign: FX_ASSIGNS[(FX_ASSIGNS.indexOf(mixState.fx.assign) + 1) % FX_ASSIGNS.length] });
    else {
      // Stepping the chain list loads code off disk, so it is the one fx pad that is async.
      // Its own reporting: a rejection here must not reach the MIDI listener unhandled.
      mixFxStep(target === 'fxnext' ? 1 : -1)
        .catch((err) => eventLogQueue.push({ level: 'warn', text: `[midi] ${target}: ${err?.message ?? err}` }));
    }
    return;
  }
  const deck = target[0];
  const name = target === 'xf' ? 'xf' : target.slice(2);
  if (name === 'scrub' || name === 'search') {
    // Both are the platter; they differ only in how far a tick carries. songScrub coalesces
    // either into one seek per flush, so a hand crossing modes mid-spin still moves once.
    songScrub(deck, mixMidiScrubDelta(value, name === 'search' ? SONG_SEARCH_TICK_SEC : SONG_SCRUB_TICK_SEC));
    return;
  }
  if (name === 'bend') {
    // The platter's pitch-bend mode: the same relative 64-centered convention as scrub, into
    // the bend gesture instead of a seek (see songBend).
    songBend(deck, Math.round(value * 127) - 64, mixMidiTicksPerRev(target));
    return;
  }
  if (name === 'tempo') {
    // The deck's pitch fader, mounted the player way: PLUS is at the bottom of the throw, on
    // hardware and on the screen alike. The two disagree about which end counts up, though - a
    // pitch fader sends its HIGHEST value at that plus end, while the on-screen fader's own 0..1
    // counts upward from the bottom (see tempoFracOf, which is this with the sign the other
    // way). So a rising cc is a rising tempo, and reading it the other way put every hardware
    // fader in upside down.
    deckTempoApply(deck, { frac: (value - 0.5) * 2 });
    return;
  }
  const hold = MIX_MIDI_HOLD.includes(name);
  if (hold || MIX_MIDI_PRESS.includes(name)) {
    const down = value >= 0.5;
    if ((mixMidiDown.get(target) ?? false) === down) return; // no edge: a pad restating itself
    mixMidiDown.set(target, down);
    if (hold || down) mixMidiButton(deck, name, down);
    return;
  }
  applyMixTargets([target === 'xf'
    ? { name: 'xf', value: mixMidiValue(target, value) }
    : { deck, name, value: mixMidiValue(target, value) }]);
}

// The press (and, for a hold button, the release) of one learned pad. Every case here is a
// gesture some on-screen control also calls - none of this is a second implementation.
function mixMidiButton(deck, name, down) {
  const s = songDecks[deck];
  switch (name) {
    case 'nudgedn': songNudge(deck, { hold: down ? -1 : 0 }); return;
    case 'nudgeup': songNudge(deck, { hold: down ? 1 : 0 }); return;
    case 'jogdn': songNudge(deck, { jog: -1 }); return;
    case 'jogup': songNudge(deck, { jog: 1 }); return;
    case 'jogsize': deckJogApply(deck, { step: 1 }); return;
    case 'cue':
      // A deck holding a FILE previews from its cue point right here. A deck holding CODE has no
      // cue POINT - a pattern is not a recording with a place in it - but the gesture still means
      // the same thing: hold to hear this deck, release and it is quiet again. Starting it means
      // evaluating a buffer only the editor has, so like `play` the press goes to the browser.
      if (s) songCue(deck, down);
      else mixActionNotify(deck, down ? 'cue' : 'cueoff');
      return;
    case 'play':
      // A deck holding a FILE has its transport right here. A deck holding CODE is played by
      // evaluating a buffer that only the editor has, so that press goes to the browser.
      if (s) songTogglePlay(deck);
      else mixActionNotify(deck, 'play');
      return;
    case 'phones': {
      // The headphone audition: a deck-wide `cue` broadcast, exactly what the on-screen
      // headphone button posts (and named `phones` here so it can't be read as the cue POINT).
      const on = (mixState.perDeck[deck].get('cue') ?? 0) > 0;
      applyMixTargets([{ deck, name: 'cue', value: on ? 0 : 1 }]);
      return;
    }
    case 'sync':
      if (s) songSetMeta(deck, { sync: !s.sync });
      else liveSetSync(deck, !deckLive[deck].sync);
      return;
    case 'keylock': songSetMeta(deck, { keylock: !s?.keylock }); return;
    case 'quant': songSetMeta(deck, { quantize: s?.quantize === false }); return;
    case 'regions': setDeckLoops(deck, !deckLoopsOn[deck]); return;
    // The performance loop: the pad arms one here or ends the one running, and the two
    // length pads resize it under the hand (see deckLoopApply).
    case 'loop': deckLoopApply(deck, { on: !deckLoopLive(deck) }); return;
    case 'loophalve': deckLoopApply(deck, { scale: 0.5 }); return;
    case 'loopdouble': deckLoopApply(deck, { scale: 2 }); return;
    case 'temporange': {
      const cur = mixState.deckTempo[deck].range;
      deckTempoApply(deck, { range: DECK_TEMPO_RANGES[(DECK_TEMPO_RANGES.indexOf(cur) + 1) % DECK_TEMPO_RANGES.length] });
      return;
    }
    case 'mult':
      // The deck that set the clock has no ratio to choose - its tempo IS the clock, and the
      // on-screen button is disabled for it. The pad matches.
      if (deck !== songMasterDeck) songSetMeta(deck, { syncMult: songMultNext(deck) });
      return;
    default:
  }
}

// The press edges the server can't act on itself (see the note at the top of this section),
// pushed to the browser on the desk channel as a named frame. Not coalesced the way mixNotify
// is: these are discrete presses, and dropping one loses a song change.
/**
 * One press edge (or one knob tick) the server cannot act on itself, handed to the page. `deck`
 * is null for the controls that belong to no deck - the library browser's, which act on the
 * window and on whichever deck is active there. `value` rides along for the continuous ones.
 */
function mixActionNotify(deck, action, value = null) {
  if (!mixEventClients.size) return;
  const frame = `event: action\ndata: ${JSON.stringify({ deck, action, value })}\n\n`;
  for (const res of mixEventClients) res.write(frame);
}

// Where a track's own pre-fader taps go: the deck meter side (0 = A, 1 = B), or -1 for none.
// A group MEMBER taps nothing. Its sound reaches the desk through its group's bus, and the group's
// own track meters it, cues it and feeds the FX unit - and the deck-wide controls (trim, EQ,
// filter, cue) are sent to channels, which a member is not (see mixKeys), so a member's own taps
// carried its signal a second time and UNTRIMMED: a deck with its trim at zero, silent in the
// room, metered +6 dB from its drum group's members (reported 2026-10-06).
const mixTapDeck = (key) => (groupMembers.has(key) ? -1 : deckOfKey(key) === 'b' ? 1 : 0);

// Everything the mix session holds for one (possibly just-created) track, applied engine-side.
// Deck-broadcast values first, then the track's own, so a per-track value wins. Run for every
// track an evaluation builds, so a stem that moved into or out of a group has its taps re-pointed.
function applyMixTo(key) {
  if (!engine) return;
  const tid = engineTrack(key);
  const per = mixState.perTrack.get(key);
  const member = groupMembers.has(key);
  for (const [name, value] of mixState.perDeck[deckOfKey(key)] ?? []) {
    if (!per?.has(name)) engine.setParam(tid, -1, name, member && name === 'cue' ? 0 : value, 0);
  }
  for (const [name, value] of per ?? []) engine.setParam(tid, -1, name, value, 0);
  engine.setParam(tid, -1, 'mdeck', mixTapDeck(key), 0);
  if (member) engine.setParam(tid, -1, 'cue', 0, 0);
  fxApplyTo(key); // the FX unit's send is desk state like the rest - a new stem joins it live
}

// The crossfader as ONE control, server-side: position -1..1 (u is this deck's own 0..1 share)
// through one of TWO curves, following the swap toggle like a hardware desk's curve switch:
//   - swap OFF (blend mixing): constant power, the classic mixing curve - each side ~-3 dB at
//     center, so the summed energy stays level across the sweep instead of bumping ~+3 dB with
//     the fader parked in the middle (reported 2026-08-25);
//   - swap ON (the stem-swap workflow): each deck holds FULL from its end through CENTER and
//     only cuts on the far half - both decks wide open at center so the per-stem gates decide
//     what sounds, and a gate-swap is loudness-neutral.
// Server-side so the UI slider and a learned MIDI knob drive the same implementation (see
// /api/mix/set and mixMidi); /api/mix/swap re-derives the deck gains when the curve flips.
const xfGain = (u) => Math.round(
  (mixState.swap
    ? Math.sin((Math.PI / 2) * Math.min(1, u * 2)) // hold-through-center (scratch-style)
    : Math.sin((Math.PI / 2) * u) // constant power (cos on the other deck's mirrored share)
  ) * 1000,
) / 1000;
// One deck's side of the current crossfader position through that curve (before its fader).
const deckXfGain = (deck) => xfGain(deck === 'a' ? 1 - (mixState.xf + 1) / 2 : (mixState.xf + 1) / 2);

// One mix-desk gesture, shared by the HTTP endpoint and the MIDI path. A target is
// { name, value } plus `deck` (broadcast) or `key` (one track); name 'xf' is the crossfader
// pseudo-control, unpacked here into both decks' `deck` gains.
function applyMixTargets(targets) {
  for (const t of targets) {
    const name = String(t.name ?? '');
    const value = Number(t.value);
    if (!Number.isFinite(value)) throw new Error(`mix/set ${name}: value must be a number`);
    if (name === 'xf') {
      mixState.xf = Math.min(1, Math.max(-1, value));
      applyMixTargets([
        { deck: 'a', name: 'deck', value: deckXfGain('a') * mixState.faders.a },
        { deck: 'b', name: 'deck', value: deckXfGain('b') * mixState.faders.b },
      ]);
      continue;
    }
    // The channel fader (deck-addressed `fader`): folds into that deck's `deck` gain rather
    // than broadcasting - `fader` on the synths is the per-stem gates' control (see mixState).
    if (name === 'fader' && (t.deck === 'a' || t.deck === 'b')) {
      mixState.faders[t.deck] = Math.min(1, Math.max(0, value));
      applyMixTargets([{ deck: t.deck, name: 'deck', value: deckXfGain(t.deck) * mixState.faders[t.deck] }]);
      continue;
    }
    if (!(name in DJ_NEUTRAL)) throw new Error(`"${name}" is not a mix control`);
    if (t.deck === 'a' || t.deck === 'b') {
      mixState.perDeck[t.deck].set(name, value);
      for (const key of mixKeys()) {
        if (deckOfKey(key) === t.deck && !mixState.perTrack.get(key)?.has(name)) {
          engine.setParam(engineTrack(key), -1, name, value, 0);
        }
      }
      // The FX return rides its deck's gain and headphone cue (it IS that deck's wet), but
      // never the EQ/filter broadcasts - those already shaped its input, over the sends.
      if (fxTracksLive[t.deck] && (name === 'deck' || name === 'cue')) {
        engine.setParam(engineTrack(FX_KEYS[t.deck]), -1, name, value, 0);
      }
    } else {
      const key = String(t.key ?? '');
      if (!isMixKey(key)) throw new Error(`mix/set: no playing track "${key}"`);
      let per = mixState.perTrack.get(key);
      if (!per) mixState.perTrack.set(key, (per = new Map()));
      per.set(name, value);
      engine.setParam(engineTrack(key), -1, name, value, 0);
    }
  }
  mixNotify();
}

// --- TALK-BACK: what the desk writes to a control surface --------------------------------------
//
// A controller that shows you anything - a lit pad, a level meter - is shown it by the host. It
// has no idea what the software is doing otherwise, so every lamp on it is a message somebody
// sent. This is that end of the desk: the levels it already measures, and the state its own
// buttons are bound to, written back out to the hardware.
//
// Two halves, and only one of them needs to know anything about the device:
//
//   - LAMPS need nothing. The convention these surfaces use is that a button lights when you
//     send back the message it SENDS, so a learned binding is already the address to answer on
//     (it records device, channel, kind and number - see handleMixMidi). Velocity 127 lights it,
//     0 puts it out. That works on a surface nobody has ever written a profile for.
//   - METERS do, because a meter is not a control: you cannot press it, so there is nothing to
//     learn from, and its address has to come from somewhere. MIX_METER_PROFILES is that
//     somewhere, matched against the name the device reports.
//
// OFF until a port is chosen, deliberately. The desk's controls can be learned from anything with
// a MIDI socket, and echoing note-ons at a device that is actually a KEYBOARD would play it.
const MIX_METER_PROFILES = [
  // Two-deck surfaces that meter each deck pre-fader, which is the same point poptart's own deck
  // meters tap (see deckMeters) - so the hardware and the screen show the same thing.
  { match: /ddj-flx4|ddj-flx\s*4/i, meters: { a: { channel: 0, num: 2 }, b: { channel: 1, num: 2 } } },
];

/** The meter addresses for the chosen port, or null for a device nothing is known about. */
function mixMeterProfile() {
  const port = settings.mixFeedback;
  if (!port) return null;
  return MIX_METER_PROFILES.find((p) => p.match.test(port))?.meters ?? null;
}

// The same dB window the on-screen meters draw (see MIX_METER_DB there), mapped onto a 0..127
// control value: a hardware meter and the strip's meter read alike, which they have to, because
// you gain-stage by whichever one you happen to be looking at.
const MIX_FEEDBACK_DB_MIN = -42;

function mixMeterValue(level) {
  const db = 20 * Math.log10(Math.max(Number(level) || 0, 1e-5));
  if (db <= MIX_FEEDBACK_DB_MIN) return 0;
  return Math.min(127, Math.round(((db - MIX_FEEDBACK_DB_MIN) / -MIX_FEEDBACK_DB_MIN) * 127));
}

/** Write both decks' levels to the surface's meters - called on each reading from the engine. */
function mixFeedbackLevels() {
  // No gate on the desk being open: these readings only exist while the deck meters are
  // running, which is itself the strip being up (see serveMixEvents).
  const meters = mixMeterProfile();
  if (!meters || !engine) return;
  const out = [];
  for (const deck of ['a', 'b']) {
    const at = meters[deck];
    const level = deckLevels[deck]?.p;
    if (!at || level == null) continue;
    out.push(['cc', at.channel, at.num, mixMeterValue(level)]);
  }
  try { engine.midiOut(out); } catch { /* engine between restarts */ }
}

/**
 * Whether a learned control is lit right now - true, false, or null for one with nothing to
 * show (a jog step has no state; a knob is not a lamp). Everything here is read from the desk's
 * own truth, so a lamp cannot disagree with the screen.
 */
function mixFeedbackLit(target) {
  const [deck, name] = target.includes(':') ? target.split(':') : [null, target];
  const s = deck ? songDecks[deck] : null;
  switch (name) {
    case 'play': return deckPlaying(deck);
    case 'cue': return !!s?.cueHeld;
    case 'phones': return (mixState.perDeck[deck]?.get('cue') ?? 0) > 0;
    case 'sync': return s ? !!s.sync : deckLive[deck].sync; // a deck playing code has one too
    case 'keylock': return !!s?.keylock;
    case 'quant': return s ? s.quantize !== false : null;
    case 'regions': return !!deckLoopsOn[deck];
    case 'loop': return !!deckLoopLive(deck);
    case 'fxon': return !!mixState.fx.on;
    case 'fxhold': return !!mixState.fx.held;
    default: return null; // jogs, steps, the length pads: momentary, with no state to report
  }
}

// What each lamp was last told, so a frame only sends what CHANGED. The desk frames ~30 times a
// second and most of it is a fader moving; re-lighting every pad each time would be a hundred
// messages a second at a surface that asked for none of them.
const mixLampSent = new Map();

/** Light every learned button to match the desk. */
function mixFeedbackLamps({ force = false } = {}) {
  if (!settings.mixFeedback || !engine) return;
  const out = [];
  for (const [target, m] of Object.entries(settings.mixMidi ?? {})) {
    // Only a pad can be a lamp. A knob or fader binding is left alone: sending a value back at
    // one says nothing (there is no motor in it) and some surfaces answer their own echo.
    if (m.kind !== 'note') continue;
    // The desk's state is the desk's state whether or not a browser is watching it - a
    // learned pad still works with the page closed, and its lamp still has to follow.
    const lit = mixFeedbackLit(target);
    if (lit == null) continue;
    if (!force && mixLampSent.get(target) === lit) continue;
    mixLampSent.set(target, lit);
    // A learned binding counts channels 1-16, as the page shows them; the port counts 0-15.
    out.push(['note', (m.channel ?? 1) - 1, m.num, lit ? 127 : 0]);
  }
  if (out.length) {
    try { engine.midiOut(out); } catch { /* engine between restarts */ }
  }
}

/** Put every lamp out and both meters to zero - leaving the desk, or changing port. */
function mixFeedbackBlank() {
  if (!settings.mixFeedback || !engine) return;
  const out = [];
  for (const [target, m] of Object.entries(settings.mixMidi ?? {})) {
    if (m.kind !== 'note' || mixFeedbackLit(target) == null) continue;
    out.push(['note', (m.channel ?? 1) - 1, m.num, 0]);
  }
  const meters = mixMeterProfile();
  for (const deck of ['a', 'b']) {
    if (meters?.[deck]) out.push(['cc', meters[deck].channel, meters[deck].num, 0]);
  }
  mixLampSent.clear();
  try { engine.midiOut(out); } catch { /* engine between restarts */ }
}

/**
 * The strip's rows: the desk's channels (mixKeys) plus the tracks INSIDE groups, each carrying the
 * key of the group it plays through. A group is one channel until you ask to see in - that is what
 * grouping bought - so the strip folds the members away and unfolds them on request, the way the
 * ctrl+G mixer's strips do. Sent whole, and folded browser-side: which groups you have open is a
 * way of LOOKING, and the server has no business remembering it.
 */
function mixDeskTracks() {
  const row = (key) => ({
    key,
    deck: deckOfKey(key),
    parent: groupMembers.get(key) ?? null,
    controls: Object.fromEntries(mixState.perTrack.get(key) ?? []),
  });
  return mixAllKeys().map(row);
}

// The desk's state as one plain object - what GET /api/mix returns (minus the track rows) and
// what the push channel below frames. One builder so the two can never drift.
// Is this deck sounding - a running pattern scheduler or its song playing? What the deck
// head's play/stop toggle reads (the browser's one `playing` flag is the whole set's).
function deckPlaying(deck) {
  return [...schedulers].some(([key, sch]) => deckOfKey(key) === deck && sch.running)
    || !!songDecks[deck]?.playing;
}

/** Both decks' clocks as plain data - sent wherever the room's snapshot is, for the same mirrors. */
function deckClockBody() {
  return { a: deckClocks.a?.snapshot() ?? null, b: deckClocks.b?.snapshot() ?? null };
}

function mixDeskBody() {
  // A paused song's predicted rate depends on whether anything else is playing (songBaseRate),
  // and every start/stop builds a frame here - settle them so the strip's scale is right
  // before the frame goes out. The paused branch of songApplyRate never notifies back.
  for (const d of ['a', 'b']) if (songDecks[d] && !songDecks[d].playing) songApplyRate(d);
  return {
    dj: mixState.dj,
    swap: mixState.swap,
    // A solo whose stem has since gone (re-eval dropped it, the song unloaded) reads as none.
    solo: { a: [...mixState.solo.a].filter(isMixKey), b: [...mixState.solo.b].filter(isMixKey) },
    playing: { a: deckPlaying('a'), b: deckPlaying('b') },
    perDeck: { a: Object.fromEntries(mixState.perDeck.a), b: Object.fromEntries(mixState.perDeck.b) },
    // Never '-' for a loaded deck: an unspecified track reads as the 120 default, so the tempo
    // slider and detents always have two real endpoints to ride between.
    deckBpm: {
      a: deckNativeBpm('a'),
      b: deckNativeBpm('b'),
    },
    tempo: {
      master: transport ? transport.cps * 240 : null,
      override: mixState.tempoOverride,
    },
    // The per-deck tempo sliders: throw, range, the % it works out to, and whether the slider
    // is inert right now (a synced song following someone else's grid - lit SYNC on hardware).
    deckTempo: Object.fromEntries(['a', 'b'].map((d) => [d, {
      ...mixState.deckTempo[d],
      pct: Math.round((deckTempoMult(d) - 1) * 1000) / 10,
      locked: deckTempoLocked(d),
      bpm: deckTempoBpm(d), // what the deck is running at - a livecode deck's is the clock
    }])),
    // The decks' loop toggles: whether each deck's arrangement loop regions are armed at all (see
    // /api/arrangeLoops - DJ mode opens with both off, so songs run start to end, except on a deck
    // holding a song nobody has arranged, which loops either way: see deckLoopsOn).
    loops: { ...deckLoopsOn },
    // ...and the performance loop on each deck: the button's state, its length in beats, and the
    // window it is holding (seconds into the file on a song deck, cycles into the arrangement on
    // a livecoded one - the pane that draws it knows which kind it is drawing).
    deckLoop: { a: deckLoopState('a'), b: deckLoopState('b') },
    // ...and how far its jog buttons step it, in beats.
    deckJog: { a: mixState.deckJog.a.beats, b: mixState.deckJog.b.beats },
    // How many tracks have gone out tonight: the library browser re-reads which when this moves.
    playedN: songPlayedSession.size + codePlayedSession.size,
    // The FX unit, plus the chain list the picker and the step pads walk.
    fx: { ...mixState.fx, chains: djFxChainNames() },
    link: linkState.enabled ? { peers: linkState.peers } : null,
    // The CLOCK itself, not just its bpm. The browser mirrors cycle position from this snapshot
    // (playback highlighting, the livecoded decks' bar/beat grid, the arrangement playhead), and
    // the only other place it ever arrived was an /api/evaluate reply - so a tempo the DESK moved
    // (the migration slider, a detent, a song deck taking the grid) left every client-side clock
    // running at whatever cps the last eval's setbpm() had baked in until the next eval happened
    // to correct it. The desk moves the clock far more often than an eval does.
    transport: transport?.snapshot() ?? null,
    // ...and each deck's own, which is the one a deck's code is read by (see deckClocks), with
    // what the hand has asked of it: the SYNC button and the held nudge.
    deckTransport: deckClockBody(),
    live: Object.fromEntries(['a', 'b'].map((d) => [d, { sync: deckLive[d].sync, nudge: deckLive[d].nudge }])),
    xf: mixState.xf,
    faders: { ...mixState.faders },
    // ...and whether there is a cue pair for them to act on (a boot-time choice - see settings).
    headphones: headphonesState(),
    cue: activeCue ? { name: activeCue.name } : null,
    midi: settings.mixMidi ?? {},
    neutral: DJ_NEUTRAL,
    // The song decks (files on a deck - see the song section). The client mirrors the playhead
    // itself: posSec + (now - startSec) * rate while playing (engine time is Date.now()/1000).
    song: Object.fromEntries(['a', 'b'].map((d) => {
      const s = songDecks[d];
      return [d, s && {
        key: SONG_KEYS[d],
        path: s.path,
        title: s.title,
        duration: s.duration,
        decoded: s.decoded,
        playing: s.playing,
        rate: s.rate,
        // The rate WITHOUT the momentary gestures (sync stretch x the deck's tempo slider).
        // What the pane scales its strip by: a nudge or a platter bend is a phase correction,
        // not a tempo, so it has to SLIDE the waveform (which it does - the playhead moves
        // faster) and must not rescale it. Scaling by `rate` made a held nudge zoom the view in
        // and out by 4% under the finger.
        baseRate: songBaseRate(d),
        posSec: s.posSec,
        startSec: s.startSec,
        bpm: s.bpm,
        musicalKey: s.musicalKey,
        anchorSec: s.anchorSec,
        cueSec: s.cueSec ?? 0, // the CUE gesture's home - the pane draws it on both waveforms
        cueHeld: !!s.cueHeld, // playing only while cue is held - an audition, not a start
        sync: s.sync,
        syncMult: s.syncMult ?? 'auto',
        syncMultEffective: songOctave(d),
        master: d === songMasterDeck, // this song holds the clock - its ratio is pinned, so the button is grayed
        keylock: s.keylock,
        quantize: s.quantize !== false, // the Q button: off = play answers the finger, not the grid
        nudge: s.nudge,
        loop: s.loop ? { ...s.loop } : null, // the held window, in song seconds - the pane shades it

        // Confidence (0..1) when a fact is a phase 5 ESTIMATE rather than a tag/typed value -
        // the pane marks these; a manual edit clears them (see /api/song/meta).
        bpmDetected: s.bpmDetected ?? null,
        keyDetected: s.keyDetected ?? null,
        gridDetected: s.gridDetected ?? null,
      }];
    })),
  };
}

// --- the desk push channel (SSE, GET /api/mix/events) ---
//
// The strip's mirror of MIDI-driven desk moves. Push, not poll: a learned knob streams CCs into
// this process at MIDI rate, and mirroring that by polling meant choosing between request
// chatter on the scheduler's event loop and a laggy knob graphic. Frames are throttled to one
// per ~30ms however fast the desk changes, and nothing at all is sent while the desk is idle -
// strictly less steady-state work than any poll. EventSource reconnects by itself, so an engine
// or server restart just resumes the stream.
const mixEventClients = new Set();

function serveMixEvents(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify(mixDeskBody())}\n\n`); // the current state, immediately
  mixEventClients.add(res);
  // The deck meters live exactly as long as someone is watching the strip: first client in
  // starts the engine's two reader synths, last one out frees them.
  if (mixEventClients.size === 1) {
    try { engine?.deckMeters(true); } catch { /* engine between restarts */ }
  }
  res.on('close', () => {
    mixEventClients.delete(res);
    if (!mixEventClients.size) {
      try { engine?.deckMeters(false); } catch { /* engine between restarts */ }
    }
  });
}

// The strip's channel meter feed: latest pre-fader level per deck (max of the two channels -
// the conservative side for gain staging), framed to the same SSE clients as a NAMED event
// ('level', so the desk-state onmessage path never sees it) at most every ~40ms - the two
// decks' ~20/sec replies land as one combined frame.
//
// Each deck's entry is { p, r, b }: peak, rms, and the [low, mid, high] SHARE of its energy,
// which is what colors its waveform strip the way a song deck's file-analyzed waveform is
// colored. The bands arrive as a second reply from the same reader synth, so they are held here
// and ride out on the next frame with the level they were measured beside.
const deckLevels = { a: null, b: null, m: null };
// `m` is the master: the peak of all the hardware outputs summed (see masterLevelTake). Between two
// readings by the mixer's poll, the highest peak is what matters - an over that lasted one
// reply must still be there when the poll comes.
let masterPeakHeld = 0;
function masterLevelTake(p, r) {
  deckLevels.m = { p, r };
  if (p > masterPeakHeld) masterPeakHeld = p;
  deckLevelNotify();
}
const deckBands = { a: null, b: null };

/**
 * Three band energies as a share of the total, two decimals - exactly the form wav.js's offline
 * envelope pass produces for a FILE (see normalizeBands there), because one color function reads
 * both and a deck's strip has to mean the same thing whichever kind of deck it is.
 *
 * Silence has no balance to report, and answers as that pass does: all mid, a neutral color
 * rather than whatever a divide by zero would make of it. (A deck that has not been measured at
 * all is a different thing, and stays null until its first frame.)
 */
function deckBandShare(low, mid, high) {
  const vals = [low, mid, high].map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = vals[0] + vals[1] + vals[2];
  if (total <= 1e-12) return [0, 1, 0];
  return vals.map((v) => Math.round((v / total) * 100) / 100);
}

// The deck meter's reply period: \poptart_deck_meter's SendPeakRMS runs at 20 replies a second.
const DECK_METER_MS = 50;

let deckLevelTimer = null;
function deckLevelNotify() {
  if (!mixEventClients.size || deckLevelTimer) return;
  deckLevelTimer = setTimeout(() => {
    deckLevelTimer = null;
    if (!mixEventClients.size) return;
    const frame = `event: level\ndata: ${JSON.stringify(deckLevels)}\n\n`;
    for (const res of mixEventClients) res.write(frame);
  }, 40);
}

let mixNotifyTimer = null;
function mixNotify() {
  // The surface is told first, and on its own schedule: a learned pad moves the desk whether or
  // not a browser is watching, and its lamp has to follow with the page closed.
  mixLampNotify();
  if (!mixEventClients.size || mixNotifyTimer) return;
  mixNotifyTimer = setTimeout(() => {
    mixNotifyTimer = null;
    if (!mixEventClients.size) return;
    const frame = `data: ${JSON.stringify(mixDeskBody())}\n\n`;
    for (const res of mixEventClients) res.write(frame);
  }, 30);
}

// Lamps on the same ~30ms coalesce as the desk frames, and free when no port is chosen - this is
// called on every desk change there is.
let mixLampTimer = null;
function mixLampNotify() {
  if (!settings.mixFeedback || mixLampTimer) return;
  mixLampTimer = setTimeout(() => {
    mixLampTimer = null;
    mixFeedbackLamps();
  }, 30);
}

// The audio server's own fullness, as of its last reading (see engine.onServerLoad).
let serverLoad = null;

// The merged desk view for one track (deck-broadcast under its own values), as a plain object:
// what a NEW track must be BORN wearing (engine.createTrack's birth args) - by the time a plain
// setParam could land, the first samples have already played.
function mixBirthFor(key) {
  const birth = {};
  for (const [name, value] of mixState.perDeck[deckOfKey(key)] ?? []) birth[name] = value;
  for (const [name, value] of mixState.perTrack.get(key) ?? []) birth[name] = value;
  // The crossfader's deck gains enter perDeck only when the fader MOVES - after eject/complete
  // (or on a fresh desk) the maps are empty while the desk sits at its home position, and a
  // track born then would wear the synthdef's deck=1: wide open on the side that is meant to be
  // silent (reported 2026-08-25, a deck-b song audible through a closed crossfader). Derive the
  // gain when no gesture has - which is also what carries the resting channel faders into the
  // tracks a deck's first eval births.
  if (!('deck' in birth)) birth.deck = deckXfGain(deckOfKey(key)) * mixState.faders[deckOfKey(key)];
  // Which deck meter bus the synth sums its pre-fader signal into (see the scd's deckMeterBus)
  // - a birth arg like the rest, so a stem born mid-set meters from its first sample.
  birth.mdeck = mixTapDeck(key);
  if (birth.mdeck < 0) birth.cue = 0; // a group member's group cues it (see mixTapDeck)
  return birth;
}

// Every DJ-stage control back to neutral on one track - what complete-mix does to the promoted
// song (it is the main act now; the next mix starts from a clean desk).
function neutralizeMix(key) {
  if (!engine) return;
  const tid = engineTrack(key);
  for (const [name, value] of Object.entries(DJ_NEUTRAL)) engine.setParam(tid, -1, name, value, 0);
  // Post-mix every surviving track is the main deck: meter on the A side (a promoted deck-b
  // track's synth was born with mdeck 1) - unless it is a group member, which never meters.
  engine.setParam(tid, -1, 'mdeck', mixTapDeck(key) < 0 ? -1 : 0, 0);
}

// ---------------------------------------------------------------------------------------------
// The DJ FX unit: one named CHAIN of effects, written as ordinary poptart code, switched in as
// an INSERT on each assigned deck.
//
// A chain is a line of chain code with its head left off - `.fx("Pro-C 2").param("Threshold",
// fx1).fx("kHs Comb Filter").param("Cutoff", fx1.range(0.2, 0.4))` - and it is code rather than
// a plugin name for the reason a player's FX knob is not a dry/wet: the knob has to reach
// whatever the effect makes it reach, in that parameter's own units, and several parameters of
// several plugins at once. `fx1` is the desk's knob as a signal (pattern-core's fxknob), so
// anything a signal can do to a parameter - .range(), arithmetic, a patterned bound - it can do.
//
// WHERE IT RUNS. Each deck's tracks carry a dedicated post-EQ/filter send (fxOut/fxSend in the
// track def) onto a named bus, read by a RETURN track ('#fx' / 'b:#fx') that the chain is
// evaluated onto: `song` in the chain's scope is that bus. The return wears its deck's
// crossfader gain, so the gain applies exactly once however the signal is routed. Switching the
// unit in closes the deck's direct path by as much as it opens the send (see the insert note in
// the track def), which is what makes a compressor or a comb filter behave - in parallel the
// first does nothing and the second combs. The dry/wet is inside the chain instead: `.wet(fx1)`,
// appended for you unless the chain says otherwise (`knobWet`), so the knob down is the deck
// untouched and the knob up is the effect.
//
// The return tracks are real evaluated blocks with Schedulers of their own, which is what makes
// every patterned thing in a chain work - fx1 and any lfo()/mini-notation in it are polled like
// any other track's. They are deliberately NOT in `schedulers`: that map is what the eval sweep
// prunes, what `othersPlaying` reads to decide who holds the grid and what the strip lists as
// channels, and a desk-owned track belongs in none of those.
//
// The chains live in settings.djFx - global on purpose, so a chain written once is there in
// every session, which is also why they need no starring.
// ---------------------------------------------------------------------------------------------
const FX_KEYS = { a: '#fx', b: 'b:#fx' }; // '#' can't appear in a block label - no collisions
const FX_BUSES = { a: '#fxa', b: '#fxb' };
const FX_ASSIGNS = ['a', 'ab', 'b'];
const fxTracksLive = { a: false, b: false };
const fxSchedulers = { a: null, b: null };

function djFxSettings() {
  if (!settings.djFx) settings.djFx = { chains: {} };
  settings.djFx.chains ??= {};
  delete settings.djFx.plugins; // retired: a chain is in the list by existing, so nothing is starred
  delete settings.djFx.presets; // retired: plugin state is pinned INTO a chain's own code
  return settings.djFx;
}

/** The chains, as the desk lists them: names in the order they were written. */
const djFxChainNames = () => Object.keys(djFxSettings().chains);

// Every blob a chain's code references (a pinned `.preset("@…")` state), bare - handed to every
// blob sweep's alsoKeep. No pattern file mentions these, and a swept one would leave a chain
// loading a plugin with nobody's settings.
const djFxBlobIds = () => Object.values(settings.djFx?.chains ?? {})
  .flatMap((c) => [...blobs.referencedIds(String(c?.code ?? ''))]);

/** Is the unit sounding - a chain loaded and a pad down (latched or held)? */
const fxSounding = () => !!mixState.fx.chain && (mixState.fx.on || mixState.fx.held);

// How far the unit is switched in, per deck: all the way on an assigned deck while it sounds,
// else not at all. A LEVEL rather than a boolean because the track def crossfades the direct
// path against it, lagged, so this is also what makes switching in and out click-free.
function fxSendLevels() {
  const on = fxSounding();
  const { assign } = mixState.fx;
  return {
    a: on && assign.includes('a') ? 1 : 0,
    b: on && assign.includes('b') ? 1 : 0,
  };
}

/** Point one (possibly just-created) track's FX send where the unit wants it. */
function fxApplyTo(key) {
  const deck = deckOfKey(key);
  if (!engine || !fxTracksLive[deck]) return;
  // A group member feeds the unit through its group, like everything else it makes.
  engine.setFxSend(engineTrack(key), FX_BUSES[deck], groupMembers.has(key) ? 0 : fxSendLevels()[deck]);
}

/** Re-point every channel's send - what a pad or an assign flip means engine-side. */
function fxApplySends() {
  if (!engine) return;
  const levels = fxSendLevels();
  for (const key of mixKeys()) {
    const deck = deckOfKey(key);
    if (fxTracksLive[deck]) engine.setFxSend(engineTrack(key), FX_BUSES[deck], levels[deck]);
  }
}

// The return track, created on first use: born wearing ONLY the deck gain, the deck's
// headphone-cue state and the meter side - never the EQ/filter broadcasts, which already shaped
// what reaches it (the signal must not be EQed twice). applyMixTargets keeps `deck` and `cue`
// current on it.
function fxEnsureTrack(deck) {
  const tid = claimEngineTrack(FX_KEYS[deck]);
  if (!fxTracksLive[deck]) {
    mappedEngine.createTrack(tid, {
      deck: deckXfGain(deck) * mixState.faders[deck],
      cue: mixState.perDeck[deck].get('cue') ?? 0,
      mdeck: deck === 'b' ? 1 : 0,
    });
    fxTracksLive[deck] = true;
  }
  return tid;
}

/**
 * Build one deck's return Sig from a chain's code: `song` + the code, evaluated with the desk's
 * knob bound as `fx1` and the ★ library in scope (so a chain may name a `.preset()` like any
 * other code). `song` is the deck's FX bus, which is what makes the chain an insert on that
 * deck without the code having to say where it is.
 *
 * Throws on bad code with the chain's own message - the caller reports it and leaves the unit
 * where it was, so a half-written chain cannot take the desk down mid-set.
 */
function fxBuildSig(deck, code) {
  const evalBlock = makeBlockEvaluator(new Map(prebakeDefs), {
    ...HOST_BUILDERS,
    // `song` is the grayed-out head the editor shows: the deck, as a signal.
    song: patternCore.audio(`bus:${FX_BUSES[deck]}`),
    ...fxKnobBuilders(),
  });
  const sig = evalBlock(`song${code}`);
  if (!(sig instanceof patternCore.Sig)) {
    throw new Error('an FX chain has to end up a chain - start it with .fx("…") and keep it one expression');
  }
  return sig;
}

// The knob signals an FX chain is written against: `fx1` (and whatever else the bank grows to).
// Bound by name the way the Macros panel's knobs are (see macroSigNames).
function fxKnobBuilders() {
  const out = {};
  for (let i = 1; i <= patternCore.FX_KNOB_COUNT; i++) out[`fx${i}`] = patternCore.fxknob(i);
  return out;
}
/** The names a chain may use for the desk's knobs - what the editor's autocomplete offers. */
const fxKnobNames = () => Object.keys(fxKnobBuilders());

/**
 * Load a chain onto both decks (or clear the unit with a null name). Both decks always carry it,
 * so `assign` is routing rather than a plugin load - flipping it mid-set costs nothing and makes
 * no sound. A chain is built, then applied: if its code throws, neither deck is touched.
 *
 * Async for one reason: a chain's code holds captured plugin states as `@handle` references
 * (that is what keeps settings.json small), and hydrating them is a disk read.
 */
async function fxLoadChain(name) {
  if (!engine || !mappedEngine) throw new Error(engineError ?? 'engine not loaded');
  const chain = name == null ? null : djFxSettings().chains[String(name)];
  if (name != null && !chain) throw new Error(`mix/fx: no FX chain called ${JSON.stringify(String(name))}`);
  if (!chain) {
    for (const deck of ['a', 'b']) {
      fxSchedulers[deck]?.stop();
      fxSchedulers[deck] = null;
    }
    mixState.fx.chain = null;
    // Nothing to insert: every send parks, so the decks' direct paths open again.
    fxApplySends();
    mixNotify();
    return null;
  }
  // `.wet(fx1)` unless the chain opted out: the knob is the unit's dry/wet as well as whatever
  // the code aims it at, which is the default a player's FX knob sets up. Appended to the LAST
  // slot the chain loaded, which is the unit's output.
  const { code: hydrated, missing } = await blobs.hydrate(String(chain.code ?? ''));
  if (missing?.length) {
    eventLogQueue.push({ level: 'warn', text: `[fx] chain "${name}": ${missing.length} pinned plugin state(s) are gone from the store - those plugins load at their defaults` });
  }
  const code = chain.knobWet === false ? hydrated : `${hydrated}.wet(fx1)`;
  const sigs = { a: fxBuildSig('a', code), b: fxBuildSig('b', code) }; // both first - see above
  for (const deck of ['a', 'b']) {
    const tid = fxEnsureTrack(deck);
    mappedEngine.setChain(tid, [sigs[deck].instrument, ...sigs[deck].fxChain]);
    let sch = fxSchedulers[deck];
    if (!sch) {
      sch = new patternCore.Scheduler(mappedEngine, { transport: clockOf(deck), trackId: tid, label: FX_KEYS[deck], deck });
      fxSchedulers[deck] = sch;
    }
    sch.setPattern(sigs[deck]);
    if (!sch.running) sch.start();
  }
  mixState.fx.chain = String(name);
  fxApplySends();
  mixNotify();
  return mixState.fx.chain;
}

/**
 * One FX-unit gesture - the endpoint and every fx MIDI pad go through here. Partial on purpose:
 * only the keys present move, so the knob streams without restating the pads. Deliberately SYNC:
 * loading a chain is the one async part and has its own call (fxLoadChain), so a knob arriving
 * at MIDI rate never waits on a disk read.
 */
function mixFxSet({ on, held, knob, assign } = {}) {
  if (!engine || !mappedEngine) throw new Error(engineError ?? 'engine not loaded');
  if (on !== undefined) mixState.fx.on = !!on;
  if (held !== undefined) mixState.fx.held = !!held;
  if (knob !== undefined) {
    const v = Number(knob);
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error('mix/fx: knob must be 0..1');
    mixState.fx.knob = v;
    // The chain reads this as `fx1` on its next poll (~30ms) - no engine traffic from here.
    patternCore.setFxKnob(1, v);
  }
  if (assign !== undefined) {
    if (!FX_ASSIGNS.includes(assign)) throw new Error("mix/fx: assign must be 'a', 'ab' or 'b'");
    mixState.fx.assign = assign;
  }
  fxApplySends();
  mixNotify();
  return { ...mixState.fx };
}

/** Step the unit through the chain list (the fxnext/fxprev pads). */
function mixFxStep(dir) {
  const list = djFxChainNames();
  if (!list.length) throw new Error('no FX chains yet - write one in the desk\'s FX editor');
  const at = list.indexOf(mixState.fx.chain);
  const next = list[((at < 0 ? (dir > 0 ? -1 : 0) : at) + dir + list.length) % list.length];
  return fxLoadChain(next);
}

/**
 * A plugin window opened from a chain was edited: capture its program and pin it into the
 * CHAIN'S OWN CODE, since that code is where this plugin's settings live (the auto-pin writer
 * works on the editor's buffer, and a chain is not in it - see handlePluginEdited).
 *
 * Returns true for a chain's track, which is what tells handlePluginEdited to keep its hands
 * off. Debounced: a knob swept in a plugin window should cost one capture, not forty.
 */
let fxCaptureTimer = null;
function fxMirrorEdit(key) {
  const deck = key === FX_KEYS.a ? 'a' : key === FX_KEYS.b ? 'b' : null;
  if (!deck || !mixState.fx.chain) return !!deck;
  clearTimeout(fxCaptureTimer);
  fxCaptureTimer = setTimeout(() => {
    fxCaptureTimer = null;
    fxPinState(deck).catch((err) => eventLogQueue.push({ level: 'error', text: `[fx] pinning the edit failed: ${err?.message ?? err}` }));
  }, 800);
  return true;
}

/**
 * Capture every plugin in the loaded chain on `deck` and write the states into the chain's code
 * as `.state("@…")` arguments, so reopening the session brings the sound back. Deck A's
 * instances are the ones read (both carry the same chain; the edit is mirrored by the re-load).
 */
async function fxPinState(deck = 'a') {
  const name = mixState.fx.chain;
  const chain = name && djFxSettings().chains[name];
  if (!chain || !fxTracksLive[deck] || !mappedEngine) return null;
  const tid = engineTrack(FX_KEYS[deck]);
  const sig = fxSchedulers[deck]?.pattern;
  const states = [];
  // One state per .fx() call, in order: a .bands() crossover is the engine's and takes no slot.
  for (let slot = 1; slot <= (sig?.fxChain?.length ?? 0); slot++) {
    // eslint-disable-next-line no-await-in-loop
    const state = await mappedEngine.getPluginState(tid, slot);
    // eslint-disable-next-line no-await-in-loop
    states.push(state ? await blobs.putBlob(state) : null);
  }
  const written = fxWriteStates(chain.code, states);
  if (written === chain.code) return null;
  chain.code = written;
  saveSettings();
  await fxLoadChain(name); // the chain's code changed - rebuild both decks from it
  return written;
}

// `.fx("Name")` / `.fx("Name", { state: "@id" })` -> the same call carrying `states[i]`. One
// regex pass in chain order, so slot N's capture lands on the Nth .fx() call however the chain
// is spaced. A null capture leaves its call exactly as it was.
function fxWriteStates(code, states) {
  let i = 0;
  return String(code).replace(/\.fx\(\s*(["'])((?:\\.|(?!\1).)*)\1\s*(?:,\s*\{[^}]*\}\s*)?\)/g, (whole, q, plugin) => {
    const handle = states[i++];
    if (!handle) return whole;
    return `.fx(${q}${plugin}${q}, { state: ${JSON.stringify(handle)} })`;
  });
}

// Leaving DJ mode (eject / complete): park every channel's send, stop the chains, drop the
// return tracks and quiet the pads. The chains themselves survive in settings - they are what
// makes the unit the same unit next session.
function fxTeardown() {
  if (engine) {
    for (const key of mixKeys()) {
      try { engine.setFxSend(engineTrack(key), '', 0); } catch { /* engine between restarts */ }
    }
  }
  for (const deck of ['a', 'b']) {
    fxSchedulers[deck]?.stop();
    fxSchedulers[deck] = null;
    if (fxTracksLive[deck]) {
      fxTracksLive[deck] = false;
      dropTrack(FX_KEYS[deck]);
    }
  }
  mixState.fx.chain = null;
  mixState.fx.on = false;
  mixState.fx.held = false;
}

// The "trackId|..."-keyed lease/capture maps, re-keyed or dropped together when a track changes
// name (promotion) or dies (eject / complete-mix). A function, not a const list: several are
// declared further down the file.
const PIPED_MAPS = () => [presetHolds, channelHolds, uncaptured, autoPinDirty, autoPinReady, lastCapturedState, capturedPresetOf];

// Forget a track completely: its engine side is destroyed (plugins closed - see destroyTrack in
// sc/poptart.scd), its registry ids freed, and every server-side trace of the key dropped. Used
// by eject and complete-mix's teardown of the outgoing deck - NOT by the eval sweep, which keeps
// a dropped label's track warm for the label's return.
function dropTrack(key) {
  const id = trackIds.get(key);
  if (id) stateCarry.forgetTrack(id); // its plugins close with it
  // A song track's Node-side state goes with it (the engine side - player synth, buffer - is
  // destroyTrack's; see sc/poptart.scd). Usually already cleared by songUnload; this is the net.
  for (const d of ['a', 'b']) {
    if (SONG_KEYS[d] === key && songDecks[d]) {
      if (songDecks[d].endTimer) clearTimeout(songDecks[d].endTimer);
      songDecks[d] = null;
    }
  }
  if (recTapped.has(key)) {
    recTapped.delete(key);
    if (id && engine) {
      try { engine.tapTrack(id, false); } catch { /* engine already down */ }
    }
  }
  if (id && engine) {
    try { engine.destroyTrack(id); } catch { /* engine already down */ }
  }
  if (id) trackLabels.delete(id);
  trackIds.delete(key);
  hlTracks.delete(key);
  liveHeld.delete(key);
  kbHeld.delete(key);
  mixState.perTrack.delete(key);
  const pfx = `${key}|`;
  for (const m of PIPED_MAPS()) for (const k of [...m.keys()]) if (k.startsWith(pfx)) m.delete(k);
  for (const k of [...handTaken]) if (k.startsWith(pfx)) handTaken.delete(k);
  if (conf?.trackId === key) conf = null;
}

// Promotion: everything filed under `from` answers to `to` from here on. The engine is never
// touched - the opaque-track-id payoff - so the music doesn't blink.
function rekeyTrack(from, to) {
  const id = trackIds.get(from);
  const oldId = trackIds.get(to); // a stale entry from a since-destroyed same-named track
  if (oldId) trackLabels.delete(oldId);
  trackIds.delete(from);
  if (id) {
    trackIds.set(to, id);
    trackLabels.set(id, to);
  }
  const sch = schedulers.get(from);
  if (sch) {
    schedulers.delete(from);
    schedulers.set(to, sch);
    sch.label = to; // user-facing lines say the new name; the trackId inside never changes
    sch.deck = deckOfKey(to); // ...and it reads its definitions from the deck it now plays on
  }
  for (const m of [hlTracks, liveHeld, kbHeld, mixState.perTrack]) {
    const v = m.get(from);
    if (v !== undefined) {
      m.delete(from);
      m.set(to, v);
    }
  }
  if (recTapped.has(from)) {
    recTapped.delete(from);
    recTapped.add(to);
  }
  const pfx = `${from}|`;
  for (const m of PIPED_MAPS()) {
    for (const [k, v] of [...m]) {
      if (!k.startsWith(pfx)) continue;
      m.delete(k);
      const nv = v && typeof v === 'object' && 'trackId' in v ? { ...v, trackId: to } : v;
      m.set(`${to}|${k.slice(pfx.length)}`, nv);
    }
  }
  for (const k of [...handTaken]) {
    if (k.startsWith(pfx)) {
      handTaken.delete(k);
      handTaken.add(`${to}|${k.slice(pfx.length)}`);
    }
  }
  if (conf?.trackId === from) {
    conf.trackId = to;
    conf.was = from; // the editor is still polling under the old name until it is told (see confPending)
  }
  if (trackRec?.label === from) trackRec.label = to;
}

// VST host-transport mirror: pushes the Transport's tempo + song position (in beats, 4 per
// cycle) into the engine, which forwards it to every open plugin as emulated DAW transport -
// what makes plugin-internal synced LFOs/delays/arpeggiators follow setbpm. Called on every
// tempo change (transport.onCpsChange), after every engine (re)start, and on a periodic timer:
// plugins advance their own transport on the audio clock between calls, so like the
// scheduler's LFO anchors, the periodic re-sync keeps ppm-level clock skew from accumulating
// into drift against the pattern grid (each correction is microseconds).
const VST_TRANSPORT_SYNC_MS = 4000;
const VST_TRANSPORT_LOOKAHEAD_SEC = 0.15; // applied engine-side at this target, like note events

function syncVstTransport() {
  syncEngineClock('sync');
}
setInterval(syncVstTransport, VST_TRANSPORT_SYNC_MS);

// The same message is what re-anchors sclang's mirror of the transport, which MIDI clock out
// ticks from (see below). `event` says what just happened to the clock beyond its tempo:
// 'start', 'stop', 'rebase' (a running clock's phase moved) - the transport announces those
// itself (onStateChange) - or 'sync'.
//
// A deck whose clock has left the room's (see deckClocks: sync off, a nudge held, a place moved
// by one) gets a message of its own, to its own tracks' plugins, and the room's message leaves
// those tracks out - so a jogged deck's plugin sequencers jump with it and a deck at its own
// tempo has its synced delays at that tempo. With both decks on the room's clock this is the one
// message it always was.
function syncEngineClock(event = 'sync') {
  if (!engine || !transport) return;
  const targetSec = engine.getTime() + VST_TRANSPORT_LOOKAHEAD_SEC;
  const own = ['a', 'b'].filter((d) => deckClocks[d]?.deviates);
  const tracksOf = (d) => [...trackIds].filter(([label]) => deckOfKey(label) === d).map(([, id]) => id);
  const except = own.flatMap(tracksOf);
  engine.setTempo(transport.cps * 240, transport.cycleAt(targetSec) * 4, targetSec, !transport.paused, event,
    except.length ? { except } : null);
  for (const d of own) {
    const only = tracksOf(d);
    if (!only.length) continue;
    const clock = deckClocks[d];
    engine.setTempo(clock.cps * 240, clock.cycleAt(targetSec) * 4, targetSec, !clock.paused, event, { only });
  }
}

// MIDI clock out: sclang sends the ticks from its mirror of the transport, to the destination
// chosen in the settings tab (persisted as settings.midiClockOut).
let midiClockActive = null; // the destination the running engine actually ticks to
let mixFeedbackActive = null; // ...and the one it writes the desk's lamps and meters to

// ---------------------------------------------------------------------------------------------
// Ableton Link. The session peer is a helper process (see osc-engine's link.js); this is the
// musical half - what poptart follows, and what it pushes.
//
// TEMPO goes both ways, and the rule on our side is INTENT. A peer's tempo lands through
// setCps, so it is continuous and rate-locked songs follow it through onCpsChange like any other
// tempo move. Poptart pushes back whenever the clock moves for a reason of its own - an edited
// setbpm, a migration slider, a detent, a record taking the grid - and never when it moves
// because the session said so (applyingLinkTempo). What it must NOT do is push on a re-eval that
// merely restates the tempo the buffer always declared: that is not a gesture, and treating it
// as one is what made a peer's tempo die on the next Cmd+Enter. See declareTempo.
//
// PHASE only comes in, and only where yielding is free: a start from stopped lands on the
// session's bar, a Link switched on mid-performance jumps once unless the desk holds the clock
// (a record's bars are the room's bars and are not moved for anyone), and otherwise the relation
// poptart has is kept and drift-trimmed until the next song start puts its own bar line on the
// session's. link-sync.js has that math.
//
// PLAY STATE goes both ways too. Out: the transport's start/stop reaches the session, which is
// what makes a DAW follow poptart's play button. In: the session's play state is relayed to the
// browser (the buffer lives there, so only the editor can start it) over the push channel below,
// and the editor ignores it in mix mode - a DAW stopping must never silence a set.
// ---------------------------------------------------------------------------------------------
const linkPeer = require('@poptart/osc-engine/link');
const linkSync = require('./link-sync');

const LINK_PUSH_MS = 100; // a migration ramp is a stream of steps; the session needs ~10/s of it

const linkState = {
  enabled: false,
  peers: 0,
  playing: false, // the session's play state as last reported
  report: null, // { bpm, beats, atSec } - the session's latest word
  offset: 0, // the accepted phase relation, in cycles (0 = on the session's bar)
  adoptPending: false, // a jump onto the session's bar is owed (Link just came on)
};
let linkHandle = null;
let applyingLinkTempo = false; // true while a peer's tempo is being applied, so it isn't pushed back
let linkPushTimer = null;
let linkPushPending = null;
// A report already in flight when we push carries the tempo from BEFORE the push, and applying it
// would drag the clock back for one heartbeat. Ignore a disagreeing tempo for a moment after
// pushing one (the pipe's round trip is sub-millisecond; this is generous). A migration ramp
// renews the window with every step, which is right - the gesture in progress owns the tempo.
const LINK_PUSH_QUIET_MS = 250;
let linkQuietUntil = 0;
// What poptart last told the session about its own play state. The session echoes it back a
// moment later, and that echo must not read as the session asking for something.
let linkPushedPlaying = null;

// The clock moved for a reason of poptart's own: tell the session, at most ten times a second.
function linkPushTempo(bpm) {
  if (!linkHandle || !linkState.enabled || !(bpm > 0)) return;
  if (linkPushTimer) {
    linkPushPending = bpm;
    return;
  }
  linkHandle.setTempo(bpm);
  linkQuietUntil = Date.now() + LINK_PUSH_QUIET_MS;
  linkPushTimer = setTimeout(() => {
    linkPushTimer = null;
    const next = linkPushPending;
    linkPushPending = null;
    if (next != null) linkPushTempo(next);
  }, LINK_PUSH_MS);
}

function linkPushPlaying(playing) {
  if (!linkHandle || !linkState.enabled) return;
  linkPushedPlaying = playing;
  linkHandle.setPlaying(playing);
}

function applyLinkReport({ bpm, beats, atSec, peers, playing }) {
  const peersChanged = peers !== linkState.peers;
  const playingChanged = playing !== linkState.playing;
  linkState.peers = peers;
  linkState.playing = playing;
  linkState.report = { bpm, beats, atSec };
  if (peersChanged) {
    eventLogQueue.push(`[link] ${peers} peer${peers === 1 ? '' : 's'} on the session`);
    mixNotify();
  }
  // The session coming back with the play state poptart just pushed is not the session asking
  // for anything - swallow exactly that one echo, so a later change by a peer still arrives.
  const selfEcho = playingChanged && playing === linkPushedPlaying;
  // Echoed, or nothing to echo (the session was already in that state): either way the marker
  // has done its job, and left standing it would swallow a peer's next real change.
  if (playing === linkPushedPlaying) linkPushedPlaying = null;
  if (peersChanged || (playingChanged && !selfEcho)) linkNotify();
  // Alone, the helper's timeline is nobody's: a session of one has no tempo to follow and no bar
  // to land on (jumping onto it would move the clock for nothing, and leave adoptPending spent
  // before a peer ever arrived). The follow starts with the first peer.
  if (!engine || !transport || !linkState.enabled || !peers) return;
  const quiet = Date.now() < linkQuietUntil;
  if (!quiet && !linkSync.sameTempo(bpm, transport.cps * 240)) {
    applyingLinkTempo = true;
    try {
      transport.setCps(bpm / 240);
    } finally {
      applyingLinkTempo = false;
    }
  }
  if (transport.paused) return; // nothing to align; the next start lands on the bar
  const now = engine.getTime();
  const measured = linkSync.phaseDelta(transport.cycleAt(now), linkSync.sessionBeatsAt(linkState.report, now));
  const step = linkSync.followStep(measured, linkState.offset, {
    mayAdopt: linkState.adoptPending && !clockHeldByDesk(),
  });
  linkState.offset = step.offset;
  if (step.kind === 'adopt' || step.kind === 'accept') linkState.adoptPending = false;
  if (step.shift) transport.shiftCycles(step.shift);
  if (step.kind === 'adopt') {
    syncEngineClock('rebase'); // the MIDI clock relocates, the plugins' transport jumps with us
    mixNotify(); // every client-side clock mirror re-reads the transport
  }
}

/** Where the session's bar sits at `atSec`, as a cycle fraction - null without peers to land on. */
function linkPhaseAt(atSec) {
  if (!linkState.enabled || !linkState.peers || !linkState.report) return null;
  return linkSync.sessionPhase(linkSync.sessionBeatsAt(linkState.report, atSec));
}

// --- the clock follows a free-running song ---
//
// A livecoded deck has no rate of its own: it plays the shared clock. When the deck leading the
// room is a SONG with sync off - matched by ear, ridden on its pitch fader, nudged and jogged by
// hand - the clock had nothing to do with it, so a livecode track brought in beside it started at
// whatever tempo the clock last had, on whatever bar line the play press made, with no jog to pull
// it in. Now the clock follows that song the way it follows a Link session (see applyLinkReport):
// its tempo is the song's actual one (bpm x the rate it is playing at - fader, nudge and bend
// included), checked every 50 ms and whenever the song's rate changes, and its bar phase sits on
// the song's beatgrid. A deck starting under it takes the song's bar before it schedules a note;
// after that, drift is trimmed silently and a jump the song makes on purpose (a beat jog) is
// accepted rather than chased, the same rule the Link follower keeps.
//
// A song with sync ON is not followed: as the master it already is the clock's grid, and its
// rate is derived from the clock, so following it would feed the rate back into itself (a held
// nudge would run away). A Link session with peers owns the clock outright.
const songFollow = { deck: null, offset: 0, adoptPending: false };
let songFollowTimer = null;
let songFollowing = false; // reentrancy guard: setCps re-rates synced decks, which can call back

/** The deck whose song the clock follows right now, or null. */
function songFollowDeck() {
  if (!mixState.dj || (linkState.enabled && linkState.peers)) return null;
  const d = deckLeader();
  const s = d && songDecks[d];
  if (s) return s.playing && !s.sync && s.bpm ? d : null;
  // ...or a deck playing code with its sync off: it runs on a clock of its own (see deckClocks),
  // and leading the room means the room's clock is on it.
  return d && !deckLive[d].sync && deckRunning(d) && deckClocks[d] ? d : null;
}

/** The song as a session report: its tempo now, and its beat count at `atSec`. */
function songFollowReport(deck, atSec) {
  const s = songDecks[deck];
  if (!s) {
    const clock = deckClocks[deck];
    return { bpm: clock.cps * 240, beats: clock.cycleAt(atSec) * songSync.BEATS_PER_CYCLE, atSec };
  }
  return {
    bpm: s.bpm * s.rate,
    beats: ((songPlayheadSec(deck, atSec) - s.anchorSec) * s.bpm) / 60,
    atSec,
  };
}

/** Where the followed song's bar sits at `atSec`, as a cycle fraction - null when none is followed. */
function songFollowPhaseAt(atSec) {
  const d = songFollowDeck();
  return d ? linkSync.sessionPhase(songFollowReport(d, atSec).beats) : null;
}

/**
 * One follow step. `adopt` lands the clock on the song's bar now - what a deck about to start
 * under it asks for; otherwise a jump is only taken while nothing else rides the clock.
 */
function clockFollowSong({ adopt = false } = {}) {
  if (!engine || !transport || songFollowing) return;
  const deck = songFollowDeck();
  if (deck !== songFollow.deck) {
    songFollow.deck = deck;
    songFollow.offset = 0;
    songFollow.adoptPending = deck != null;
  }
  if (!deck) return;
  songFollowing = true;
  try {
    const now = engine.getTime();
    const report = songFollowReport(deck, now);
    if (!linkSync.sameTempo(report.bpm, transport.cps * 240)) transport.setCps(report.bpm / 240);
    if (transport.paused) return; // nothing to align: a start lands on the song's bar (transportStart)
    const ridden = ['a', 'b'].some((d) => d !== deck
      && (songDecks[d] ? songDecks[d].playing && songDecks[d].sync : deckRunning(d) && deckLive[d].sync));
    const measured = linkSync.phaseDelta(transport.cycleAt(now), report.beats);
    const step = linkSync.followStep(measured, songFollow.offset, { mayAdopt: adopt || (songFollow.adoptPending && !ridden) });
    songFollow.offset = step.offset;
    if (step.kind === 'adopt' || step.kind === 'accept') songFollow.adoptPending = false;
    if (step.shift) transport.shiftCycles(step.shift);
    if (step.kind === 'adopt') {
      syncEngineClock('rebase'); // the MIDI clock relocates, the plugins' transport jumps with us
      mixNotify();
    }
  } finally {
    songFollowing = false;
  }
}

/**
 * The room's bar lines put back under the song holding the grid. A nudge, a jog or a platter bend
 * moves a song against the clock, and the place it gains is kept on purpose - that is what
 * beatmatching by hand IS. But the clock is what every later start lands on: left where it was,
 * a song nudged into line and then handed the grid (or the grid-holder nudged itself) had every
 * next record starting on the bar lines the room had BEFORE the nudge (reported 2026-12-12).
 * So once the hand lets go, the clock moves to where the grid-holder's bars actually are, by the
 * shortest way round (never more than half a bar).
 *
 * Left alone when moving it would be heard: a Link session or MIDI clock riding the room, or the
 * other deck playing code to it in sync. A song on the other deck is not carried by the clock
 * once it has started, so it does not move.
 * Returns how far the room moved, in cycles.
 */
function songClockToGrid(deck) {
  const s = songDecks[deck];
  if (!engine || !transport || transport.paused || deck !== songMasterDeck) return 0;
  if (!s?.playing || !s.sync || !s.bpm) return 0;
  if ((linkState.enabled && linkState.peers) || midiClockActive) return 0;
  const now = engine.getTime();
  if (now < s.startSec) return 0; // a start not heard yet already stands on the clock
  const other = deck === 'a' ? 'b' : 'a';
  if (!songDecks[other] && deckAudible(other) && deckLive[other].sync) return 0;
  const want = songSync.gridPhase(songPlayheadSec(deck, now), songGridBpm(deck), s.anchorSec);
  const at = transport.cycleAt(now);
  let off = want - (at - Math.floor(at));
  off -= Math.round(off); // the shortest way round: within half a bar
  if (Math.abs(off) < 1e-6) return 0;
  const before = Object.fromEntries(['a', 'b'].map((d) => [d, deckClocks[d] ? deckClocks[d].cycleAt(now) : 0]));
  transport.shiftCycles(off);
  for (const d of ['a', 'b']) {
    const moved = deckClocks[d] ? deckClocks[d].cycleAt(now) - before[d] : 0;
    if (moved) for (const sch of deckSchedulers(d)) sch.relocate(moved);
  }
  syncEngineClock('rebase');
  mixNotify();
  return off;
}

/**
 * The room's clock onto the place of the deck leading it, before `forDeck` comes in. A nudge or a
 * jog moves one deck against the room - which is the gesture's whole use while another deck is
 * playing, and leaves the room somewhere nobody is once that deck is the only one: the next deck
 * to start locked onto the bar the leader had LEFT (reported 2026-10-10). So while nothing rides
 * the room but its leader, the room is wherever the leader is. The leader itself does not move,
 * and neither does anything that could be heard to: another deck sounding in sync, a Link session
 * or a MIDI clock destination is something riding the room, and its place is left alone.
 *
 * Only a deck playing code with its sync ON needs this. With sync off it is followed outright
 * (clockFollowSong), and a song that leads either is the room's grid or is followed the same way.
 * Returns how far the room moved, in cycles.
 */
function clockTakeLeaderPlace(forDeck) {
  if (!engine || !transport || transport.paused || !mixState.dj) return 0;
  if ((linkState.enabled && linkState.peers) || midiClockActive) return 0;
  const lead = deckLeader();
  const clock = lead && deckClocks[lead];
  if (!clock || lead === forDeck || songDecks[lead] || !deckLive[lead].sync) return 0;
  const other = lead === 'a' ? 'b' : 'a';
  if (songDecks[other] ? songDecks[other].playing && songDecks[other].sync : deckAudible(other) && deckLive[other].sync) return 0;
  const off = clock.offset;
  if (Math.abs(off) < 1e-9) return 0;
  const now = engine.getTime();
  const otherClock = deckClocks[other];
  const before = otherClock ? otherClock.cycleAt(now) : 0;
  transport.shiftCycles(off); // every synced deck clock goes with it, the leader's included...
  clock.align(); // ...which puts the leader back exactly where it was: on the room, now
  // Whatever of the other deck's is still scheduling (its FX unit) is carried across the step.
  const moved = otherClock ? otherClock.cycleAt(now) - before : 0;
  if (moved) for (const sch of deckSchedulers(other)) sch.relocate(moved);
  syncEngineClock('rebase');
  mixNotify();
  return off;
}

// How far ahead of "now" play-from-stop puts its start position. The schedulers start with the
// clock and tick every 30ms with a 150ms lookahead (scheduler.mjs's DEFAULT_LOOKAHEAD_SEC), so a
// start this far ahead has the downbeat inside their first window, timestamped for the engine;
// started at "now", cycle 0 was behind the first tick already and fired late. It is also the VST
// transport lookahead (VST_TRANSPORT_LOOKAHEAD_SEC), so the plugins' host clock announces the
// start at exactly beat 0.
const START_LEAD_SEC = 0.15;

/**
 * Start the transport from stopped, reaching its start position at `atSec` - a lead ahead of now
 * by default, and the evaluate route calls this LAST, once every track is set up, so none of the
 * setup eats into the schedulers' lookahead (see the route). With Link peers about, the clock
 * resumes with the session's bar phase at that moment as its cycle position rather than 0, so
 * poptart's next downbeat is the session's - which means a start halfway through a bar comes in
 * halfway through the pattern, exactly as joining a Link session is meant to feel. Returns the
 * cycle it starts at (what an eval opens its schedulers' windows at), or null when the clock was
 * already running.
 */
function transportStart(atSec = engine.getTime() + START_LEAD_SEC) {
  if (!transport || !transport.paused) return null;
  const phase = linkPhaseAt(atSec);
  if (phase == null) {
    // No session - but a free-running song may be leading, and then its bar is where to start.
    const songPhase = songFollowPhaseAt(atSec);
    if (songPhase != null) {
      songFollow.offset = 0;
      songFollow.adoptPending = false;
      transport.startAt(atSec, songPhase);
      return songPhase;
    }
    transport.start(atSec);
    return 0;
  }
  linkState.offset = 0;
  linkState.adoptPending = false;
  transport.startAt(atSec, phase);
  return phase;
}

/**
 * The first moment at or after `notBeforeSec` when the session's bar is at `phase` (cycle
 * fraction), with the session running at `bpmAhead` from then on - null without peers. Taking it
 * means landing on the session's bar, so the accepted relation resets to 0.
 */
function linkBarStart(phase, notBeforeSec, bpmAhead) {
  if (!linkState.enabled || !linkState.peers || !linkState.report) return null;
  const at = linkSync.nextTimeAtPhase(linkState.report, phase, notBeforeSec, bpmAhead, engine.getTime());
  if (at == null) return null;
  linkState.offset = 0;
  linkState.adoptPending = false;
  return at;
}

/** Is a Link session entitled to own the tempo right now? (Only a session with peers in it.) */
function linkOwnsTempo() {
  return linkState.enabled && linkState.peers > 0;
}

// The tempo deck a's last eval DECLARED: its setbpm number, or the 120 default for a buffer that
// says nothing. Null once a signal tempo declares something with no single number to restate.
let declaredBpm = null;

/**
 * Apply a deck-a eval's tempo declaration - except when it is a restatement of the one already
 * in force and a Link session owns the tempo. Re-running a buffer is not a tempo gesture;
 * editing its number is, and that pushes into the session like any other deliberate move.
 */
function declareTempo(value, resolved) {
  const numeric = typeof resolved === 'number' ? resolved : null;
  const moves = linkSync.declarationMoves(numeric, declaredBpm, linkOwnsTempo());
  declaredBpm = numeric;
  if (!moves) return TEMPO_BLOCK; // a restatement, and the session's tempo stands
  return setbpm(value);
}

// --- the Link push channel (SSE, GET /api/link/events) ---
//
// Peers and the session's play state, pushed on change only (never the peer's twice-a-second
// heartbeat), so an idle session is idle traffic-free. The browser holds this open while Link is
// on, in mix mode or not: the session's play button has to reach the editor, which is the only
// thing that knows what code to start.
const linkEventClients = new Set();

function linkBody() {
  return {
    enabled: linkState.enabled,
    peers: linkState.peers,
    playing: linkState.enabled && linkState.playing,
    bpm: linkState.report?.bpm ?? null,
  };
}

function linkNotify() {
  if (!linkEventClients.size) return;
  const frame = `data: ${JSON.stringify(linkBody())}\n\n`;
  for (const res of linkEventClients) res.write(frame);
}

function serveLinkEvents(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify(linkBody())}\n\n`); // the current state, immediately
  linkEventClients.add(res);
  res.on('close', () => linkEventClients.delete(res));
}

// --- the controls' MIDI (SSE, GET /api/widgets/events) ---
//
// The messages that move the controls drawn in the code - `knob(0.5, { cc: 74 })` - and, while the
// editor is learning, every message, for it to learn from (see pattern-core's widget-midi.mjs). The
// editor moves the control as a drag does, so the code is rewritten and the value comes back here as
// any drag's does. Held open only while the editor has a control bound or is learning.
function serveWidgetEvents(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const stop = patternCore.onWidgetMidi((msg) => res.write(`data: ${JSON.stringify(msg)}\n\n`));
  res.on('close', stop);
}

// --- the projector feed (POST /api/projector, SSE GET /api/projector/events) ---
//
// What the projector window shows, for anything else that wants it: a visuals environment that
// can draw the code as part of its own scene, a second screen, a browser source. The editor
// computes the frame once and posts it here only when it changes (see client.js's projectorTick,
// which runs off the same 33ms ticker as the playback highlighter); this is pure fan-out.
//
// The frame is SHAPED - the editor's own data already taken out of the text and the spans already
// mapped onto what is left (projector-frame.js). A consumer gets a string it can draw and offsets
// into that string, never a buffer plus the rules for cutting one down.
//
// What a subscriber reads is FLAT - `{ text, ranges }`, one string and one list of offsets into
// it - however many decks are playing. Which decks exist, which of them is playing, and how to
// rebase the second one's offsets past the first are all facts about poptart; a reader being
// asked to draw a string should not have to hold any of them. `?deck=a` (or `b`) takes one deck
// instead of all of them joined, and `?collapse=0` / `=1` overrides poptart's own setting - both
// per subscriber, which is why the decks are held apart and flattened on the way out.
//
// Held, not just forwarded, so a consumer that connects mid-set sees the set rather than waiting
// for the next edit - the same promise /api/mix/events makes.
const projectorClients = new Set(); // res -> read res.poptartFeed for that subscriber's options
let projectorDecks = [];
let projectorCollapse = true;

// Readable from any origin. This is the one endpoint that is: the feed exists to be read by
// another program on this machine, which is a different document and therefore a different
// origin, and a page cannot read a cross-origin response without this. What it exposes is what
// is already on a wall in front of an audience, and nothing is writable from here - the POST
// that fills it carries no CORS header, so only poptart's own page can push.
function projectorFeedHead() {
  return {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  };
}

/** What one subscriber asked for: which deck, and whether to run the code together. */
function projectorFeedOptions(query) {
  const deck = query?.deck === 'a' || query?.deck === 'b' ? query.deck : null;
  const collapse = query?.collapse == null ? null : !/^(0|false|no)$/i.test(String(query.collapse));
  return { deck, collapse };
}

/** The flat frame one subscriber gets, from the decks held above. */
function projectorFeedBody({ deck, collapse }) {
  const decks = deck ? projectorDecks.filter((d) => d.deck === deck) : projectorDecks;
  return flattenProjectorFrame(decks, collapse == null ? projectorCollapse : collapse);
}

function serveProjectorEvents(res, query) {
  res.poptartFeed = projectorFeedOptions(query);
  res.writeHead(200, projectorFeedHead());
  res.write(`data: ${JSON.stringify(projectorFeedBody(res.poptartFeed))}\n\n`); // the set, at once
  projectorClients.add(res);
  res.on('close', () => projectorClients.delete(res));
}

/** Hold the frame and push it on. Returns how many are listening, which the editor reports. */
function setProjectorFrame(frame) {
  projectorCollapse = !!frame?.collapse;
  projectorDecks = (Array.isArray(frame?.decks) ? frame.decks : []).map((d) => ({
    deck: String(d?.deck ?? ''),
    text: String(d?.text ?? ''),
    // Pairs of finite numbers and nothing else, and inside the text they point into. This goes
    // out to other people's programs, where a malformed range is a crash in a renderer that had
    // no part in making it.
    spans: (Array.isArray(d?.spans) ? d.spans : [])
      .filter((s) => Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1]))
      .map((s) => [s[0], s[1]]),
  }));
  // One flatten per distinct set of options, not per client: a room full of subscribers asking
  // the same thing is the ordinary case.
  const byOptions = new Map();
  for (const res of projectorClients) {
    const key = `${res.poptartFeed?.deck ?? ''}|${res.poptartFeed?.collapse ?? ''}`;
    if (!byOptions.has(key)) {
      byOptions.set(key, `data: ${JSON.stringify(projectorFeedBody(res.poptartFeed ?? {}))}\n\n`);
    }
    res.write(byOptions.get(key));
  }
  return projectorClients.size;
}

/** Join or leave the session, and reflect it in linkState. Safe to call with it already there. */
function applyLinkSetting(enabled) {
  linkState.enabled = !!enabled;
  linkState.peers = 0;
  linkState.report = null;
  linkState.playing = false;
  linkState.offset = 0;
  linkState.adoptPending = linkState.enabled;
  linkPushedPlaying = null;
  linkQuietUntil = 0;
  if (!linkState.enabled) {
    linkHandle?.stop();
    linkHandle = null;
    linkNotify();
    return;
  }
  if (linkHandle) return;
  if (!linkPeer.helperAvailable()) {
    linkState.enabled = false;
    throw new Error(`Link needs the poptart-link helper, which is not built for this system (${process.platform})`);
  }
  linkHandle = linkPeer.joinLink({
    onError: (err) => {
      // eslint-disable-next-line no-console
      console.warn(`[poptart] link: ${err.message}`);
      eventLogQueue.push({ level: 'warn', text: `[link] the session peer stopped (${err.message}) - switch Link off and on to rejoin` });
      linkHandle = null;
      linkState.peers = 0;
      linkNotify();
    },
  });
  linkHandle.onState = applyLinkReport;
  // The session inherits whatever the clock is already doing, so a Link switched on mid-set
  // doesn't hand the room a 120 the moment a DAW joins.
  if (transport) {
    linkPushTempo(transport.cps * 240);
    linkHandle.setPlaying(!transport.paused);
  }
  linkNotify();
}

// What the running engine should tick to, as persisted - re-applied after every engine
// (re)start, since a fresh sclang has no destination.
function applyMidiClockSetting() {
  if (!engine || !settings.midiClockOut) return;
  const eng = engine;
  midiClockActive = null;
  eng.setMidiClockOut(settings.midiClockOut).then(
    (r) => { if (engine === eng) midiClockActive = r.active ?? null; },
    // eslint-disable-next-line no-console
    (err) => console.warn(`[poptart] MIDI clock out: ${err.message}`),
  );
}

// ...and the same for the desk's talk-back port (see the TALK-BACK section). A fresh sclang has
// no destination, and a surface that was lit when the engine went down is still lit - so the
// lamps are re-sent whole once the port is back, rather than waiting for each to change.
function applyMixFeedbackSetting() {
  if (!engine || !settings.mixFeedback) return;
  const eng = engine;
  mixFeedbackActive = null;
  mixLampSent.clear();
  eng.setMidiFeedback(settings.mixFeedback).then(
    (r) => {
      if (engine !== eng) return;
      mixFeedbackActive = r.active ?? null;
      if (mixFeedbackActive) mixFeedbackLamps({ force: true });
    },
    // eslint-disable-next-line no-console
    (err) => console.warn(`[poptart] MIDI feedback: ${err.message}`),
  );
}

// Event-loop stall watchdog. The note scheduler shares this process, so any synchronous work
// that holds the loop near the 150ms lookahead is an audible stutter on EVERY playing deck -
// and in a live set that must never pass silently. 30ms resolution, logged with the overrun so
// the terminal says when it happened and how long it was; the eval timer below says whether an
// evaluation was the culprit.
//
// Silent until there is an engine: with nothing able to play, a stall cannot be a stutter, and
// startup is full of legitimate synchronous work - module loading, and first-run setup
// checksumming and unpacking a SuperCollider download. Reported then, the warning is only noise,
// and it lands in the middle of setup's y/N prompt.
{
  let lastTick = process.hrtime.bigint();
  setInterval(() => {
    const now = process.hrtime.bigint();
    const stalledMs = Number(now - lastTick) / 1e6 - 30;
    lastTick = now;
    if (stalledMs > 100 && engine) {
      // eslint-disable-next-line no-console
      console.warn(`[poptart] event loop stalled ~${Math.round(stalledMs)}ms - long enough to delay note scheduling`);
    }
  }, 30);
}

// ---------------------------------------------------------------------------------------------
// Settings - small persisted knobs (currently just the audio output device), plain JSON under
// ~/.poptart so they survive restarts and are hand-editable.
// ---------------------------------------------------------------------------------------------

const SETTINGS_FILE = process.env.POPTART_SETTINGS_FILE || path.join(poptartHome(), 'settings.json');

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch {
    return {}; // missing or corrupt - defaults
  }
}

function saveSettings() {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
}

const settings = loadSettings();

// --- the headphone section: level and cue/main mix ---------------------------------------------
//
// A hardware desk's two headphone knobs, applied by the engine's last node (\poptart_headphones):
// `level` the volume, `mix` from the cued decks alone (0) to the main mix alone (1). They belong to
// whoever wears the headphones rather than to a song, so they are SETTINGS - kept across restarts
// and never reset by an eject - and they reach the engine on every boot (see wireEngine). The
// defaults are what the cue pair played before the knobs existed: full level, cue only.
const headphones = {
  level: Number.isFinite(settings.headphones?.level) ? settings.headphones.level : 1,
  mix: Number.isFinite(settings.headphones?.mix) ? settings.headphones.mix : 0,
};
let headphonesSaveTimer = null;

function headphonesSet({ level, mix } = {}) {
  const clamp = (v) => Math.min(1, Math.max(0, Number(v)));
  if (level !== undefined && Number.isFinite(Number(level))) headphones.level = clamp(level);
  if (mix !== undefined && Number.isFinite(Number(mix))) headphones.mix = clamp(mix);
  try { engine?.setHeadphones(headphones.level, headphones.mix); } catch { /* engine between restarts */ }
  // A knob being turned is dozens of these a second; the file only needs where it came to rest.
  clearTimeout(headphonesSaveTimer);
  headphonesSaveTimer = setTimeout(() => {
    settings.headphones = { ...headphones };
    saveSettings();
  }, 500);
  mixNotify();
  return headphonesState();
}

/** What the knobs show: both values, and whether a cue pair is there for them to act on. */
function headphonesState() {
  return { ...headphones, cuePair: engine?.cueOffset != null };
}

// Apply the persisted sample-library folder to the engine's samples module (env var still wins
// - see samples.js). Chosen in the "settings" tab; null/absent means the default ~/.poptart/samples.
require('@poptart/osc-engine/samples').setSamplesRoot(settings.samplesDir ?? null);
// The packs poptart ships (pt_kit, pt_keys) are web-engine's, the files the browser build plays,
// so a pattern written for either build plays its samples on both.
require('@poptart/osc-engine/samples').setBuiltInPacksRoot(path.join(__dirname, '..', 'web-engine', 'public', 'packs'));
// The `files` pack: audio dropped on the code, played from where it lives - a list of paths, the
// desktop's side of the browser build's stored `files` (see dropped-files.js).
const droppedFiles = createDroppedFiles(process.env.POPTART_FILES_PACK_FILE || path.join(poptartHome(), 'files-pack.json'));
require('@poptart/osc-engine/listed-packs').setListedPack(DROPPED_FILES_PACK, () => droppedFiles.read());

// The sample map (similarity map of the folders in settings.mapSources - see sample-map-api.js).
// Its routes join the table below; the index itself loads and refreshes once the server is up.
const sampleMapApi = require('./sample-map-api').createSampleMapApi({
  settings,
  saveSettings,
  // eslint-disable-next-line no-console
  log: (line) => console.log(line),
});

// Audio devices with channel counts and UIDs, via the poptart-audio CoreAudio helper (with a
// system_profiler fallback - see audio-devices.js). Channel counts are why this isn't sclang's
// ServerOptions.outDevices: scsynth needs numOutputBusChannels at boot, and .o(n)'s
// stereo-pair wraparound has to match the hardware.
const audioDevices = require('@poptart/osc-engine/audio-devices');
const audioSelection = require('./audio-selection.js');

// Output-capable devices in the shape the settings tab and loadEngine expect. `channels` is the
// output count (what .o(n) wraps at); `inChannels` is the same device's input count, which is what
// numInputBusChannels gets sized from - scsynth opens this ONE device for both directions.
function audioOutputDevices() {
  return audioDevices.listOutputDevices().map((d) => ({
    uid: d.uid,
    name: d.name,
    channels: d.outChannels,
    inChannels: d.inChannels,
    isDefault: d.isDefaultOutput,
    isAggregate: d.isAggregate,
  }));
}

// The device-selection policy lives in audio-selection.js (pure, unit-tested); these two wire it
// to the settings and turn its warnings into log lines.
function plainOutputDevice(devices) {
  const { device, warning } = audioSelection.plainOutputDevice(
    devices, settings.audioOutputDevice ?? null, audioDevices.AGGREGATE_UID,
  );
  // eslint-disable-next-line no-console
  if (warning) console.warn(`[poptart] ${warning}`);
  return device;
}

// Which device scsynth should actually open - the plain output device, or poptart's aggregate when
// extra inputs have been combined in. Reading the aggregate's live membership is the point: an
// aggregate that has lost the device we play through is not a playback path, however happily it
// opens (see audio-selection.js).
// The cue/monitor device (the headphone out - mixing phase 7), stored as { uid, name }. It
// rides the SAME aggregate the extra input devices do - one more member, appended last so the
// main outs' channel numbers are untouched - and the cue pair's offset inside the combined
// device is read back from its layout at engine boot (see loadEngine). Changing it is a
// settings action with an engine restart, like every other device choice.
const cueDevice = () => settings.audioCueDevice ?? null;

// Which stereo pair of that device the headphones are on: 0 (the device's own first pair) for a
// separate cue device, and 1 or more when the cue is another pair of the OUTPUT device - a DJ
// controller with four outputs is one box whose channels 1/2 are the master and 3/4 the
// headphone jack, so "the cue device" and "the output device" are the same device there.
const cuePair = () => Math.max(0, Math.floor(Number(cueDevice()?.pair) || 0));

/**
 * What to call the cue out loud. A pair names its channels, because the device name alone is
 * already what the main output is called and would say nothing about where the sound goes.
 */
function cueName() {
  const cue = cueDevice();
  if (!cue) return null;
  const pair = cuePair();
  return pair > 0 ? `${cue.name} channels ${pair * 2 + 1}/${pair * 2 + 2}` : cue.name;
}

/**
 * Where the cue pair starts inside the device scsynth is opening, as a channel index, or null for
 * no cue this boot. Pure arithmetic, because getting it wrong is silent: an offset of 0 is the
 * master out, so a cue that resolves wrong does not fail, it plays the headphone mix over the
 * mix the room is hearing.
 *
 * Two shapes reach this. A SEPARATE cue device sits at the sum of the output channels of every
 * aggregate member ahead of it, at pair 0 of itself. A cue on the OUTPUT device is pair 1 or
 * more of a device that is either the aggregate's first member (offset 0) or the only device
 * open - so in both of those the member offset is 0 and the pair is the whole answer.
 */
function cueOffsetIn({ activeUid, aggregateUid, layout, cueUid, pair = 0 }) {
  if (!cueUid || !activeUid) return null;
  if (activeUid === aggregateUid) {
    let offset = 0;
    for (const d of layout?.subDevices ?? []) {
      if (d.uid === cueUid) return offset + pair * 2;
      offset += d.outChannels ?? 0;
    }
    return null; // the cue's device is not in the combined device at all
  }
  // No aggregate: the one device open is the cue's own, on a pair further into it. Pair 0 there
  // would BE the master out, which is not a cue.
  return activeUid === cueUid && pair > 0 ? pair * 2 : null;
}

/**
 * Where the headphone cue is, as far as anything outside the settings tab needs to know - and
 * READ FROM SETTINGS ONLY, so that asking costs nothing. See the ?cue=1 note on the endpoint.
 */
function cueRoutingBody() {
  const pair = settings.audioCueDevice ? cuePair() : null;
  return {
    cueSelected: settings.audioCueDevice?.name ?? null,
    cuePair: pair,
    // The device a BROWSER audition may be pointed at. A cue on a channel PAIR is not one:
    // setSinkId names a device, and a device's FIRST pair is the master out - so pointing an
    // audition at it would play the next record over the mix the room is hearing. Which pair it
    // is settles that on its own, without having to work out which device the pair belongs to.
    cuePreviewDevice: pair ? null : (settings.audioCueDevice?.name ?? null),
    cueActive: activeCue?.name ?? null, // what the RUNNING engine actually has (null = no cue this boot)
  };
}

/** Is the cue a spare pair of the device we play through, rather than a device of its own? */
function cueOnOutputDevice(devices = null) {
  const cue = cueDevice();
  // Short-circuited before the device list is read: this is asked on the paths that build the
  // aggregate, and with no cue set (the usual case) there is nothing to compare against.
  if (!cue?.uid) return false;
  return cue.uid === plainOutputDevice(devices ?? audioOutputDevices())?.uid;
}

/**
 * The spare stereo pairs of the output device - the ones the headphones could be on, which is
 * every pair after the first. Empty for the usual two-channel device, so the picker offers this
 * only where the hardware actually has somewhere else to send a cue.
 */
function cuePairChoices(devices = audioOutputDevices()) {
  const out = plainOutputDevice(devices);
  const pairs = [];
  for (let pair = 1; (pair + 1) * 2 <= (out?.channels ?? 0); pair++) pairs.push(pair);
  return { device: out?.name ?? null, pairs };
}

// Everything the aggregate must contain beyond the output device: the extra inputs, in their
// saved order (input() offsets follow it), then the cue device.
function aggregateExtraUids() {
  const uids = [...(settings.audioInputDevices ?? [])];
  const cue = cueDevice();
  // A cue that is a pair of the OUTPUT device adds no member: the aggregate is built around that
  // device already, and CoreAudio cannot hold the same device twice (it is also what made the
  // cue's offset come out as 0, pointing the headphone send straight back at the master out).
  if (cue?.uid && !uids.includes(cue.uid) && !cueOnOutputDevice()) uids.push(cue.uid);
  return uids;
}

// Make the aggregate match what is selected AND connected right now (extra inputs + cue),
// built around the current output device. The one place the member list is computed, so the
// cue device can never be forgotten by one caller and kept by another.
function syncAggregateNow() {
  const uids = aggregateExtraUids();
  const { present } = audioSelection.splitConnected(uids, audioDevices.listDevices().map((d) => d.uid));
  syncAggregate(present);
  return { uids, present };
}

function deviceToOpen(devices) {
  const inputUids = aggregateExtraUids();
  const { device, warning } = audioSelection.deviceToOpen({
    devices,
    wanted: settings.audioOutputDevice ?? null,
    inputUids,
    aggregateUid: audioDevices.AGGREGATE_UID,
    // Only worth a helper round-trip when there IS an aggregate in play.
    layout: inputUids.length ? audioDevices.deviceLayout(audioDevices.AGGREGATE_UID) : null,
  });
  // eslint-disable-next-line no-console
  if (warning) console.warn(`[poptart] ${warning}`);
  return device;
}

// The output-channel picture for the settings tab and for loadEngine: how many channels the device
// that would be opened can actually be heard on, which of those .o(n) is allowed to use, and the
// counts the tab may offer. One function so the tab can never show a choice the engine would not
// honor.
function outputChannelState(devices = audioOutputDevices()) {
  const args = {
    devices,
    wanted: settings.audioOutputDevice ?? null,
    active: deviceToOpen(devices),
    aggregateUid: audioDevices.AGGREGATE_UID,
  };
  const audible = audioSelection.audibleChannels(args);
  return {
    audible,
    channels: audioSelection.playbackChannels({ ...args, cap: settings.audioOutputChannels ?? null }),
    choices: audioSelection.outputChannelChoices(audible),
  };
}

/**
 * Make poptart's aggregate match `uids` (the extra input devices), built around whatever the
 * output device currently is - it goes in first and is the clock master. An empty list tears the
 * aggregate down. Returns the members it built, or null.
 *
 * MUTATES the machine's audio configuration, so every caller is an explicit settings action.
 */
function syncAggregate(uids) {
  if (!uids.length) {
    audioDevices.destroyAggregate();
    return null;
  }
  const out = plainOutputDevice(audioOutputDevices());
  if (!out?.uid) throw new Error('could not determine the output device to build the aggregate around');
  const members = audioSelection.aggregateMembers(out.uid, uids);
  audioDevices.rebuildAggregate(members, out.uid);
  return members;
}

// Which of the selected input devices are plugged in right now, and which aren't.
function splitSelectedInputs() {
  const uids = settings.audioInputDevices ?? [];
  return audioSelection.splitConnected(uids, audioDevices.listDevices().map((d) => d.uid));
}

// A selected device's name, remembered when it was applied - so one that is unplugged later reads
// as "EarPods" rather than as the raw CoreAudio UID, which is unreadable and, when it turned up in
// a checkbox list, unidentifiable.
function inputDeviceName(uid) {
  return settings.audioInputNames?.[uid] ?? uid;
}

/**
 * Bring the combined device back in line with what is selected AND connected, before the engine
 * opens it. This is what makes an unplugged interface a non-event: restart and the aggregate is
 * rebuilt from whatever is actually there, rather than the engine opening a stale one - or falling
 * back and leaving input() dead until somebody finds the settings tab and presses a button.
 *
 * The SELECTION is deliberately left alone. Auto-unticking would be the destructive reading of the
 * same idea: USB devices can take a second or two to enumerate after a wake, "absent right now"
 * is not "gone", and the order of that list is what input()'s channel offsets are computed from.
 * So the aggregate follows the hardware and the selection keeps the intent.
 */
function healAggregate() {
  const uids = aggregateExtraUids();
  if (!uids.length || !audioDevices.helperAvailable()) return;
  const { present } = audioSelection.splitConnected(uids, audioDevices.listDevices().map((d) => d.uid));
  const reason = audioSelection.aggregateStaleReason({
    layout: audioDevices.deviceLayout(audioDevices.AGGREGATE_UID),
    outUid: plainOutputDevice(audioOutputDevices())?.uid ?? null,
    wantUids: present,
  });
  if (!reason) return;
  try {
    syncAggregate(present);
    // eslint-disable-next-line no-console
    console.warn(`[poptart] rebuilt the combined audio device: ${reason}`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[poptart] could not rebuild the combined audio device (${err.message})`);
  }
}

// What's wrong with the audio device setup right now, as { message, detail } - one line for the
// settings tab, the paragraph behind it for the console - or null. The whole reason this is
// surfaced at all: both failures are inaudible in the one way that matters, they leave the meters
// moving.
function audioDeviceWarning() {
  const uids = settings.audioInputDevices ?? [];
  if (!uids.length) return null;
  const problem = audioSelection.aggregateProblem({
    layout: audioDevices.deviceLayout(audioDevices.AGGREGATE_UID),
    outDevice: plainOutputDevice(audioOutputDevices()),
    absent: splitSelectedInputs().absent.map(inputDeviceName),
  }) ?? inputLayoutChange();
  return problem ? { message: problem.message, detail: problem.detail } : null;
}

// Non-null when the inputs have moved under the running engine - a selected device connected or
// disconnected since boot. Only an engine restart takes that in, which is what apply does (the
// settings tab enables it whenever there is a warning to act on).
function inputLayoutChange() {
  if (!engine || !activeAudioDevice) return null;
  return audioSelection.layoutChangeSinceBoot({ booted: bootedInputLayout, live: readInputLayout() });
}

// The device scsynth actually opened, as reported by audioOutputDevices() - set by loadEngine on
// every start and read by wireEngine to tell pattern-core which input channels input() can address.
let activeAudioDevice = null;
// The input layout as it stood when the engine opened the device - what input() resolves against
// and what the settings tab shows. Deliberately not re-read while the engine runs: scsynth sized
// its input buses at boot, so a later read describes channels the engine cannot address.
let bootedInputLayout = [];
// Non-null when the engine booted with a headphone-cue pair: { offset, name }. `offset` is the
// pair's first channel inside the combined device - what the track SynthDefs' cue send writes to.
let activeCue = null;

async function loadEngine() {
  try {
    // Before anything decides which device to open: make the combined device match reality. The
    // old scsynth is already stopped and the device released by here (see restartEngine), so this
    // is the one moment a rebuild can't collide with playback.
    healAggregate();
    const { OscEngine } = require('@poptart/osc-engine');
    // Whichever device scsynth will actually open decides how many channels exist at all, and
    // whose input channels input() addresses (wireEngine feeds the layout to pattern-core).
    const devices = audioOutputDevices();
    const active = deviceToOpen(devices);
    activeAudioDevice = active ?? null;
    // The headphone cue is real only when its pair can actually be reached inside the device
    // being opened - a member of the aggregate for a cue device of its own, or another pair of
    // the output device for a controller whose headphone jack is channels 3/4 of itself
    // (cueOffsetIn has both). Anything else (helper missing, cue unplugged, aggregate fallen
    // back) means no cue this boot, said out loud: silent headphones at a gig should never need
    // debugging.
    activeCue = null;
    const cueWanted = cueDevice();
    const cueOnOut = cueOnOutputDevice(devices);
    if (cueWanted?.uid) {
      const offset = cueOffsetIn({
        activeUid: active?.uid ?? null,
        aggregateUid: audioDevices.AGGREGATE_UID,
        layout: active?.uid === audioDevices.AGGREGATE_UID
          ? audioDevices.deviceLayout(audioDevices.AGGREGATE_UID) : null,
        cueUid: cueWanted.uid,
        pair: cuePair(),
      });
      if (offset != null) activeCue = { offset, name: cueName() };
      else {
        // eslint-disable-next-line no-console
        console.warn(`[poptart] no headphone cue this boot: "${cueName()}" is not reachable in the `
          + `device being opened (${active?.name ?? 'none'}) - is it plugged in?`);
      }
    }
    // Pass the device name only when it isn't the system default: naming it pins inDevice too
    // (see poptart.scd), which is exactly what we want for a chosen device or the aggregate.
    const pinned = active && !active.isDefault ? active.name : null;
    const e = new OscEngine({
      outDevice: pinned,
      outChannels: active?.channels ?? 2,
      // What .o(n) wraps at: the channels anyone can actually hear, capped by the user's own
      // "output channels" choice - stereo unless they went looking for more (audio-selection.js).
      // ...and never INTO the cue pair when the headphones are on a pair of this same device:
      // .o(n) wrapping at 4 on a four-channel controller would put an orbit on channels 3/4,
      // which is the headphones, so a pattern would quietly play over the cue.
      playChannels: Math.max(2, Math.min(
        audioSelection.playbackChannels({
          devices, wanted: settings.audioOutputDevice ?? null, active, aggregateUid: audioDevices.AGGREGATE_UID,
          cap: settings.audioOutputChannels ?? null,
        }),
        activeCue && cueOnOut ? activeCue.offset : Infinity,
      )),
      inChannels: active?.inChannels ?? 0,
      cueOffset: activeCue?.offset ?? null,
      // Which engine drives scsynth: POPTART_ENGINE outranks the settings tab's choice.
      engine: process.env.POPTART_ENGINE || settings.audioEngine || null,
    });
    await e.start(48000, 256);
    engineError = null;
    engineErrorCode = null;
    return e;
  } catch (err) {
    engineError = err.message ?? String(err);
    engineErrorCode = err.code ?? null;
    // eslint-disable-next-line no-console
    console.error('[poptart] osc-engine failed to start:', err);
    return null;
  }
}

let engineRestarting = false;

// Tear the whole engine stack (sclang + scsynth) down and boot a fresh one - how an audio
// output device change is applied, since scsynth only picks its device at boot. Playing tracks
// are stopped rather than migrated (their synths and plugins lived in the old scsynth); the
// editor tells the user to re-evaluate.
async function restartEngine(reason = 'unspecified') {
  if (engineRestarting) throw new Error('an engine restart is already in progress');
  engineRestarting = true;
  // Say it, every time, with the reason. An engine that goes away is either poptart's doing or
  // something's death, and an afternoon was spent last time working out which - a line here
  // means an exit with no line before it is known to be external.
  // eslint-disable-next-line no-console
  console.log(`[poptart] restarting the engine: ${reason}`);
  try {
    for (const [label, sch] of schedulers) {
      sch.stop();
      mappedEngine?.removeChain(label);
    }
    schedulers.clear();
    stateCarry.clear(); // the replacement engine opens every plugin afresh
    // The song buffers and player synths died with the old scsynth; the deck states describe
    // sound that no longer exists. Cleared rather than reloaded - re-queuing a song after an
    // engine restart is a deliberate act, like re-evaling a pattern deck.
    for (const d of ['a', 'b']) {
      if (songDecks[d]?.endTimer) clearTimeout(songDecks[d].endTimer);
      songDecks[d] = null;
    }
    // The replacement engine has no tracks and no held notes - drop the held-key bookkeeping so
    // a stale held note isn't "released" against the new engine, and the live note log with it
    // (its times are the old clock's).
    kbHeld.clear();
    clearLiveLog();
    // Every plugin window went with the old scsynth, and so did whatever was being edited in one.
    // Left alone, these would hold slots still for windows that no longer exist and for captures
    // nothing can take any more (see the hand-editing section).
    handTaken.clear();
    uncaptured.clear();
    // New plugin instances, so nothing captured out of the old ones says anything about what they
    // are holding now (see captureOpenEditors).
    lastCapturedState.clear();
    // The taps and any in-flight bounce died with the old scsynth. Dropping the state here is what
    // stops the editor from polling a recording that can never finish; the panel re-taps on its
    // next poll.
    if (trackRec?.timer) clearInterval(trackRec.timer);
    trackRec = null;
    // The MIDI recorder's tick reads engine.getTime() every 50ms and its window is measured in
    // cycles of a transport that is about to be frozen - neither survives the restart, so the
    // timer has to go with them. Leaving it running was a crash: it outlived the engine it was
    // ticking against and threw on a null one, in a bare interval callback with nothing to catch it.
    if (midiRec?.timer) clearInterval(midiRec.timer);
    midiRec = null;
    recTapped.clear();
    recLevels.clear();
    // The mixer's analysis synths died with the old scsynth. Flag off without sending anything
    // (there's nothing to send to); an open mixer sees on:false on its next poll and re-arms
    // itself against the fresh engine.
    mixMonitorOn = false;
    clearTimeout(mixOffTimer);
    mixOffTimer = null;
    mixArmedIds = '';
    mixLevels.clear();
    mixSpecs.clear();
    // The FX unit's return tracks died with the old scsynth too: stop their schedulers (which
    // would go on polling a track that no longer exists), forget the tracks - the sends died
    // with the tracks that carried them - and quiet the pads. Picking a chain again is what
    // rebuilds the unit against the fresh engine.
    for (const d of ['a', 'b']) {
      fxSchedulers[d]?.stop();
      fxSchedulers[d] = null;
      fxTracksLive[d] = false;
    }
    mixState.fx.on = false;
    mixState.fx.held = false;
    mixState.fx.chain = null;
    transport?.stop(); // playback is over - freeze the clock at cycle 0 until the next eval
    // Drop the shared references BEFORE the teardown, not after it. Everything that reaches for
    // `engine` outside a request - the VST transport re-sync on its 4s timer, the recorder ticks -
    // tests it for null and does nothing when it is null, and that test has to be true for the
    // WHOLE window in which the engine is unusable. Nulling these afterwards left a real one open:
    // OscEngine#stop closes its OSC port partway through, so a timer firing in the seconds between
    // that and the assignment found a non-null engine whose every send throws "OscEngine not
    // started". Thrown from a timer, that is an uncaught exception, and an uncaught exception is
    // the whole app - the crash you get for changing your audio device while something is playing.
    const dying = engine;
    engine = null;
    mappedEngine = null;
    if (dying) {
      await dying.stop();
      // Let the OS actually release the OSC UDP port and the audio device before the
      // replacement sclang/scsynth try to grab them - both frees complete asynchronously.
      await new Promise((r) => setTimeout(r, 300));
    }
    engine = await loadEngine();
    if (engine) wireEngine();
  } finally {
    engineRestarting = false;
  }
}

// The last plugin-scan phase a console line was printed for, so the transitions are announced
// once each and the per-probe updates behind them stay quiet.
let scanPhase = null;

// ALL post-start engine wiring, shared by init() and restartEngine(). Single function on
// purpose: when these were two hand-maintained copies, onParamAutomated existed only on the
// restart path - so conf capture silently dropped every gesture on a fresh boot until the
// first audio-device change. Any new engine callback goes here and nowhere else.
function wireEngine() {
  mappedEngine = new MappedEngine(engine);
  // What a device control that takes a drawn curve reads it with: pattern-core's own sampler and
  // its shape definitions, so a curve drawn in the editor is the curve the device plays.
  engine.shapeReader = {
    looksLikeShapeData: patternCore.looksLikeShapeData,
    parseShapePoints: patternCore.parseShapePoints,
    sampleShape: patternCore.sampleShape,
    sampleShapeTable: patternCore.sampleShapeTable,
    lookupShape: patternCore.lookupShape,
  };
  // The wrapper's own warnings (a word given to a plugin parameter) go where pattern warnings go.
  mappedEngine.warn = (line) => {
    eventLogQueue.push({ level: 'warn', text: line });
    if (eventLogQueue.length > EVENT_LOG_MAX) eventLogQueue.splice(0, eventLogQueue.length - EVENT_LOG_MAX);
  };
  // ...and so do the engine's (a device named where it cannot go), as the browser engine's do.
  engine.warn = (text) => {
    eventLogQueue.push({ level: 'warn', text });
    if (eventLogQueue.length > EVENT_LOG_MAX) eventLogQueue.splice(0, eventLogQueue.length - EVENT_LOG_MAX);
  };
  // The engine's lines for the player that aren't warnings (which MIDI input a midi() found).
  engine.post = (text) => {
    eventLogQueue.push(text);
    if (eventLogQueue.length > EVENT_LOG_MAX) eventLogQueue.splice(0, eventLogQueue.length - EVENT_LOG_MAX);
  };
  // audio("kick")/.midi("kick") reference other tracks by label inside engine-call arguments;
  // the wrapper turns those into engine track ids on the way down (see MappedEngine._trackRef).
  // A reference from inside a deck resolves within that deck first - deck b's audio("kick")
  // means deck b's kick - then falls back to the plain label: a deliberate cross-deck
  // reference, or a name no eval has seen (passed through for the engine to shrug at).
  mappedEngine.setTrackResolver((label, callerTid) => {
    const caller = callerTid ? trackLabels.get(callerTid) : null;
    const at = caller ? caller.indexOf(':') : -1;
    if (at > 0) {
      const scoped = routableTrack(caller.slice(0, at + 1) + label);
      if (scoped) return scoped;
    }
    return routableTrack(label) ?? label;
  });
  // Captured plugin programs live in the blob store, not in the code (see blobs.js), so what the
  // scheduler hands the engine is usually a "@id" handle. This is the one place it is turned back
  // into a program.
  engine.setStateResolver((id) => blobs.getBlob(id));
  // Born paused at cycle 0: the clock only advances while something is playing (first eval
  // starts it, /api/stop freezes it back at 0). Survives engine restarts, hence the guard.
  if (!transport) transport = new patternCore.Transport(() => engine.getTime(), { cps: DEFAULT_CPS, paused: true });
  transport.onStateChange = (kind) => {
    syncEngineClock(kind); // start/stop/rebase reach the MIDI clock
    // ...and the session, which is what makes a DAW follow poptart's play button. A phase move
    // ('rebase') is not a transport change - nothing to say about it.
    if (kind === 'start') linkPushPlaying(true);
    else if (kind === 'stop') linkPushPlaying(false);
  };
  for (const d of ['a', 'b']) {
    if (!deckClocks[d]) deckClocks[d] = new patternCore.DeckClock(transport);
    // A deck's clock moving on its own account - a nudge, a bend, its own tempo, a jog. Riding
    // the room it says nothing: the room's hooks below speak for every clock on it.
    deckClocks[d].onCpsChange = () => {
      syncVstTransport();
      if (d === songFollow.deck) clockFollowSong();
      mixNotify();
    };
    deckClocks[d].onStateChange = (kind) => {
      syncEngineClock(kind);
      mixNotify();
    };
  }
  transport.onCpsChange = () => {
    // The clock moved for a reason of poptart's own (an eval, a migration, a record taking the
    // grid): the session follows. A peer's own tempo arriving is excluded, or the two would push
    // each other back and forth forever.
    if (!applyingLinkTempo) linkPushTempo(transport.cps * 240);
    syncVstTransport();
    // Rate-locked songs ride the clock: every ramp step re-derives rate = master/native (with
    // a model rebase, so the mirrored playhead stays exact) - see songApplyRate.
    for (const d of ['a', 'b']) if (songDecks[d]?.sync && songDecks[d]?.bpm) songApplyRate(d);
    mixNotify(); // a tempo ramp's every step reaches the strip's readout live
  };
  syncVstTransport(); // a fresh sclang needs the surviving transport's tempo, not 120
  applyMidiClockSetting();
  applyMixFeedbackSetting();
  // Live CC events (forwarded from sclang once MIDI is enabled) feed pattern-core's
  // live-value store - what a Tier-1 midicc() signal samples.
  // The header's capture keeps each live source's movement as it arrives, in engine time, and
  // files it on a deck's clock when asked (pattern-core's motion.mjs). A stopped deck has no
  // position for a move to land on.
  patternCore.setMotionClock({
    // No engine (a restart for a new audio device): no time, and every reader skips the moment.
    now: () => (engine ? engine.getTime() : NaN),
    cycleAt: (deck, sec) => {
      const c = clockOf(deck);
      return c.paused ? null : c.cycleAt(sec);
    },
  });
  engine.onMidiIn = (device, channel, num, value, kind) => {
    if (handleMixMidi(device, channel, num, value, kind)) return; // a desk control is the desk's alone
    // Notes reach Node for the desk's learned buttons; a midicc() signal samples ccs, and a
    // note number fed into that store would collide with the cc of the same number.
    if (kind === 'cc') patternCore.feedMidiCC(device, channel, num, value);
    // ...and a key or pad to the controls in the code bound to one (see pattern-core's widget-midi.mjs).
    else if (kind === 'note') patternCore.feedMidiNote(device, channel, num, value);
  };
  // Learned desk knobs must work without any midicc() in the song to enable MIDI for them.
  if (Object.keys(settings.mixMidi ?? {}).length || (settings.trackMidi ?? []).length) engine.enableMidi();
  // Live OSC messages (forwarded from sclang once the input port is open) feed pattern-core's
  // live-value store - what a Tier-1 osc() signal samples.
  const oscSeen = new Set();
  engine.onOscIn = (address, args) => {
    // Said once per address: the line that says a controller IS reaching poptart - the thing to
    // look for when a fader does nothing (its sclang sibling is the "osc ... ->" binding line).
    if (!oscSeen.has(address)) {
      oscSeen.add(address);
      console.log(`[poptart] osc: receiving ${address} (${args.length} value${args.length === 1 ? '' : 's'})`);
    }
    patternCore.feedOsc(address, args);
  };
  // Live note edges from midikeys() routes - logged for the MIDI recorder and the roll's capture.
  engine.onMidiNoteIn = (trackId, note, vel, isOn) => handleMidiNoteIn(trackLabel(trackId), note, vel, isOn);
  // ...and the notes a pads() hit played on a track, the same way (see pattern-core's pads.mjs).
  patternCore.onPadPlayed((label, ev) => pushLiveEvent(label, liveEventOfPad(ev)));
  // The lights of the controls bound to a controller's notes, sent back to that controller - on its
  // own output, whatever the desk's talk-back is set to (see pattern-core's widget-lights.mjs).
  // One for the server's life: it sends through whichever engine is up.
  widgetLights ??= patternCore.createWidgetLights((device, list) => {
    try { engine?.midiOutTo?.(device, list.map(([ch, num, vel]) => ['note', ch - 1, num, vel])); } catch { /* engine between restarts */ }
  }, {
    // A controller that takes exact colors is sent them in its own message (see controller-modes.mjs).
    sendSysex: (device, bytes) => { try { engine?.midiSysexTo?.(device, bytes); } catch { /* engine between restarts */ } },
    // Focus lights the controllers in their programmer mode now (see grid-focus.mjs).
    focusDevices: () => controllerModes?.switched ?? [],
    // A driven controller's pads, for the engine's MIDI input to play as keys (see widget-lights.mjs's padKeysFor).
    padKeys: (device, state) => engine?.setPadKeys?.(device, state?.track ?? '', state?.table ?? null),
    // The schedulers' clock, and how long after a note's time it is heard (see widget-lights.mjs).
    now: () => engine?.getTime() ?? Date.now() / 1000,
    latency: () => engine?.outputLatency?.() ?? 0,
  });
  // The rings of a knob controller show the controls its knobs are mapped to in performance mode, sent on
  // the controller's own output (see pattern-core's knob-lights.mjs). One for the server's life.
  knobLights ??= patternCore.createKnobLights((device, list) => {
    try { engine?.midiOutTo?.(device, list); } catch { /* engine between restarts */ }
  }, { outputs: async () => (engine ? (await engine.getMidiDestinations()) ?? [] : []) });
  // Performance mode on or off, and the open track: told to every editor as either changes.
  stopPerformanceWatch ??= patternCore.watchPerformance((state) => patternCore.toWidgetEditors({ type: 'performanceTrack', ...state }));
  // Plugin-GUI knob gestures - what conf capture writes into the code.
  engine.onParamAutomated = (trackId, slot, name, index, value) => handleParamAutomated(trackLabel(trackId), slot, name, index, value);
  // Any edit inside a plugin's own window - what auto-pin captures back into the code.
  engine.onPluginEdited = (trackId, slot) => handlePluginEdited(trackLabel(trackId), slot);
  // How full the audio server is, every few seconds (see the status gauge in poptart.scd). Held
  // rather than queued: only the latest reading means anything, and the editor polls for it.
  engine.onServerLoad = (load) => { serverLoad = { ...load, at: Date.now() }; };
  // ⌘↵ / ⌘. typed into a plugin's own window - the browser never sees those keys, so the page is
  // told to run them (see broadcastHotkey).
  engine.onHotkey = broadcastHotkey;

  // The plugin scan, as one logged operation rather than a wall of per-plugin lines (those go to
  // the engine log file - see osc-engine's engine-log.js). Only the transitions are worth a
  // console line; the editor shows the running count, which it gets from /api/status.
  scanPhase = null;
  engine.onScanState = (s) => {
    if (s.phase === scanPhase) return;
    scanPhase = s.phase;
    if (s.phase === 'scanning') {
      // eslint-disable-next-line no-console
      console.log(
        `[poptart] scanning plugins${s.total ? ` (${s.total} to probe)` : ''} - .synth()/.fx() names ` +
          'cannot resolve until this finishes; everything else works meanwhile',
      );
    } else if (s.phase === 'done') {
      // eslint-disable-next-line no-console
      console.log(
        `[poptart] plugin scan finished: ${s.found ?? 0} plugin(s) known, ${s.probed} probed in ` +
          `${Math.round(s.elapsedMs / 1000)}s`,
      );
    }
  };
  // Peak level of a track tapped for recording - what the record panel's meter draws.
  engine.onRecLevel = (trackId, left, right) => handleRecLevel(trackLabel(trackId), left, right);
  // A song player's actual playhead, ~2/sec - the drift servo's measurement (songs phase 4).
  engine.onSongPos = handleSongPos;
  // Mixer monitoring feeds (per-track levels + band frames) - what the mixer modal draws.
  engine.onMixLevel = (key, peakL, rmsL, peakR, rmsR) => handleMixLevel(trackLabel(key), peakL, rmsL, peakR, rmsR);
  engine.onMixSpec = (key, values) => handleMixSpec(trackLabel(key), values); // "*" (master) has no label and passes through
  // The strip's channel meters (see deckLevelNotify): fold each ~20/sec reply to one
  // conservative mono figure per deck and push over the desk SSE stream, carrying whichever
  // band reading came with it.
  engine.onMasterLevel = masterLevelTake;
  engine.onDeckLevel = (deck, peakL, rmsL, peakR, rmsR) => {
    const d = deck === 1 ? 'b' : 'a';
    deckLevels[d] = {
      p: Math.max(peakL, peakR),
      r: Math.max(rmsL, rmsR),
      b: deckBands[d],
      // When the sound it measured played, on the engine's clock (the wall clock here): each
      // reply covers the DECK_METER_MS before it, so the middle of that. Stamped on arrival, ahead
      // of the coalescing below, so the strip places it by this rather than by when it lands.
      t: Date.now() / 1000 - DECK_METER_MS / 2000,
    };
    deckLevelNotify();
    mixFeedbackLevels(); // ...and out to the surface's own meters, if one is listening
  };
  // ...and the band energies behind each frame's color. Held rather than framed: they arrive as
  // their own reply, and the level is what decides when a frame goes out.
  engine.onDeckBands = (deck, low, mid, high) => {
    deckBands[deck === 1 ? 'b' : 'a'] = deckBandShare(low, mid, high);
  };
  // An engine restart mid-DJ-session: the strip's SSE clients are still connected (EventSource
  // rides out the gap), so the fresh engine's readers must be re-armed here.
  if (mixEventClients.size) engine.deckMeters(true);
  // The headphone knobs are the listener's, not the engine's: a fresh one gets them back.
  engine.setHeadphones(headphones.level, headphones.mix);
  // ...and the song's character, which a fresh engine starts without.
  sentCharacter = null;
  applyCharacter(decks.a.character);
  // Which input channels input() can address, and what a device-relative input("name", n) resolves
  // against. Only the booted device has any, so this is re-fed on every start (a device change is
  // an engine restart) - a pattern written before the change picks up the new offsets on re-eval.
  bootedInputLayout = readInputLayout();
  patternCore.setAudioInputLayout(bootedInputLayout);
  // A fresh engine knows no named packs; the registry (buffer + prebake) is still standing.
  syncSamplePacks();
}

// The booted device's input channels, split per subdevice when it's an aggregate - which is what
// makes input("Scarlett", 1) resolve to the right absolute channel across several interfaces. The
// order is read back from CoreAudio rather than assumed, and only ACTIVE subdevices are counted,
// since an unplugged one contributes no channels and renumbers everything after it.
//
// This is the LIVE read. Everything user-facing goes through audioInputLayout() below, which is
// the layout the running engine booted with.
function readInputLayout() {
  if (!activeAudioDevice || !activeAudioDevice.inChannels) return [];
  const layout = audioDevices.deviceLayout(activeAudioDevice.uid);
  const subs = (layout?.subDevices ?? []).filter((d) => d.inChannels > 0);
  if (layout?.missing?.length) {
    // eslint-disable-next-line no-console
    console.warn(`[poptart] the audio device is missing ${layout.missing.length} configured `
      + 'sub-device(s) - input() channel numbers have shifted accordingly');
  }
  if (!subs.length) return [{ name: activeAudioDevice.name, inChannels: activeAudioDevice.inChannels }];
  return subs.map((d) => ({ name: d.name, inChannels: d.inChannels }));
}

function audioInputLayout() {
  return bootedInputLayout.map((d) => ({ ...d }));
}

async function init() {
  patternCore = await import('@poptart/pattern-core');
  patternCore.setControllerPlatform(process.platform); // Windows names a controller's interfaces its own way
  // The code view mixer's controls learned on a controller (see POST /api/mixer/midi).
  patternCore.setTrackBindings(settings.trackMidi ?? []);
  extendStringPrototype(patternCore);
  // The devices' ranges and curves, for values written in their units ("3x", "800hz").
  patternCore.registerDeviceParams(nativeDevices());
  // Sig#log() event lines go to the browser, not this terminal: the editor drains the queue on
  // its existing 500ms poll (see POST /api/pluginEdits) and prints each line in the developer
  // console (a plain string never reaches the status line - see client.js's logLine). Livecoding
  // happens in the browser, so that's where a debug line is actually read - and the server's
  // stdout stays a log of the server.
  patternCore.setEventLogger((line) => {
    eventLogQueue.push(line);
    if (eventLogQueue.length > EVENT_LOG_MAX) eventLogQueue.splice(0, eventLogQueue.length - EVENT_LOG_MAX);
  });
  // Userland warnings ride the same queue for the same reason: a pattern that asks for something
  // that no longer exists keeps playing (see pattern-core's "Warnings, not exceptions"), so the
  // only way the player learns about it is a warning on the status line they're already watching.
  // A warning given while a block's builders run says where in the buffer (see eval-errors.mjs).
  patternCore.setPatternWarn((line, where) => {
    eventLogQueue.push(where ? { level: 'warn', text: patternCore.withPosition(line, where), where } : { level: 'warn', text: line });
    if (eventLogQueue.length > EVENT_LOG_MAX) eventLogQueue.splice(0, eventLogQueue.length - EVENT_LOG_MAX);
  });
  installClipsResolver(); // how a clips() track reads its own row of the arrangement, from now on
  // First-run setup: SC detection, VSTPlugin auto-install, preflight warnings (see
  // PACKAGING.md Stage 1). Logs what it finds; never throws, never blocks the boot -
  // loadEngine()'s own diagnostics remain the backstop if something is still wrong.
  await require('@poptart/osc-engine/setup').runSetup();
  engine = await loadEngine();
  if (!engine && engineErrorCode === 'BOOT_TIMEOUT') {
    // Once, and only for a timeout. Setup runs again first, because the cause of the one such
    // failure seen in the wild was upstream of the engine entirely: VSTPlugin's download dropped
    // mid-transfer, setup warned and carried on, and sclang then stopped silently on the missing
    // class - a minute of nothing, and a second launch that worked because the download did.
    // Re-running setup is what makes this retry more than a second identical wait.
    // eslint-disable-next-line no-console
    console.warn('[poptart] the audio engine did not come up in time - checking its dependencies and trying once more');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await require('@poptart/osc-engine/setup').runSetup();
    engine = await loadEngine();
  }
  if (engine) wireEngine();
  runPrebake(); // once, after builders + transport exist and before the first eval
  // The Link peer is its own process and has nothing to do with the audio engine, so it is
  // started here rather than in wireEngine() - an engine restart leaves the session alone.
  if (settings.link) {
    try {
      applyLinkSetting(true);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[poptart] link: ${err.message}`);
    }
  }
}

// Let mini-notation strings be used directly as patterns in
// evaluated code - `"0 0.5 1 0.3".gte(0.5)`, `"0 3 5".add(12)`, `"200 800".range(...)`. Each
// method wraps the string in mini() and delegates. This deliberately shadows the dead Annex-B
// legacy String methods where names collide (.sub's "<sub>…</sub>" wrapper, nothing of value).
function extendStringPrototype(core) {
  const METHODS = [
    'add', 'sub', 'mul', 'div', 'mod', 'round', 'abs', 'floor', 'ceil', 'clamp',
    'gte', 'gt', 'lte', 'lt', 'eq', 'neq', 'when', 'hold', 'seg', 'segment', 'scale', 'range', 'synth', 'fx', 'param',
    'gain', 'postgain', 'pan', 'o', 'vel', 'clip', 'as', 'sc', 'env',
  ];
  // The binops are getters on Sig (so `.add.in(x)` reads as it does on a pattern) and are
  // mirrored as getters here too.
  const MODAL = new Set(['add', 'sub', 'mul', 'div', 'mod', 'gte', 'gt', 'lte', 'lt', 'eq', 'neq']);
  for (const m of METHODS) {
    if (MODAL.has(m)) {
      Object.defineProperty(String.prototype, m, {
        configurable: true,
        enumerable: false,
        get() {
          return core.mini(String(this))[m];
        },
      });
      continue;
    }
    Object.defineProperty(String.prototype, m, {
      configurable: true,
      writable: true,
      enumerable: false,
      value(...args) {
        return core.mini(String(this))[m](...args);
      },
    });
  }
  builtinSigMethods = new Set(Object.getOwnPropertyNames(core.Sig.prototype));
}

// Names on Signal's prototype when the server booted - anything beyond these was added from
// userland (`Signal.prototype.co = ...`) and gets mirrored onto strings too, below.
let builtinSigMethods = null;

// Userland language extensions work on bare mini strings exactly like the built-in methods:
// after each evaluated block, any method newly added to Signal.prototype is mirrored onto
// String.prototype with the same mini()-wrapping shim - unless strings already have that name
// (never shadow a real String method like .slice()/.at()).
function syncUserStringMethods() {
  for (const m of Object.getOwnPropertyNames(patternCore.Sig.prototype)) {
    if (builtinSigMethods.has(m) || m in String.prototype) continue;
    if (typeof patternCore.Sig.prototype[m] !== 'function') continue;
    Object.defineProperty(String.prototype, m, {
      configurable: true,
      writable: true,
      enumerable: false,
      value(...args) {
        return patternCore.mini(String(this))[m](...args);
      },
    });
  }
}

const BUILDER_NAMES = ['Signal', 'n', 'note', 'mini', 's', 'se', 'sr', 'sp', 'say', 'synth', 'sine', 'saw', 'isaw', 'tri', 'square', 'rand', 'perlin', 'lfo', 'env', 'dur', 'midicc', 'midikeys', 'osc', 'macro', 'choose', 'cat', 'seq', 'irand', 'midi', 'audio', 'input', 'group', 'copy', 'pcopy', 'pianoroll', 'clips', 'auto',
  // Every control method also as a top-level control builder - speed("-1"), begin(0.5), clip(2) -
  // so a combinator can aim at one channel of a pattern it was handed: x.mul(speed("-1")).
  'i', 'begin', 'end', 'loop', 'loopwrap', 'loopdir', 'speed', 'flip', 'stretch', 'stretchmode', 'fit', 'fitmode', 'slice', 'splice', 'splicemode', 'attack', 'decay', 'sustain', 'release', 'att', 'dec', 'sus', 'rel', 'envscale', 'grain', 'vel', 'clip', 'slide', 'octave', 'nudge', 'swing', 'swinggrid', 'swingvel',
  // The binops as top-level builders - a layer piece's own verb: .set(note(30), add(note(12)))
  // pins one voice and transposes the other.
  'add', 'sub', 'mul', 'div', 'mod', 'set',
  // Structure-giving transforms at the head of a chain, on the default note: struct("1 ~ 1 1").s("bd").
  'struct', 'hold', 'seg', 'segment', 'chord', 'euclid',
  // The editor's inline widgets: controls drawn in the code, and the displays of the master output
  // (a display ON a pattern is a method). See pattern-core's widgets.mjs.
  'slider', 'knob', 'toggle', 'button', 'xy', 'pads', 'steps', 'sliders', 'matrix', 'kit', 'shiftreg', 'acid', 'switcher', 'scope', 'spectrum', 'waveform', 'imager', 'meter', 'punchcard', 'chroma',
  // Pure music-theory helpers (not signal builders, but handy when writing your own): note-name
  // -> MIDI, scale-degree -> MIDI, and the raw {rootMidi, intervals} of a scale name. Exposed by
  // name so a custom `Signal.prototype.chord = ...` can call them. Real in the browser prebake too
  // (see client.js), so they behave the same in patterns, setup blocks, and hotkey handlers.
  'noteToMidi', 'degreeToMidi', 'parseScaleName'];

// Builders the EDITOR writes and nobody types: the definition calls behind a drawn roll, an LFO
// shape, a captured plugin preset or a hand-picked sample pack. Bound so the buffer they are
// written into evaluates, but deliberately kept out of
// BUILDER_NAMES - which is what drives autocomplete and the docs - so the plain names `roll` and
// `shape` stay free for whatever they should mean to a person later. See the underscore in
// pattern-core: these are the editor's own calls, not part of the language.
const INTERNAL_BUILDERS = ['_roll', '_shape', '_preset', '_pack', '_slices', '_auto', '_groove', '_arrange', '_input', '_display', '_at'];

// The Macros panel's knobs, pre-bound as ready-made signals: `macro1`..`macro8` in evaluated
// code are `macro(1)`..`macro(8)`, so a knob can be dropped straight into a control -
// param("Filter 1 Freq", macro1.range(200, 4000)). Built lazily: patternCore is a dynamic
// import and isn't loaded yet when this module's top level runs.
function macroSigNames() {
  return Array.from({ length: patternCore.MACRO_COUNT }, (_, i) => `macro${i + 1}`);
}

// What a `setbpm(...)` block evaluates to - lets /api/evaluate tell tempo-only blocks apart
// from actual patterns (blocks must otherwise evaluate to a Sig).
const TEMPO_BLOCK = Object.freeze({ poptartTempoBlock: true });

// setbpm is global (there's one transport), so it's a server-provided builder rather than a
// pattern-core export. Accepts a number or any signal - "120 140", sine(0.05).range(100, 160)...
function setbpm(value) {
  if (!transport) throw new Error(engineError ?? 'engine not loaded');
  transport.setBpm(typeof value === 'string' ? patternCore.mini(value) : value);
  return TEMPO_BLOCK;
}

// The setscale equivalent of TEMPO_BLOCK.
const SCALE_BLOCK = Object.freeze({ poptartScaleBlock: true });

// setscale sets the buffer's key, which every `.sc()` then reads (see pattern-core's notes.mjs).
// Global like setbpm - a patch is in one key at a time - and HOISTED by /api/evaluate below, so
// the LAST setscale in the buffer is the key the whole buffer plays in, patterns written above it
// included. That's the point: re-keying a patch mid-set is one edit wherever you make it, not an
// edit that only takes effect downwards. Like the tempo, it persists until something changes it.
function setscale(name) {
  patternCore.setGlobalScale(name);
  return SCALE_BLOCK;
}

// Scala tuning files a buffer names ("c3 mytuning.scl" in a setscale or .scale), read and registered
// before the buffer is evaluated, since a pattern resolves its scale synchronously as it is built.
// A name is a path - absolute, ~/..., or relative to the tunings folder in poptart's home -
// referenced where it lives, never copied. Read again only when the file changes.
const TUNINGS_DIR = process.env.POPTART_TUNINGS_DIR || path.join(poptartHome(), 'tunings');
const tuningFiles = new Map(); // name as written -> { file, mtimeMs }
function registerBufferTunings(code) {
  // The lookbehind starts a match only at the beginning of a token: without it every position of a
  // long token (a preset blob) restarts the scan, which takes quadratic time.
  const names = new Set(String(code).match(/(?<![^\s"'`:])[^\s"'`:]+\.scl\b/gi) ?? []);
  for (const name of names) {
    const file = name.startsWith('~/') ? path.join(os.homedir(), name.slice(2))
      : path.isAbsolute(name) ? name : path.join(TUNINGS_DIR, name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      console.warn(`[poptart] tuning "${name}" not found - looked for ${file}`);
      continue;
    }
    const seen = tuningFiles.get(name);
    if (seen && seen.file === file && seen.mtimeMs === stat.mtimeMs) continue;
    try {
      patternCore.registerTuning(name, fs.readFileSync(file, 'utf8'));
      tuningFiles.set(name, { file, mtimeMs: stat.mtimeMs });
    } catch (err) {
      console.warn(`[poptart] tuning "${name}" could not be read: ${err.message}`);
    }
  }
}

// The setgroove equivalent of TEMPO_BLOCK.
const GROOVE_BLOCK = Object.freeze({ poptartGrooveBlock: true });

// The session groove as the EDITOR needs it: the shape as it was written, plus the depth. The
// reference itself is no use over the wire - a patterned one carries a signal - and the text is
// what the groove control shows and rewrites (see client.js's setgroove line).
const grooveReport = (entry) => (entry ? { shape: entry.text, depth: entry.depth } : null);

// setgroove sets the buffer's FEEL - the groove every track plays by where it sets no swing of its
// own (see pattern-core's groove.mjs). Global and hoisted exactly as setscale is, and for the same
// reason: a document has one feel at a time, and changing it is one edit wherever you make it.
function setgroove(shape, depth) {
  patternCore.setGlobalGroove(shape, depth === undefined ? 1 : depth);
  return GROOVE_BLOCK;
}

// samples("user/repo") reads sample packs in from a repository, and that is the browser build's
// (public/web/remote-packs.mjs): the desktop's packs are folders in the samples folder. Bound here
// all the same, so a pattern written in the browser opens and plays on the desktop with one line
// in the console instead of an error.
function samples(source, _prefix) {
  eventLogQueue.push({ level: 'warn', text: `[samples] samples(${JSON.stringify(String(source ?? ''))}) reads packs in the browser build only - on the desktop a pack is a folder in the samples folder` });
}

// The builders the HOST provides (as opposed to pattern-core's), bound alongside BUILDER_NAMES in
// every evaluated block. Read out of this source by api-docs.test.js, so adding one here is what
// makes the editor's reference cover it.
// The setgroove equivalent for character().
const CHARACTER_BLOCK = Object.freeze({ poptartCharacterBlock: true });

// character() sets the song's CHARACTER - the voices' drift and spread and the finish on the output
// (see pattern-core's character.mjs). Global and hoisted exactly as setgroove is: one per document,
// the last one in the buffer wins, and a buffer without one is off.
function character(...args) {
  patternCore.setGlobalCharacter(...args);
  return CHARACTER_BLOCK;
}

// What the engine was last told, as JSON, so an evaluation that leaves the character as it was
// sends nothing. Null after an engine (re)start: a fresh engine is told again.
let sentCharacter = null;

/** Hands the main deck's character to the engine: the resolved settings, or every knob off. */
function applyCharacter(settings) {
  const s = settings ?? patternCore.CHARACTER_OFF;
  const json = JSON.stringify(s);
  if (json === sentCharacter || !mappedEngine) return;
  sentCharacter = json;
  try {
    mappedEngine.setCharacter({ ...s });
  } catch (err) {
    console.warn(`[poptart] character() could not reach the engine: ${err.message}`);
  }
}

const HOST_BUILDERS = { setbpm, setscale, setgroove, character, samples };


// Each deck's song clock (pattern-core's ArrangeClock): transport cycle -> arrangement position,
// with the loop regions' wraps and releases recorded in it. Built by the arrangement pass of
// /api/evaluate and KEPT across evals whose regions are unchanged, so editing a clip mid-song
// doesn't forget which loop the playhead is in; an eval that changes the regions builds the new
// clock where the old one stands (ArrangeClock#rebuilt). Null while the deck has no arrangement.
const arrangeClocks = { a: null, b: null };

// Whether each deck's arrangement loop regions are armed AT ALL - the DJ decks' loop toggle
// (/api/arrangeLoops, the deck head's loop button, the `loop` pad). Off, the song runs straight
// to its end and the deck stops there, the way an audio deck does; on again re-arms every
// region ahead of the playhead (ArrangeClock#setLoops). DJ mode opens with both OFF and leaving
// it puts them back on - outside a mix a fresh song looping over itself is the whole workflow.
//
// ...with one exception, and it is the whole reason the toggle has a default rather than a value:
// a song NOBODY HAS ARRANGED has no run-to-the-end to play. Its regions are one loop over its
// whole length (pattern-core's isWholeSongLoop) - what a fresh arrangement is seeded with, and
// what a track turned on and off by hand over a looping bed looks like forever - so switching
// that off would not make it play like a record, it would make it stop after eight bars at the
// end of something no one wrote an ending for. A deck holding one of those loops whatever the
// blanket default says (see deckLoopsDefault), and so does a deck with no arrangement AT ALL,
// which has nothing to gate it and loops by nature: the button says what the deck is doing.
const deckLoopsOn = { a: true, b: true };
// Whether the performer has set this deck's toggle BY HAND, which pins it - the arrangement gets
// to choose the opening position, and then stops choosing. Cleared when a deck takes a new song
// (/api/mix/clear, eject, complete): the next song decides for itself.
const deckLoopsPinned = { a: false, b: false };

/**
 * The toggle's resting position for a deck about to play `regions` (null: no arrangement at all).
 * `on` is what was asked for, and the answer only ever differs by coming back ON: an unarranged
 * song loops, and nothing about being in a mix changes that.
 */
function deckLoopsDefault(deck, on, regions, end) {
  if (on !== false || deckLoopsPinned[deck]) return on !== false;
  return !regions || patternCore.isWholeSongLoop(regions, end);
}

function setDeckLoops(deck, on, { pinned = true } = {}) {
  const clock = arrangeClocks[deck];
  // `clock.end` is the song's end in its OWN cycles, which is what the regions are measured in -
  // endCycle() is a transport reading and says nothing about how long the song is.
  if (!pinned) on = deckLoopsDefault(deck, on, clock ? clock.regions : null, clock ? clock.end : 0);
  // A DEFAULT being applied is the one moment the arrangement gets to choose, so it releases an
  // earlier pin as well as declining to set one.
  deckLoopsPinned[deck] = pinned;
  deckLoopsOn[deck] = on !== false;
  if (clock) {
    const cycle = transport && engine && !transport.paused ? clockOf(deck).cycleAt(engine.getTime()) : 0;
    clock.setLoops(deckLoopsOn[deck], cycle);
  }
  mixNotify();
  return deckLoopsOn[deck];
}

/** Is any of this deck's pattern tracks playing? */
function deckRunning(deck) {
  return [...schedulers].some(([key, sch]) => deckOfKey(key) === deck && sch.running);
}

// The end of a deck's arrangement. A song runs from bar 0 to the end of its last clip, and only a
// loop region keeps it from getting there (see pattern-core's arrange.mjs), so a deck that arrives
// stops - the same stop the editor's Cmd+. asks for, which leaves whatever is sounding to ring out
// and, with nothing else playing, takes the clock back to the top. Read off the clock rather than
// timed: a tempo change or a released region moves the end, and a poll has nothing to re-arm.
const ARRANGE_END_POLL_MS = 50;

/** Has this deck's playback run off the end of its arrangement? */
function arrangeEnded(deck) {
  const clock = arrangeClocks[deck];
  if (!clock || !engine || !transport || transport.paused || !deckRunning(deck)) return false;
  const end = clock.endCycle();
  return end != null && clockOf(deck).cycleAt(engine.getTime()) >= end;
}

function arrangeEndWatch() {
  for (const deck of ['a', 'b']) {
    if (!arrangeEnded(deck)) continue;
    stopPlayback(deck);
  }
}
setInterval(arrangeEndWatch, ARRANGE_END_POLL_MS).unref();

/**
 * Stop playback: one deck's (DJ mode's per-pane Cmd+., or a deck reaching the end of its
 * arrangement) or, with no deck named, everything. A deck's schedulers stop, its tracks stay warm,
 * and the shared clock keeps running for the other deck. Only when nothing is left playing
 * anywhere does it fall through to the full stop - so stopping the last playing deck behaves
 * exactly like a normal stop. Returns the /api/stop body: `transport` is null when the clock ran
 * on for the other deck.
 */
function stopPlayback(deck = null, { hush = false } = {}) {
  // A deck's song pauses where it stands (a stop is not an unload - play resumes from here).
  const pauseSong = (d) => {
    if (!songDecks[d]) return;
    songDecks[d].cueHeld = false; // a stop under a held cue wins; the release finds nothing to undo
    songPause(d);
  };
  if (deck) {
    for (const [key, sch] of schedulers) if (deckOfKey(key) === deck) sch.stop();
    // A plain stop lets everything ring out, and that is deliberate - a show's last notes, a long
    // tail, a top loop running on. An AUDITION is the one case where it is wrong: a preview you
    // have let go of and can still hear is not a preview, and on a livecoded deck the lookahead
    // alone keeps it sounding for a beat or two after the finger is up. So the cue release asks
    // for the voices as well (see the livecode cue in client.js).
    if (hush) {
      for (const key of schedulers.keys()) {
        if (deckOfKey(key) !== deck) continue;
        try { mappedEngine.hush(engineTrack(key)); } catch { /* engine between restarts */ }
      }
    }
    pauseSong(deck);
    deckLiveRelease(deck); // a nudge still held when the deck stops is let go with it
    for (const id of [...kbHeld.keys()]) if (deckOfKey(id) === deck) releaseKbNotes(id);
    const otherPlaying = [...schedulers].some(([key, sch]) => deckOfKey(key) !== deck && sch.running)
      || ['a', 'b'].some((d) => d !== deck && songDecks[d]?.playing);
    if (otherPlaying) {
      mixNotify(); // the paused song's pane must hear playing:false, or its playhead sweeps on
      return { deck, transport: null };
    }
  }
  for (const sch of schedulers.values()) sch.stop();
  for (const d of ['a', 'b']) pauseSong(d);
  // Release any live-keyboard notes still held so nothing rings through the stop.
  for (const id of [...kbHeld.keys()]) releaseKbNotes(id);
  // Reset the shared clock to cycle 0 and freeze it - the next eval starts from the top. The
  // live note log counts in that clock's cycles, so it goes too.
  transport?.stop();
  for (const d of ['a', 'b']) deckLiveRelease(d);
  clearLiveLog();
  for (const d of ['a', 'b']) arrangeClocks[d]?.reset(); // back to the top, every loop armed
  // Now that nothing is playing, any plugin edit held back during the performance is free to
  // capture (the suspension it costs has nothing left to interrupt).
  flushPluginCaptures();
  mixNotify(); // both decks' songs just paused - the panes' playheads follow the SSE frame
  return { transport: transport?.snapshot() ?? null, deckTransport: deckClockBody() };
}

// Each deck's painted clips, kept for the same reason and read the same lazily: a clips() head
// (see signal.mjs) asks for its own row's clips as each cycle is built, so the rolls painted along
// a track's row are heard without the pattern being rebuilt. Null while the deck has no
// arrangement at all, which is what tells a clips() track "nothing painted yet" from "an emptied
// row" - the first is worth a line, the second is deliberate silence.
const arrangeClips = { a: null, b: null };

/** Every clip the buffer's `_arrange(...)` definitions carry, or null when it has none at all. */
function arrangementClipsOf(evaluated) {
  const found = evaluated.map((b) => b.sig).filter((v) => v?.poptartArrangeBlock);
  return found.length ? found.flatMap((a) => a.clips) : null;
}

// Installed once: how a clips() head finds what is painted on its row. Set up here rather than in
// the evaluation pass because resolution is LAZY - the head asks at cycle-build time, which is
// mostly between evaluations, and a resolver torn down after each eval would leave every clips()
// track silent the moment its evaluation finished.
//
// Asked several times per cycle per clips() track (the join walks ahead to see where a ringing
// note is taken over), so each row's answer is kept until the arrangement itself changes - which
// is one identity check, since an evaluation replaces the array wholesale. No clock here: a head
// is asked in song positions already (see the Scheduler's setSongClock and highlightGrid).
function installClipsResolver() {
  const NONE = { clips: [], arranged: false };
  const memo = { a: { src: null, rows: new Map() }, b: { src: null, rows: new Map() } };
  patternCore.setClipsResolver((deck, label) => {
    const d = deck === 'b' ? 'b' : 'a';
    const painted = arrangeClips[d];
    if (!painted) return NONE; // no arrangement in this deck's buffer at all
    if (memo[d].src !== painted) memo[d] = { src: painted, rows: new Map() };
    let row = memo[d].rows.get(label);
    if (!row) {
      row = { clips: patternCore.clipsOfLabel(painted, label), arranged: true };
      memo[d].rows.set(label, row);
    }
    return row;
  });
}

// One block of editor code (see labels.mjs) -> its value, evaluated with the builders in
// scope. Evaluated via direct eval rather than wrapping the code in `return (...)` so a block
// may contain *statements*, not just one expression. eval's completion value (the last
// statement's value) is the block's result, so plain single-expression blocks behave exactly
// as before.
//
// The `label: pattern` paradigm is only for code that emits audio - a block may instead just
// declare things (`const kb = midikeys("Twister")` on an unlabeled line) and its top-level
// bindings stay visible to every block below it in the buffer. That sharing needs two tricks,
// because const/let declared inside a direct eval are scoped to that eval alone: top-level
// declarations are rewritten to `var` (which hoists into the wrapper function, where the
// harvest object literal can read it), and the harvested values are re-injected as extra
// parameters into each later block's wrapper. The typeof guard covers names the line-anchored
// regex picks up inside nested callbacks, which stay scoped there and never reach the wrapper.
// The prebake file is shared with the browser, which runs it too for its hotkeys/UI side (see
// runUserPrebake in client.js). Those browser-only calls - hotkey(), editor/repl, alert/prompt -
// have no meaning here, so we hand the evaluator harmless stubs rather than let them throw as
// ReferenceErrors. The pure utils (bjorklund/rotate/clamp) are real, since they're safe anywhere.
const PREBAKE_BROWSER_SHIMS = {
  hotkey: () => {},
  alert: () => {},
  prompt: (_msg, def) => def,
  log: (msg) => console.log(`[poptart] prebake log: ${msg}`),
  editor: new Proxy(() => '', { get: () => () => '', apply: () => '' }),
  get repl() { return this.editor; },
  clamp: (x, lo, hi) => Math.max(lo, Math.min(hi, x)),
  rotate: (arr, n) => {
    const len = arr.length;
    if (!len) return arr.slice();
    const k = ((n % len) + len) % len;
    return arr.slice(k).concat(arr.slice(0, k));
  },
  bjorklund: (pulses, steps) => {
    pulses = Math.max(0, Math.min(Math.floor(pulses), Math.floor(steps)));
    steps = Math.max(0, Math.floor(steps));
    if (steps === 0) return [];
    if (pulses === 0) return new Array(steps).fill(false);
    let groups = Array.from({ length: pulses }, () => [true]);
    let rem = Array.from({ length: steps - pulses }, () => [false]);
    while (rem.length > 1) {
      const n = Math.min(groups.length, rem.length);
      const ng = [], nr = [];
      for (let i = 0; i < n; i++) ng.push(groups[i].concat(rem[i]));
      if (groups.length > n) for (let i = n; i < groups.length; i++) nr.push(groups[i]);
      else for (let i = n; i < rem.length; i++) nr.push(rem[i]);
      groups = ng; rem = nr;
    }
    return groups.concat(rem).flat();
  },
};

/**
 * The error /api/evaluate throws for a block that failed: its message is the console line,
 * position first, and `where` (when the position is known) the buffer span the editor marks.
 * `detail` is the original stack, for the developer console only. The browser build makes the
 * same thing (public/web/evaluate.mjs's blockError).
 */
function blockError(err, ctx) {
  const { message, where } = patternCore.describeEvalError(err, ctx);
  const out = new Error(message);
  if (where) out.where = where;
  out.detail = err?.stack ?? String(err);
  return out;
}

function makeBlockEvaluator(defs = new Map(), hostBuilders = { ...HOST_BUILDERS }, { miniOff = [], deck = 'a', doc = null } = {}) {
  // defs: name -> value, accumulated down the buffer. Seeded from the prebake file so its
  // top-level bindings are in scope for every user block too (see runPrebake).
  const evalBlock = function evalBlock(code, locBase, label = null) {
    const declNames = [
      ...new Set([...code.matchAll(/^[ \t]*(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1])),
    ];
    // Playback-highlight source locations: when a document offset is given (a real editor block),
    // wrap pattern-position string literals in mini("…", ABS_OFFSET) so the emitted steps carry
    // document-absolute atom spans (see pattern-core/locations.mjs). Prebake/def blocks pass no
    // base and stay untagged. The wrapping only touches string literals inside expressions, so the
    // decl-name harvest above and the const/let->var rewrite below are unaffected. `miniOff` is the
    // buffer's `// mini-off` … `// mini-on` stretches (patternCore.miniOffRanges).
    // The rewritten block is registered under a name its stack frames carry, so an error inside it
    // can be traced back to the line and column typed (pattern-core's eval-errors.mjs).
    const { body, id } = patternCore.blockSource(code, locBase, { miniOff, label, deck, doc });
    const macroNames = macroSigNames();
    const baseNames = [...BUILDER_NAMES, ...INTERNAL_BUILDERS, ...macroNames, ...Object.keys(hostBuilders)].filter((n) => !defs.has(n)); // defs may shadow builders
    const baseValues = baseNames.map((n) => {
      if (n in hostBuilders) return hostBuilders[n];
      if (macroNames.includes(n)) return patternCore.macro(Number(n.slice(5)));
      return patternCore[n];
    });
    // Browser-only userland API stubs, minus anything a builder or a user def already provides.
    const shimNames = Object.keys(PREBAKE_BROWSER_SHIMS).filter((n) => !defs.has(n) && !baseNames.includes(n));
    const shimValues = shimNames.map((n) => PREBAKE_BROWSER_SHIMS[n]);
    const harvest = declNames
      .map((n) => `${JSON.stringify(n)}: (typeof ${n} === 'undefined' ? undefined : ${n})`)
      .join(', ');
    // eslint-disable-next-line no-new-func
    const build = new Function(
      ...baseNames,
      ...shimNames,
      ...defs.keys(),
      '__blockCode',
      `var __value = eval(__blockCode); return { __value: __value, __defs: { ${harvest} } };`,
    );
    let result;
    try {
      result = patternCore.withDeepStacks(() => build(...baseValues, ...shimValues, ...defs.values(), body));
    } catch (err) {
      throw patternCore.noteBlockFailure(err, id, acorn.parse);
    }
    const { __value, __defs } = result;
    for (const [n, v] of Object.entries(__defs)) if (v !== undefined) defs.set(n, v);
    syncUserStringMethods(); // the block may have extended Signal.prototype - strings follow
    return __value;
  };
  evalBlock.defs = defs;
  return evalBlock;
}

// ---------------------------------------------------------------------------------------------
// Prebake - a user-owned setup file (plus an optional prebake/ folder of files) evaluated once
// at load, before any pattern is played. It's for the setup you'd otherwise paste into every
// buffer: personal helpers, custom scales, Signal.prototype extensions. Plain .js under
// ~/.poptart so it's hand-editable like settings.json and the patterns folder.
//
// Blocks run as setup - their values are ignored (nothing auto-plays and the engine needn't even
// be up). What persists is the same two things a `$:` setup block leaves behind: Signal.prototype
// mutations (global) and top-level const/let/var bindings, which are harvested into prebakeDefs
// and seeded into every later /api/evaluate so `const kick = s("bd*4")` in prebake is usable by
// name in any pattern.
// ---------------------------------------------------------------------------------------------

const PREBAKE_FILE = process.env.POPTART_PREBAKE_FILE || path.join(poptartHome(), 'prebake.js');
const PREBAKE_DIR = process.env.POPTART_PREBAKE_DIR || path.join(poptartHome(), 'prebake');

let prebakeDefs = new Map(); // top-level bindings from the prebake sources, injected into every eval

// The prebake sources in run order: prebake.js first, then prebake/*.js by filename. Later files
// see earlier files' bindings (they share one evaluator), so numbered files impose an order.
function prebakeSources() {
  const sources = [];
  try {
    const code = fs.readFileSync(PREBAKE_FILE, 'utf8');
    if (code.trim()) sources.push({ name: 'prebake.js', code });
  } catch { /* no single-file prebake - fine */ }
  let names = [];
  try {
    names = fs.readdirSync(PREBAKE_DIR).filter((f) => f.endsWith('.js')).sort((a, b) => a.localeCompare(b));
  } catch { /* no prebake/ folder - fine */ }
  for (const f of names) {
    try {
      const code = fs.readFileSync(path.join(PREBAKE_DIR, f), 'utf8');
      if (code.trim()) sources.push({ name: `prebake/${f}`, code });
    } catch { /* unreadable entry - skip it */ }
  }
  return sources;
}

// Runs (or re-runs) all prebake sources into a fresh evaluator, replacing prebakeDefs with the
// result. Called once at startup and again whenever the browser saves the file, so an edit takes
// effect without a restart. Returns the list of per-block error messages (empty on success) for
// the save endpoint to hand back to the editor; a broken prebake never throws or blocks startup.
function runPrebake() {
  const sources = prebakeSources();
  const errors = [];
  const evalBlock = makeBlockEvaluator();
  // roll() definitions from prebake are a library shared by every patch, so they go to their own
  // layer: a buffer evaluation clears only its own rolls and leaves these standing. Re-running
  // prebake (the browser saved the file) replaces the layer wholesale, the same as prebakeDefs.
  patternCore.setRollLayer('prebake');
  patternCore.clearRolls('prebake');
  // The presets poptart's own devices ship (a Drum's snare), filed first so one the prebake
  // defines under the same name for the same device wins.
  for (const p of shippedPresets()) patternCore._preset(p.id, p.plugin, p.state);
  // A prebake can name .scl tunings too (a setscale there, or a helper's .scale) - read them before
  // it runs, as a buffer's are before an evaluation.
  for (const src of sources) registerBufferTunings(src.code);
  try {
    for (const src of sources) {
      for (const b of patternCore.splitLabeledBlocks(src.code)) {
        try {
          evalBlock(b.code); // value ignored - prebake is setup, not a track
        } catch (err) {
          const where = b.label && !b.label.startsWith('$') ? ` (${b.label})` : '';
          const msg = `${src.name}${where}: ${err.message ?? err}`;
          errors.push(msg);
          console.error(`[poptart] prebake ${msg}`);
        }
      }
    }
  } finally {
    patternCore.setRollLayer('buffer');
  }
  prebakeDefs = evalBlock.defs; // replaces the previous set - a cleared prebake clears its defs
  if (sources.length) {
    const defs = prebakeDefs.size ? `; defs: ${[...prebakeDefs.keys()].join(', ')}` : '';
    console.log(`[poptart] prebake ran ${sources.length} file(s)${defs}`);
  }
  syncSamplePacks(); // a _pack() in prebake is a library pack - the engine has to know its files
  // The prototype-collision baseline (see noteProtoOwnership): what Sig.prototype owns after
  // prebake - built-ins plus the prebake library - is nobody's; only what a buffer adds beyond
  // this is deck-attributable. Recaptured on every prebake re-run.
  protoBaseline = new Set(Object.getOwnPropertyNames(patternCore.Sig.prototype));
  return errors;
}

// The named sample packs (sp(), from _pack() definitions in the buffer or prebake), pushed to the
// engine wholesale. The registry is pattern-core's and the files are the engine's, and this is the
// one place they meet: after every evaluation, after prebake runs, and when an engine comes up
// (a fresh engine starts empty). Wholesale, so a pack whose definition went away is forgotten too.
function syncSamplePacks() {
  if (!engine || !patternCore || typeof engine.defineSamplePacks !== 'function') return;
  const defs = {};
  for (const { id } of patternCore.packIds()) defs[id] = patternCore.lookupPack(id)?.files ?? [];
  engine.defineSamplePacks(defs);
}

// The ★ library: definitions pinned from the editor, one per line in ~/.poptart/prebake/pinned.js
// (see pinned-defs.js). A prebake source like any other - runPrebake picks it up - so a pinned
// roll/shape/preset/pack is a library name in every project. The editor asks for the list to draw
// its stars and to know when a buffer definition has drifted from its pinned copy.
const PINNED_FILE = path.join(PREBAKE_DIR, 'pinned.js');

function readPinnedFile() {
  try {
    return fs.readFileSync(PINNED_FILE, 'utf8');
  } catch {
    return '';
  }
}

function pinnedList() {
  return pinnedDefs.parsePinned(readPinnedFile()).map(({ kind, id, scope, code }) => ({ kind, id, scope, code }));
}

function writePinnedFile(text) {
  fs.mkdirSync(PREBAKE_DIR, { recursive: true });
  fs.writeFileSync(PINNED_FILE, text, 'utf8');
}

/**
 * A definition written back out of the live registry, for a library name whose SOURCE is nowhere to
 * be found - a prebake file that builds its definitions in a loop, say. Only for the kinds a
 * registry entry says everything about: a shape is its points, a preset is its plugin and its
 * program, a pack is its files. A roll's entry is a Sig, which is a pattern rather than the note
 * string it was drawn from, so there is nothing faithful to write - that one answers null and the
 * save dialog says the name couldn't be carried.
 */
function rebuildDef(kind, id, scope) {
  const line = (call, ...args) => ({ kind, id, scope, code: `${call}(${args.map((a) => JSON.stringify(a)).join(', ')})` });
  if (kind === 'shape') {
    const points = patternCore.lookupShape(id);
    return points ? line('_shape', id, patternCore.serializeShapePoints(points)) : null;
  }
  if (kind === 'preset') {
    const entry = patternCore.lookupPreset(id, scope || null);
    return entry ? { ...line('_preset', id, entry.plugin ?? '', entry.state ?? ''), scope: entry.plugin ?? '' } : null;
  }
  if (kind === 'pack') {
    const entry = patternCore.lookupPack(id);
    if (!entry) return null;
    const files = (entry.files ?? []).map(String);
    return { kind, id, scope, code: `_pack(${JSON.stringify(id)}, ${JSON.stringify(files)})` };
  }
  if (kind === 'automation') {
    const points = patternCore.lookupAuto(id);
    return points ? line('_auto', id, patternCore.serializeAutoPoints(points)) : null;
  }
  if (kind === 'groove') {
    const table = patternCore.lookupGroove(id);
    return table ? line('_groove', id, patternCore.serializeGroove(table)) : null;
  }
  return null;
}

// The single ~/.poptart/prebake.js file, read for the browser's prebake editor ('' if missing).
// The optional prebake/ folder is a disk-only power feature, so only this file is edited in-app.
function readPrebakeFile() {
  try {
    return fs.readFileSync(PREBAKE_FILE, 'utf8');
  } catch {
    return '';
  }
}

// Patterns evaluate lazily, so a bad value ("badnote" where a note name should be, a throwing
// signal) can first surface mid-playback rather than at eval. Force the first few cycles (and
// one continuous sample) here so those errors come back as an eval error the editor shows,
// instead of hitting the scheduler's timer. A few cycles because alternations (`<a b c>`) only
// visit each branch every N cycles - this catches the common cases, and the scheduler's own
// try/catch stops just the offending track for anything pathological beyond that.
const DRY_RUN_CYCLES = 8;

// Every signal a track carries that can hold a mini-notation pattern: the note/value pattern
// itself, plus each param modulation (.param), channel-strip control (.gain/.pan/.o/.dry), the
// velocity signal (.vel), and each sampler config (.i/.speed/…). LFO/env/constant controls have
// no step grid and fall out where callers check `.stepsForCycle`. Shared by the eval-time dry run
// and the highlight grid so BOTH see the whole track, not just its note pattern.
function patternSigs(sig) {
  // Sampler config and note channels are NOT listed: a patterned one is cross-merged into the
  // main grid at build time (structure + locs union, see pattern-core crossMerge), so the main
  // sig already lights them - and for a per-position control (choose) the config sig's own grid
  // only knows the phase-0 pick, which would wrongly light one option for the whole cycle.
  // A patterned lfo("<a b>") lights up too: the modulator itself has no step grid, but the shape
  // NAMES do - that pattern is what says which shape is running, and it is the thing on screen.
  // A .preset("<a b>") is the same case one level up: the names are a step pattern of their own,
  // and lighting them is what lets the preset panel open on the one you can hear.
  //
  // A slot the editor is HOLDING (the preset panel, or a plugin window open on it) is not playing
  // those names - but that is NOT decided here. A grid is computed in windows of many cycles and
  // shipped ahead of the sound, while a hold is taken and released between two of them, so a grid
  // with the hold baked in is wrong the moment the hold changes: it went on lighting names after a
  // hold was taken, and left them dark after one was dropped, until the next evaluation rebuilt it.
  // The grid says what the pattern says; the editor is told what is held on the poll it already
  // runs and suppresses those spans live. See client.js's syncHeldPresets.
  //
  // A modulator's signal-valued .range() bounds light up the same way: `sine(1).range("200 300",
  // 4000)` is native engine-side, but the "200 300" is a step pattern of its own that the scheduler
  // polls to move the running LFO's floor - it is what says where the sweep sits, and it is on
  // screen. Numeric bounds have nothing to light and are skipped. A patterned rate - sine("<1 2>")
  // - lights the same way: its steps are when the rate changes.
  const presets = Object.values(sig.presetPatterns ?? {});
  const params = Object.values(sig.paramSignals).map((e) => e.sig);
  // An expression (audio and modulators combined - see pattern-core's Expressions) lights what
  // went into it: each input, read the same way.
  const inputsOf = (node) => (node.k === 'leaf' ? [node.sig] : (node.a ?? []).flatMap(inputsOf));
  return [sig, ...params, ...Object.values(sig.channel), ...presets]
    .flatMap((s) => (s?.expr ? [s, ...inputsOf(s.expr)] : [s]))
    .flatMap((s) => {
      const ir = s?.lfoIR ?? s?.envIR ?? s?.ccIR;
      if (!ir) return [s];
      // An env()'s settings take signals as its bounds do (a knob on the decay).
      const bounds = [ir.min, ir.max, ir.attack, ir.decay, ir.sustain, ir.release, ir.curve].filter((b) => b && typeof b === 'object');
      // A rhythm's env() lights its rhythm: its hits are what open it.
      return [s, ...(ir.shapePattern ? [ir.shapePattern] : []), ...(ir.rateSig ? [ir.rateSig] : []), ...(ir.hits ? [ir.hits] : []), ...bounds];
    });
}

// What the editor's track row lists after "modulating:". A chain can carry the same parameter
// name on two different plugins, so a name that appears more than once is qualified with the
// plugin it belongs to - "Decapitator Mix, FilterFreak2 Mix" rather than "Mix, Mix". The common
// case (one Mix) stays the bare name.
function paramLabels(sig) {
  const entries = Object.values(sig.paramSignals ?? {});
  const chain = [sig.instrument, ...(sig.fxChain ?? [])];
  const seen = new Map();
  for (const e of entries) seen.set(e.name, (seen.get(e.name) ?? 0) + 1);
  return entries.map((e) => (seen.get(e.name) > 1 && chain[e.slot] ? `${chain[e.slot]} ${e.name}` : e.name));
}

function dryRunPattern(sig) {
  const cps = transport?.cps ?? DEFAULT_CPS;
  const sigs = patternSigs(sig);
  for (const s of sigs) {
    if (s.stepsForCycle) {
      for (let cycle = 0; cycle < DRY_RUN_CYCLES; cycle++) s.stepsForCycle(cycle);
    }
    s.sample(0, cps, 0);
  }
}

// ---------------------------------------------------------------------------------------------
// Playback-highlight grid. The browser highlights the atom currently sounding by reading the
// SAME step grid the scheduler plays - so any transform in the method chain (.fast/.slow/.when/
// degrade/…) is reflected exactly, instead of the browser re-guessing from the source text. The
// server (which holds the real evaluated Sig) computes, per active track, the sounding steps for
// a window of cycles, each step tagged with its document-absolute atom spans (`locs`), converted
// to block-relative offsets the client anchors at the track's start position. Deterministic per
// cycle, so a later window can be re-requested identically via /api/highlight.
// ---------------------------------------------------------------------------------------------

const HL_WINDOW = 32; // cycles of grid shipped per track (initial window and each top-up)

const hlTracks = new Map(); // label -> { sig, start, end, clock } for the last eval's active tracks

// The editor's inline widgets (slider(), .scope(), ...): what each evaluation built, the display
// data shipped with it, and the engine taps the displays of sound read - see pattern-core's
// widget-host.mjs, which the browser build's host shares. Made on first use: patternCore is a
// dynamic import.
let widgetHostMade = null;
function widgetHost() {
  if (!widgetHostMade) {
    widgetHostMade = patternCore.createWidgetHost({
      engine: () => engine,
      engineId: (_deck, key) => trackIds.get(key) ?? null,
      cycleNow: (deck) => {
        const clock = clockOf(deck);
        return clock && engine ? clock.cycleAt(engine.getTime()) : 0;
      },
      cps: () => transport?.cps ?? DEFAULT_CPS,
    });
  }
  return widgetHostMade;
}

// The files a sampler source ref names, in index order - the engine's spelling (a bare name is a
// folder pack, "sp:" a named one, "file:" one path under the samples root, "rec:" a bounce).
// Deliberately mirrors OscEngine's _resolveSource: what is shown must be what is sounding.
function sampleRefFiles(ref) {
  const { listPackFiles, resolveSampleFile, expandPackEntries } = require('@poptart/osc-engine/samples');
  const { resolveRecording } = require('@poptart/osc-engine/recordings');
  const { splitPackFileRef, pickPackFile } = require('@poptart/osc-engine/pack-file-ref');
  const named = splitPackFileRef(ref); // s("files:loop.wav") - one file of a pack, by its name
  if (named) return [pickPackFile(sampleRefFiles(named.pack), named.want)].filter(Boolean);
  if (ref.startsWith('sp:')) return expandPackEntries(patternCore?.lookupPack(ref.slice(3))?.files ?? []);
  if (ref.startsWith('file:')) return [resolveSampleFile(ref.slice(5))].filter(Boolean);
  if (ref.startsWith('rec:')) return [resolveRecording(ref.slice(4))].filter(Boolean);
  if (ref.startsWith('say:')) return [require('@poptart/osc-engine/tts').cachedSpeech(ref.slice(4))].filter(Boolean);
  return listPackFiles(ref);
}

// say() renders each phrase the first time it is asked for, and the engine asks at the phrase's
// first event - which then plays silent while the render runs. Rendering what the next few cycles
// say as soon as they are evaluated gets most of that done before the clock reaches it. One at a
// time, so a block of fifty new words is fifty quick spawns in a row rather than fifty at once.
// A failure is left for the engine to report, since it will hit the same one at the event.
function warmSpeech(built) {
  const { renderSpeech, speechAvailable } = require('@poptart/osc-engine/tts');
  if (!speechAvailable()) return;
  const values = new Set();
  for (const b of built) {
    if (b.sig.samplerKind !== 'say') continue;
    for (const { ref } of patternCore.sampleSourcesOf(b.sig, { cycles: 8, max: 64 })) values.add(ref.slice(4));
  }
  let chain = Promise.resolve();
  for (const value of values) chain = chain.then(() => renderSpeech(value).catch(() => {}));
}

// Header reads, by path, kept while the file is unchanged - a track list redrawn on every eval
// asks for the same few files over and over.
const audioHeaderCache = new Map(); // path -> { mtimeMs, size, info }
function audioHeaderOf(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const held = audioHeaderCache.get(file);
  if (held && held.mtimeMs === stat.mtimeMs && held.size === stat.size) return held.info;
  const info = require('@poptart/osc-engine/audio-header').readAudioHeader(file);
  if (audioHeaderCache.size > 256) audioHeaderCache.clear();
  audioHeaderCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, info });
  return info;
}

/**
 * What a sampler track plays, for the track list (where a synth track shows its instrument): the
 * first file it sounds, how long that is - after .fit() when it has one - and how many other
 * sources it plays besides. Null for a track that is not a sampler. The length comes from the
 * file's header, never from decoding it, so naming the sample costs the eval next to nothing.
 */
function trackSampleInfo(sig, cps) {
  const sources = patternCore.sampleSourcesOf(sig, { cycles: 4 });
  if (!sources.length) return null;
  const { ref, index, fit, bank } = sources[0];
  const out = { ref, index, fit, others: sources.length - 1, file: null, path: null, count: 0, seconds: null, cycles: null };
  // A .bank() pack where there is one, as the engine plays it (OscEngine#_bankRef).
  const files = (bank ? sampleRefFiles(`${bank}_${ref}`) : null) ?? sampleRefFiles(ref);
  if (!files?.length) return out;
  const i = ((index % files.length) + files.length) % files.length; // wrapped, as the sampler wraps it
  const seconds = audioHeaderOf(files[i])?.duration ?? null;
  return {
    ...out,
    index: i,
    file: path.basename(files[i]),
    path: files[i],
    count: files.length,
    seconds,
    cycles: patternCore.fittedCycles(seconds, cps > 0 ? 1 / cps : 0, fit),
  };
}

// The sounding steps of a track for cycles [from, from+count), each as { start, end, cont?, locs }.
// Every pattern signal on the track contributes (see patternSigs), so a `.param("x","0 1")` /
// `.gain("1 0.5")` / `.speed("<1 2>")` modulation highlights just like the note pattern. `locs` are
// the step's source spans (see pattern-core stepLocs), kept only where they fall inside the block's
// own [start,end] document range - so a location that rode in from a prebake-defined pattern or a
// dynamic string (which the client can't place in this block) is dropped - then rebased to
// block-relative. Steps that end up with no in-range span are omitted (they light nothing).
//
// `from` and each grid entry's `cycle` are TRANSPORT cycles - the clock the editor mirrors - but the
// steps in one are read where the deck's song `clock` is then (see pattern-core's songSteps), the
// way the scheduler plays them: a track started from the painter's marker lights the bars it plays.
function highlightGrid(sig, start, end, from, count, clock = null, deck = null) {
  const sigs = patternSigs(sig).filter((s) => s.stepsForCycle);
  const grid = [];
  const base = Math.max(0, from);
  // What a SLICED sampler step chops: the slice it plays and the file it plays it from, resolved
  // the way the scheduler resolves them (a step's own cfg first, then the track's channel - see
  // _sampleConfigAt). The slice editor reads these to light the marker that is sounding; nothing
  // else does, so they ride only on tracks that actually slice.
  // Any sampler track, not just one with a `.slice()` channel: a piano roll in slice mode carries
  // its chop on each EVENT (step.cfg) and has no channel at all, and those are exactly the steps
  // the slice panel most wants to follow. chopAt answers null the moment a step has no slice, so
  // the tracks that don't chop pay for one lookup and nothing else.
  const sampler = sig.sampler ?? null;
  const samplerKind = sig.samplerKind ?? 'pack';
  const chopAt = (s, at) => {
    const pick = (key) => {
      const raw = s.cfg?.[key] !== undefined ? s.cfg[key] : sampler[key]?.sample(at, 1, at);
      const v = typeof raw === 'number' ? raw : raw == null ? NaN : Number(raw);
      return Number.isFinite(v) ? Math.round(v) : undefined;
    };
    const slice = pick('slice');
    if (slice === undefined) return null;
    let i = pick('index');
    if (i === undefined && (samplerKind === 'pack' || samplerKind === 'named')) {
      // s("breaks:19") carries the index in the VALUE, and the scheduler splits it off there - so a
      // chain with no .i() at all still plays a numbered file, and s("breaks:<19 20>") plays a
      // different one each cycle. Asked second because an explicit .i() wins over the suffix,
      // exactly as it does in the scheduler's own dispatch.
      const m = /^(.+):(-?\d+)$/.exec(String(s.value));
      if (m) i = Number(m[2]);
    }
    return { slice, ...(i === undefined ? {} : { i }) };
  };
  for (let c = base; c < base + count; c++) {
    const out = [];
    const gates = [];
    for (const sub of sigs) {
      let steps;
      try {
        steps = patternCore.songSteps(sub.stepsForCycle, c, c + 1, clock);
      } catch {
        continue;
      }
      for (const { step: s, cycle, delta } of steps) {
        if (s.value == null) continue;
        const at = cycle + s.start; // the song position, where every channel is read
        const offset = cycle - delta - c; // song cycle -> this transport cycle (0 with no clock)
        const rel = offset + s.start;
        // Where the onset is HEARD - nudge/swing move the sound (see below), and everything that
        // fires off a note fires off the shifted one.
        const startShift = patternCore.timeShift(s, sub.noteChannels, at, 1, at, sub.groove);
        // The track's note gates: every onset the engine will actually play, on the same test the
        // scheduler uses (_scheduleNoteEdges - a rest or a tie is not one). Note-gated lfo() modes
        // reset their phase on these (poptart.scd's noteOn/playSample gate every lfo on the
        // track), so the shape editor's playhead has nothing to draw without them. Only the
        // track's OWN sig carries them: its control patterns are already cross-merged into it, and
        // a param's step grid is not a trigger of anything. Kept whether or not the step lights an
        // atom - a note whose source is out of this block still gates the modulator.
        if (sub === sig && !s.cont) gates.push(rel + startShift);
        const locs = patternCore
          .stepLocs(s)
          .filter((l) => l[0] >= start && l[1] <= end)
          .map((l) => [l[0] - start, l[1] - start]);
        // A lit atom stays lit for as long as its note SOUNDS, so clip is applied here exactly as
        // the scheduler applies it when placing the noteOff (see pattern-core soundingEnd) - the
        // highlighter is just another emitter of the same event. Same for nudge/swing (timeShift):
        // the highlight follows the EAR, lighting up when the note is heard rather than where it
        // sits on the grid, so a swung hat flashes with the sound and not a moment before it.
        if (locs.length) {
          const soundsTo = patternCore.soundingEnd(s, sub.noteChannels, at, 1, at);
          // Both edges are warped at their own positions, exactly as the scheduler warps them (see
          // endEdgeStep), so a swung flash starts and stops with the sound it belongs to.
          const endAt = cycle + soundsTo;
          const endStep = patternCore.endEdgeStep(s, endAt - Math.floor(endAt));
          const endShift = patternCore.timeShift(endStep, sub.noteChannels, endAt, 1, endAt, sub.groove);
          const chop = sampler && sub === sig ? chopAt(s, at) : null;
          out.push({
            start: rel + startShift,
            end: offset + soundsTo + endShift,
            ...(s.cont ? { cont: true } : {}),
            ...(chop ? { chop } : {}),
            locs,
          });
        }
      }
    }
    // The cells of the drawn rows in the block (seq(), acid(), kit(), steps()) as the track reads
    // them this cycle, rests too - what their ruler playheads follow under .rib()/.fast()/.rev().
    const probed = deck ? patternCore.probedCellSteps?.(sig, deck, start, end, c, clock) : null;
    grid.push({
      cycle: c,
      steps: out,
      ...(gates.length ? { gates: gates.sort((a, b) => a - b) } : {}),
      ...(probed?.length ? { probed } : {}),
    });
  }
  return grid;
}

// The cycle the transport is on right now (0 while paused / just after a stop). The highlight
// window starts here so a running clock gets the cycles it's about to play, not cycle 0.
function currentGridCycle(deck = 'a') {
  const clock = clockOf(deck);
  if (!clock) return 0;
  return Math.max(0, Math.floor(clock.cycleAt(clock.getTime())));
}

// Pattern files - named saves and work-in-progress sessions under ~/.poptart/patterns, plus the
// metadata (`@title`/`@by`/`@tags`) the files tab lists and searches on. All the filesystem work
// lives in pattern-files.js / public/pattern-meta.js; the routes below are the HTTP face of it.
const {
  PATTERNS_DIR,
  WIP_DIR,
  patternFilePath,
  patternRelName,
  ensurePatternDir,
  wipFilePath,
  wipStatesPath,
  listSavedPatterns,
  listWipPatterns,
  wipOlderThan,
  pruneWipSessions,
  readLibrary,
  writeLibrary,
  importTracks,
  editTrack,
  forgetTrackTempo,
  setTrackFacts,
  setTrackAnchor,
  forgetTracks,
} = require('./pattern-files');
const { matchesQuery, parseMeta } = require('./public/pattern-meta.js');
const setLog = require('./set-log');
const replayLog = require('./public/replay-log.js');
const { createReplayStore } = require('./replays');

// The night as it was played, one by-hand eval at a time (see replays.js).
const replays = createReplayStore({ referencedIds: (text) => blobs.referencedIds(text) });

// One import call's ceiling. A folder walk can turn up a whole archive, and the collection is
// written as one JSON document - past this, the honest answer is "a folder at a time".
const IMPORT_MAX = 5000;

// ---------------------------------------------------------------------------------------------
// Analyzing the collection: tempo and key for tracks whose files never said.
//
// Most music files carry no tempo tag at all (a store or rip writes title/artist/album and
// nothing else), so for most of a collection the only way to a bpm is to measure it. The same
// detector the song decks use does it - one track at a time, on the shared analysis worker.
//
// Two rules keep this from being felt:
//
//   The TAG WINS. Analysis fills a tempo or key the file did not state and never overwrites one
//   it did (setTrackFacts); a field typed by hand outranks both.
//
//   The LIVE PATH COMES FIRST. One analysis worker serves the decks' own beatgrid fits and
//   waveforms, and a queue of several hundred library tracks posted ahead of a deck load would
//   put the picture minutes behind the music. So the pass waits while a deck is actually PLAYING
//   a song, or while one is being loaded, and picks up where it left off afterwards.
//
//   A deck merely HOLDING a paused song is not a reason to wait - that is the resting state of
//   DJ mode, and treating it as busy meant the pass sat at 0 forever with nothing to say for
//   itself (reported 2026-10-04). Livecoding is not a reason either: the detection is on the
//   worker, and the only main-thread cost is one library.json write per track, measured at 0.3ms
//   for a 900-track document against a 150ms lookahead.
//
//   Whenever it IS waiting it says so, because a pass that is holding back is indistinguishable
//   from a broken one otherwise.
// ---------------------------------------------------------------------------------------------

const libAnalyze = {
  queue: [], // paths still to measure, in order
  done: 0,
  total: 0,
  now: null, // the path being measured
  running: false,
  stopped: false,
  waiting: null, // why it is holding back, when it is
};

/** What the browser shows while a pass is on, or null when nothing is being measured. */
function libAnalyzeState() {
  if (!libAnalyze.running && !libAnalyze.queue.length) return null;
  return {
    done: libAnalyze.done,
    total: libAnalyze.total,
    now: libAnalyze.now,
    waiting: libAnalyze.waiting,
  };
}

// Decks being LOADED. A deck's entry in songDecks only appears once its buffer is in, so the
// expensive part of a load - the decode and the waveform - would otherwise look idle to the pass.
const songLoading = new Set();

/**
 * Why the pass should hold back right now, or null to go ahead. A playing song deck wants the
 * worker for its own grid fit; a loading one wants it for its waveform. A paused deck does not.
 */
function libAnalyzeWhyWait() {
  if (songLoading.size) return 'a deck is loading';
  const live = ['a', 'b'].filter((d) => songDecks[d]?.playing);
  if (live.length) return `deck ${live.map((d) => d.toUpperCase()).join(' and ')} is playing`;
  return null;
}

function libAnalyzeQueue(paths) {
  const waiting = new Set(libAnalyze.queue);
  if (libAnalyze.now) waiting.add(libAnalyze.now); // mid-measure counts as queued
  let added = 0;
  for (const p of paths) {
    if (typeof p !== 'string' || !p || waiting.has(p)) continue;
    libAnalyze.queue.push(p);
    waiting.add(p);
    added++;
  }
  if (!added) return 0;
  libAnalyze.total += added;
  libAnalyze.stopped = false;
  if (!libAnalyze.running) libAnalyzeRun();
  return added;
}

function libAnalyzeStop() {
  const dropped = libAnalyze.queue.length;
  libAnalyze.queue = [];
  libAnalyze.stopped = true;
  libAnalyze.total = libAnalyze.done;
  return dropped;
}

async function libAnalyzeRun() {
  if (libAnalyze.running) return;
  libAnalyze.running = true;
  try {
    while (libAnalyze.queue.length && !libAnalyze.stopped) {
      const why = libAnalyzeWhyWait();
      if (why) {
        // Give the decks the worker and come back. The queue is kept, so a pass interrupted by a
        // set resumes afterwards rather than losing its place - and it says what it is waiting
        // for, so a deliberate hold never reads as a stall.
        libAnalyze.waiting = why;
        await new Promise((r) => { setTimeout(r, 3000); });
        continue;
      }
      libAnalyze.waiting = null;
      const srcPath = libAnalyze.queue.shift();
      libAnalyze.now = srcPath;
      try {
        // Detection wants a plain WAV, so anything else is decoded into the song cache first.
        // That cache is FLOAT32 and roughly twice the source: measured at 69MB for a 35MB aiff,
        // which over a whole library would be tens of gigabytes written for facts worth a few
        // bytes each. So a file this pass decoded is thrown away again once measured - the decks
        // keep their own cache entries for the tracks actually played.
        const resolved = await resolveSongFile(srcPath, { wav: true });
        const facts = await analysis.songDetect(resolved.path);
        setTrackFacts(srcPath, facts ? { bpm: facts.bpm, key: facts.key } : {});
        if (resolved.decoded && !resolved.cached) libAnalyzeDropCache(resolved.path);
      } catch {
        // A file that cannot be decoded is not a failure of the pass - mark it and move on.
        try { setTrackFacts(srcPath, {}); } catch { /* the record went away mid-pass */ }
      }
      libAnalyze.done++;
    }
  } finally {
    libAnalyze.running = false;
    libAnalyze.now = null;
    libAnalyze.waiting = null;
    if (!libAnalyze.queue.length) {
      libAnalyze.done = 0;
      libAnalyze.total = 0;
    }
  }
}

/**
 * A cache file this pass decoded, removed again. Never one a deck is standing on: a deck holds
 * the decoded path open, and its own load is what put that entry there to be reused.
 */
function libAnalyzeDropCache(wavPath) {
  for (const d of ['a', 'b']) {
    if (songDecks[d]?.decoded && songDecks[d]?.wavPath === wavPath) return;
  }
  try { fs.rmSync(wavPath, { force: true }); } catch { /* it can stay if it will not go */ }
}

/** The paths in a collection still worth measuring: no tempo or no key, and not already tried. */
function libAnalyzeWanted(tracks, { force = false } = {}) {
  return tracks
    .filter((t) => (force ? true : (t.bpm == null || t.key == null) && !t.analyzed))
    .filter((t) => {
      try { return fs.statSync(t.path).isFile(); } catch { return false; }
    })
    .map((t) => t.path);
}

/**
 * Empty folders left behind when a nested save is deleted or moved out, cleared upward so the
 * browser's folder tree says what is actually there. Stops at the patterns directory itself, and
 * stops at the first folder that still holds something - a folder with other saves in it stays.
 */
function pruneEmptyPatternDirs(dir) {
  const root = path.resolve(PATTERNS_DIR);
  let at = path.resolve(dir);
  while (at !== root && at.startsWith(`${root}${path.sep}`)) {
    try {
      if (fs.readdirSync(at).length) return;
      fs.rmdirSync(at);
    } catch {
      return; // not ours to remove, or already gone
    }
    at = path.dirname(at);
  }
}

// ---------------------------------------------------------------------------------------------
// Live notes - every note edge played by hand on a track, kept for a while.
//
// Two sources, one log: sclang forwards each note edge of an active midikeys() route as
// /poptart/midiNoteIn (see poptart.scd's midiRoute handlers), and the browser POSTs the computer
// keyboard's key edges to /api/keyNote (the piano roll's ⌨ button). Both land in handleMidiNoteIn,
// which pairs a note-on with its note-off and files the completed event - absolute cycle start
// and end, velocity, the pitch, and the sample index when the key was struck on an index roll -
// under the track. The log is ALWAYS on while the engine runs, which is what makes the roll's
// capture button possible: "what did I just play" is a question about the last minute, asked
// after the fact, and the recorder proper (below) is just a window cut out of the same log. It is
// trimmed to the last LIVE_LOG_CYCLES cycles of each track and thrown away when the clock resets
// (stop, engine restart), since its times are the transport's own count and mean nothing across a
// reset. The browser owns turning events into roll notes (pattern-core's record.mjs, served to it),
// because the roll is in the code buffer, which only the editor can see.
// ---------------------------------------------------------------------------------------------

const PHRASE_CYCLES = 4;
const LIVE_LOG_CYCLES = 64; // how far back the log reaches, per track
const LIVE_LOG_MAX = 4096; // ...and a hard cap on events per track, whatever the tempo

const liveLog = new Map(); // trackId -> [{ note, vel, start, end, index? }], completed events, oldest first
const liveHeld = new Map(); // trackId -> Map<note, [{ note, vel, start, index? }]> - notes down right now

function clearLiveLog() {
  liveLog.clear();
  liveHeld.clear();
}

// Keys the browser has down on each track via /api/keyNote, so a stop or an engine restart can
// release them instead of leaving a note stuck on. (The live log's own held map is about LOGGING
// - it also sees midikeys() notes, which sclang releases itself.)
const kbHeld = new Map(); // trackId -> Map<liveKey, { note, index }>

// Send note-offs for every key still held on a track and forget them (stop, restart).
function releaseKbNotes(trackId) {
  const held = kbHeld.get(trackId);
  if (held && engine) {
    const now = engine.getTime();
    const tid = engineTrack(trackId);
    for (const { note, index } of held.values()) {
      engine.noteOff(tid, note, now);
      handleMidiNoteIn(trackId, note, 0, false, index); // close its logged event too
    }
  }
  kbHeld.delete(trackId);
}

// One live note edge. Held notes wait per track+key (a stack, so fast retriggers of the same key
// pair up correctly) until their note-off completes the event. The key is the note, and the index
// with it when there is one: index-roll keys all strike the same default pitch, and two of them down
// together must not close each other's events.
const liveKey = (note, index) => (Number.isFinite(index) ? `${note}:${Math.max(0, Math.round(index))}` : String(note));

function handleMidiNoteIn(trackId, note, vel, isOn, index = null) {
  if (!engine || !transport) return;
  patternCore.stepRecordNote(trackId, note, isOn && vel > 0); // step record (see pattern-core's stepRecordEdge)
  const now = clockOf('a').cycleAt(engine.getTime());
  const key = liveKey(note, index);
  if (isOn && vel > 0) {
    let held = liveHeld.get(trackId);
    if (!held) liveHeld.set(trackId, (held = new Map()));
    let stack = held.get(key);
    if (!stack) held.set(key, (stack = []));
    const ev = { note, vel, start: now };
    if (Number.isFinite(index)) ev.index = Math.max(0, Math.round(index));
    stack.push(ev);
  } else {
    const ev = liveHeld.get(trackId)?.get(key)?.pop();
    if (!ev) return; // off for a note that was never logged on (or the log was cleared under it)
    pushLiveEvent(trackId, { ...ev, end: Math.max(ev.start + 1e-3, now) });
  }
}

// A pad's hit as a logged note: its pitch, file and chop, and how hard it was hit.
function liveEventOfPad({ note, index, slice, vel, start, end }) {
  const ev = { note, vel, start, end: Math.max(start + 1e-3, end) };
  if (Number.isFinite(index)) ev.index = Math.max(0, Math.round(index));
  if (Number.isFinite(slice)) ev.slice = Math.max(0, Math.round(slice));
  return ev;
}

function pushLiveEvent(trackId, ev) {
  let list = liveLog.get(trackId);
  if (!list) liveLog.set(trackId, (list = []));
  list.push(ev);
  // Trim by age and by count - from the front, where the oldest sit.
  const horizon = ev.end - LIVE_LOG_CYCLES;
  let drop = 0;
  while (drop < list.length && (list[drop].end < horizon || list.length - drop > LIVE_LOG_MAX)) drop++;
  if (drop) list.splice(0, drop);
}

// A track's log plus its still-held notes closed at `now` - what a capture reads, and what the
// recorder's live view shows. Events from `since` on (by start) when given.
function liveEventsFor(trackId, since = -Infinity, now = null) {
  const out = (liveLog.get(trackId) ?? []).filter((ev) => ev.start >= since);
  const held = liveHeld.get(trackId);
  if (held && now != null) {
    for (const stack of held.values()) {
      for (const ev of stack) if (ev.start >= since) out.push({ ...ev, end: Math.max(ev.start + 1e-3, now), held: true });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// MIDI record - a window cut out of the live log. Arming notes the cycle (armCycle), the window
// opens at the next phrase boundary (the wait is the count-in - watch the circles; see
// recordStartCycle for how longer power-of-two takes align to themselves) and closes `cycles`
// later. Status carries everything played since arming, count-in included, so the editor can draw
// the take into the open roll as it happens; on 'done' it hands over the same events, closed, and
// the editor writes each track's into its roll (see client.js applyRecording).
// ---------------------------------------------------------------------------------------------

let midiRec = null; // { phase: 'armed'|'recording'|'done', armCycle, startCycle, endCycle, cycles, grid, results, timer }

function midiRecStatus() {
  if (!midiRec) return { phase: 'idle' };
  const { phase, armCycle, startCycle, endCycle, cycles, grid, results } = midiRec;
  const body = { phase, armCycle, startCycle, endCycle, cycles, grid, results, transport: transport.snapshot() };
  if (phase !== 'done') {
    // The take so far, per track - completed events and the keys still down, closed at now.
    const now = clockOf('a').cycleAt(engine.getTime());
    body.now = now;
    body.events = liveTakes(armCycle, now);
  }
  return body;
}

// Every track's events from `since`, held ones closed at `now`: { label: events }.
function liveTakes(since, now) {
  const out = {};
  const ids = new Set([...liveLog.keys(), ...liveHeld.keys()]);
  for (const id of ids) {
    const evs = liveEventsFor(id, since, now);
    if (evs.length) out[id] = evs;
  }
  return out;
}

function midiRecTick() {
  if (!midiRec || midiRec.phase === 'done') return;
  const pos = clockOf('a').cycleAt(engine.getTime());
  if (midiRec.phase === 'armed' && pos >= midiRec.startCycle) midiRec.phase = 'recording';
  // Small overshoot so a note-off landing right on the end boundary completes its event first.
  if (pos >= midiRec.endCycle + 0.02) finalizeMidiRec();
}

function finalizeMidiRec() {
  clearInterval(midiRec.timer);
  midiRec.timer = null;
  // Keys still held when the window closes are taken as ringing to its end; the log itself keeps
  // them open until the key comes up, so a later capture still sees the whole note.
  const takes = liveTakes(midiRec.armCycle, midiRec.endCycle);
  const results = [];
  for (const [label, events] of Object.entries(takes)) {
    const inWindow = events
      .filter((ev) => ev.start < midiRec.endCycle)
      .map((ev) => ({ ...ev, end: Math.min(midiRec.endCycle, ev.end) }));
    if (inWindow.length) results.push({ label, events: inWindow });
  }
  midiRec.results = results;
  midiRec.phase = 'done';
}

// ---------------------------------------------------------------------------------------------
// Track record - bounce one labeled block's audio to a file it can then play back with sr().
//
// Same shape as the MIDI recorder above (arm at the next phrase boundary, poll for status, write
// the result into the code), but the payload is audio and the window's edges are decided by the
// audio clock rather than by this timer: engine.recordTrack schedules them as timestamped bundles,
// so the file's length is sample-exact whatever the event loop is doing.
//
// What lands on disk is wider than the window - [pre-roll][window][post-roll] - because freeing a
// DiskOut synth drops whatever is still in its realtime buffer. The post-roll covers that buffer
// and carries the release tail; trimRecording (wav.js, run on the analysis worker because it
// rewrites the whole capture) cuts the exact window back out, and only then does the take get a
// name and a home under ~/.poptart/recordings.
// ---------------------------------------------------------------------------------------------

// Insurance either side of the window. The pre-roll absorbs any rounding between this clock and
// the audio one; the post-roll MUST exceed DiskOut's buffer (65536 frames, ~1.4s at 48k) or the
// window's own last moments are what gets dropped.
const REC_PRE_ROLL_SEC = 0.25;
const REC_POST_ROLL_SEC = 3;
// A recording has to be armed far enough ahead that its pre-roll still lies in the future; when
// the next phrase is closer than this, arm for the one after it instead.
const REC_MIN_LEAD_SEC = REC_PRE_ROLL_SEC + 0.3;

let trackRec = null; // { phase: 'armed'|'recording'|'done', label, cycles, startCycle, endCycle, name, wrapTail, capture, result, error, timer }
const recTapped = new Set(); // labels currently tapped (a record panel is open on them)
const recLevels = new Map(); // label -> { peak, at } - latest meter reading, for the panel

// The engine meters ~20x/sec but the panel polls at ~10 - so readings QUEUE rather than overwrite,
// and a poll drains the lot. Throwing away every other reading would halve the live waveform's
// resolution and lose whichever transients landed in the gaps. Capped so a panel left open with
// nothing polling it can't grow without bound.
const REC_LEVEL_QUEUE_MAX = 64;

function handleRecLevel(trackId, peak, rms) {
  let queue = recLevels.get(trackId);
  if (!queue) recLevels.set(trackId, (queue = []));
  queue.push({ peak, rms, at: Date.now() });
  while (queue.length > REC_LEVEL_QUEUE_MAX) queue.shift();
}

// Drain every meter reading for one track since the last poll, oldest first, and clear the queue.
// Empty means the engine has stopped reporting (tap dropped, engine restarted) - the panel draws
// silence rather than freezing at whatever it last said.
function recLevelsOf(label) {
  const queue = recLevels.get(label);
  if (!queue?.length) return [];
  const cutoff = Date.now() - 1000;
  const out = queue.filter((r) => r.at >= cutoff).map((r) => ({ peak: r.peak, rms: r.rms }));
  queue.length = 0;
  return out;
}

// `levels` covers every tapped track, not just a recording one: an open panel meters its block
// from the moment it opens, which is most of what makes the panel worth opening. Each entry is
// every reading since the last poll, oldest first. Recording state rides alongside and is simply
// absent when nothing is armed.
function trackRecStatus() {
  const levels = Object.fromEntries([...recTapped].map((label) => [label, recLevelsOf(label)]));
  if (!trackRec) {
    return { phase: 'idle', tapped: [...recTapped], levels, transport: transport?.snapshot() };
  }
  const { phase, label, cycles, startCycle, endCycle, name, result, error } = trackRec;
  return {
    phase,
    label,
    cycles,
    startCycle,
    endCycle,
    name,
    result,
    error,
    tapped: [...recTapped],
    // A recording keeps its own tap even with the panel closed, so its readings may not be in
    // `levels` yet - drain them too.
    levels: recTapped.has(label) ? levels : { ...levels, [label]: recLevelsOf(label) },
    transport: transport.snapshot(),
  };
}

/** Open or close a track's meter tap - what the record panel being open costs. */
function setRecTap(label, on) {
  if (!engine) throw new Error(engineError ?? 'engine not loaded');
  if (on) recTapped.add(label);
  else if (trackRec?.label !== label) recTapped.delete(label); // a running bounce keeps its own tap
  else return; // don't pull the tap out from under a recording
  engine.tapTrack(engineTrack(label), on);
  if (!on) recLevels.delete(label);
}

function trackRecTick() {
  if (!trackRec || trackRec.phase === 'done') return;
  const pos = clockOf('a').cycleAt(engine.getTime());
  if (trackRec.phase === 'armed' && pos >= trackRec.startCycle) trackRec.phase = 'recording';
}

// The engine has closed the capture file: cut the window out of it, file it under a name nothing
// else has used, and hand the editor what it needs to write the sr() call. `wrote` is the engine's
// own report of what reached the disk ({ frames }), which is what tells an empty capture apart
// from an unreadable one.
// The trim itself runs on the analysis worker (it reads and rewrites the whole capture, which is
// seconds of audio and well over the scheduler's lookahead), so this is async and the bounce stays
// in phase 'recording' until it lands - which is exactly what the editor's status poll expects.
async function finalizeTrackRec(wrote = {}) {
  const rec = trackRec;
  clearInterval(rec.timer);
  rec.timer = null;
  try {
    if (wrote.frames === 0) {
      throw new Error(
        `the engine recorded nothing from "${rec.label}" - the track's recorder tap never carried audio ` +
        '(is the block still playing, and not soloed away?)',
      );
    }
    const name = recordings.mintName(rec.name || rec.label);
    const dest = recordings.newRecordingFile(name);
    const info = await analysis.trimRecording(rec.capture, dest, {
      startSec: REC_PRE_ROLL_SEC,
      lengthSec: rec.endSec - rec.startSec,
      wrapTail: rec.wrapTail,
      normalize: rec.normalize,
    });
    if (!info) throw new Error(`couldn't read the capture the engine wrote (${rec.capture})`);
    rec.result = { name, file: dest, cycles: rec.cycles, ...info };
  } catch (err) {
    rec.error = err.message ?? String(err);
    console.error(`[poptart] track record (${rec.label}): ${rec.error}`);
  }
  // A failed capture is LEFT on disk: it's the only evidence of what went wrong, and the path is
  // in the error message. A good one has been trimmed into the recordings folder and is just a
  // temp file at this point.
  if (!rec.error) {
    try {
      fs.unlinkSync(rec.capture);
    } catch {
      // already gone - nothing to clean up
    }
  }
  rec.phase = 'done';
}

// Drop a recording's engine-side tap unless a panel is still open on that track.
function releaseRecTap(label) {
  if (recTapped.has(label)) return;
  try {
    engine.tapTrack(engineTrack(label), false);
  } catch {
    // engine already down - the tap went with it
  }
  recLevels.delete(label);
}

// ---------------------------------------------------------------------------------------------
// Global mixer monitoring - what the editor's mixer modal (ctrl+g) polls. While on, the engine
// taps every live track plus the master bus (see engine.mixMeters) and streams two feeds back:
// peak/RMS levels for the strips' meters, and per-band L/R amplitudes serving both the spectrum
// and the stereo-field display. The mixer's WRITES don't come through here at all - a fader edits
// the code (`.postgain(x)` on the block) and re-evaluates, so the buffer stays the source of truth.
// ---------------------------------------------------------------------------------------------

let mixMonitorOn = false;
let mixOffTimer = null; // re-armed by every status poll; firing means the mixer went away
// What the engine was last told to tap (the playing tracks' engine ids, joined) - see mixArm.
let mixArmedIds = '';
const mixLevels = new Map(); // key -> queued { peakL, rmsL, peakR, rmsR, at } ('*' = master bus)
const mixSpecs = new Map(); // key -> latest band frame [[l, r], ...] in mixBandFreqs() order

// Same queue-don't-overwrite reasoning as the record panel's meter (see REC_LEVEL_QUEUE_MAX).
const MIX_LEVEL_QUEUE_MAX = 64;
// Polls arrive ~10x/sec from an open mixer; a few missed beats is a hidden tab, not a gap.
const MIX_AUTO_OFF_MS = 4000;

function handleMixLevel(key, peakL, rmsL, peakR, rmsR) {
  let queue = mixLevels.get(key);
  if (!queue) mixLevels.set(key, (queue = []));
  queue.push({ peakL, rmsL, peakR, rmsR, at: Date.now() });
  while (queue.length > MIX_LEVEL_QUEUE_MAX) queue.shift();
}

// A band frame arrives flat; the client wants it per band. The stride is the engine's to state
// (see OscEngine#mixSpecStride) so adding a measured value per band stays a one-file change.
//
// Rounded on the way in, because these are JSON'd to the browser ten times a second and a raw
// float spells itself out as seventeen digits: at 96 bands x 4 values x 9 sources that was a
// 140KB poll (1.4MB/s) of which nearly all was decimal places no display could use. A millionth
// is -120dB - far below the plots' -72dB floor - so nothing visible survives the trim, and the
// payload drops by roughly two thirds.
function handleMixSpec(key, values) {
  const stride = engine?.mixSpecStride?.() ?? 4;
  const bands = [];
  for (let i = 0; i + stride <= values.length; i += stride) {
    const band = new Array(stride);
    for (let k = 0; k < stride; k++) band[k] = Math.round(values[i + k] * 1e6) / 1e6;
    bands.push(band);
  }
  mixSpecs.set(key, bands);
}

// The labels the mixer says it is SHOWING - its strips: the top of the group tree, plus the
// members of whatever groups have been unfolded (see the client's mixerStripLabels). Sent with
// every status poll; null until a poll says (the first poll, an older client), which reads as
// "show everything".
let mixShownLabels = null;

// The tracks the engine should tap: the PLAYING ones whose strips are on the desk. Playing,
// because an idle track kept warm for its label's return would burn an analyzer on silence - and
// on the desk, because the analysis follows what is looked at: an unfolded group's strip stands
// aside for its members' (its summed picture says nothing theirs don't), and a folded group's
// hidden members are not tapped either (the group's strip draws them). Which of those two a label
// is, is the CLIENT's to say: it is a way of looking, not a fact about the song, so the poll
// carries the set (see mixerAnalyzedLabels) and this only intersects it with what is playing.
// In label order, so the staggered arming lights the strips up left to right.
function mixTapLabels() {
  const playing = [...schedulers.keys()];
  // A desk that says what it shows gets exactly that: in DJ mode it shows one deck, and the other
  // deck's tracks are not analyzed even while none of the shown deck's are playing.
  return mixShownLabels ? playing.filter((l) => mixShownLabels.has(l)) : playing;
}

function mixTapIds() {
  return mixTapLabels().map((label) => trackIds.get(label)).filter(Boolean);
}

// Tell the engine what to tap. Called on the way on and from every status poll: the playing set
// changes under an open mixer with every eval, and the engine only ever knows what it was last
// told. A no-change poll sends nothing.
function mixArm() {
  const ids = mixTapIds();
  const key = ids.join(' ');
  if (mixMonitorOn && key === mixArmedIds) return;
  engine.mixMeters(true, ids);
  mixArmedIds = key;
  // Forget what the tracks we just STOPPED tapping last said. A band frame is the latest one
  // rather than a queue (see handleMixSpec), so a key nothing feeds any more would go on being
  // polled forever - the curve of a track that has stopped, or of a group that has just handed
  // its analyzer to its members, frozen on the plot at whatever it was doing when it went.
  const keep = new Set([...mixTapLabels(), '*']);
  for (const key2 of [...mixSpecs.keys()]) if (!keep.has(key2)) mixSpecs.delete(key2);
  for (const key2 of [...mixLevels.keys()]) if (!keep.has(key2)) mixLevels.delete(key2);
}

function setMixMonitor(on) {
  if (on && !engine) throw new Error(engineError ?? 'engine not loaded');
  clearTimeout(mixOffTimer);
  mixOffTimer = null;
  try {
    if (on) mixArm();
    else if (engine) engine.mixMeters(false);
  } catch (err) {
    if (on) throw err; // turning OFF a dead engine is fine - the taps died with it
  }
  mixMonitorOn = !!on && !!engine;
  if (!mixMonitorOn) {
    mixArmedIds = '';
    mixShownLabels = null; // the next mixer to open says what it shows
    mixLevels.clear();
    mixSpecs.clear();
  }
}

// Everything one mixer poll needs. Meter readings queue engine-side of this map and are drained
// per poll, oldest first (the engine meters 20x/sec, the mixer polls ~10x - dropping every other
// reading would eat transients, exactly as the record panel found). Band frames are
// latest-value-wins: they draw a display that decays smoothly client-side, so a skipped frame is
// invisible. Polling is also the mixer's keep-alive: monitoring shuts itself off when the polls
// stop (closed tab, crashed page), so an abandoned mixer never leaves analysis synths running.
function mixStatus() {
  if (mixMonitorOn) {
    clearTimeout(mixOffTimer);
    mixOffTimer = setTimeout(() => setMixMonitor(false), MIX_AUTO_OFF_MS);
    // Follow the playing set (an eval since the last poll). A send that fails is an engine on
    // its way down; the restart path flags monitoring off and the client re-arms from there.
    if (engine) try { mixArm(); } catch { /* engine going down */ }
  }
  const cutoff = Date.now() - 1000;
  const levels = {};
  for (const [key, queue] of mixLevels) {
    levels[key] = queue.filter((r) => r.at >= cutoff)
      .map(({ peakL, rmsL, peakR, rmsR }) => ({ peakL, rmsL, peakR, rmsR }));
    queue.length = 0;
  }
  const master = masterPeakHeld;
  masterPeakHeld = 0;
  return {
    on: mixMonitorOn,
    tracks: [...schedulers.keys()],
    levels,
    // The summed outputs' highest peak since the last poll (above 1 = an over).
    master,
    spec: Object.fromEntries(mixSpecs),
    bandFreqs: engine ? engine.mixBandFreqs() : [],
    transport: transport?.snapshot(),
  };
}

// ---------------------------------------------------------------------------------------------
// "conf" (configure) capture. While a track is in conf mode, sclang forwards
// every parameter a user moves in a plugin's own editor GUI as /poptart/paramAutomated; we
// coalesce the latest value per (slot, name) and hand them to the editor, which drops each into
// the code as .param(name, value). Values arrive normalized 0..1 (what VST params take); for a
// parameter with a units mapping (mappings/*.json) we convert back to real-world units so the
// written .param() call round-trips - and reads in Hz/dB/etc. like the rest of that plugin's code.
// ---------------------------------------------------------------------------------------------

let conf = null; // { trackId, touched: Map<`slot|name`, { slot, name, value }>, seen: Set<addr> } while a track configures
// The latest move per plugin parameter made in its own window outside conf, for the editor to
// write into a `.param()` that sets it (see the editor's writePluginParam): `track|slot|name` ->
// { trackId, slot, name, value }, drained by /api/pluginEdits.
const handParamMoves = new Map();

// Round to `sig` significant figures - real-world unit values (Hz, ms) span wide magnitudes, so a
// fixed decimal count would be either lossy or noisy. Normalized values use a plain 4 decimals.
function roundSig(x, sig = 4) {
  if (x === 0 || !Number.isFinite(x)) return x;
  const mag = 10 ** (sig - Math.ceil(Math.log10(Math.abs(x))));
  return Math.round(x * mag) / mag;
}

// The address a touched parameter is written as: its plain name, or "Name#index" when the
// plugin has more than one parameter sharing that name (Diva's three "Frequency", etc.), so the
// generated .param() call targets the exact one that was moved rather than the first match. Falls
// back to the plain name if the plugin's parameter list isn't cached yet (nothing to compare).
function paramAddr(plugin, name, index) {
  const list = paramsByPlugin.get(plugin);
  if (!list) return name;
  const sameName = list.reduce((n, p) => n + (p.name === name ? 1 : 0), 0);
  return sameName > 1 ? `${name}#${index}` : name;
}

function handleParamAutomated(trackId, slot, name, index, normValue) {
  const spec = mappedEngine?.specFor(engineTrack(trackId), slot, name);
  const value = spec ? roundSig(toRealWorld(normValue, spec)) : Math.round(normValue * 1e4) / 1e4;
  const addr = paramAddr(mappedEngine?.chains.get(engineTrack(trackId))?.[slot], name, index);
  // Every gesture is kept for the header's capture, conf or not (pattern-core's feedParamMove):
  // in the units `.param()` takes for this parameter, on the curve the mapping gives it.
  patternCore.feedParamMove({
    deck: deckOfKey(trackId), trackId, slot, id: addr, name: addr,
    min: spec ? spec.min : 0, max: spec ? spec.max : 1, curve: spec?.curve === 'log' ? 'exp' : 'lin', curveExp: null, step: null,
    widget: 'knob', value,
  });
  if (!conf || conf.trackId !== trackId) {
    // Not configuring: a parameter the code sets stays where the hand put it (sclang has already
    // let go of it - see takeHand), and the editor rewrites that `.param()` to say so.
    if (schedulers.get(trackId)?.takeParamByHand(slot, [addr, name])) {
      handParamMoves.set(`${trackId}|${slot}|${addr}`, { trackId, slot, name: addr, value });
    }
    return;
  }
  // One line per param per session (not per gesture - dragging floods otherwise), so the server
  // console shows what conf is capturing.
  if (!conf.seen.has(addr)) {
    conf.seen.add(addr);
    console.log(`[conf] capturing "${addr}" (track "${trackId}" slot ${slot})`);
  }
  conf.touched.set(`${slot}|${addr}`, { slot, name: addr, value });
}

// ---------------------------------------------------------------------------------------------
// Auto-pin. `synth("Serum 2")` with no state argument means "however the plugin defaults" - but
// the moment you touch anything in the plugin's own window, that's no longer true, so we capture
// the full state and hand it to the editor to write into the call as `{ state }`. No pin button:
// the code always describes what you're hearing.
//
// The program goes into a content-addressed side store and the buffer carries a short handle to
// it (see blobs.js) - a dozen bytes where the program is megabytes, so the buffer never holds the
// bytes even once. An earlier design inlined the whole state instead, on the grounds that a patch
// should be the whole sound and a pointer can dangle. That still holds; what settles it is
// hydrating on the way OUT rather than inlining on the way in. Anything written where this store
// might not be - a save, an export, a share link - has its handles replaced by the programs
// themselves first, so what leaves here needs nothing else to exist. What made big buffers
// expensive was never the bytes anyway: it was the label splitter re-lexing a block per line
// (fixed in labels.mjs: 2MB went 225ms -> 11ms).
//
// WHEN we capture is an audio decision, not a bookkeeping one, and it has two settings. A capture
// is VSTPlugin's `writeProgram`, and its docs are explicit about the cost: with `async: true` (the
// default)
// "plugin processing is temporarily suspended" while the plugin serializes itself - a couple of
// megabytes of wavetables for a Serum program, and an audible interruption of that track.
// `async: false` is not an escape: it moves the same work onto the audio thread, where it stalls
// the whole server rather than one plugin. Our own share is off the event loop (the gzip runs on
// the threadpool - see osc-engine), so there is no faster capture to write - only a better moment
// to spend one:
//
// `deferred` (the default) spends it only where it costs least:
//
//   - clock frozen -> capture as soon as the gesture settles. Nothing is playing to interrupt.
//
//   - clock running -> hold the slot dirty, and capture at the next moment the code has to be
//     true about the sound: a stop, or a save/export/share link (the callers of
//     flushPluginCaptures). Those are moments you are already leaving the sound, and all of them
//     are far rarer than knob moves. The last three settle even mid-set, suspension and all -
//     they write an artifact once, and a file or a link carrying the sound from before your last
//     tweak is wrong for good, where a stumble is over in a moment.
//
//     An eval is deliberately NOT one of them. It used to be, on the reasoning that an eval is a
//     moment you are already changing the sound - but the pianoroll evaluates on its own as you
//     draw, so that spent a plugin suspension in the middle of a bar for an eval nobody asked
//     for, heard as the beat stumbling. What the eval wanted a fresh capture for - a plugin it
//     reopens being handed the program from before your tweak - is covered instead by parking
//     the captured program server-side (see the scheduler's noteCapturedPreset). The one eval
//     that still captures is one replacing a plugin outright, because that CLOSES the plugin and
//     an uncaptured edit would go with it (see replacedHeldSlots).
//
// `immediate` (POPTART_AUTOPIN=immediate) spends one as soon as each gesture settles, whatever the
// clock is doing: one brief suspension per tweak, and a buffer that always matches what you hear.
//
// Deferring buys an uninterrupted jam, and pays for it in the gap between the plugin and the
// buffer: sound design that exists only inside the plugin is lost if the tab or the server goes
// away, and anything reading the buffer meanwhile (an autosave, a snapshot) is describing a sound
// that has moved on. flushPluginCaptures closes the gap wherever the code is about to be written
// out, but not everything is one of those moments. Immediate was the original default for that
// reason, and lost the job to what a suspension costs beyond the dropout: VSTPlugin refuses every
// command that reaches a suspended plugin ("temporarily suspended!"), so each per-tweak capture
// also dropped the notes and control values the scheduler sent that plugin meanwhile. A dropped
// note is audible to the room; a stale autosave is not.
//
// The signal actually worth waiting for would be the plugin's own window closing, and VSTPlugin
// doesn't offer it: its events are /vst_param, /vst_auto, /vst_program*, /vst_latency, /vst_midi,
// /vst_sysex, /vst_update and /vst_crash (see the UGen reference). Nothing reports a closed editor.
//
// Nor is the list above a promise that a plugin will use any of them. Omnisphere changes its whole
// program from its own editor and emits none - not /vst_param, not /vst_update, not
// /vst_program_index - so waiting to be told meant a sound designed in it was never pinned at all,
// and went away with the server. A host only hears what a plugin chooses to say, so for the slots
// where the answer can't be misread, poptart asks instead: see captureOpenEditors.
//
// Debounced either way: sclang reports every gesture, so an undebounced capture would run that
// round trip dozens of times a second during a knob drag. One capture per gesture is enough
// anyway - the state is a full snapshot, so intermediate ones are pure waste.
// ---------------------------------------------------------------------------------------------

const AUTOPIN_DEBOUNCE_MS = 400;
// A capture slower than this is worth a log line: it is time the plugin spent suspended, which is
// the only part of a capture anyone can hear.
const AUTOPIN_SLOW_MS = 50;

// See the section header for what these two cost each other.
const AUTOPIN_MODE = process.env.POPTART_AUTOPIN === 'immediate' ? 'immediate' : 'deferred';

// "trackId|slot" -> { trackId, slot, plugin, preset } - edited, not yet captured. `plugin` is what
// sat in that slot when the gesture happened; a capture that finds something else there has been
// overtaken by a chain edit and is dropped rather than written to the wrong plugin. `preset` is the
// name a .preset(...) pattern had loaded there AT THE GESTURE - read now rather than at capture
// time because the capture is half a second later, by which point the pattern may well have moved
// on, and the knob you turned belongs to the sound you were hearing when you turned it.
const autoPinDirty = new Map();
// "trackId|slot" -> { preset, at } - the preset the editor's preset panel is holding that slot on
// (see the /api/presetHold route and Scheduler#holdPreset). Kept HERE rather than only on the
// Scheduler because setPattern rebuilds what a slot plays from on every evaluation - and a save
// re-evaluates - so a hold has to be re-asserted afterwards, or the panel would lose the sound it
// is editing on its own first keystroke.
//
// A hold is a LEASE, not a flag: the editor renews it on the poll it already runs, and it expires a
// few seconds after the editor stops asking. A held slot stops swapping, so one that outlived its
// panel - a closed tab, a reload, a browser that crashed - would leave a track quietly stuck on one
// preset with nothing on screen to explain why its pattern had stopped working.
const presetHolds = new Map();
const PRESET_HOLD_TTL_MS = 3000; // ~6 missed polls (see the editor's 500ms pluginEdits loop)

/**
 * Takes or releases one slot's hold. Returns the reason the preset couldn't be loaded, or null.
 * `force` is the panel picking a preset by hand - see the route, which captures first.
 */
function setPresetHold(trackId, slot, preset, { force = false } = {}) {
  const key = `${trackId}|${slot}`;
  if (preset == null) {
    presetHolds.delete(key);
    schedulers.get(trackId)?.holdPreset(slot, null);
    return null;
  }
  const prev = presetHolds.get(key);
  // Renewing an unchanged lease is a HEARTBEAT and must do nothing else. holdPreset() LOADS the
  // preset, and between auto-pin capturing a program out of the plugin and the evaluation that
  // files it in the store, the store still holds the OLD program - so a renewal in that window
  // would push the old sound back into the plugin, and the eval a moment later would put the new
  // one in again. Which is precisely what "it jumps back to the previous preset and then returns"
  // was. Only a hold that is new, or has moved to a different preset, applies anything.
  const renewal = prev?.preset === preset && prev.loaded;
  // A hold taken while the slot is frozen by hand editing is a hold that hasn't LOADED anything -
  // the plugin is sounding what your knobs made, which is the sound the panel is editing anyway.
  // Recorded as such, so the poll that comes after the freeze lifts loads it rather than reading
  // as a heartbeat and doing nothing for the rest of the session.
  //
  // The panel picking a preset loads it even over a frozen slot - except the preset that slot is
  // already on. That is the panel OPENING on the sound you have been editing, and until the
  // capture of those knobs has been filed and evaluated the store's copy of that preset is the old
  // one (deferred mode can make that window a whole poll, a write and an eval long): loading it
  // put the old sound in the plugin for as long as the panel stayed open, and the new one back the
  // moment it closed. The plugin is holding the newest version of that preset; the knobs are it.
  const onIt = force && stateHeld(key) && schedulers.get(trackId)?.livePreset(slot) === preset;
  const load = force && !onIt;
  const loaded = renewal || load || !stateHeld(key);
  presetHolds.set(key, { preset, at: Date.now(), loaded });
  if (renewal || !loaded) return null;
  return schedulers.get(trackId)?.holdPreset(slot, preset, { force: load }) ?? null;
}

/** Drops leases the editor has stopped renewing, handing those slots back to their patterns. */
function expirePresetHolds() {
  const cutoff = Date.now() - PRESET_HOLD_TTL_MS;
  for (const [key, held] of presetHolds) {
    if (held.at >= cutoff) continue;
    presetHolds.delete(key);
    const at = key.lastIndexOf('|');
    schedulers.get(key.slice(0, at))?.holdPreset(Number(key.slice(at + 1)), null);
  }
}

// "trackId|control" -> { name, value, at } - the channel-strip control a mixer fader or knob is
// holding while it is dragged (see the /api/channelHold route and Scheduler#holdChannel). Kept HERE
// as well as on the Scheduler for the same reason preset holds are: setPattern rebuilds what a
// track plays on every evaluation, and the release of a drag both writes code and evaluates - so
// the hold has to be re-asserted afterwards, or the level would snap back to the code in the gap
// between that eval landing and your finger actually lifting.
//
// A lease, not a flag: the editor renews it on the pluginEdits poll it already runs, and it expires
// a few seconds after the editor stops asking. Renewal can't ride the drag's own value posts - a
// finger held still on a fader sends no pointermove at all - so it goes on the poll, which is also
// what makes a closed tab, a reload, or a pointerup that never arrived give the control back. A
// held control ignores its pattern, so one that outlived its drag would leave a track stuck at
// whatever level your hand was at, with nothing on screen to explain why.
const channelHolds = new Map();
const CHANNEL_HOLD_TTL_MS = 3000; // ~6 missed polls (see the editor's 500ms pluginEdits loop)

/**
 * Takes, renews, or releases one channel control's hold. Returns the reason it couldn't be taken
 * (a Tier-2 modulator drives it), or null. Renewing an unchanged hold is a plain heartbeat - unlike
 * a preset hold there is nothing to re-load, so re-asserting the same value costs nothing.
 */
function setChannelHold(trackId, name, value) {
  const key = `${trackId}|${name}`;
  if (value == null) {
    channelHolds.delete(key);
    schedulers.get(trackId)?.holdChannel(name, null);
    return null;
  }
  channelHolds.set(key, { name, value, at: Date.now() });
  return schedulers.get(trackId)?.holdChannel(name, value) ?? null;
}

/** Drops leases the editor has stopped renewing, handing those controls back to their patterns. */
function expireChannelHolds() {
  const cutoff = Date.now() - CHANNEL_HOLD_TTL_MS;
  for (const [key, held] of channelHolds) {
    if (held.at >= cutoff) continue;
    channelHolds.delete(key);
    schedulers.get(key.slice(0, key.lastIndexOf('|')))?.holdChannel(held.name, null);
  }
}
// ---------------------------------------------------------------------------------------------
// Hand editing. While you are turning a plugin's own knobs, that plugin holds a sound nothing else
// has yet: not the preset store, not the buffer, not a `{ state }` argument. Anything that pushes a
// STORED program into the slot meanwhile overwrites what you just did - and auto-pin's capture
// lands a moment later and puts it back, so the slot audibly flips to the old sound for a cycle and
// then to the new one. That is what "the preset keeps switching back and forth" is.
//
// So a slot being edited by hand is frozen: whole-program pushes are held off, and nothing else is
// (see Scheduler#holdPluginState). Two things freeze one, and it stays frozen while either holds:
//
//   - the slot has been TAKEN BY HAND: you opened its plugin's own window (/api/showEditor), and
//     have not been back to the code since. Opening a plugin window is the gesture that means "I am
//     shaping this sound myself now", and clicking anywhere in the code (/api/releaseEditors) is
//     the one that hands it back - the two ends of a session at the plugin, both of them things a
//     person actually did rather than states we tried to infer.
//
//     Inference is what this replaced, and it is worth saying why. Nothing reports a plugin window
//     CLOSING - VSTPlugin's events are params, programs, latency, midi, sysex and crash, and
//     nothing else - so the first attempt guessed the end of a session from the browser regaining
//     focus, and guessed wrong constantly: a window that opens behind the browser never takes the
//     focus away, so holds ended a second or two after they started, in the middle of a knob turn.
//     Focus does have a job here, just not that one: it is what asks an open plugin window for its
//     program (see captureOpenEditors), where guessing wrong costs one message and changes nothing.
//
//     Kept HERE rather than in the browser because it outlives a tab: reload the page and the
//     plugin window is still up, still holding, and the editor is told so on its first poll.
//   - a captured program hasn't reached the code yet. The round trip is capture -> poll -> write ->
//     eval, comfortably a cycle or two of a running clock, and the store is stale for every one of
//     them. The editor reports each capture it has filed BY SEQUENCE NUMBER, so a knob turned while
//     the last capture was in flight isn't released by the report of that one; a capture that never
//     lands (no chain call left to write into, a browser that went away) times out rather than
//     freezing the slot for the rest of the set.
// ---------------------------------------------------------------------------------------------

const handTaken = new Set(); // "trackId|slot" of every slot taken over by hand (see above)
const uncaptured = new Map(); // "trackId|slot" -> { seq, at } - edited, not yet filed into the code
const UNCAPTURED_TTL_MS = 20000; // covers a capture, a poll, a write and the eval that files it
let editSeq = 0;

/** Whether either reason to leave a slot's plugin alone is in force (see the section header). */
function stateHeld(key) {
  return handTaken.has(key) || uncaptured.has(key);
}

/** Tells the track's scheduler whether one of its slots is being edited by hand right now. */
function syncStateHold(key) {
  const at = key.lastIndexOf('|'); // a label may contain a pipe; the slot never does
  schedulers.get(key.slice(0, at))?.holdPluginState(Number(key.slice(at + 1)), stateHeld(key));
}

/** Every slot of one track frozen right now, for the eval that rebuilds its scheduler. */
function stateHeldSlotsFor(label) {
  const out = new Set();
  for (const key of [...handTaken, ...uncaptured.keys()]) {
    const at = key.lastIndexOf('|');
    if (key.slice(0, at) === label) out.add(Number(key.slice(at + 1)));
  }
  return out;
}

/**
 * Every chain slot that is NOT following its preset pattern right now, with the preset it is
 * actually sitting on. The editor draws these (see its holds section): a held slot is a place where
 * the code says one thing and the sound is another, and the only honest way to show that is on the
 * code itself. Both kinds are in here - the preset panel's hold and the hand-editing freeze -
 * because from the buffer's point of view they are one fact: this slot plays that preset for now.
 */
function currentHolds() {
  const out = [];
  const seen = new Set();
  const add = (key, why) => {
    if (seen.has(key)) return; // first reason wins, most deliberate first
    seen.add(key);
    const at = key.lastIndexOf('|');
    const trackId = key.slice(0, at);
    const slot = Number(key.slice(at + 1));
    out.push({ trackId, slot, why, preset: schedulers.get(trackId)?.livePreset(slot) ?? null });
  };
  for (const key of presetHolds.keys()) add(key, 'panel');
  for (const key of handTaken) add(key, 'hand');
  for (const key of uncaptured.keys()) add(key, 'capture');
  return out;
}

/** Opening a plugin's own window takes that slot by hand until the code is touched again. */
function takeSlotByHand(trackId, slot) {
  const key = `${trackId}|${slot}`;
  if (handTaken.has(key)) return;
  handTaken.add(key);
  syncStateHold(key);
}

/**
 * Hands every by-hand slot back to its pattern - one click in the code releases all of them, not
 * just the one you were looking at. There is no per-slot release because there is no per-slot
 * gesture: you are either working in the code or you are working in a plugin.
 */
function releaseSlotsHeldByHand() {
  const keys = [...handTaken];
  handTaken.clear();
  // Last chance to ask: a plugin that never reports its edits has been reporting nothing this
  // whole session, and this is the gesture that ends it (see captureOpenEditors). Queued before
  // the slots are handed back so the capture reads the sound you made, not whatever the pattern
  // puts there next.
  captureOpenEditors(keys);
  for (const key of keys) syncStateHold(key);
  return keys.length;
}

/** A gesture in a plugin's own window: its slot is frozen from here until the capture is filed. */
function noteHandEdit(key) {
  uncaptured.set(key, { seq: ++editSeq, at: Date.now() });
  syncStateHold(key);
  return editSeq;
}

/** The editor saying a captured program has reached the code, by the sequence number it came with. */
function commitCapture(at) {
  const key = `${String(at?.trackId ?? '')}|${Number(at?.slot ?? 0)}`;
  // A knob turned while the last capture was being written left a NEWER one uncaptured, and the
  // report of the old one must not release it - that edit is still only in the plugin.
  // Filed: the definition in the code now holds this program, so the scheduler goes back to
  // reading it rather than the copy parked at capture time (see capturedPresetOf). Checked
  // BEFORE the freeze below, and against the capture's own seq, because the two come apart: a
  // chain edit thaws the slot while its capture is still on its way to the buffer, and the
  // parked program has to outlive the freeze or it would shadow the definition for good.
  const filed = capturedPresetOf.get(key);
  if (filed && filed.seq === Number(at?.seq)) {
    capturedPresetOf.delete(key);
    schedulers.get(key.slice(0, key.lastIndexOf('|')))?.forgetCapturedPreset(filed.plugin, filed.preset);
  }
  if (uncaptured.get(key)?.seq !== Number(at?.seq)) return;
  uncaptured.delete(key);
  syncStateHold(key);
}

/**
 * Thaws every frozen slot of one track that the chain about to be set puts a DIFFERENT plugin in.
 * Reordering the .fx(...) calls (or retyping one) between a knob turn and the eval - deferred mode
 * leaves a whole performance for that - reopens both plugins fresh, so there is nothing left in
 * the slot to protect: the plugin arriving here needs its program pushed like any other, and the
 * edited plugin's own tweak is not lost by thawing, because the eval captures a slot it is about
 * to replace before letting it go (see replacedHeldSlots) and the program is then parked until
 * the editor has written it wherever that plugin's call now sits (see noteCapturedPreset). Left frozen, it sounded init until the old capture's commit,
 * or the timeout, thawed it - and the window that was open on the slot belonged to the plugin that
 * just closed. Called before setPattern, while the engine's chain is still the old one.
 */
function thawReplacedSlots(label, chain) {
  for (const slot of replacedHeldSlots(label, chain)) {
    const key = `${label}|${slot}`;
    handTaken.delete(key);
    uncaptured.delete(key);
    syncStateHold(key);
  }
}

/**
 * The frozen slots of one track that the chain about to be set puts a DIFFERENT plugin in - the
 * ones thawReplacedSlots is about to let go, and the only ones an eval still has to capture for.
 * Their plugins are about to be CLOSED, taking any hand edit that was never captured with them,
 * and an eval no longer flushes on its own (see the eval route). Everywhere else the parked
 * program covers the gap; here there would be nothing to park.
 */
function replacedHeldSlots(label, chain) {
  const out = [];
  for (const slot of stateHeldSlotsFor(label)) {
    const now = pluginInSlot(label, slot);
    if (now == null || (chain[slot] ?? null) === now) continue;
    out.push(slot);
  }
  return out;
}

/** Drops captures that never made it into the code. Windows are not in here: one is closed, never
 * expired - see the section header. */
function expireStateHolds() {
  const now = Date.now();
  for (const [key, held] of uncaptured) {
    // A slot still waiting to be captured is not late, however long it has waited: deferred mode
    // holds captures for the whole of a performance on purpose, and thawing there would hand the
    // pattern a plugin whose sound is still only in the plugin - the one thing this prevents.
    if (autoPinDirty.has(key)) continue;
    if (now - held.at < UNCAPTURED_TTL_MS) continue;
    uncaptured.delete(key);
    console.log(`[auto-pin] ${key.slice(0, key.lastIndexOf('|'))} slot ${key.slice(key.lastIndexOf('|') + 1)}: the capture never reached the code - the slot goes back to its pattern`);
    // An edit nothing filed: the plugin no longer holds what was last sent, so the pattern's
    // program is owed a real load. The one thaw that is (see Scheduler#holdPluginState).
    forgetSlotState(key.slice(0, key.lastIndexOf('|')), Number(key.slice(key.lastIndexOf('|') + 1)));
    syncStateHold(key);
  }
}

const autoPinReady = new Map(); // same key -> { trackId, slot, plugin, preset, state, seq } - editor drains it
// The last program we captured out of each slot, by blob handle. A SPECULATIVE capture (see
// captureOpenEditors) has nothing to compare against but this: if the plugin hands back the same
// bytes it handed back last time, nobody touched anything and the capture goes no further - no
// write into the code, no freeze on the slot, no line in the log. Handles, not programs, so this
// costs a dozen bytes a slot. Content addressing is what makes the comparison exact (see blobs.js).
const lastCapturedState = new Map();

// "trackId|slot" -> { plugin, preset } for a capture taken but not yet written into the code. The
// program itself is parked on the track's Scheduler (noteCapturedPreset), so an eval in the gap
// pushes the captured sound rather than the definition's older one; this is what commitCapture
// needs to know WHICH preset to stop speaking for once the editor has filed it.
const capturedPresetOf = new Map();

/**
 * One state as a blob handle, whichever form it arrived in. States reach the scheduler as handles
 * from the buffer and in full from a saved or shared file, and both have to compare equal to a
 * capture of the same program - which is only possible because handles are the content's hash.
 */
function stateHandle(state) {
  if (state == null) return undefined;
  const s = String(state);
  return s.startsWith('@') ? s : `@${blobs.blobId(s)}`;
}
// Sig#log() lines waiting for the editor to drain them (see init's setEventLogger). Capped, so a
// .log() left running with no browser attached can't grow without bound: the oldest lines go,
// which is the right end to lose - the interesting one is what just played.
const EVENT_LOG_MAX = 500;
// How long a slice-editor audition may sound (see /api/previewSlice): an event this long never
// gates a chop, so it plays out as recorded, and a whole long file still has an end.
const PREVIEW_SLICE_MAX_SEC = 600;
const eventLogQueue = [];
let autoPinTimer = null;
let autoPinRun = null; // the capture pass in flight, so a flush can wait for it instead of racing
let autoPinRunAll = false; // ...and whether it is a whole flush, or only the quiet tracks' slots

function handlePluginEdited(trackId, slot) {
  // The DJ FX unit's returns are nobody's pattern: an edit there is mirrored to the twin deck's
  // instance (see fxMirrorEdit) and must never reach the auto-pin capture machinery.
  if (fxMirrorEdit(trackId)) return;
  const key = markSlotDirty(trackId, slot, false);
  // Frozen from the GESTURE, not from the capture: the swap that would overwrite this edit can come
  // round long before the debounce has even fired (see the hand-editing section). A speculative
  // capture can't do this - it doesn't know yet that anything was edited - and freezes on the way
  // out instead, once the bytes say so.
  if (key) noteHandEdit(key);
}

/**
 * Queues one slot for capture. `speculative` says we have no report that it was edited and are
 * asking the plugin anyway (see captureOpenEditors); a reported edit outranks one and is never
 * downgraded to it, because it carries the preset that was live AT the gesture and has already
 * frozen the slot. Returns the key, or null for a slot auto-pin doesn't write.
 */
function markSlotDirty(trackId, slot, speculative) {
  // Either deck's tracks: deck b's are keyed "b:<label>", and the editor resolves that prefix to
  // deck b's own buffer and writes the capture there under the bare label (see writePluginState in
  // client.js), exactly as it writes deck a's into the main one.
  const key = `${trackId}|${slot}`;
  if (speculative && autoPinDirty.get(key)?.speculative === false) return key;
  autoPinDirty.set(key, {
    trackId,
    slot,
    plugin: pluginInSlot(trackId, slot),
    preset: schedulers.get(trackId)?.livePreset(slot) ?? null,
    speculative,
  });
  clearTimeout(autoPinTimer);
  // In deferred mode, capture on the gesture only while the clock is frozen - nothing to interrupt.
  // A running clock leaves the slot dirty until something flushes it.
  if (AUTOPIN_MODE === 'immediate' || (transport?.paused ?? true)) {
    autoPinTimer = setTimeout(flushPluginCaptures, AUTOPIN_DEBOUNCE_MS);
  }
  return key;
}

/**
 * Capture every slot whose plugin window is open, WITHOUT having been told it was edited.
 *
 * Auto-pin's normal trigger is the plugin reporting a gesture, and not every plugin reports one:
 * Omnisphere's editor changes its program without emitting /vst_param, /vst_update or
 * /vst_program_index, so a sound designed in it existed nowhere but the plugin and went away with
 * the server. There is nothing to fix at that end - a host only hears what a plugin chooses to
 * say - so the other end asks instead, at the moment a person's attention comes back to the code:
 * the browser regaining focus, and the click in the buffer that hands a held slot back.
 *
 * Asking is only cheap because the answer is comparable: the program comes back content-addressed,
 * and one identical to the last capture of that slot stops right there (see captureDirtyPlugins).
 * So a speculative capture of an untouched plugin changes nothing - no write into the buffer, no
 * freeze, no log line - while one of a plugin that WAS touched is indistinguishable from a
 * reported edit from that point on.
 *
 * Cheap is not free, and the bookkeeping is the cheap part: the writeProgram still happens, and it
 * still suspends the plugin while it serializes. That is why marking a slot only SCHEDULES a
 * capture while the clock is frozen (see markSlotDirty) - asked while you are playing, it waits.
 *
 * Only slots held by hand are asked, which is to say only plugins whose window poptart opened and
 * that you have not clicked away from yet. That is the one window where the slot's sound is
 * unambiguously yours: nothing else can have pushed a program into it (the freeze holds those
 * off), so anything that came back different came from your hands. Outside it a preset pattern is
 * driving the slot, and capturing there would file the pattern's own sound back into the code as
 * though someone had dialled it in.
 *
 * One of poptart's own devices is never asked. Its window reports every gesture made in it (see
 * setDeviceParam), so there is nothing unreported to find, and the answer is not comparable the
 * way a plugin's is: a shipped preset leaves the controls it does not name where they are, so a
 * device read back after one loads says more than the preset did and never matches it. Asked,
 * every focus or click after a pick in the window's preset menu filed the picked preset back into
 * the code as a hand edit. The browser build never asks either.
 */
function captureOpenEditors(keys = handTaken) {
  let queued = 0;
  for (const key of [...keys]) {
    const at = key.lastIndexOf('|'); // a label may contain a pipe; the slot never does
    const trackId = key.slice(0, at);
    const slot = Number(key.slice(at + 1));
    if (engine?.deviceSlot?.(engineTrack(trackId), slot)) continue;
    if (markSlotDirty(trackId, slot, true)) queued += 1;
  }
  return queued;
}

function pluginInSlot(trackId, slot) {
  return mappedEngine?.chains.get(engineTrack(trackId))?.[slot] ?? null;
}

// ---------------------------------------------------------------------------------------------
// poptart's own devices: the window poptart draws for them.
//
// A plugin brings its own editor and this server only asks for it to be opened. One of poptart's
// own devices has none: its DSP is a scsynth UGen, and there is no GUI in a UGen. What it has
// instead is a descriptor, and a descriptor is enough to GENERATE a window - which is exactly
// what the browser build does, with the same editor code drawing the result (client.js's
// showDevicePanel is shared by both builds). So the generator is web-engine's panel.mjs here
// too: one implementation of what a device's window looks like, rather than two copies of the
// idea drifting apart on two engines.
//
// The state the window is drawn from comes from the engine's own record of where it has put each
// control (osc-engine's deviceSlot). There is nothing in scsynth that reads a UGen's controls
// back, so the half that sends them is the only half that knows.
// ---------------------------------------------------------------------------------------------

/** Where web-engine's panel generator lives, relative to this server in both layouts. */
const WEB_ENGINE_SRC = path.join(__dirname, '..', 'web-engine', 'src');

/** The rate a response curve is computed at: the rate the engine is booted at. */
const DEVICE_FIGURE_RATE = 48000;

let devicePanelKit = null;

/**
 * web-engine's panel modules, loaded on demand.
 *
 * ESM, imported the way pattern-core is, and only when a device window is first opened: a
 * session that never opens one should not pay to parse the figure maths for every device poptart
 * ships. A failed load is not cached, because the usual reason for one is a checkout whose
 * web-engine is not there yet and which will be a moment later.
 */
function deviceKit() {
  if (!devicePanelKit) {
    const load = (file) => import(pathToFileURL(path.join(WEB_ENGINE_SRC, file)).href);
    devicePanelKit = Promise.all([
      load('panel.mjs'), load('figures.mjs'), load('descriptor.mjs'), load('catalog.mjs'), load('dsp/tables.mjs'), load('dsp/wavfile.mjs'),
      load('dsp/outline.mjs'), load('devices/builtins.mjs'),
    ])
      .then(([panel, figures, descriptor, catalog, tables, wavfile, outline, builtins]) => ({ panel, figures, descriptor, catalog, tables, wavfile, outline, builtins }))
      .catch((err) => {
        devicePanelKit = null;
        throw new Error(`poptart's own device windows are drawn by web-engine, which could not be loaded - ${err?.message ?? err}`);
      });
  }
  return devicePanelKit;
}

/**
 * The device in a slot as everything a window needs, or null where the slot holds a plugin (or
 * nothing). Values in real units, because that is what the panel and the figures read; the
 * engine keeps positions, which is what it sends.
 */
async function deviceInSlot(trackLabel, slot) {
  const at = engine?.deviceSlot?.(engineTrack(trackLabel), Number(slot));
  if (!at) return null;
  const kit = await deviceKit();
  const descriptor = kit.catalog.DEVICES.find((d) => d.id === at.id);
  // The catalog the UGen was built from and the descriptors here are generated from one source
  // (web-engine/build/devices/native.mjs), so this is a mismatched checkout rather than a
  // missing feature - and saying which device went missing is the whole diagnostic.
  if (!descriptor) throw new Error(`${at.id} is in that slot, but this build of the editor has no descriptor for it`);
  const values = {};
  for (const p of descriptor.params) {
    const position = at.positions[p.id];
    if (position !== undefined) values[p.id] = kit.descriptor.denormalize(p, position);
  }
  return {
    kit, descriptor, values, trackLabel,
    driven: new Map(Object.entries(at.driven ?? {})),
    // The names of whatever has been loaded onto a control that plays a file, by the option slot
    // it went into: what the control prints, and what a `.param()` written from the window says.
    extras: at.files ?? {},
    // The curves drawn onto a control that takes one, as the device reads them.
    shapes: at.shapes ?? null,
    // The lists a pattern handed over (a scale), by control and slot.
    lists: at.lists ?? null,
    // The outline of each file it plays (and of a space it synthesizes) as `waves`, and the frames
    // of each table loaded onto it as `tables`, for the pictures of them.
    ...(await deviceSources(kit, descriptor, values, at, { sampleRate: DEVICE_FIGURE_RATE })),
  };
}

/** What a figure needs and a knob does not: the tables it draws, and the rate it is drawn at. */
function deviceFigureOpts(state) {
  return {
    // The shipped set, built by the same code the C++ tables were translated from - a picture of
    // a different copy would be a picture of a different sound.
    // Then whatever this slot loaded into the spare slots, as the browser host does.
    tables: withLoadedTables(state.kit.tables.sharedBuiltInTables(), state.tables ?? null),
    extras: state.extras,
    shapes: state.shapes ?? null,
    lists: state.lists ?? null,
    waves: state.waves ?? null,
    sampleRate: DEVICE_FIGURE_RATE,
    // The tempo the track runs at, for a picture on the beat grid: a ducker's dip was drawn at
    // the nominal 120 while the device dipped at the song's 138 (seen live, 2026-10-28).
    bpm: clockOf(deckOfKey(state.trackLabel ?? '')).cps * 240,
  };
}

/** The figures that draw what a device is DOING rather than how it is set, and so always follow. */
const LIVE_DEVICE_FIGURES = new Set(['sample', 'meter', 'transfer', 'eq', 'shaper', 'sweep', 'duck', 'bands', 'loop']);

/**
 * A device's live answer as the window reads it: each driven control's value, position and
 * readout, and the pictures redrawn with them - the browser host's deviceLive, from the UGen's
 * report instead of the processor's.
 *
 * An equalizer's curve is drawn over its own output's spectrum, which the device measures and
 * sends with its report (own/dsp/spectrum.h), as the browser's does.
 */
// The latest live report of each open window's device, by `track|slot`: what a picture redrawn for
// a knob being moved is drawn with too. Without it a ducker's lane, which lays itself on the beat
// grid only with a report, flipped between that and the plain dip on every frame of a drag.
const lastLiveReports = new Map();

function deviceLiveBody(state, live, trackLabel, slot = null) {
  const { kit, descriptor } = state;
  const values = {};
  const merged = { ...state.values };
  for (const p of descriptor.params) {
    const position = live.positions[p.id];
    if (position === undefined) continue;
    const value = kit.descriptor.denormalize(p, position);
    merged[p.id] = value;
    if (state.driven.has(p.id)) {
      values[p.id] = { value, position, text: kit.descriptor.formatValue(p, value, state.extras?.[p.id] ?? null, merged) };
    }
  }
  const report = live.report;
  if (slot != null) lastLiveReports.set(`${trackLabel}|${slot}`, report ?? null);
  const opts = { ...deviceFigureOpts(state), report };
  const figures = (descriptor.figures ?? [])
    .filter((f) => LIVE_DEVICE_FIGURES.has(f.kind) || Object.values(f.params).some((id) => state.driven.has(id)))
    .map((f) => kit.figures.figuresFor(descriptor, Object.values(f.params).find((id) => state.driven.has(id)) ?? Object.values(f.params)[0], merged, opts))
    .flat();
  const seen = new Set();
  return { values, figures: figures.filter((f) => (seen.has(f.id) ? false : seen.add(f.id))) };
}

/** The panel model for a slot's device, as the editor draws it. */
function deviceWindow(state) {
  const built = state.kit.panel.buildPanel(state.descriptor, state.values, state.driven, deviceFigureOpts(state));
  // Which library a control that plays a file picks from: the wavetable folder for a table, the
  // samples for anything that is played (client.js's filePickEntries reads this).
  for (const section of built.sections) {
    for (const widget of section.widgets) {
      if (widget.takes === 'sample') widget.pack = widget.sampleAs === 'wavetable' ? 'wt' : 'files';
    }
  }
  return built;
}

/** Every widget on a panel, whichever section it is in. */
function widgetsOf(panel) {
  return panel.sections.flatMap((s) => s.widgets);
}

/**
 * What a finished gesture in a device window MEANS, which is the same question a gesture in a
 * plugin's own window answers: a `.param()` call while conf is armed for that track, and
 * otherwise a capture of the whole device.
 *
 * A device's program is its controls and the files on them, so the second half is the plugin
 * path unchanged - auto-pin writes them into the call as `{ state }`, in the browser's format
 * (osc-engine's deviceStateText), and `.preset()` restores them.
 */
// A sweep or a switch moved in a device window, kept for the header's capture (pattern-core's
// feedParamMove): a choice, a file and a control a state never holds are not movements.
// In the units `.param()` takes: a position 0..1 for a sweep, the value itself for a count.
function notePanelMove(trackLabel, slot, param, value, position, count) {
  if (param.options || param.takes || param.saved === false) return;
  const toggle = param.ui === 'toggle';
  const swept = !toggle && !count;
  patternCore.feedParamMove({
    deck: deckOfKey(trackLabel), trackId: trackLabel, slot, id: param.id, name: param.name,
    ...(swept
      ? { min: 0, max: 1, curve: 'lin', curveExp: null, step: null, value: position }
      : { min: param.min, max: param.max, curve: param.curve ?? 'lin', curveExp: param.curveExp ?? null, step: param.step ?? null, value }),
    widget: toggle ? 'toggle' : 'knob',
  });
}

function noteDeviceEdit(trackLabel, slot, param, arg) {
  // A control a state never holds (a looper's Record) is played, not edited: nothing to file.
  if (param.saved === false) return;
  if (conf && conf.trackId === trackLabel) {
    if (!conf.seen.has(param.name)) {
      conf.seen.add(param.name);
      console.log(`[conf] capturing "${param.name}" (track "${trackLabel}" slot ${slot})`);
    }
    conf.touched.set(`${slot}|${param.name}`, { slot, name: param.name, value: arg });
    return;
  }
  handlePluginEdited(trackLabel, slot);
}

/**
 * The window closed: take any edit made in it, then hand the slot back to its pattern - the
 * browser host's order. Only an edit the window reported: a device is never asked on the
 * off-chance (see captureOpenEditors). Taken before the hold is lifted, so the capture reads what
 * you made rather than whatever the pattern puts there next; a device's capture is read from the
 * engine's own record of its controls, so taking it now interrupts nothing.
 */
async function releaseDeviceSlot(trackLabel, slot) {
  const key = `${trackLabel}|${slot}`;
  if (!handTaken.has(key)) return false;
  if (autoPinDirty.has(key)) await flushPluginCaptures();
  handTaken.delete(key);
  syncStateHold(key);
  return true;
}

/**
 * One control of an open device window, set from the panel.
 *
 * The gesture sends a 0..1 position and this turns it into a real value on the control's own
 * curve, because the units and the curve belong to the descriptor and the panel should not carry
 * a second copy of them. What comes back is what to print under the knob, the pictures the
 * control appears in, and what to write in the code - so a value set live and a value written
 * down can never disagree about how the same number is spelled.
 */
async function setDeviceParam(body) {
  const trackLabel = String(body?.trackId ?? '');
  const slot = Number(body?.slot ?? 0);
  const state = await deviceInSlot(trackLabel, slot);
  if (!state) throw new Error(`there is no device in slot ${slot} of "${trackLabel}" - evaluate the buffer and try again`);
  const { kit, descriptor } = state;
  // A gesture that moves TWO controls at once - an equalizer vertex, which is a frequency and a
  // gain and has no business picking one of them per frame. Each is set the way a single one
  // would be, and the answer carries the pictures of all of them once.
  if (Array.isArray(body?.params)) {
    const done = [];
    const mark = patternCore.moveMark();
    for (const one of body.params) done.push(await setDeviceParam({ ...one, trackId: trackLabel, slot, commit: false }));
    // Moved together, so captured together (see pattern-core's paramMovesTogether).
    patternCore.paramMovesTogether(mark, trackLabel, slot, done.map((r) => r.id));
    if (body.commit) {
      const after = await deviceInSlot(trackLabel, slot);
      for (const one of body.params) {
        const p = kit.descriptor.findParam(descriptor, String(one.id ?? ''));
        if (p) noteDeviceEdit(trackLabel, slot, p, kit.panel.paramArgFor(descriptor, p.id, after.values[p.id], after.extras));
      }
    }
    const seen = new Set();
    return { batch: done, figures: done.flatMap((r) => r.figures ?? []).filter((f) => (seen.has(f.id) ? false : seen.add(f.id))) };
  }
  const id = String(body?.id ?? '');
  const found = kit.descriptor.findParam(descriptor, id);
  if (!found) throw new Error(`"${descriptor.id}" has no control called ${JSON.stringify(id)}`);
  // A FILE, named for a control that plays one: a granulator's sample, a convolver's impulse
  // response. It goes to the engine as written - the engine finds it, has it read into the
  // device and points the control at the slot it landed in - and the answer is read back out of
  // the engine, because WHICH slot that was is the engine's answer and not this one's.
  if (typeof body.sample === 'string' && found.takes === 'sample') {
    mappedEngine?.setParam(engineTrack(trackLabel), slot, found.id, body.sample, engine.getTime());
    // A file in a pack the server is still reading lands when the pack is in, so the answer waits
    // for it, as the browser host's does: drawn straight away, the picture would be of the empty
    // slot, and would sit there until something else redrew it.
    await engine.sampleSettled?.(engineTrack(trackLabel), slot);
    const after = (await deviceInSlot(trackLabel, slot)) ?? state;
    const value = after.values[found.id] ?? 0;
    if (body?.commit) noteDeviceEdit(trackLabel, slot, found, kit.panel.paramArgFor(descriptor, found.id, value, after.extras));
    return {
      id: found.id,
      name: found.name,
      value,
      position: kit.descriptor.normalize(found, value),
      text: kit.descriptor.formatValue(found, value, after.extras?.[found.id] ?? null, after.values),
      arg: kit.panel.paramArgFor(descriptor, found.id, value, after.extras),
      // The option list, which has grown by one: the file's own name is on it now.
      options: widgetsOf(deviceWindow(after)).find((w) => w.id === found.id)?.options ?? null,
      figures: kit.figures.figuresFor(descriptor, found.id, after.values, { ...deviceFigureOpts(after), report: lastLiveReports.get(`${trackLabel}|${slot}`) ?? null }),
    };
  }
  const value = body.position === undefined
    ? kit.descriptor.clampParam(found, Number(body.value))
    : kit.panel.valueFromPosition(descriptor, found.id, body.position);
  const count = kit.descriptor.isCount(found);
  notePanelMove(trackLabel, slot, found, value, kit.descriptor.normalize(found, value), count);
  // The engine takes what `.param()` takes: a position for a sweep, an index for a choice, the
  // count itself for a count.
  const arg = found.options
    ? Math.round(value)
    : found.ui === 'toggle' ? (value >= 0.5 ? 1 : 0)
      : count ? value : kit.descriptor.normalize(found, value);
  // The hand's value stays rather than the code's being polled back over it; the editor writes it
  // into the code's `.param()`, and the next evaluation plays that.
  if (found.saved !== false) schedulers.get(trackLabel)?.takeParamByHand(slot, [found.id, found.name]);
  mappedEngine?.setParam(engineTrack(trackLabel), slot, found.id, arg, engine.getTime());
  if (body?.commit) noteDeviceEdit(trackLabel, slot, found, kit.panel.paramArgFor(descriptor, found.id, value, state.extras));
  return {
    id: found.id,
    name: found.name,
    value,
    position: kit.descriptor.normalize(found, value),
    text: kit.descriptor.formatValue(found, value, state.extras?.[found.id] ?? null, state.values),
    // The argument, not the whole call: the editor overwrites the argument of a `.param()` that
    // is already there rather than appending a second one.
    arg: kit.panel.paramArgFor(descriptor, found.id, value, state.extras),
    // The pictures this control appears in, redrawn - a wavetable's waveform, a filter's
    // response, an envelope's curve. Only the ones that name it: a drag sends a control per
    // frame, and answering with all of them would rebuild a table stack to move a cutoff.
    figures: kit.figures.figuresFor(descriptor, found.id, { ...state.values, [found.id]: value }, { ...deviceFigureOpts(state), report: lastLiveReports.get(`${trackLabel}|${slot}`) ?? null }),
  };
}

/**
 * Capture every slot edited since the last flush. Safe to call at any time and from anywhere:
 * concurrent callers share the one pass (captures are serialized - each is a disk write in sclang,
 * and two writeProgram calls must not race for the same slot's temp file), and a slot that can't
 * be captured is logged rather than thrown, so a flush never fails the request it rides on.
 */
// ---------------------------------------------------------------------------------------------
// Quiet-track captures. Deferred mode keeps a mid-set edit only in its plugin until a stop or a
// save, and a long set can go an hour without either - an hour of sound design a crash would take
// with it. But a capture only costs anything where the plugin can be heard: the suspension drops
// the notes and the processing of a plugin nobody is listening to just as harmlessly as it does
// with the clock stopped. So a held slot is captured as soon as its track goes quiet:
//
//   - stopped: muted, soloed away, or otherwise not playing (it rings out first - see the hold),
//   - silenced: its gain or postgain at zero this moment (a midicc() mute on a controller reads
//     here as it does in the poll), its desk fader or its deck's crossfade at zero, or the same
//     for any group it plays through.
//
// Quiet has to last before it counts: long enough for a stopped track's release tails and the
// effects' tails behind a closed gain. The instrument slot behind a closed gain has nothing to
// wait for - the gain is after it - so it goes sooner. A track the buffer no longer has is left
// alone: there is nowhere to write it (see the eval's rename follow for the case that matters).
// ---------------------------------------------------------------------------------------------

const QUIET_LEVEL = 0.001;
const QUIET_TAIL_MS = 3000;
const QUIET_INSTRUMENT_MS = 500;
const QUIET_TICK_MS = 250;
// "trackId|slot" -> when its track was last seen going quiet, while it has stayed quiet.
const quietSince = new Map();
// The track keys each deck's buffer had at its last eval.
const bufferKeys = { a: new Set(), b: new Set() };

/** 'stopped', 'silenced', or null for a track someone can hear right now. */
function trackQuiet(key) {
  const sch = schedulers.get(key);
  if (!sch || !sch.running) return 'stopped';
  const closed = (k) => {
    const s = schedulers.get(k);
    if (s && ['gain', 'postgain'].some((n) => {
      const v = s.channelNow(n);
      return v != null && Math.abs(v) <= QUIET_LEVEL;
    })) return true;
    return mixState.perTrack.get(k)?.get('fader') === 0;
  };
  if ([key, ...mixGroupChain(key)].some(closed)) return 'silenced';
  const deck = deckOfKey(key);
  if (mixState.dj && deckXfGain(deck) * mixState.faders[deck] <= QUIET_LEVEL) return 'silenced';
  return null;
}

function quietCaptureTick() {
  if (AUTOPIN_MODE !== 'deferred' || !engine || (transport?.paused ?? true) || !autoPinDirty.size) {
    quietSince.clear();
    return;
  }
  const now = Date.now();
  const due = new Set();
  for (const [k, { trackId, slot }] of autoPinDirty) {
    const why = bufferKeys[deckOfKey(trackId)]?.has(trackId) ? trackQuiet(trackId) : null;
    if (!why) {
      quietSince.delete(k);
      continue;
    }
    if (!quietSince.has(k)) quietSince.set(k, now);
    const wait = why === 'silenced' && slot === 0 ? QUIET_INSTRUMENT_MS : QUIET_TAIL_MS;
    if (now - quietSince.get(k) >= wait) due.add(k);
  }
  for (const k of [...quietSince.keys()]) if (!autoPinDirty.has(k)) quietSince.delete(k);
  if (!due.size || autoPinRun) return;
  const still = (k) => due.has(k) && autoPinDirty.has(k) && trackQuiet(autoPinDirty.get(k).trackId) != null;
  const run = captureDirtyPlugins(still)
    .then(() => {
      const done = [...due].filter((k) => !autoPinDirty.has(k));
      if (done.length) console.log(`[auto-pin] captured ${done.join(', ')} while the track was quiet`);
    })
    .finally(() => {
      if (autoPinRun === run) autoPinRun = null;
    });
  autoPinRun = run;
  autoPinRunAll = false;
}
setInterval(quietCaptureTick, QUIET_TICK_MS).unref?.();

function flushPluginCaptures() {
  // A quiet-track pass in flight captures only some slots, so a flush asked for meanwhile runs
  // after it rather than being answered by it.
  if (!autoPinRun || !autoPinRunAll) {
    const prev = autoPinRun;
    const run = (prev ? prev.catch(() => {}) : Promise.resolve())
      .then(() => captureDirtyPlugins())
      .finally(() => {
        if (autoPinRun === run) {
          autoPinRun = null;
          autoPinRunAll = false;
        }
      });
    autoPinRun = run;
    autoPinRunAll = true;
  }
  return autoPinRun;
}

// `which` narrows the pass to the slots it says yes to (by "trackId|slot" key), asked again before
// each one: the quiet-track captures below, where a track can come back up mid-pass.
async function captureDirtyPlugins(which = null) {
  if (!engine) return;
  for (;;) {
    const next = which ? [...autoPinDirty].find(([k]) => which(k)) : autoPinDirty.entries().next().value;
    if (!next) break;
    const [key, { trackId, slot, plugin, preset, speculative }] = next;
    autoPinDirty.delete(key);
    // Reordering a chain moves which plugin a slot holds. A pending capture for slot 2 would then
    // read - and the editor would write - the wrong plugin's program, so drop it instead. The
    // plugin still holds the edit; touching it again captures it where it now lives.
    const now = pluginInSlot(trackId, slot);
    if (plugin && now !== plugin) {
      // Only worth a line for an edit someone actually made: a speculative capture is asking on
      // the off-chance, and "the slot you didn't say you'd changed has changed hands" is noise.
      if (!speculative) console.log(`[auto-pin] skipped ${trackId} slot ${slot}: it held ${plugin} when it was edited and holds ${now ?? 'nothing'} now`);
      continue;
    }
    try {
      // The freeze's timeout counts from the GESTURE until here, and in deferred mode that can be a
      // whole performance ago. The slot just left the dirty list (above), and the serialization
      // below takes real time - long enough for the editor's poll to come round and see a hold
      // that is neither waiting to be captured nor young. Restarted now, so the capture itself is
      // never what thaws the slot; restarted again once the program is in hand, below.
      const holding = uncaptured.get(key);
      if (holding) holding.at = Date.now();
      const t0 = performance.now();
      const state = await engine.getPluginState(engineTrack(trackId), slot);
      const ms = performance.now() - t0;
      // Nearly all of this is the plugin serializing itself with its processing suspended - the
      // gzip on our side is off the event loop (see osc-engine). Worth logging when it's slow:
      // it's the only part of a capture anyone can hear.
      if (ms > AUTOPIN_SLOW_MS) {
        console.log(`[auto-pin] ${trackId} slot ${slot}: plugin took ${Math.round(ms)}ms to hand over its program`);
      }
      // Into the store, and the editor is handed the handle: a program is megabytes, and the
      // buffer it would be written into is copied on every autosave, checkpoint and eval (see
      // blobs.js). Nothing downstream can tell the difference - the scheduler compares states as
      // opaque strings, and the engine resolves the handle when it loads one.
      const handle = await blobs.putBlob(state);
      // A capture nobody asked for answers its own question here: the same bytes as last time mean
      // the plugin was not touched, and the whole point of asking was to find out (see
      // captureOpenEditors). Nothing further happens - the buffer is already right about this slot.
      // Two baselines, because either alone leaves a hole. The last capture is the direct one. The
      // scheduler's is what it last PUSHED into the slot (a `.preset(...)` swap, a `{ state }`
      // argument): it covers the first speculative capture of a slot never captured before, and a
      // program the pattern put there after the gesture that queued this one - without it, either
      // would read as an edit and file a sound nobody dialled in back into the code.
      const unchanged = handle === lastCapturedState.get(key)
        || handle === stateHandle(slotState(trackId, slot, now));
      lastCapturedState.set(key, handle);
      if (speculative) {
        if (unchanged) {
          // The plugin has just shown it holds this program, so a scheduler with no record of the
          // slot gets one: otherwise its next swap re-loads what is already in, and a load resets
          // the plugin's voices. Only where it has none - a record kept as a whole state (a shared
          // file's) is the same program under a string the code would no longer compare equal to.
          if (slotState(trackId, slot, now) == null) markSlotState(trackId, slot, now, handle);
          continue;
        }
        // It WAS an edit, just an unreported one. From here it is one: frozen until the code has
        // it, exactly as if the plugin had said so itself.
        noteHandEdit(key);
      }
      // The time the editor has to file this starts HERE, not at the gesture (nor at the start of
      // the capture): a program that took seconds to hand over leaves the editor the whole window.
      const held = uncaptured.get(key);
      if (held) held.at = Date.now();
      autoPinReady.set(key, { trackId, slot, plugin, preset, state: handle, seq: held?.seq ?? 0 });
      // The buffer will not carry this for another poll or two, and an eval in that gap would push
      // the preset's definition - the program as it was BEFORE this tweak - into the plugin. A
      // chain edit makes that certain, since reopening a plugin means something must be pushed. So
      // the scheduler is told what the plugin really holds, keyed by the preset the tweak belongs
      // to: the slot is only where the plugin sits today, and a reorder moves it.
      if (preset) {
        capturedPresetOf.set(key, { plugin, preset, seq: held?.seq ?? 0 });
        schedulers.get(trackId)?.noteCapturedPreset(plugin, preset, handle);
      }
      // The state came *from* the plugin, so the next eval must not push it straight back:
      // tell the track's scheduler it's already applied. Without this, every eval would have
      // the plugin re-chew a state it already has (a reload, and an audible one on some).
      // Marked under the handle, because that is what the code the next eval reads will say.
      markSlotState(trackId, slot, mappedEngine?.chains.get(engineTrack(trackId))?.[slot], handle);
    } catch (e) {
      // Slot emptied, engine restarted mid-gesture, writeProgram refused - all recoverable and
      // all self-correcting on the next edit. Log once per slot so it's diagnosable, but not for a
      // capture nobody asked for: an empty slot answering "no plugin" is the expected answer there.
      if (!speculative) console.log(`[auto-pin] could not capture ${trackId} slot ${slot}: ${e.message ?? e}`);
      // Nothing will ever file this one, so it must not go on freezing the slot: the plugin's
      // window being open is the only reason left to, and the next edit captures again.
      uncaptured.delete(key);
      syncStateHold(key);
    }
  }
}

// Pruning is housekeeping, not part of answering the request: it runs after a delay, coalesced,
// so a burst of evals prunes once and never between the notes of one.
let pruneTimer = null;
function schedulePrune() {
  if (pruneTimer) return;
  pruneTimer = setTimeout(() => {
    pruneTimer = null;
    // Oldest first, then the states they were holding alive: a knob held for a minute is a hundred
    // captures and a hundred stored programs, and the ones no session and no history entry mentions
    // any more are simply gone (see blobs.js). Ordered, not raced - a session or snapshot deleted
    // after the sweep read it would leave its states behind until the next round, which is harmless
    // but pointless.
    Promise.resolve(expireWipSessions())
      .then(() => expireReplays())
      .then(() => pruneSnapshots())
      .then(() => sweepStates())
      .then(({ deleted, freed }) => {
        if (deleted) console.log(`[poptart] released ${deleted} captured plugin state(s), ${(freed / 1048576).toFixed(1)}MB`);
      })
      .catch((e) => console.error(`[poptart] snapshot prune failed: ${e.message ?? e}`));
  }, 30000).unref();
}

// Handles the editor's live buffer mentions, held out of the sweep by name rather than by age.
// Refreshed from both places the server sees that buffer - the eval request and the autosave - so
// a state stays safe from the moment it is written into the code, whether or not it has reached a
// file yet.
const liveStateIds = { a: new Set(), b: new Set() }; // per deck - both decks' states are in use

// Mark and sweep the captured states: everything a session, a snapshot, the prebake, a snippet or
// a replay names (a replay through its small `.states` sidecar - see replays.js), and whatever
// the decks hold right now, is kept.
function sweepStates() {
  return blobs.sweepBlobs({
    scanDirs: [WIP_DIR, SNAPSHOT_DIR, PREBAKE_DIR, snippets.SNIPPETS_DIR, replays.dir],
    alsoKeep: [...liveStateIds.a, ...liveStateIds.b, ...djFxBlobIds()],
  });
}

// Replays nobody kept go after the retention setting's days - 30 unless changed, 0 for never.
const replayKeepDays = () => Number(settings.replayRetentionDays ?? replayLog.REPLAY_KEEP_DAYS);
function expireReplays() {
  const days = replayKeepDays();
  if (!(days > 0)) return;
  const { deleted, freed } = replays.prune(days);
  if (deleted) console.log(`[poptart] expired ${deleted} replay(s) older than ${days} day(s), ${(freed / 1048576).toFixed(1)}MB`);
}

// The retention policy, if the settings tab has been asked for one: session files older than
// `wipRetentionMonths` go, which is also what lets the state store shrink (a session pins the
// states it names). Off unless set, and off is the default - a session file is the recovery net
// for work that was never named, and how long that is worth keeping isn't the app's call.
function expireWipSessions() {
  const months = Number(settings.wipRetentionMonths ?? 0);
  if (!(months > 0)) return;
  const { deleted, freed } = pruneWipSessions(months);
  if (deleted) {
    console.log(`[poptart] expired ${deleted} session(s) older than ${months} month(s), ${(freed / 1048576).toFixed(1)}MB`);
  }
  const sets = setLog.pruneSetLogs(months); // set tracklists keep the same hours as the sessions
  if (sets.deleted) console.log(`[poptart] expired ${sets.deleted} set tracklist(s) older than ${months} month(s)`);
}

// ---------------------------------------------------------------------------------------------
// API handlers, keyed "METHOD /path" and dispatched by the plumbing at the bottom of the file.
// ---------------------------------------------------------------------------------------------

// Walked sample trees, held briefly for /api/findSamples (see there). Keyed by folder; a handful
// of folders at a time is all a search session touches, so the map is trimmed rather than managed.
const walkCache = new Map(); // dir -> { at, walk: Promise }
const WALK_CACHE_MS = 5000;
const WALK_CACHE_MAX = 8;

function cachedWalk(dir, run) {
  const now = Date.now();
  const hit = walkCache.get(dir);
  if (hit && now - hit.at < WALK_CACHE_MS) return hit.walk;
  const walk = run().catch((err) => { walkCache.delete(dir); throw err; });
  walkCache.delete(dir); // re-insert, so the map stays in oldest-first order for the trim below
  walkCache.set(dir, { at: now, walk });
  for (const [key, val] of [...walkCache]) {
    if (key !== dir && now - val.at >= WALK_CACHE_MS) walkCache.delete(key);
  }
  while (walkCache.size > WALK_CACHE_MAX) walkCache.delete(walkCache.keys().next().value);
  return walk;
}

const routes = {
  // The editor pushing what the projector shows. `listeners` comes back so the editor can say
  // in the settings panel whether anything is actually reading the feed.
  'POST /api/projector': async (body) => ({
    status: 200,
    body: { listeners: setProjectorFrame(body) },
  }),

  'GET /api/status': async () => ({
    status: 200,
    // `scale` is whatever setscale() last set (the prebake may have, before any eval), so a fresh
    // page load already knows the key its piano roll should be drawing.
    // `scan` is the plugin scan's live state (see osc-engine's scan-progress.js). It is here
    // rather than on its own endpoint because the editor already polls this one, and because on
    // a fresh machine the scan IS the status: the engine is up, and nothing that needs a plugin
    // will work until it finishes.
    body: {
      loaded: !!engine,
      error: engineError,
      scale: patternCore ? patternCore.globalScale() : null,
      tunings: patternCore ? patternCore.registeredTunings() : [], // the .scl files scale names may use, for the editor's own parse
      groove: patternCore ? grooveReport(patternCore.globalGroove()) : null,
      scan: engine?.scanStatus ? engine.scanStatus() : null,
      // How full the audio server is. Here for the same reason the scan is: the editor already
      // polls this, and when it matters it is the status - past a full server scsynth stops being
      // able to create anything and only a restart recovers it. Stale (an engine that stopped
      // answering) reads as null rather than as the last good number.
      load: serverLoad && Date.now() - serverLoad.at < 15000 ? serverLoad : null,
    },
  }),

  // Both plugin-list endpoints run through the prefer-VST3 filter (settings tab, default on):
  // a VST2 entry is hidden when a VST3 with the same name exists. The scan itself still probes
  // everything, and an exact `.synth("Name.vst")` id still loads - this only shapes the list
  // the browser and autocomplete see.
  //
  // poptart's OWN devices lead both lists (osc-engine/native-devices.js), because a name that
  // `.synth()` and `.fx()` accept and the editor never offers is a feature nobody finds - and
  // because they are the half of the list that is there on a machine with no plugins installed
  // at all. They are not filtered: a device is neither a VST2 nor a VST3 and shadows nothing.
  'POST /api/scanPlugins': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const result = await engine.scanPlugins(body.extraPaths ?? []);
    if (settings.preferVst3 !== false) result.plugins = preferVst3(result.plugins);
    result.plugins = [...deviceRows(), ...result.plugins];
    return { status: 200, body: result };
  },

  'GET /api/knownPlugins': async () => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const plugins = await engine.getKnownPlugins();
    const found = settings.preferVst3 !== false ? preferVst3(plugins) : plugins;
    return { status: 200, body: [...deviceRows(), ...found] };
  },

  'GET /api/midiDevices': async () => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    return { status: 200, body: await engine.getMidiDevices() };
  },

  // Sample packs on disk - one folder per pack under the samples root (see osc-engine's
  // samples.js). Files come back in the same filename-sorted order the sampler indexes them
  // in, so a file's position in the list is its `s("pack:idx")` index. Reads the filesystem
  // directly rather than going through the engine, so it works even before the engine is up.
  'GET /api/samples': async () => {
    const { samplesRoot, listPackFiles, builtInPacks } = require('@poptart/osc-engine/samples');
    const root = samplesRoot();
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      // missing root = no packs, not an error
    }
    const own = entries
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => ({ name: e.name, files: (listPackFiles(e.name) ?? []).map((f) => path.basename(f)) }))
      .filter((p) => p.files.length > 0);
    // The shipped packs (pt_kit, bd, …) too, except where a library folder of that name plays instead.
    const mine = new Set(own.map((p) => p.name));
    const packs = [
      ...own,
      ...builtInPacks().filter((p) => !mine.has(p.name)).map((p) => ({ name: p.name, files: p.files.map((f) => path.basename(f)) })),
    ];
    // The packs that are lists of files where they live (the dropped `files`), unless a library
    // folder of the same name plays in their place - it is then already in the list above.
    const { listedPackNames } = require('@poptart/osc-engine/listed-packs');
    for (const name of listedPackNames()) {
      if (packs.some((p) => p.name === name)) continue;
      const files = (listPackFiles(name) ?? []).map((f) => path.basename(f));
      if (files.length) packs.push({ name, files });
    }
    packs.sort((a, b) => a.name.localeCompare(b.name));
    return { status: 200, body: { root, packs } };
  },

  // The file picker's three reads (client.js's filePickEntries and selectFilePick), which the
  // browser build answers from its own store (public/web/host.mjs) and the desktop answers from
  // the sample library. A wavetable control picks from the `wt` pack (see deviceWindow), which
  // is a folder of that name in the library - and an empty answer where there is none, so the
  // picker still opens on the device's own tables.
  'GET /api/files': async (query) => {
    const { listPackFiles } = require('@poptart/osc-engine/samples');
    return { status: 200, body: filePreview.packFiles(String(query?.pack ?? 'files'), { listPackFiles }) };
  },
  'POST /api/wavetablePreview': async (body) => {
    const { listPackFiles } = require('@poptart/osc-engine/samples');
    const kit = await deviceKit();
    const preview = filePreview.wavetablePreview(body?.ref, {
      listPackFiles, decodeWav: kit.wavfile.decodeWav, framesOf: kit.wavfile.framesOf, tables: kit.tables.sharedBuiltInTables(),
    });
    return { status: 200, body: preview };
  },
  'POST /api/samplePreview': async (body) => {
    const { listPackFiles } = require('@poptart/osc-engine/samples');
    const { readWavRaw } = require('@poptart/osc-engine/wav');
    return { status: 200, body: filePreview.samplePreview(body?.ref, { listPackFiles, readWavRaw }) };
  },

  // The sample-library folder shown/edited in the settings tab. `envOverride` is true when
  // POPTART_SAMPLES_DIR is set, in which case the saved folder is ignored until it's unset.
  'GET /api/samplesDir': async () => {
    const { samplesRoot } = require('@poptart/osc-engine/samples');
    return {
      status: 200,
      body: { dir: samplesRoot(), envOverride: !!process.env.POPTART_SAMPLES_DIR },
    };
  },

  // Filesystem folder browser for the settings-tab folder picker. Query `path` is the folder to
  // list (absolute, or ~-relative; defaults to home); returns its immediate subfolders plus its
  // parent so the client can navigate up. Hidden (dot) folders are included on purpose - the
  // default library lives in ~/.poptart. Only ever lists one directory (never recurses), so this
  // stays cheap. If the requested folder doesn't exist or can't be read (e.g. the default
  // ~/.poptart/samples on a fresh install), it walks up to the nearest readable ancestor and
  // lists that instead, so the picker always opens somewhere navigable rather than an error.
  'GET /api/browseDir': async (query) => {
    const raw = (query.path || '').trim();
    const expanded = raw.startsWith('~')
      ? path.join(os.homedir(), raw.slice(1))
      : (raw || os.homedir());
    const listDir = (d) => fs.readdirSync(d, { withFileTypes: true })
      .filter((e) => {
        if (e.isDirectory()) return true;
        if (!e.isSymbolicLink()) return false;
        try { return fs.statSync(path.join(d, e.name)).isDirectory(); } catch { return false; }
      })
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));

    let dir = path.resolve(expanded);
    let dirs;
    for (;;) {
      try { dirs = listDir(dir); break; } catch {
        const up = path.dirname(dir);
        if (up === dir) break; // reached the filesystem root; give up
        dir = up;
      }
    }
    if (!dirs) throw new Error(`can't read ${path.resolve(expanded)}`);
    const parent = path.dirname(dir);
    // The audio files in it too, for the pack panel, which picks files as well as folders. The
    // settings folder picker ignores them. And where the sample library is, so a pick under it can
    // be written relative to the root (which is how a pack travels with the library).
    const { isAudioName, samplesRoot } = require('@poptart/osc-engine/samples');
    let files = [];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => (e.isFile() || e.isSymbolicLink()) && isAudioName(e.name))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch { /* listed the dirs a moment ago - a race; files stay empty */ }
    return { status: 200, body: { path: dir, parent: parent === dir ? null : parent, dirs, files, samplesRoot: path.resolve(samplesRoot()) } };
  },

  // Everything audio under a folder, for the pack panel: `q` filters (all terms must appear in the
  // path), no `q` is the whole tree - which is what adding a folder recursively takes. The walk is
  // capped; `truncated` says it saw only part of the tree, and `matched` is the real count when
  // more matched than `limit` returns.
  //
  // A search is a request per keystroke over the same tree, so the walk is held for a few seconds:
  // typing costs one walk, not one per letter, and a folder that changed on disk is still picked up
  // by the time anyone notices.
  'GET /api/findSamples': async (query) => {
    const raw = (query.path || '').trim();
    const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : (raw || os.homedir());
    const dir = path.resolve(expanded);
    const limit = Math.max(1, Math.min(20000, Number(query.limit) || 500));
    const { walkAudioFiles, matchAudioPaths } = require('@poptart/osc-engine/samples');
    let walked;
    try {
      if (!fs.statSync(dir).isDirectory()) throw new Error('not a folder');
      walked = await cachedWalk(dir, () => walkAudioFiles(dir));
    } catch {
      throw new Error(`can't read ${dir}`);
    }
    const hits = matchAudioPaths(walked.files, query.q || '');
    return {
      status: 200,
      body: {
        path: dir,
        files: hits.slice(0, limit),
        matched: hits.length,
        total: walked.files.length,
        truncated: !!walked.truncated,
      },
    };
  },

  // A file dropped into the pack panel from the desktop: where it lives on the disk. The browser
  // hands the page a dropped file's name, size and bytes and never its path, and a pack entry is
  // a path - so the file is found again by those three (Spotlight for the name, the bytes' hash
  // to tell it from a namesake; see sample-locate.js). Nothing is copied or moved. Body: { name,
  // size, sha256, hint? (the folder the panel is browsing, walked first if Spotlight has nothing) }.
  // `file` is the absolute path, or null when nothing on the disk is that file. A drag that names
  // the file by path already (a file:// URL from a sample service's app) sends { path } instead,
  // and gets it back checked - an audio file that exists - or null.
  'POST /api/locateSample': async (body) => {
    const { isAudioName, samplesRoot, walkAudioFiles } = require('@poptart/osc-engine/samples');
    if (body.path != null) return { status: 200, body: { file: await verifyDroppedPath(body.path, { isAudioName }) } };
    const file = await locateDroppedFile({
      name: body.name,
      size: body.size,
      sha256: body.sha256,
      hints: body.hint ? [String(body.hint)] : [],
      samplesRoot: samplesRoot(),
      isAudioName,
      walk: walkAudioFiles,
    });
    return { status: 200, body: { file } };
  },

  // Audio dropped on the code: into the `files` pack, as the path where it lives. Body: { path }
  // when the drag named the file, else { name, size, sha256, hint? } to find it as the pack panel
  // does (see locateSample). -> { ref, index, name, path, shadowed } - `ref` is what s() plays it by.
  'POST /api/files/add': async (body) => {
    const pack = String(body?.pack ?? DROPPED_FILES_PACK);
    if (pack !== DROPPED_FILES_PACK) throw new Error(`only the "${DROPPED_FILES_PACK}" pack takes dropped files here`);
    const { isAudioName, samplesRoot, walkAudioFiles } = require('@poptart/osc-engine/samples');
    const added = await addDroppedSample(body ?? {}, {
      store: droppedFiles,
      find: (item) => locateDroppedFile({
        name: item.name, size: item.size, sha256: item.sha256,
        hints: item.hint ? [String(item.hint)] : [],
        samplesRoot: samplesRoot(), isAudioName, walk: walkAudioFiles,
      }),
      verify: (p) => verifyDroppedPath(p, { isAudioName }),
      shadowed: () => {
        try { return fs.statSync(path.join(samplesRoot(), DROPPED_FILES_PACK)).isDirectory(); } catch { return false; }
      },
    });
    engine?.forgetSamplePack?.(DROPPED_FILES_PACK); // the next event reads the list again
    return { status: 200, body: added };
  },

  // The audio files on the system clipboard, for ⌘V on the pack list: what "copy" in Finder or a
  // sample service's app put there, as the paths where they live (see pasteboard.js for why a
  // paste, and not a drag, is the way in from such an app). `files` is the audio that exists;
  // `skipped` names what was on the clipboard but isn't a sample; `types` is what the clipboard
  // carried, for the console when there was nothing usable.
  'GET /api/pasteboardFiles': async () => {
    const { isAudioName } = require('@poptart/osc-engine/samples');
    const { types, files: raw } = await readPasteboardFiles();
    const files = [];
    const skipped = [];
    for (const p of raw) {
      if (!isAudioName(p)) { skipped.push(path.basename(p)); continue; }
      const file = await verifyDroppedPath(p, { isAudioName });
      if (file) files.push(file);
      else skipped.push(path.basename(p));
    }
    return { status: 200, body: { files, skipped, types } };
  },

  // Which FILE a sampler chain is playing - what the slice editor draws the waveform of. Query:
  // { ref, i? }, `ref` in the engine's own namespaced spelling (a bare name is a folder pack,
  // "sp:" a named one, "file:" one path under the samples root, "rec:" a bounce) and `i` the
  // index within it, wrapped exactly as the sampler wraps it.
  //
  // Resolved here rather than in the browser because only this side can read the disk: a pack is
  // a folder whose contents the editor has never seen. Deliberately mirrors OscEngine's
  // _resolveSource - the panel must open the file that is actually sounding, not a near miss.
  'GET /api/sampleFile': async (query) => {
    const { sampleKey } = require('@poptart/osc-engine/samples');
    const ref = String(query.ref ?? '').trim();
    if (!ref) throw new Error('sampleFile needs a source ref');
    const files = sampleRefFiles(ref);
    if (!files?.length) return { status: 200, body: { ref, file: null, count: 0 } };
    const n = Number(query.i);
    const i = ((Math.round(Number.isFinite(n) ? n : 0) % files.length) + files.length) % files.length;
    // `key` is how a slice set names this file (see samples.js sampleKey). Handed back rather than
    // derived in the browser so the markers the editor files under it and the ones the engine looks
    // up while playing are keyed by the same rule.
    const body = { ref, file: files[i], key: sampleKey(files[i]), index: i, count: files.length };
    // `names=1`: every file's name as well, in index order - what the piano roll's index axis
    // labels its rows with. Asked for separately since the waveform fetches never need the list.
    if (query.names) body.names = files.map((f) => path.basename(f));
    return { status: 200, body };
  },

  // The slice editor's auto-slice: one file's transients, at a sensitivity the slider sets.
  // Query: { file (absolute, or relative to the samples root - the two spellings a pack entry has),
  // sensitivity? (1 = what .slice() itself chops on) }.
  //
  // The same detectOnsets the sampler uses, on the same analysis worker, so at sensitivity 1 the
  // markers drawn here ARE the slices a pattern with no .slices() would play - the editor starts
  // from what you were already hearing. WAV-only, like the analysis itself: `slices: null` is an
  // honest "nothing to detect here", and the panel says so rather than drawing a lie.
  'GET /api/sampleSlices': async (query) => {
    const { isAudioName, samplesRoot, clampSensitivity } = require('@poptart/osc-engine/samples');
    const raw = String(query.file ?? '').trim();
    if (!raw || !isAudioName(raw)) throw new Error('sampleSlices needs an audio file');
    const file = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(samplesRoot(), raw);
    // Clamped with the detector's own bounds rather than a second copy of them (see samples.js).
    const sensitivity = clampSensitivity(query.sensitivity);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      throw new Error(`can't read ${path.basename(file)}`);
    }
    // Dragging the slider is a request per frame over the same file; keyed on the file's identity
    // (an edit in place must not answer from the old analysis) plus the sensitivity it was run at.
    const cacheKey = `${file}|${Math.round(st.mtimeMs)}|${st.size}|${sensitivity}`;
    let slices = sampleSliceCache.get(cacheKey);
    if (slices === undefined) {
      slices = await analysis.analyzeSlices(file, { sensitivity });
      sampleSliceCache.set(cacheKey, slices);
      while (sampleSliceCache.size > 64) sampleSliceCache.delete(sampleSliceCache.keys().next().value);
    }
    return { status: 200, body: { file, sensitivity, slices } };
  },

  // The feel of a recording, as a groove table: every hit in the file is found and timed (the
  // analysis worker), then measured against a grid (pattern-core's groove-extract). The editor
  // hands the result to the groove panel's lanes as a DRAFT to correct, never straight into a
  // definition - what came off the file is a measurement, and whether it is the feel somebody
  // wanted is theirs to say.
  //
  // `grid` and `bars` are what the person can correct: unset, both are read off the file, and the
  // reply says what was read so the editor can show it. WAV only, like every Node-side analysis.
  'GET /api/grooveFromFile': async (query) => {
    if (!patternCore) throw new Error('pattern-core not loaded');
    const { isAudioName, samplesRoot, clampSensitivity } = require('@poptart/osc-engine/samples');
    const raw = String(query.file ?? '').trim();
    if (!raw || !isAudioName(raw)) throw new Error('grooveFromFile needs an audio file');
    const file = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(samplesRoot(), raw);
    const sensitivity = clampSensitivity(query.sensitivity);
    const askedBars = Number(query.bars) > 0 ? Number(query.bars) : null;
    const read = await analysis.grooveHits(file, { sensitivity, bars: askedBars, bpmHint: Number(query.bpm) || null });
    if (!read) throw new Error(`can't analyze ${path.basename(file)} - groove extraction reads WAV files`);
    // Against the tempo where one was fitted, since a break lifted out of a track is rarely a whole
    // number of bars; by its length in bars otherwise (see grooveHitsFromFile).
    const hits = read.bpm
      ? patternCore.grooveHitsFromFile(read.hits, { seconds: read.seconds, bpm: read.bpm, anchorSec: read.anchorSec })
      : patternCore.grooveHitsInCycles(read.hits, read.bars);
    const grid = Number(query.grid) > 0 ? Math.round(Number(query.grid)) : (patternCore.fitGrooveGrid(hits) ?? 16);
    const table = patternCore.extractGroove(hits, { grid, minStrength: Number(query.minStrength) || 0 });
    return {
      status: 200,
      body: {
        file,
        table: patternCore.serializeGroove(table),
        slots: table.slots, // which slots were actually played, so a draft can say what it knows
        grid,
        bars: read.bars,
        bpm: read.bpm,
        bpmConfidence: read.bpmConfidence,
        hits: hits.length,
        sensitivity,
      },
    };
  },

  // Prefer-VST3 toggle (settings tab). Default on; body: { enabled }. Applied on the next
  // plugin-list fetch - no rescan needed, the filter sits on the endpoints above.
  // What DJ mode opens its decks' arrangement loop REGIONS at. Off (the default), a song runs
  // start to end like a record and the deck stops there; on, the regions painted into it hold
  // playback as they do outside a mix. Either way an unarranged song still loops - it has no
  // ending to run to (see deckLoopsDefault) - and either way {app+l} flips the deck you are on
  // for the rest of the set. A setting rather than a button in the deck head: it is the kind of
  // choice made once about how you play, not mid-mix.
  'GET /api/djRegions': async () => ({
    status: 200,
    body: { mode: settings.djRegions === 'on' ? 'on' : 'off' },
  }),
  'POST /api/djRegions': async (body) => {
    const mode = body?.mode === 'on' ? 'on' : 'off';
    settings.djRegions = mode;
    saveSettings();
    return { status: 200, body: { mode } };
  },

  // The engine (settings tab): sclang's, the default, or the one this process runs itself
  // (POPTART_ENGINE=node). Read at engine start, so a change restarts the engine.
  'GET /api/audioEngine': async () => ({
    status: 200,
    body: {
      node: (process.env.POPTART_ENGINE || settings.audioEngine) === 'node',
      fromEnv: !!process.env.POPTART_ENGINE,
      available: true,
    },
  }),

  'POST /api/audioEngine': async (body) => {
    if (process.env.POPTART_ENGINE) throw new Error('POPTART_ENGINE is set, and it decides the engine');
    settings.audioEngine = body?.node ? 'node' : 'sclang';
    saveSettings();
    await restartEngine('the engine choice changed');
    if (!engine) throw new Error(engineError ?? 'engine failed to restart');
    return { status: 200, body: { node: settings.audioEngine === 'node', fromEnv: false, available: true } };
  },

  'GET /api/preferVst3': async () => ({
    status: 200,
    body: { enabled: settings.preferVst3 !== false },
  }),

  'POST /api/preferVst3': async (body) => {
    settings.preferVst3 = !!body.enabled;
    saveSettings();
    return { status: 200, body: { enabled: settings.preferVst3 } };
  },

  // Ableton Link (settings tab): the switch, and what the session looks like from here.
  'GET /api/link': async () => ({
    status: 200,
    body: { ...linkBody(), available: linkPeer.helperAvailable() },
  }),

  'POST /api/link': async (body) => {
    applyLinkSetting(!!body.enabled); // throws (and stays off) where the helper isn't built
    settings.link = linkState.enabled;
    saveSettings();
    mixNotify();
    return { status: 200, body: linkBody() };
  },

  // MIDI clock out (settings tab): its destination, persisted and re-applied on every engine
  // start (applyMidiClockSetting).
  'GET /api/midiClock': async () => ({
    status: 200,
    body: {
      destinations: engine ? await engine.getMidiDestinations() : [],
      selected: settings.midiClockOut ?? null,
      active: midiClockActive,
    },
  }),

  // Body: { device } - a destination name (substring), or null/"" for off. Fails, and keeps the
  // old setting, when nothing connected matches.
  'POST /api/midiClock': async (body) => {
    const device = body.device ? String(body.device).trim() : null;
    let active = null;
    if (engine) ({ active } = await engine.setMidiClockOut(device ?? ''));
    settings.midiClockOut = device;
    midiClockActive = active ?? null;
    saveSettings();
    return { status: 200, body: { selected: device, active: midiClockActive } };
  },

  // The desk's talk-back port (settings tab): which destination its lamps and meters are
  // written to. Off by default - see the TALK-BACK section for why that matters.
  'GET /api/mix/feedback': async () => ({
    status: 200,
    body: {
      destinations: engine ? await engine.getMidiDestinations() : [],
      selected: settings.mixFeedback ?? null,
      active: mixFeedbackActive,
      meters: !!mixMeterProfile(), // whether anything is known about this one's meters
    },
  }),

  // Body: { device } - a destination name (substring), or null/"" for off. The surface being
  // left is blanked first, so a port change doesn't leave a pad lit on the old one.
  'POST /api/mix/feedback': async (body) => {
    const device = body.device ? String(body.device).trim() : null;
    mixFeedbackBlank();
    let active = null;
    if (engine) ({ active } = await engine.setMidiFeedback(device ?? ''));
    settings.mixFeedback = device;
    mixFeedbackActive = active ?? null;
    saveSettings();
    mixLampSent.clear();
    if (mixFeedbackActive) mixFeedbackLamps({ force: true });
    return { status: 200, body: { selected: device, active: mixFeedbackActive, meters: !!mixMeterProfile() } };
  },

  // Body: { dir } - a folder path, or null/"" to reset to the default (~/.poptart/samples).
  // Persisted and applied immediately; the next `s(...)` eval reads packs from the new root.
  'POST /api/samplesDir': async (body) => {
    const { setSamplesRoot, samplesRoot } = require('@poptart/osc-engine/samples');
    const dir = body.dir ? String(body.dir).trim() : null;
    settings.samplesDir = dir;
    setSamplesRoot(dir);
    saveSettings();
    return { status: 200, body: { dir: samplesRoot(), envOverride: !!process.env.POPTART_SAMPLES_DIR } };
  },

  // `code` is the whole editor buffer: one or more labeled blocks (see pattern-core's
  // labels.mjs - `$:` anonymous, `name:` named, `_name:` muted, `Sname:` soloed), each
  // evaluating to a Sig and playing on its own engine track named after the label. Unlabeled
  // code is treated as a single anonymous block, so the original one-expression usage still
  // works.
  'POST /api/evaluate': async (body) => {
    if (!engine || !mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    const evalT0 = performance.now(); // see the eval-cost log at the success return

    // Which performance deck this buffer is (see the decks table above): 'a', the main editor,
    // unless the caller says 'b'. Everything below that keys or scopes by label goes through
    // keyOfBlock, so the two decks' identically-named blocks stay separate tracks.
    const deck = body.deck === 'b' ? 'b' : 'a';
    const keyOfBlock = (label) => (deck === 'a' ? label : `b:${label}`);
    // What this buffer is called, for the set's tracklist: the save it was loaded from (the
    // editor says; null for an unnamed buffer) and its own @title.
    decks[deck].songName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
    try { decks[deck].songTitle = parseMeta(String(body.code ?? '')).title || null; } catch { decks[deck].songTitle = null; }

    // No capture here, deliberately. An eval used to flush every held plugin edit first, but a
    // capture suspends the plugin while it serializes (megabytes, for a Serum program) and the
    // pianoroll evaluates on its own as you draw - so the cost landed on evals nobody asked for,
    // heard as a stumble in the middle of a bar. Captures wait for a stop or a save now. What this
    // flush was really protecting - a plugin this eval reopens being handed the pre-tweak program,
    // because the capture has not reached the buffer yet - is covered instead by the server keeping
    // that program itself (see the scheduler's noteCapturedPreset).

    const blocks = patternCore.splitLabeledBlocks(body.code ?? '');
    if (blocks.length === 0) throw new Error('nothing to evaluate');
    liveStateIds[deck] = blobs.referencedIds(body.code ?? ''); // this buffer's states are in use

    // Rewind the random builders' seed counter before building anything, so choose()/irand()
    // seeds are a function of position in the buffer rather than of how many times this server
    // has evaluated. Without it every re-eval re-rolls the take, and since /api/stop rewinds the
    // clock to cycle 0, stop-then-play would come back as a different performance of the same
    // code. Blocks are built below in document order, which is what makes the seeds stable.
    patternCore.resetRandomSeeds();
    patternCore.beginWidgets(deck); // the inline widgets this evaluation builds (see widgetHost)

    // Roll definitions are rebuilt from the buffer every time, for the reason the track teardown
    // below exists: a roll(...) call you just deleted has to stop being playable. Prebake's layer
    // is untouched - it is a library, not part of this buffer. What was there is kept until the
    // build below gets to the end (see the catch): an evaluation that throws applies nothing, so
    // the tracks still playing must still find the definitions they resolve by name each cycle.
    patternCore.setDefOwner(deck);
    const definitionsBefore = patternCore.clearRolls('buffer', deck);
    // Enter the eval with NO key in force: the buffer's own setscale (hoisted below, so it
    // runs before any pattern is built) is the only thing that sets one. Starting from the
    // deck's previous scale instead is how one track's key used to leak into the next - a
    // song without a setscale must play in the default key, not whatever the last song left.
    patternCore.setGlobalScale(null);
    registerBufferTunings(body.code ?? '');
    // ...and no feel either: the buffer's own setgroove is the only thing that sets one, for the
    // same reason (see the groove hoist below).
    patternCore.setGlobalGroove(null);
    // ...and no character: a buffer whose character() line was deleted plays without one.
    patternCore.restoreGlobalCharacter(null);

    // Fresh copy of the prebake bindings each eval: they're the starting scope for the buffer,
    // and a redeclared name in the buffer overrides the copy without clobbering the original.
    // setbpm records this deck's native tempo, but only the MAIN deck's drives the shared
    // clock: a queued song declares what it wants, and the mix migrates toward it (phase 5).
    let sawSetbpm = false;
    const hostBuilders = {
      ...HOST_BUILDERS,
      setbpm: (value) => {
        const v = typeof value === 'string' ? patternCore.mini(value) : value;
        if (typeof v !== 'number' && typeof v?.sample !== 'function') {
          throw new Error('[transport] setbpm() takes a number or a signal (mini string / LFO / pattern)');
        }
        sawSetbpm = true;
        decks[deck].bpm = v;
        // While the desk holds the clock - dj mode, a tempo migration, a song deck playing as
        // grid master, the other deck playing code - even the main deck's setbpm only RECORDS,
        // and the line above is the whole of what it did. See clockHeldByDesk.
        return deck === 'a' && !clockHeldByDesk(deck) ? declareTempo(value, v) : TEMPO_BLOCK;
      },
    };
    const evalBlock = makeBlockEvaluator(new Map(prebakeDefs), hostBuilders, { miniOff: patternCore.miniOffRanges(body.code ?? ''), deck, doc: body.code ?? '' });
    // What a block's failure says, and where in the buffer it points (see blockError).
    const failed = (err, b) => blockError(err, { source: body.code ?? '', block: b, deck, names: API_NAMES });

    // Which row a `clips()` written in this block plays (see pattern-core's clips()). Restores
    // whatever was in force rather than clearing, because these nest: a copy() resolves inside the
    // COPIER's build, and when it is done the copier's own row is the one still being built.
    const evalAsBlock = (b, run) => {
      const was = patternCore.clipsOwnerNow();
      patternCore.setClipsOwner(deck, b.label);
      try {
        return run();
      } finally {
        patternCore.setClipsOwner(was.deck, was.label);
      }
    };

    // What this deck's clips() tracks are playing by before this eval, put back if it throws - the
    // twin of definitionsBefore, for the same reason: a buffer that doesn't parse changes nothing.
    const clipsBefore = arrangeClips[deck];

    // copy("kick") is another block's pattern, evaluated FRESH - a full duplicate of the track,
    // never a shared Sig (fx slots and track bindings ride the chain, and a copy must own its
    // own). Resolved through pattern-core's hook because only this evaluator can see the buffer;
    // the stack refuses copies that chase each other in a loop. Installed for this eval only.
    const copyStack = [];
    patternCore.setCopyResolver((label) => {
      const target = blocks.find((b) => b.label === label);
      if (!target) throw new Error(`copy(${JSON.stringify(label)}): no block by that name in this buffer`);
      if (target.group) throw new Error(`copy(${JSON.stringify(label)}): ${label} is a group - a mixdown of other tracks, not a pattern - so copy one of its members instead`);
      if (copyStack.includes(label)) throw new Error(`copy(${JSON.stringify(label)}): these copies form a loop (${[...copyStack, label].join(' -> ')})`);
      copyStack.push(label);
      try {
        // As the TARGET block: a copy of a clips() track plays the clips painted on that track's
        // row, which is what "a full duplicate of the track" has to mean here.
        const value = evalAsBlock(target, () => evalBlock(target.code, target.start, target.label));
        if (!(value instanceof patternCore.Sig) || value.isDef) {
          throw new Error(`copy(${JSON.stringify(label)}): that block isn't a pattern`);
        }
        return value;
      } finally {
        copyStack.pop();
      }
    });

    // setscale is HOISTED: every block that is nothing but a `setscale(...)` call runs here, in
    // document order, before any pattern is built - so the LAST one in the buffer is the key the
    // whole buffer plays in, and a `.sc()` pattern written ABOVE it follows it too. A hoisted call
    // that can't run out of order (its argument comes from a `const` declared further up) is left
    // alone and simply runs in its own position, where it always did.
    const hoisted = new Map(); // block -> its value, so the in-order pass below doesn't run it twice
    let evaluated;
    try {
      for (const b of blocks) {
        if (!patternCore.isBareCallBlock(b.code, 'setscale')) continue;
        try {
          evalBlock(b.code, b.start, b.label);
          hoisted.set(b, SCALE_BLOCK);
        } catch {
          // not evaluable up here - it keeps its place in the pass below (and reports errors there)
        }
      }
      // setgroove is hoisted on the same terms: the document's feel, like its key, applies to the
      // whole document however far down the line that sets it sits.
      for (const b of blocks) {
        if (!patternCore.isBareCallBlock(b.code, 'setgroove')) continue;
        try {
          evalBlock(b.code, b.start, b.label);
          hoisted.set(b, GROOVE_BLOCK);
        } catch {
          // as above - it runs in its own position instead
        }
      }
      // ...and character(), on the same terms again: the song's sound is the whole song's.
      for (const b of blocks) {
        if (!patternCore.isBareCallBlock(b.code, 'character')) continue;
        try {
          evalBlock(b.code, b.start, b.label);
          hoisted.set(b, CHARACTER_BLOCK);
        } catch {
          // as above - it runs in its own position instead
        }
      }

      evaluated = blocks.map((b) => {
        try {
          const value = hoisted.has(b) ? hoisted.get(b) : evalAsBlock(b, () => evalBlock(b.code, b.start, b.label));
          // Only an explicitly *named* block promises sound. Anything anonymous (bare code
          // outside labels, or `$:`) that doesn't produce a pattern is a setup block:
          // declarations shared with the blocks below (const kb = midikeys("...")),
          // language extensions (Signal.prototype.co = ...), one-off side effects - whatever
          // it evaluated to is simply not played. (A pattern is dry-run below, not here.)
          const isPattern = value instanceof patternCore.Sig;
          const setupValue = value === TEMPO_BLOCK || value === SCALE_BLOCK || value === GROOVE_BLOCK
            || value === CHARACTER_BLOCK || value?.poptartArrangeBlock;
          if (!isPattern && !setupValue && !b.label.startsWith('$')) {
            throw new Error('must evaluate to a pattern (e.g. n("0 2 3").scale("F minor").synth("Serum 2"))');
          }
          // `$:` is the one anonymous spelling that PROMISES sound - it is a track you didn't feel
          // like naming, and the arrangement gives it a row on that basis. One that turns out to
          // make none is worth saying out loud rather than erroring: setup belongs at column 0 with
          // no label at all, and the buffer plays perfectly well either way.
          if (!isPattern && !setupValue && b.kind === 'anon') {
            eventLogQueue.push({ level: 'warn', text: `[blocks] a $: block makes no sound (${b.code.trim().split('\n')[0].slice(0, 40)}) - $: is for a track you didn't name; setup needs no label at all` });
          }
          return { ...b, sig: value };
        } catch (err) {
          throw failed(err, b);
        }
      });

      // Only now, with every block evaluated, are any cycles built. A pattern resolves the rolls
      // and shapes it NAMES lazily, one cycle at a time, so that the definitions may sit anywhere
      // in the buffer - and the editor writes them in a block at the FOOT of it, below the patterns
      // that play them. Building a cycle inside the pass above therefore asked the registry for
      // definitions the pass had not reached yet: every `pianoroll("lead")` in a normally-laid-out
      // buffer reported itself undefined on every evaluation, on a name that was defined two lines
      // later and played perfectly.
      //
      // A clips() head reads the arrangement as its cycles are built (see installClipsResolver),
      // and the dry run builds one - so this deck's clips go in FIRST, or the first evaluation of
      // a song would report every clips() track as having no arrangement on a buffer that has one.
      // The arrangement pass below is where they take effect for playback; this only makes sure
      // the dry run reads this buffer's rather than the last one's.
      // A group's event transforms (`.when(button(), x => x.ply(2))`) become its members' own, before
      // any of them is dry-run (see pattern-core's applyGroupTransforms).
      patternCore.applyGroupTransforms(evaluated, { asBlock: (b, run) => evalAsBlock(b, run), fail: failed });
      arrangeClips[deck] = arrangementClipsOf(evaluated);
      for (const b of evaluated) {
        if (!(b.sig instanceof patternCore.Sig)) continue;
        try {
          patternCore.withDeepStacks(() => dryRunPattern(b.sig));
        } catch (err) {
          throw failed(err, b);
        }
      }
    } catch (err) {
      // Nothing has been applied yet - no track was stopped, no pattern was set - so the buffer's
      // definitions go back exactly as they were. Without this a block that doesn't parse takes
      // every roll/shape/preset defined BELOW it out of the registry, and the tracks that are
      // still playing (which resolve them by name, lazily) fall silent on a buffer nobody meant
      // to change.
      patternCore.setCopyResolver(null);
      patternCore.abandonWidgets(); // every control keeps the value it had
      arrangeClips[deck] = clipsBefore; // ...and the clips a clips() track is still playing by
      patternCore.restoreRolls(definitionsBefore, 'buffer', deck);
      patternCore.setDefOwner('a'); // definitions filed outside an eval (live roll edits) are the main pane's
      decks[deck].scale = patternCore.globalScale();
      patternCore.setGlobalScale(decks.a.scale ?? null); // the global holds the main deck's key at rest
      decks[deck].groove = patternCore.globalGroove();
      patternCore.restoreGlobalGroove(decks.a.groove ?? null); // ...and the main deck's feel with it
      // The character the engine has stays; the global goes back to the main deck's.
      patternCore.restoreGlobalCharacter(decks.a.character ?? null);
      throw err;
    }
    patternCore.setCopyResolver(null); // copies are resolved at build time; nothing later may reach back
    const widgetsBuilt = patternCore.takeWidgets();
    patternCore.setDefOwner('a'); // definitions filed outside an eval (live roll edits) are the main pane's
    // What setscale() left in force is this deck's key; the global goes back to holding the main
    // deck's, which is what every non-eval reader (/api/status, live-note quantization) means.
    const deckScale = (decks[deck].scale = patternCore.globalScale());
    patternCore.setGlobalScale(decks.a.scale ?? null);
    // Same for the feel setgroove() left in force (see restoreGlobalGroove).
    const deckGroove = (decks[deck].groove = patternCore.globalGroove());
    patternCore.restoreGlobalGroove(decks.a.groove ?? null);
    // Same for the character - and the main deck's goes to the engine (see applyCharacter).
    decks[deck].character = patternCore.globalCharacter();
    patternCore.restoreGlobalCharacter(decks.a.character ?? null);
    if (deck === 'a') applyCharacter(decks.a.character);
    // Same for tempo: a buffer with no setbpm() specifies nothing, so nothing of the previous
    // track's may stand - its native reads as the 120 default (deckNativeBpm), and on the main
    // deck the clock itself returns there (unless the mix desk holds it), exactly as if the
    // song had been loaded outside dj mode.
    if (!sawSetbpm) {
      decks[deck].bpm = null;
      if (deck === 'a' && !clockHeldByDesk(deck)) declareTempo(DEFAULT_CPS * 240, DEFAULT_CPS * 240);
    }
    noteProtoOwnership(deck);

    // The buffer's _pack() definitions are in the registry now - the engine needs their files
    // before the schedulers below ask it to play them.
    syncSamplePacks();

    // Tempo-only and definitions-only blocks act at eval time and don't become tracks.
    // A block of roll(...) definitions evaluates to its last definition, which is a real Sig but
    // not a track - playing it would turn the definitions block into an extra voice (see
    // signal.mjs's isDef). Anything derived from one (`roll(0, "…").synth(…)`) has lost the mark
    // and plays as normal.
    const built = evaluated.filter((b) => b.sig instanceof patternCore.Sig && !b.sig.isDef);
    warmSpeech(built);

    // Groups: a block headed by group({...}) reads the bus named after it, and every track written
    // inside its braces sends there (see pattern-core's groups.mjs). The tree IS the structure the
    // splitter read - each block's `parent` field - so nothing in a member's own code says where it
    // goes and nothing can fall out of step with the buffer. The bus is named by the engine KEY,
    // so deck b's `kick` has a bus of its own.
    const groupTree = patternCore.treeOfBlocks(built);
    const routed = patternCore.routeGroups(built, (label) => keyOfBlock(label), groupTree);
    // What the desk shows: a track inside a real group is not its own channel - its group's fader,
    // mute and gate take it. Reaching the implicit `main` root doesn't hide anything, or a buffer
    // with a mastering chain would have no strips at all.
    for (const key of [...groupMembers.keys()]) if (deckOfKey(key) === deck) groupMembers.delete(key);
    for (const [label, parent] of routed.routedParents) {
      if (parent !== patternCore.GROUP_ROOT) groupMembers.set(keyOfBlock(label), keyOfBlock(parent));
    }

    // The arrangement pass: with an arrangement in the buffer every TRACK is one of its rows, so
    // each plays only inside its clips - the bare loop it was is gated to the part it has become
    // (see pattern-core's arrange.mjs) - and a track with no clips at all is silent, which is what
    // a row you emptied has to mean. Only real tracks: an anonymous block (`$: …`, a bare
    // statement) is never a row, so it is left playing whatever it plays.
    //
    // Every arrangement in the buffer contributes clips to ONE timeline - they are one song, which
    // ends where the last of their clips does. A clip naming a block that isn't here is worth a line: the
    // painter offers only the labels it can see, so this is a rename or a deleted block, and the
    // part it stood for is silently gone.
    // A deck coming in under a free-running song takes the song's tempo and bar line before it
    // schedules a note (see clockFollowSong) - a stopped clock just takes the tempo here, and
    // starts on the song's bar in transportStart.
    // Nothing sounding on either deck yet (the first track of a DJ set), or the leading deck's
    // setbpm changed: the code's tempo is the room's (see djCodeTempo).
    djCodeTempo(deck, { fresh: body.fresh === true, alone: !deckAudible('a') && !deckAudible('b') });
    if (body.start !== false && !deckRunning(deck)) clockFollowSong({ adopt: true });
    // ...and under a deck playing code that has been nudged, takes the place it was nudged to.
    if (body.start !== false && !deckRunning(deck)) clockTakeLeaderPlace(deck);
    // The deck's own tempo, for when its sync is off: what it declared, or the default (see
    // deckClocks). Synced, this only waits its turn.
    deckClocks[deck]?.setFreeBpm(decks[deck].bpm ?? DEFAULT_CPS * 240);
    // A deck about to start under a clock that is already running comes in on the room's bar,
    // whatever place its own clock was left at by the last thing it played.
    if (transport && !transport.paused && body.start !== false && !deckRunning(deck)) {
      deckLiveRelease(deck);
      deckClockAlign(deck);
    }

    const arrangements = evaluated.map((b) => b.sig).filter((v) => v?.poptartArrangeBlock);
    if (arrangements.length) {
      const clips = arrangements.flatMap((a) => a.clips);
      const songEnd = patternCore.arrangementEnd(clips);
      const spans = patternCore.arrangementSpans(clips);
      const labels = new Set(built.map((b) => b.label));
      for (const label of spans.keys()) {
        if (!labels.has(label)) eventLogQueue.push({ level: 'warn', text: `[arrange] no block called ${JSON.stringify(label)} - its clips play nothing` });
      }
      const regions = arrangements.flatMap((a) => patternCore.arrangementLoops(a.clips, a.opts));
      const nowCycle = transport ? clockOf(deck).cycleAt(engine ? engine.getTime() : transport.getTime()) : 0;
      // An unarranged song loops whatever DJ mode's blanket default says (see deckLoopsOn): the
      // arrangement is read here, so a deck that comes up holding one arms itself. Asked on every
      // eval and reported only when it moves, so carving the song later - which is what makes the
      // toggle mean something - leaves it where the last answer put it.
      const loops = deckLoopsDefault(deck, deckLoopsOn[deck], regions, songEnd);
      if (loops !== deckLoopsOn[deck]) {
        deckLoopsOn[deck] = loops;
        eventLogQueue.push({ level: 'warn', text: `[arrange] deck ${deck.toUpperCase()} is one loop over its whole length, so its regions stay armed - carve it into parts to play it through` });
      }
      // The clock is a function of the regions alone - where the song ends is not part of where
      // the playhead is - so painting clips keeps it, and changed regions rebuild it in place.
      const clockKey = JSON.stringify(regions);
      if (arrangeClocks[deck]?.key !== clockKey) {
        arrangeClocks[deck] = arrangeClocks[deck]
          ? arrangeClocks[deck].rebuilt({ regions }, nowCycle)
          : new patternCore.ArrangeClock({ regions, loopsOn: deckLoopsOn[deck] });
        arrangeClocks[deck].key = clockKey;
      }
      arrangeClocks[deck].setLoops(deckLoopsOn[deck], nowCycle); // the deck's loop toggle outlives any one clock
      arrangeClocks[deck].setEnd(songEnd);
      arrangeClips[deck] = clips; // what a clips() track plays by, until the next evaluation
      const clock = arrangeClocks[deck];
      // Where this deck's song starts from. `arrangeFrom` is the painter's marker: play from that
      // bar rather than wherever the clock sits - anchored at the cycle the transport is about to
      // start from, which after a stop is 0. A deck JOINING a clock the other deck already has
      // running starts its song too - from the marker, else the top - since the transport's cycle
      // count says nothing about this song and is as likely as not past its end; it comes in at
      // the transport's place in the bar, so the two decks' bar lines agree. Done here, on the
      // clock this eval plays by, so it can't race the eval.
      // The editor sends its marker with every start; it means something only to a deck that is
      // not already playing - an eval mid-song must leave the playhead where it is.
      const stopped = !deckRunning(deck);
      const from = stopped && body.arrangeFrom != null && Number.isFinite(Number(body.arrangeFrom)) ? Number(body.arrangeFrom) : null;
      const joining = !!transport && !transport.paused && stopped;
      if (transport && (from != null || joining)) {
        const at = clock.seek(nowCycle, (from ?? 0) + (joining ? nowCycle - Math.floor(nowCycle) : 0));
        if (from != null) eventLogQueue.push(`[arrange] playing from bar ${Math.round(at * 100) / 100}`);
      }
      for (const b of built) {
        const painted = spans.get(b.label);
        // A BARE column-0 pattern (see labels.mjs's kinds) is setup that happens to make a sound,
        // and the painter gives it no row - so it can never have been emptied on purpose, and
        // silencing it for clips it had no way to get would be a part disappearing for nothing.
        // A GROUP with nothing painted passes through un-gated too: its sound is its members, who
        // gate themselves on their own rows, so the group's effective arrangement is the union of
        // theirs until somebody paints its row - and then the clips gate the whole submix.
        // Written tracks - named or `$:` - take the rule as it stands: no clips means silence.
        // A BUS - a track headed by audio(), see labels.mjs's isBusBlock - has no row at all: it
        // plays whatever feeds it, and those tracks gate themselves on rows of their own, so it
        // sounds exactly when they do and a gate of its own could only cut a tail off. Clips it
        // still holds from before it was one are dropped by the painter, and ignored here.
        if (!painted && (b.kind === 'bare' || routed.groups.has(b.label))) continue;
        // A group with no braces (the master chain - labels.mjs's isBodylessGroup) has no row
        // either, for much the same reason: it is always on, and clips it still holds from before
        // it lost its row must not gate the whole mix.
        if (patternCore.isRowlessBlock(b)) continue;
        // An ordinary track reads the song through a clock of ITS OWN (pattern-core's ClipClock):
        // inside each of its clips the pattern starts where the clip does, and between them it is
        // read not at all - so that clock is its gate as well. The scheduler and the highlighter
        // are handed it in the deck clock's place (see trackClockFor).
        //
        // Two kinds of track stay on the deck's clock, gated in SONG positions instead. A clips()
        // track places its rolls in the song itself, clip by clip (see Sig#clipsHead). A painted
        // GROUP has no pattern of its own to restart: its clips only gate the submix.
        if (b.sig.clipsHead || routed.groups.has(b.label)) b.sig = b.sig._arrangeGate(painted ?? []);
        else b.trackClock = new patternCore.ClipClock(clock, patternCore.clipsOfLabel(clips, b.label));
      }
    } else {
      arrangeClocks[deck] = null;
      arrangeClips[deck] = null; // no arrangement: a clips() track has nothing to play, and says so
      // No arrangement at all - a song that has never had the painter opened on it (nothing writes
      // the call until then, see arReconcileTracks). Nothing gates these tracks and nothing can
      // stop them: every one of them is the bare loop it is written as, so the toggle reads ON
      // whatever a mix asked for, because that is what the deck is doing.
      if (!deckLoopsPinned[deck]) deckLoopsOn[deck] = true;
    }

    // Mute and solo travel DOWN the group tree: a marker sits on one label, but a group is the
    // tracks under it, so `_drums:` silences the whole kit and `Sdrums:` solos it. Mute wins over
    // solo, as it always has, and it wins wherever it is written - a muted member stays silent
    // inside a soloed group.
    // Solo travels UP it as well: a soloed track is only audible through the groups it mixes into.
    // A block's own marker stays on that block, so `_lead:` beside `lead:` leaves the second playing.
    const { isMuted, isSoloed, isMonitored } = patternCore.markerResolver(built, groupTree, routed.routedParents);
    const anySolo = built.some((b) => isSoloed(b) && !isMuted(b));

    // Monitor (`M`): a monitored block plays to the headphone cue pair and not the room, as a
    // track of its own (`bass~M`) beside an unmarked block of the same name - which is how a
    // replacement part is cued while the original plays. Dropping the `M` hands the cued track
    // over to the plain name: the original's track goes, and the cued one is re-keyed in its place
    // (rekeyTrack - the engine never blinks), so the part already playing in the headphones simply
    // opens onto the main output, its plugins loaded and its phase where it was.
    const cuedKey = (label) => keyOfBlock(`${label}${patternCore.MONITOR_SUFFIX}`);
    const names = monitorPickerOf(deck).names(built, (label) => schedulers.has(cuedKey(label)));
    const keyOf = (b) => keyOfBlock(names.nameOf(b));
    const active = built.filter((b) => !isMuted(b) && (!anySolo || isSoloed(b)) && !names.shadowed.has(b));
    for (const { from, to } of names.handed.map((label) => ({ from: cuedKey(label), to: keyOfBlock(label) }))) {
      if (!active.some((b) => keyOf(b) === to)) continue; // soloed away: nothing to take over
      const old = schedulers.get(to);
      if (old) {
        old.stop();
        schedulers.delete(to);
        mappedEngine.removeChain(engineTrack(to));
      }
      if (trackIds.has(to)) dropTrack(to);
      rekeyTrack(from, to);
    }
    // A renamed track takes its track with it, held plugin edits and all (see followTrackRenames).
    // After the takeovers, which have already moved a cued track onto its plain name.
    bufferKeys[deck] = new Set(built.map(keyOf));
    followTrackRenames(
      deck,
      built.filter((b) => b.kind === 'labeled').map((b) => ({ key: keyOf(b), body: b.code.trim() })),
      body.fresh === true,
    );
    // A block's OWN marker turns its track's `mon` on. A monitored group's members need nothing
    // of their own: they mix into the group, and the group is what goes to the headphones.
    for (const b of active) if (b.monitored) b.sig = patternCore.monitorSig(b.sig);
    if (activeCue == null) {
      const cued = active.filter((b) => b.monitored).map((b) => b.label);
      if (cued.length) {
        eventLogQueue.push({ level: 'warn', text: `[${cued.join(', ')}] M plays to the headphone cue, and no cue output is set in the audio settings - not heard` });
      }
    }

    // Stop tracks whose label disappeared (or that are now muted / un-soloed) - within THIS
    // deck only: the other deck's tracks are not in this buffer, and this eval must not touch
    // them (each deck sweeps its own).
    for (const [key, sch] of schedulers) {
      if (deckOfKey(key) !== deck) continue;
      if (!active.some((b) => keyOf(b) === key)) {
        // The engine track stays warm, plugins open: its return need not reload them. Read before
        // the stop, which lets go of the hand-edit holds the record must leave out.
        stateCarry.retire(sch, mappedEngine);
        sch.stop();
        schedulers.delete(key);
        mappedEngine.removeChain(engineTrack(key));
      }
    }

    // A fresh buffer - a file opened into the editor, not a livecoding edit of the one already
    // playing - reaps every warm track this deck holds for a label the incoming code never
    // mentions. Keeping a dropped label's track warm (dropTrack's comment) is for the label's
    // RETURN during a performance; across whole songs warm tracks only accumulate, and what they
    // hold - plugin instances, ramp synths, the RT memory under all of it - degrades sampler
    // voices first and eventually stops /s_new entirely. Every label in the buffer keeps its
    // track, muted or not; the song decks' own tracks are not the buffer's to reap.
    if (body.fresh === true) {
      const claimed = new Set(built.map(keyOf));
      let reaped = 0;
      for (const key of [...trackIds.keys()]) {
        if (deckOfKey(key) !== deck || claimed.has(key)) continue;
        if (key === SONG_KEYS.a || key === SONG_KEYS.b) continue;
        schedulers.get(key)?.stop();
        schedulers.delete(key);
        mappedEngine.removeChain(engineTrack(key));
        dropTrack(key);
        reaped++;
      }
      if (reaped) console.log(`[poptart] fresh buffer: destroyed ${reaped} idle track(s) left by the previous song`);
    }

    // Where this eval's schedulers open their window: the clock's position NOW, read before
    // anything below advances it. A mid-performance eval leaves the clock alone, and so does
    // `start: false` (the editor's "Update" button): a stopped clock stays frozen (patterns load
    // silently), a running one keeps running.
    //
    // Play-from-stop is the other case, and its clock start comes LAST - after every track is set
    // up and the highlight grids are built - a lookahead ahead of that moment (see transportStart).
    // Started up here instead, the clock ran through all of that synchronous work before any
    // scheduler could tick, and everything due by then - the downbeat, and on a big buffer a beat
    // or more behind it - reached the engine already late and played in one bunch: the first
    // cycle's "everyone out of time", snapping straight on the second. A start's schedulers are
    // started with the clock, at the cycle it starts from (0, or the Link session's bar phase),
    // so their windows open exactly on the downbeat - which keeps a `.preset()`'s first
    // application inside the first window too, rather than a whole cycle later (see
    // Scheduler#start).
    let scheduleFrom = clockOf(deck).cycleAt(engine.getTime());
    const starting = active.length > 0 && body.start !== false && transport.paused;
    const toStart = [];

    // Every label gets its engine id before any pattern is set: a midi("kick") source resolves
    // "kick" as a track only if kick has an id (see MappedEngine._midiSourceRef), and a block
    // further down the buffer would otherwise be taken for a MIDI device on its first eval.
    for (const b of active) claimEngineTrack(keyOf(b));

    for (const b of active) {
      const key = keyOf(b);
      // The wrapper needs to know which plugin sits in each slot to pick the right mapping file.
      const tid = claimEngineTrack(key);
      // Sampler options on a chain that never names a source - note("c3").i(2) with no .s() -
      // are held and never read (signal.mjs's samplerPending): the track plays its synth. Said
      // once per evaluation, since nothing else would.
      if (!b.sig.sampler && b.sig.samplerPending) {
        eventLogQueue.push({ level: 'warn', text: `[${key}] ${Object.keys(b.sig.samplerPending).join('/')} set but nothing in the chain plays a sample - add .s("pack") (or .se()/.sr()/.sp())` });
      }
      mappedEngine.setChain(tid, [b.sig.instrument, ...b.sig.fxChain]);
      // With swap mode on, an incoming stem starts GATED OUT (fader 0) whenever the OTHER deck
      // already has a song up - on either deck, symmetrically: the whole point of the mode is
      // choosing when each stem swaps its twin out, so none may play just by being evaluated.
      // The first song of the session (other deck empty) plays normally, and only genuinely NEW
      // stems are gated - a re-eval of a playing deck must not mute what is already sounding.
      // Recorded (not just applied) so its gate shows OFF.
      if (mixState.swap && !schedulers.has(key) && !groupMembers.has(key)
        && [...schedulers.keys()].some((k) => deckOfKey(k) !== deck)
        && !mixState.perTrack.get(key)?.has('fader')) {
        let per = mixState.perTrack.get(key);
        if (!per) mixState.perTrack.set(key, (per = new Map()));
        per.set('fader', 0);
      }
      // Pre-claim the engine track with the desk's current values as BIRTH args (deck gain 0 =
      // born silent). This must ride the creation itself: a track is built asynchronously
      // sclang-side, and a setParam sent while it is still pending is dropped - the race that
      // had a freshly evaled stem play at full volume until the desk was touched. Idempotent:
      // the scheduler's own createTrack (inside setPattern) finds the key taken and no-ops.
      mappedEngine.createTrack(tid, mixBirthFor(key));
      let sch = schedulers.get(key);
      // A track coming back from stopped: whatever it is still sounding from before the stop goes
      // now, so the top of the bar does not play over the old copy's middle - the doubled,
      // out-of-time drums of a quick stop/start while auditioning a part. Only on the play - an
      // update that lands while stopped (a panel's debounced write, a capture filed after the
      // stop) must leave the tail alone. The stop itself lets everything ring out, and that is a
      // feature: long notes and top loops running on after the stop, a show's last notes. Nothing
      // new can be clipped by it: the release is immediate, and this track's first new event is at
      // least a send lead away.
      if (sch && !sch.running && starting) mappedEngine.hush(tid);
      if (!sch) {
        sch = new patternCore.Scheduler(mappedEngine, { transport: clockOf(deckOfKey(key)), trackId: tid, label: key, deck: deckOfKey(key) });
        stateCarry.adopt(sch, mappedEngine); // before setPattern, which compares against it
        schedulers.set(key, sch);
      }
      // Hand-edit freezes go on BEFORE the pattern does: setPattern pushes any pinned `{ state }`,
      // and a slot whose plugin is being edited must not have a stored program pushed into it (see
      // the hand-editing section). Re-asserted here because a Scheduler is rebuilt whenever its
      // label comes back, and unlike a preset hold this sends nothing - it only holds things off.
      // A slot this eval puts a different plugin in is let go first (see thawReplacedSlots).
      // Its plugin is about to be closed, so a hand edit nobody captured dies with it - and evals
      // no longer capture on their own. This is the one case that still has to, and it costs
      // nothing on an ordinary re-eval: no chain change, no replaced slot, no flush.
      const nextChain = [b.sig.instrument ?? null, ...b.sig.fxChain];
      if (replacedHeldSlots(key, nextChain).length) await flushPluginCaptures();
      thawReplacedSlots(key, nextChain);
      for (const slot of stateHeldSlotsFor(key)) sch.holdPluginState(slot, true);
      sch.setSongClock(b.trackClock ?? arrangeClocks[deck]); // before setPattern, whose note gate reads it
      sch.setPattern(b.sig);
      for (const [holdKey, held] of presetHolds) {
        const at = holdKey.lastIndexOf('|');
        if (holdKey.slice(0, at) === key) sch.holdPreset(Number(holdKey.slice(at + 1)), held.preset);
      }
      // A mixer control still under someone's finger keeps its level across this eval - which is
      // the eval its own release just triggered (see setChannelHold). After setPattern, so the
      // refusal for a natively modulated control reads the pattern that is now playing.
      for (const [holdKey, held] of channelHolds) {
        if (holdKey.slice(0, holdKey.lastIndexOf('|')) === key) sch.holdChannel(held.name, held.value);
      }
      // The mix session's DJ-stage values (see mixState): a track (re)created into a live mix
      // must come up wearing them, so an incoming deck arrives at the desk as it stands rather
      // than at full level.
      // Already-live tracks get a re-assert; a NEW track had its values baked into its birth
      // args above, and this is a harmless no-op while it builds.
      applyMixTo(key);
      if (starting) toStart.push(sch);
      else sch.start(scheduleFrom);
    }

    // A bare name read as audio that is both a track label and a bus something sends to reads the
    // track - said once, with how to choose (see pattern-core's bus-shadow.mjs). As in the browser.
    for (const w of patternCore.evalBusShadows(busShadowWarnerOf(deck), {
      blocks: built,
      readsOf: (b) => (active.includes(b) ? schedulers.get(keyOf(b))?.audioReads : null),
      groups: routed.groups,
    })) {
      eventLogQueue.push({ level: 'warn', text: w.text, detail: w.detail });
    }

    // Any midicc()/midikeys() seen at eval time needs MIDI input running engine-side. The
    // native paths (setParamCC/setMidiNotes) enable it themselves; this covers Tier-1-only
    // use (a cc signal inside arithmetic), whose JS-side sampling needs the /poptart/midiIn
    // feed. Idempotent, so re-sending every eval is fine.
    if (patternCore.midiInUse()) engine.enableMidi();
    syncControllerModes(); // a grid controller in its programmer mode while notes are bound to it
    // Same for osc(): the native path (setParamOSC) opens the input port itself; a Tier-1-only
    // osc signal needs the /poptart/oscIn feed. Idempotent too.
    if (patternCore.oscInUse()) engine.enableOsc();

    // Re-arm conf capture engine-side: sclang keeps the flag on its track object, which an
    // engine restart discards - the eval that recreates the track re-sends it. Idempotent.
    if (conf && active.some((b) => keyOf(b) === conf.trackId)) engine.setConfMode(engineTrack(conf.trackId), true);

    // Refresh the highlight-grid source set to this eval's active tracks, and ship each active
    // track's first window inline so playback lights up immediately without a follow-up request.
    for (const k of [...hlTracks.keys()]) if (deckOfKey(k) === deck) hlTracks.delete(k);
    for (const b of active) hlTracks.set(keyOf(b), { sig: b.sig, start: b.start, end: b.end, clock: b.trackClock ?? null });
    const gridFrom = currentGridCycle(deck);

    // A shape the evaluation redefined reaches the devices already on it, playing or not.
    engine.refreshNamedShapes?.();

    const tracks = built.map((b) => ({
      label: b.label,
      key: keyOf(b), // what this track is called server-side (deck b keys are "b:<label>", a monitored one's "<label>~M")
      // The EFFECTIVE flags - a member of a muted group reads as muted, which is what the
      // mixer's buttons and the editor's dimmed code both want to show.
      muted: isMuted(b),
      soloed: isSoloed(b),
      monitored: isMonitored(b),
      // An unmarked block another of the same name plays over (see trackNames).
      shadowed: names.shadowed.has(b),
      active: active.includes(b),
      start: b.start,
      end: b.end,
      color: b.sig.trackColor ?? null, // its .color(): how the editor draws it (see client.js's trackColor)
      instrument: b.sig.instrument,
      fxChain: b.sig.fxChain,
      // Where each slot sits in the chain's .split()/.bands() branches, or null for a plain chain.
      route: patternCore.routeSlots(b.sig),
      sample: b.sig.sampler ? trackSampleInfo(b.sig, clockOf(deck).cps) : null,
      paramNames: paramLabels(b.sig),
      grid: active.includes(b) ? highlightGrid(b.sig, b.start, b.end, gridFrom, HL_WINDOW, b.trackClock ?? arrangeClocks[deck], deck) : null,
    }));
    // Pairs with the event-loop watchdog above: an evaluation that held the process this long
    // starved the scheduler of the OTHER deck too, and the terminal should name the culprit.
    // Timed after the highlight grid, which reads every track for a window of cycles.
    const evalMs = performance.now() - evalT0;
    if (evalMs > 100) {
      // eslint-disable-next-line no-console
      console.warn(`[poptart] evaluate (deck ${deck}) took ${Math.round(evalMs)}ms`);
    }
    // The clock starts now that everything above is in place (see scheduleFrom), and this
    // eval's schedulers with it, their windows opening on its start position.
    if (starting) {
      scheduleFrom = transportStart() ?? scheduleFrom;
      for (const sch of toStart) sch.start(scheduleFrom);
    }
    mixNotify(); // the deck head's play/stop toggle follows the desk stream
    return {
      status: 200,
      body: {
        cps: transport.cps,
        transport: transport.snapshot(),
        deckTransport: deckClockBody(),
        scale: deckScale, // what setscale() left in force for this deck - the piano roll colors by it
        tunings: patternCore.registeredTunings(), // ...and the .scl tunings it may name, which only the server can read
        groove: grooveReport(deckGroove), // ...and the feel it left, which the editor's groove control shows
        arrange: arrangeClocks[deck]?.snapshot() ?? null, // the song clock the painter's playhead runs
        deck,
        deckBpm: deckNativeBpm(deck),
        gridFrom,
        gridCount: HL_WINDOW,
        tracks,
        // The inline widgets: each control with what the code set it to, each display with what it
        // shows - and, for a display worked out from its pattern, the data, from the grid's cycle.
        widgets: widgetHost().afterEval(deck, widgetsBuilt, built, {
          keyOf: (label) => { const b = built.find((x) => x.label === label); return b ? keyOf(b) : keyOfBlock(label); },
          clockOf: (b) => b.trackClock ?? arrangeClocks[deck],
          from: gridFrom,
        }),
      },
    };
  },

  // Playback-highlight top-up. Patterns that vary per cycle (`<…>`, r/i, degrade, choice) outrun
  // the window shipped with /api/evaluate; the browser requests the next window as its clock nears
  // the end of what it has. Query: { from, count? }. Returns the same per-track grid shape, for the
  // still-active tracks of the last eval - deterministic, so it matches what /api/evaluate sent.
  // What roll ids are playable right now. The buffer's own definitions the editor can read for
  // itself; this is how it learns about the prebake library, which is nowhere in the buffer.
  // Every handler returns { status, body } - this one didn't, so it 500'd on every call and the
  // picker's library list was quietly always empty.
  'GET /api/rolls': async () => ({
    status: 200,
    body: {
      rolls: patternCore.rollIds(),
      shapes: patternCore.shapeIds(),
      presets: patternCore.presetIds(),
      // A pack's files come too: the pack panel shows a library pack's contents, which - unlike a
      // buffer pack's - are nowhere in the code it can read.
      //
      // The LIBRARY's copy, wherever the library has one (`library` - see the store's ids()): a
      // buffer that carries its own "hats" does not make the library's any less there, and the
      // buffer's copy is the one thing the editor can already read for itself. The same goes for
      // the slice sets and automations below.
      packs: patternCore.packIds().map((p) => ({ ...p, files: patternCore.lookupPack(p.id, p.library ? 'prebake' : null)?.files ?? [] })),
      // A slice set's markers come too, for the same reason a pack's files do: the slice editor
      // draws a library set, and it is nowhere in the buffer to be read.
      sliceSets: patternCore.sliceSetIds().map((p) => ({ ...p, set: patternCore.lookupSlices(p.id, p.library ? 'prebake' : null) ?? [] })),
      // An automation's breakpoints come too, for the reason a slice set's markers do: the arrange
      // view draws a library lane, and it is nowhere in the buffer to be read.
      autos: patternCore.autoIds().map((p) => ({ ...p, points: patternCore.lookupAuto(p.id, p.library ? 'prebake' : null) ?? [] })),
      // A groove's table comes too, for the reason an automation's breakpoints do: the groove panel
      // draws a library groove, and it is nowhere in the buffer to be read.
      grooves: patternCore.grooveIds().map((p) => ({ ...p, table: patternCore.lookupGroove(p.id, p.library ? 'prebake' : null) ?? null })),
      pinned: pinnedList(),
    },
  }),

  // The arrangement's song clock, for a painter opened after the eval that built it. Query `deck`
  // says whose: in DJ mode the painter is opened against one of the two, and each has run its own
  // clock since arrangeClocks became a pair.
  'GET /api/arrange': async (query) => ({
    status: 200,
    body: { arrange: arrangeClocks[query?.deck === 'b' ? 'b' : 'a']?.snapshot() ?? null },
  }),

  // ctrl+L: release the loop region the playhead is in, so playback runs on to the next armed one.
  // Body: { deck? }. Returns the region released (null if none was looping) and the clock after.
  'POST /api/arrangeUnlock': async (body) => {
    const deck = body?.deck === 'b' ? 'b' : 'a';
    const clock = arrangeClocks[deck];
    if (!clock || !engine || !transport) return { status: 200, body: { released: null, arrange: clock?.snapshot() ?? null } };
    const released = clock.release(clockOf(deck).cycleAt(engine.getTime()));
    return { status: 200, body: { released, arrange: clock.snapshot() } };
  },

  // The deck's loop toggle: are the arrangement's loop regions armed at all? Body: { deck, on }.
  // Off, the song plays straight to its end and the deck stops there; on re-arms every region
  // ahead of the playhead. DJ mode opens with both decks OFF (see /api/mix's `loops`).
  //
  // `pin: false` says this is a DEFAULT being set, not the performer pressing the button - DJ mode
  // opening both decks off - and an unarranged song, which has no end to run to, stays looping
  // through it (see deckLoopsOn). The answer says where the toggle actually landed.
  'POST /api/arrangeLoops': async (body) => {
    const deck = body?.deck === 'b' ? 'b' : 'a';
    const on = setDeckLoops(deck, !!body?.on, { pinned: body?.pin !== false });
    return { status: 200, body: { deck, on, arrange: arrangeClocks[deck]?.snapshot() ?? null } };
  },

  // Body: { id, notes, opts } - re-files one roll definition from the piano roll panel while a
  // gesture is still in the hand (a lane drag, the swing slider). Because a pattern resolves the
  // rolls it NAMES once per cycle, this is heard on the next cycle without the buffer being
  // rewritten or re-evaluated - which is the whole point: an eval per frame of a drag would mean a
  // full re-transpile, a browser-history entry and an autosave for a value still moving. The write
  // to the code, and the ordinary eval that comes with it, land once when the gesture is let go.
  //
  // Nothing here touches the engine, so it works stopped as well as playing, and it deliberately
  // does NOT report an unknown id: the panel may be ahead of the buffer (a roll drawn before the
  // first eval names it), and re-filing is how it catches up.
  'POST /api/liveRoll': async (body) => {
    const id = body?.id;
    if (typeof id !== 'number' && typeof id !== 'string') throw new Error('liveRoll needs the roll id');
    liveOnDeck(body, () => patternCore.liveRoll(id, String(body.notes ?? ''), body.opts ?? {}));
    return { status: 200, body: { ok: true } };
  },

  // Body: { id, set } - the same channel for the slice editor's markers, and for the same reason:
  // a pattern resolves the slice set it NAMES as each event is emitted, so dragging a marker is
  // heard on the next hit without the buffer being rewritten. The whole set goes over (it is keyed
  // by file, and the panel is only ever editing one file's entry), and the write to the code, with
  // the eval behind it, lands once when the gesture is let go.
  // Body: { id, points } - the same channel again, for the arrange view's automation lane. `auto()`
  // reads its breakpoints on every sample rather than holding them, so re-filing the definition is
  // heard within the poll interval, all through a drag, with no re-transpile behind it.
  'POST /api/liveAuto': async (body) => {
    const id = body?.id;
    if (typeof id !== 'number' && typeof id !== 'string') throw new Error('liveAuto needs the automation id');
    liveOnDeck(body, () => patternCore.liveAuto(id, String(body.points ?? '')));
    return { status: 200, body: { ok: true } };
  },

  // Body: { id, table } - the same channel again, for the groove panel's lanes. A groove is resolved
  // by name at every read (see resolveGroove), so re-filing the definition is heard at the next onset
  // all through a drag, with no re-transpile behind it.
  'POST /api/liveGroove': async (body) => {
    const id = body?.id;
    if (typeof id !== 'number' && typeof id !== 'string') throw new Error('liveGroove needs the groove id');
    liveOnDeck(body, () => patternCore.liveGroove(id, String(body.table ?? '')));
    return { status: 200, body: { ok: true } };
  },

  // A drawn shape being dragged in the LFO panel: body { deck, from, to }, each breakpoints as the
  // panel holds them. Every modulator on that deck playing `from` plays `to` from the phase it is
  // at, heard as the drag happens; the code is written and evaluated when the drag settles.
  'POST /api/liveShape': async (body) => {
    if (!Array.isArray(body?.from) || !Array.isArray(body?.to)) throw new Error('liveShape needs the shape before and after');
    const onB = body.deck === 'b';
    let took = 0;
    for (const [label, sched] of schedulers) {
      if (String(label).startsWith('b:') !== onB) continue;
      took += sched.liveShape(body.from, body.to);
    }
    // ...and every definition drawing it, which is what a control's take reads as it plays.
    took += patternCore.liveShapeDef(onB ? 'b' : 'a', body.from, body.to);
    return { status: 200, body: { ok: true, took } };
  },

  'POST /api/liveSlices': async (body) => {
    const id = body?.id;
    if (typeof id !== 'number' && typeof id !== 'string') throw new Error('liveSlices needs the slice-set id');
    const set = body?.set;
    liveOnDeck(body, () => patternCore.liveSlices(id, Array.isArray(set) || (set && typeof set === 'object') ? set : []));
    return { status: 200, body: { ok: true } };
  },

  // --- the ★ library (see pinned-defs.js) ---

  'GET /api/pinned': async () => ({ status: 200, body: { pinned: pinnedList() } }),

  // Body: { kind, id, scope?, code } - `code` is the whole definition as it stands in the buffer.
  // Files it under that name (replacing an older pinned copy) and re-runs prebake, so the name is a
  // library name from this moment. A preset's program is stored by handle (see blobs.js), so the
  // file stays small; the sweep keeps the handle alive by scanning the prebake folder.
  'POST /api/pinned': async (body) => {
    const kind = String(body?.kind ?? '');
    const id = String(body?.id ?? '');
    const scope = String(body?.scope ?? '');
    const { code } = await blobs.dehydrate(String(body?.code ?? ''));
    writePinnedFile(pinnedDefs.upsertPinned(readPinnedFile(), { kind, id, scope, code }));
    return { status: 200, body: { errors: runPrebake(), pinned: pinnedList() } };
  },

  // Body: { kind, id, scope? }. Takes the entry out and re-runs prebake; returns the code it held,
  // so the editor can keep a copy in the buffer when it wants to.
  'POST /api/pinned/remove': async (body) => {
    const kind = String(body?.kind ?? '');
    const id = String(body?.id ?? '');
    const scope = String(body?.scope ?? '');
    const had = pinnedList().find((e) => e.kind === kind && e.id === id && (kind !== 'preset' || e.scope === scope)) ?? null;
    if (had) writePinnedFile(pinnedDefs.removePinned(readPinnedFile(), { kind, id, scope }));
    return { status: 200, body: { errors: had ? runPrebake() : [], pinned: pinnedList(), code: had?.code ?? null } };
  },

  // --- snippets (see snippets.js) ---
  //
  // Where the ★ library generalises one DEFINITION across projects, a snippet generalises a phrase
  // plus the definitions it names. The file is a whole poptart buffer, so the split into body and
  // sidecar happens here rather than in the browser - snippets.js owns that format, and the editor
  // is handed the two halves already apart.

  // Query: { q } - the same free text the files tab takes (`tag:bass`, a word from the code).
  // `code` is dropped on the way out: the browser wants the body and what rides with it, and a
  // snippet carrying a captured program is megabytes it has no use for.
  'GET /api/snippets': async (query) => ({
    status: 200,
    body: { snippets: snippets.listSnippets(query?.q ?? '').map(({ code, ...rest }) => rest) },
  }),

  // Body: { name, title?, tags?, body, defs } - `defs` are whole `_roll(…)`/`_preset(…)` lines,
  // the ones the selection named. Overwrites silently, like saving a pattern.
  //
  // Stored DEHYDRATED (handles, not bytes), which is why SNIPPETS_DIR is one of the folders the
  // blob sweep scans - see the note at the top of snippets.js.
  'POST /api/snippets/save': async (body) => {
    const composed = snippets.composeSnippet({
      title: String(body?.title ?? ''),
      tags: body?.tags ?? [],
      body: String(body?.body ?? ''),
      defs: Array.isArray(body?.defs) ? body.defs : [],
    });
    const { code } = await blobs.dehydrate(composed);
    snippets.writeSnippet(body?.name, code);
    return { status: 200, body: { name: String(body?.name ?? '').trim() } };
  },

  // Body: { name }.
  'POST /api/snippets/delete': async (body) => {
    snippets.deleteSnippet(body?.name);
    return { status: 200, body: {} };
  },

  // Body: { from, to }.
  'POST /api/snippets/rename': async (body) => {
    snippets.renameSnippet(body?.from, body?.to);
    return { status: 200, body: {} };
  },

  // Body: { want: [{ kind, id, scope? }] } -> the same entries with `code` filled in.
  //
  // This is what lets a snippet CARRY a library definition rather than merely point at one, so it
  // can never be broken later by an unpin or a hand-edit of prebake. The editor can't do it for
  // itself: it knows the library's names (see /api/rolls) but has no source for them - which is
  // also why opening or duplicating a library roll asks here first. Answered in order of how faithful the answer
  // is: the ★ file, then the prebake sources, then rebuilt from the registry for the kinds where
  // that is lossless. A roll that exists only as a registered Sig has no source anywhere, and says
  // so rather than being quietly dropped.
  'POST /api/snippets/resolveDefs': async (body) => {
    const want = Array.isArray(body?.want) ? body.want : [];
    const sources = [{ code: readPinnedFile() }, ...prebakeSources()];
    const found = sources.flatMap((s) => pinnedDefs.parsePinned(s.code));
    const out = want.map((w) => {
      const kind = String(w?.kind ?? '');
      const id = String(w?.id ?? '');
      const scope = String(w?.scope ?? '');
      const match = (e) => e.kind === kind && e.id === id && (kind !== 'preset' || !e.scope || !scope || e.scope === scope);
      const hit = found.find(match);
      if (hit) return { kind, id, scope: hit.scope, code: hit.code };
      const rebuilt = rebuildDef(kind, id, scope);
      return rebuilt ?? { kind, id, scope, code: null, why: `no ${kind} definition named "${id}" to copy` };
    });
    return { status: 200, body: { defs: out } };
  },

  // The inline widgets (see widgetHost). A control moved - body { deck, at, value } - goes
  // straight into the store its signal reads, so it is heard on the next poll without an
  // evaluation; the editor has already written the new value into the code.
  'POST /api/widgets/set': async (body) => {
    const deck = body?.deck === 'b' ? 'b' : 'a';
    // `ago`: how long the edit waited in the editor, which a button's press is stamped back by.
    const ok = patternCore.setWidgetValue(deck, Number(body?.at), body?.value, body?.lit, Number(body?.ago) || 0);
    // The hand let go: a .record() on this control ends its take (see pattern-core's motion.mjs).
    if (body?.release) patternCore.releaseWidget(deck, Number(body?.at));
    return { status: 200, body: { ok } };
  },

  // Learning a control from a MIDI controller - body { on } - or a binding just learned, live
  // before the next evaluation - body { deck, at, bind } (see pattern-core's widget-midi.mjs).
  // Either wants MIDI input running.
  'POST /api/widgets/learn': async (body) => {
    if (body?.bind !== undefined) patternCore.bindWidget(body?.deck === 'b' ? 'b' : 'a', Number(body?.at), body.bind);
    // { tracing }: a row being traced, lit in learn's color as its shape grows (see widget-lights.mjs).
    if (body?.tracing !== undefined) patternCore.traceWidget(body?.deck === 'b' ? 'b' : 'a', Number(body?.at), !!body.tracing);
    // { colors }: each bound control's track color, by where its call is - what its pads are lit in.
    if (body?.colors !== undefined) patternCore.setWidgetColors(body?.deck === 'b' ? 'b' : 'a', body.colors);
    // { names }: what the controller map calls each bound control, by where its call is.
    if (body?.names !== undefined) patternCore.setWidgetNames(body?.deck === 'b' ? 'b' : 'a', body.names);
    if (body?.on !== undefined) patternCore.setWidgetLearn(!!body.on);
    if (body?.on || body?.bind) {
      try { engine?.enableMidi(); } catch { /* no engine yet; the next evaluation asks again */ }
    }
    if (body?.on !== undefined) syncControllerModes();
    return { status: 200, body: { ok: true } };
  },

  // The controller map (pattern-core's controller-map.mjs): what each connected controller's pads, buttons and
  // knobs do now - `[{ device, profile, kind, ... }]`.
  'GET /api/widgets/map': async () => ({ status: 200, body: patternCore.controllerMap(engine ? (await engine.getMidiDestinations()) ?? [] : []) }),

  // The code view mixer's controls bound to a controller - a track's mute, solo and fader (see
  // pattern-core's setTrackBindings). Kept in settings.json beside the desk's own mappings
  // (`mixMidi`), as `trackMidi`: `[{ deck, label, ctl, bind, device }]`. Body { deck, label, ctl,
  // bind, device } binds one (a null bind unbinds it); { deck, colors } is each track's color, and
  // { deck, flags } each track's `_` and `S` - what its pads are lit in, and by.
  'GET /api/mixer/midi': async () => ({ status: 200, body: { binds: settings.trackMidi ?? [] } }),
  'POST /api/mixer/midi': async (body) => {
    if (body?.colors !== undefined) patternCore.setTrackColors(body?.deck === 'b' ? 'b' : 'a', body.colors);
    if (body?.flags !== undefined) patternCore.setTrackFlags(body?.deck === 'b' ? 'b' : 'a', body.flags);
    if (body?.label && ['mute', 'solo', 'fader'].includes(body?.ctl)) {
      const deck = body.deck === 'b' ? 'b' : 'a';
      const rest = (settings.trackMidi ?? []).filter((t) => !(t.deck === deck && t.label === body.label && t.ctl === body.ctl));
      settings.trackMidi = body.bind ? [...rest, { deck, label: String(body.label), ctl: body.ctl, bind: body.bind, device: body.device ?? null }] : rest;
      saveSettings();
      patternCore.setTrackBindings(settings.trackMidi);
      try { engine?.enableMidi(); } catch { /* no engine yet; it enables MIDI for these when it comes up */ }
      syncControllerModes();
    }
    return { status: 200, body: { binds: settings.trackMidi ?? [] } };
  },

  // Performance mode (pattern-core's performance-learn.mjs): GET answers { on, deck, label } - on, and the open
  // track. Body { on } switches it; { device: { deck, label } | null } is the track whose device window is
  // open; { deck, rings } the rings the knob controller shows (`[{ channel, cc, position }]`).
  'GET /api/widgets/performance': async () => ({ status: 200, body: patternCore.performanceState() }),
  'POST /api/widgets/performance': async (body) => {
    if (body?.on !== undefined) patternCore.setPerformance(!!body.on);
    if (body?.device !== undefined) patternCore.setDeviceTrack(body.device?.deck, body.device?.label ?? null);
    if (body?.rings !== undefined) patternCore.setKnobRings(body?.deck === 'b' ? 'b' : 'a', body.rings);
    return { status: 200, body: patternCore.performanceState() };
  },

  // Focus (pattern-core's grid-focus.mjs): the widget the editor is on - body { deck, at, kind,
  // color, label }, or { focus: null } - and each deck's tracks with such a widget - { deck, tracks }.
  'POST /api/widgets/focus': async (body) => {
    if (body?.tracks !== undefined) patternCore.setFocusTracks(body?.deck === 'b' ? 'b' : 'a', body.tracks);
    if (body?.colors !== undefined) patternCore.setFocusTrackColors(body?.deck === 'b' ? 'b' : 'a', body.colors);
    if (body?.quantize !== undefined) patternCore.setCaptureQuantize(body.quantize);
    if (body?.focus !== undefined) patternCore.setFocus(body.focus);
    if (body?.knobs) patternCore.setFocusKnobs(body.knobs.deck, body.knobs.at, body.knobs.knobs ?? {}, body.knobs.pool ?? null);
    if (body?.span) patternCore.setFocusSeqSpan(body.span.deck, body.span.at, body.span.span, body.span.scale);
    return { status: 200, body: { ok: true } };
  },

  // A row option written as a signal - { mutate: cc(12) } - read as the row's pass begins: query
  // { deck, at, key, pos }, pos the cycle the pass starts on (see widget-host.mjs's option).
  'GET /api/widgets/option': async (q) => ({
    status: 200,
    body: widgetHost().option(q.deck === 'b' ? 'b' : 'a', q.at, q.key, q.pos),
  }),

  // The next stretch of the pattern displays' data - query { deck, from, count } - as the editor's
  // clock nears the end of what it holds.
  'GET /api/widgets/window': async (q) => ({
    status: 200,
    body: widgetHost().window(q.deck === 'b' ? 'b' : 'a', q.from, q.count),
  }),

  // The displays of sound: the latest frame per track shown, polled while they are on screen -
  // which is also what keeps the engine's taps armed (see widget-host.mjs). Query { deck }.
  'GET /api/widgets/frames': async (q) => ({
    status: 200,
    body: widgetHost().frames(q.deck === 'b' ? 'b' : 'a'),
  }),

  'GET /api/highlight': async (q) => {
    const from = Math.max(0, Math.floor(Number(q.from)) || 0);
    const count = Math.min(HL_WINDOW * 4, Math.max(1, Math.floor(Number(q.count)) || HL_WINDOW));
    // `deck` narrows it to one deck's tracks: `from` counts on that deck's own clock (see
    // deckClocks), and two decks at different tempos are not on the same cycle.
    const only = q.deck === 'a' || q.deck === 'b' ? q.deck : null;
    const tracks = [...hlTracks.entries()].filter(([label]) => !only || deckOfKey(label) === only).map(([label, t]) => ({
      label,
      // Through the track's own clock where it has one (clip-relative time - see the arrangement
      // pass of /api/evaluate), which holds the deck's clock and so follows its releases and seeks.
      grid: highlightGrid(t.sig, t.start, t.end, from, count, t.clock ?? arrangeClocks[deckOfKey(label)], deckOfKey(label)),
    }));
    return { status: 200, body: { gridFrom: from, gridCount: count, tracks } };
  },

  // Body: { deck? } - see stopPlayback.
  // Body: { deck?, hush? }. `hush` takes the deck's voices too rather than letting them ring -
  // only the cue release asks for it, because an audition has to end when the finger comes up.
  'POST /api/stop': async (body) => ({
    status: 200,
    body: stopPlayback(
      body?.deck === 'a' || body?.deck === 'b' ? body.deck : null,
      { hush: !!body?.hush },
    ),
  }),

  // The editor's song clock says this deck has reached the end of its arrangement. Its twin of
  // the clock is only as good as its mirror of the transport, so nothing is taken on its word:
  // the deck is stopped here only if this side agrees (the end watch may well have got there
  // first). Body: { deck? }. Returns whether the deck is stopped now, with the transport and the
  // clock as they stand, so an editor that was early or out of date corrects itself.
  'POST /api/arrangeEnd': async (body) => {
    const deck = body?.deck === 'b' ? 'b' : 'a';
    if (arrangeEnded(deck)) arrangeEndWatch();
    return {
      status: 200,
      body: { ended: !deckRunning(deck), transport: transport?.snapshot() ?? null, deckTransport: deckClockBody(), arrange: arrangeClocks[deck]?.snapshot() ?? null },
    };
  },

  // A live computer-keyboard note edge from the browser - the piano roll's ⌨ button, aimed at the
  // roll's track. Body: { trackId, note, vel, isOn[, index] }. Routed straight to the instrument
  // like a scheduled note, so env()/lfo() shapes gate the same way; also logged (see "Live notes")
  // so typed takes record and capture. `index` is the sample index of a key struck on an INDEX
  // roll - it rides into the log for the roll to read back, and is nothing to the instrument. A
  // track that hasn't been evaluated (no instrument) simply makes no sound.
  'POST /api/keyNote': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const trackId = String(body.trackId ?? '');
    if (!trackId) return { status: 200, body: { ok: false, reason: 'no track' } };
    const note = Math.round(Number(body.note));
    if (!Number.isFinite(note)) throw new Error('keyNote: note must be a number');
    const isOn = !!body.isOn;
    const index = body.index == null ? null : Number(body.index);
    const key = liveKey(note, index);
    const now = engine.getTime();
    const tid = engineTrack(trackId);
    let held = kbHeld.get(trackId);
    if (!held) kbHeld.set(trackId, (held = new Map()));
    if (isOn) {
      const vel = Math.max(0, Math.min(1, Number(body.vel ?? 1)));
      if (vel <= 0) return { status: 200, body: { ok: true } };
      // Retrigger a re-pressed key cleanly (some layouts fire keydown without an intervening
      // keyup); the browser suppresses auto-repeat, so a real double-down means a new hit.
      if (held.has(key)) {
        if (!held.get(key).struck) engine.noteOff(tid, note, now);
        handleMidiNoteIn(trackId, note, 0, false, index);
      }
      // A sampler answers no note-on: the key strikes the file, as the roll's audition does.
      const strike = body.sample ? patternCore?.keyStrike?.(body.sample, { note, index, vel }) : null;
      if (strike) engine.playSample(tid, strike.ref, strike.cfg, now, now + PREVIEW_SLICE_MAX_SEC);
      else engine.noteOn(tid, note, vel, now);
      held.set(key, { note, index, struck: !!strike }); // a struck file rings out: no note-off for it
      handleMidiNoteIn(trackId, note, vel, true, index);
    } else {
      if (!held.has(key)) return { status: 200, body: { ok: true } };
      if (!held.get(key).struck) engine.noteOff(tid, note, now);
      held.delete(key);
      handleMidiNoteIn(trackId, note, 0, false, index);
    }
    return { status: 200, body: { ok: true } };
  },

  // What a track has had played on it lately - the live log (see "Live notes"), held keys closed
  // at now - for the piano roll's capture button. Body: { trackId }. The editor picks the window
  // and writes the notes (record.mjs's captureWindow / recordingToRoll).
  // A track's pads take as piano roll notes - body { trackId, cycles, grid } - read off the track as
  // it plays, so each hit is the note, file or chop the chain makes of it (see pattern-core's
  // padsRollNotes). The editor's "to piano roll" writes them.
  'POST /api/widgets/padsRoll': async (body) => {
    const sch = schedulers.get(String(body?.trackId ?? ''));
    if (!sch?.pattern) return { status: 200, body: { notes: [], mode: 'note' } };
    return { status: 200, body: patternCore.padsRollNotes(sch.pattern, { cycles: Number(body?.cycles), grid: Number(body?.grid) }) };
  },

  'POST /api/liveNotes': async (body) => {
    if (!engine || !transport) throw new Error(engineError ?? 'engine not loaded');
    const trackId = String(body.trackId ?? '');
    const now = clockOf(deckOfKey(trackId)).cycleAt(engine.getTime());
    return { status: 200, body: { events: liveEventsFor(trackId, -Infinity, now), now, transport: transport.snapshot() } };
  },

  // The header's capture: the latest phrase of every drawn control's movement, as takes for the
  // editor to write in as `.record({ cycles, take })` (pattern-core's captureMotion).
  'POST /api/captureMotion': async () => ({ status: 200, body: { takes: patternCore.captureMotion() } }),
  // A kit() setting turned in the Kit's window, kept for the capture as a device control moved by
  // hand is (see pattern-core's kitMove).
  'POST /api/kitMove': async (body) => {
    patternCore.feedParamMove(patternCore.kitMove(body));
    return { status: 200, body: {} };
  },
  // A seq() head slider moved: played now, ahead of the evaluation its let-go writes (see
  // pattern-core's setSeqHand), and kept for the capture the same way (see pattern-core's seqMove).
  'POST /api/seqMove': async (body) => {
    patternCore.setSeqHand(body?.deck === 'b' ? 'b' : 'a', Number(body?.at), body?.option, body?.value);
    patternCore.feedParamMove(patternCore.seqMove(body));
    return { status: 200, body: {} };
  },
  // An env() setting moved in its editor, kept for the capture (see pattern-core's feedEnvMoves).
  'POST /api/envMove': async (body) => {
    patternCore.feedEnvMoves(body ?? {});
    return { status: 200, body: {} };
  },

  // A one-off audition note from the piano roll editor. Body: { trackId, note, vel, isOn }. Unlike
  // keyNote it is NOT logged - a note auditioned while drawing is not a note played - but like it
  // the note goes straight to whatever track the pianoroll(...) block built, so it previews through
  // that track's own synth. If the track hasn't been evaluated (no instrument loaded), the engine
  // call simply makes no sound.
  'POST /api/previewNote': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const trackId = String(body.trackId ?? '');
    const note = Math.round(Number(body.note));
    if (!trackId || !Number.isFinite(note)) return { status: 200, body: { ok: false } };
    const now = engine.getTime();
    const tid = engineTrack(trackId);
    if (body.isOn) {
      const vel = Math.max(0, Math.min(1, Number(body.vel ?? 0.8)));
      if (vel > 0) engine.noteOn(tid, note, vel, now);
    } else {
      engine.noteOff(tid, note, now);
    }
    return { status: 200, body: { ok: true } };
  },

  // A one-off audition of a chop from the slice editor, THROUGH the track the panel was opened
  // from: the engine plays it on that track, so it comes out through the track's own chain - its
  // fx, its gain and postgain, its sends - which is what the pattern will sound like. Body:
  // { trackId, ref, index, begin, end, attack?, decay?, sustain?, release?, speed?, stretch?, note?, slice? } to
  // play (the envelope panel sends the envelope it is drawing, in seconds, at the rate it draws it
  // at); { trackId, stop: true } to hush the track (the
  // client asks only while the transport is paused, since a hush takes every voice on the track).
  // Not logged, like previewNote: a chop heard while chopping is not an event played. ok: false
  // when there is nothing to play through yet - the track is not evaluated, or its source is
  // still loading - and the client plays the file out of the browser instead.
  'POST /api/previewSlice': async (body) => {
    if (!engine || !mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    const trackId = String(body.trackId ?? '');
    if (!trackId || !schedulers.has(trackId)) return { status: 200, body: { ok: false, why: 'track not evaluated' } };
    const tid = engineTrack(trackId);
    if (body.stop) {
      mappedEngine.hush(tid);
      return { status: 200, body: { ok: true } };
    }
    const ref = String(body.ref ?? '');
    const begin = Number(body.begin);
    const end = Number(body.end);
    if (!ref || !Number.isFinite(begin) || !Number.isFinite(end)) return { status: 200, body: { ok: false, why: 'bad request' } };
    const now = engine.getTime();
    // As recorded unless the body says otherwise: no fit, no slice set, and an event long enough that
    // nothing gates it - the chop plays out at the rate the panel's own player would play it, only
    // through the track.
    const cfg = { index: Math.round(Number(body.index) || 0), begin, end, vel: 1 };
    // `note` is the piano roll's audition of a sampler track: the file repitched as a note at that
    // pitch would play it.
    for (const key of ['attack', 'decay', 'sustain', 'release', 'speed', 'stretch', 'note']) {
      const v = Number(body[key]);
      if (body[key] != null && Number.isFinite(v)) cfg[key] = v;
    }
    // `slice`: a chop by NUMBER (the piano roll's slice rows), where the slice editor sends the
    // begin..end it drew. Cut by whatever set the track's own pattern chops by right now, so row 3
    // is the chop an event on row 3 plays; with no set, the engine's transient analysis, as ever.
    const k = Number(body.slice);
    if (body.slice != null && Number.isFinite(k)) {
      cfg.slice = Math.round(k);
      const set = schedulers.get(trackId).sliceSetAt(now);
      if (set) cfg.slices = set;
    }
    const info = engine.playSample(tid, ref, cfg, now, now + PREVIEW_SLICE_MAX_SEC);
    return { status: 200, body: { ok: !info?.skipped, why: info?.skipped ?? null, durSec: info?.durSec ?? null } };
  },

  // Introspection: real parameter names of the plugin in a track slot. Body: { trackId, slot }.
  'POST /api/params': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    return { status: 200, body: await engine.getParams(engineTrack(body.trackId ?? 'default'), body.slot ?? 0) };
  },

  // Parameter lists for every plugin in the currently-evaluated chain, for the editor's
  // autocomplete and params panel. Loading a plugin is fire-and-forget (the eval response
  // doesn't wait for it), so a slot whose plugin is still opening is retried for a while
  // before giving up - the client calls this in the background right after an eval.
  'GET /api/chainParams': async () => {
    if (!engine || !mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    const slots = [];
    for (const [trackId, chain] of mappedEngine.chains) {
      for (let slot = 0; slot < chain.length; slot++) {
        const plugin = chain[slot];
        if (!plugin) continue;
        // One of poptart's own devices is answered from the catalog: Node already knows every
        // control's name, so `.param("` completes the moment the name is typed rather than after
        // the device has opened (and without the retry loop below, which exists for plugins that
        // take seconds to load).
        const device = nativeDevice(plugin);
        if (device) {
          slots.push({ track: trackLabel(trackId), slot, plugin, params: deviceParamRows(device) });
          continue;
        }
        if (!paramsByPlugin.has(plugin)) {
          try {
            paramsByPlugin.set(plugin, await getParamsWhenLoaded(trackId, slot));
          } catch (err) {
            slots.push({ track: trackLabel(trackId), slot, plugin, params: [], error: err.message ?? String(err) });
            continue;
          }
        }
        slots.push({ track: trackLabel(trackId), slot, plugin, params: paramsByPlugin.get(plugin) });
      }
    }
    return { status: 200, body: { slots } };
  },

  // Auto-pin drain (see captureDirtyPlugins): the plugin states captured since the last poll, for
  // the editor to write into their synth/fx calls as `{ state }` - or, when the slot was on a
  // named preset at the time, into that preset's definition instead (see writePluginState).
  // Draining on read means a
  // slot the editor already wrote isn't written again; a slot edited since is still pending
  // capture and arrives on a later poll. `logs` rides along on the same drain - the .log() event
  // lines fired since the last poll, in order, and the warnings and prompts for the status line.
  'POST /api/pluginEdits': async (body) => {
    // `flush: true` means the editor is about to write the buffer out somewhere it matters -
    // saving, exporting, copying a share link - so a plugin edit still held back gets captured
    // now rather than writing out a stale state. The 500ms poll never asks for this.
    // A save, an export and a share link settle whatever the clock is doing. Each capture
    // suspends the plugin serializing it, so one taken mid-set costs a brief stumble - and it is
    // worth paying, because these write an artifact ONCE. Skipping the capture does not make the
    // file stale until the next stop; it makes that file, or that link, carry the sound from
    // before your last tweak permanently, and a link cannot even be rewritten. A stumble is over
    // in a moment. Evals are the opposite case and capture nothing (see the eval route).
    if (body?.flush) await flushPluginCaptures();
    // The preset panel's lease rides along on this poll rather than on a timer of its own - one
    // request either way, and a browser that stops polling releases what it was holding.
    if (body?.hold) setPresetHold(String(body.hold.trackId ?? ''), Number(body.hold.slot ?? 0), String(body.hold.preset ?? ''));
    expirePresetHolds();
    // The mixer's drag lease renews here too, and for a reason its own value posts can't cover: a
    // finger resting motionless on a fader emits no pointermove, so the drag alone would look
    // abandoned (see setChannelHold).
    if (body?.channelHold) {
      setChannelHold(String(body.channelHold.trackId ?? ''), String(body.channelHold.name ?? ''), Number(body.channelHold.value));
    }
    expireChannelHolds();
    // Hand editing, both halves, on the same poll and for the same reason (see that section):
    // `editing` renews the lease on every plugin window the editor has open, and `committed` says
    // which captures have reached the code - by sequence number, so the report of one capture can
    // never release a knob turned after it.
    for (const at of body?.committed ?? []) commitCapture(at);
    expireStateHolds();
    const logs = eventLogQueue.splice(0, eventLogQueue.length);
    const edits = [...autoPinReady.values()];
    autoPinReady.clear();
    // Slots deliberately left uncaptured (deferred mode, mid-performance), so the editor can say so
    // once rather than leave a plugin tweak looking like it went unnoticed. In immediate mode a
    // dirty slot is merely one whose debounce hasn't fired yet - nothing worth announcing.
    const holding = AUTOPIN_MODE === 'deferred' && !(transport?.paused ?? true) ? autoPinDirty.size : 0;
    // What is held right now, every poll, so the editor can draw it on the code and stop lighting
    // names that are not playing. Sent whole rather than as changes: it is a handful of entries,
    // and a poll that drops (or a tab that reloads) then costs nothing to recover from.
    // Takes a control's .record() finished since the last poll, for the editor to write into the
    // code (see pattern-core's motion.mjs).
    const motionTakes = patternCore.takeMotionTakes();
    const params = [...handParamMoves.values()];
    handParamMoves.clear();
    // Bare cc() calls a knob has filled in, and the device the first one still waiting names (see
    // pattern-core's midi-learn.mjs).
    const ccLearns = patternCore.takeMidiLearns();
    const ccWaiting = patternCore.midiLearnWaiting();
    // How many whole programs the open window's device has had loaded, so the window redraws
    // when a preset lands in it.
    const panelProgram = body?.panel && engine ? engine.programCount?.(engineTrack(String(body.panel.trackId)), Number(body.panel.slot ?? 0)) ?? null : null;
    return { status: 200, body: { edits, logs, pending: holding, holds: currentHolds(), panelProgram, motionTakes, params, ccLearns, ccWaiting } };
  },

  // A plugin parameter a hand took in the plugin's own window, given back to the code: the code
  // sets it with something the editor cannot rewrite (a variable, a sum), so it is the code's, as
  // a pattern is. Body: { trackId, slot, name }.
  'POST /api/paramHandBack': async (body) => {
    const trackId = String(body?.trackId ?? '');
    schedulers.get(trackId)?.releaseParamByHand(Number(body?.slot ?? 0), [String(body?.name ?? '')]);
    return { status: 200, body: { ok: true } };
  },

  // Hold one chain slot on a named preset while the editor's preset panel is open on it, so what
  // you hear is what you are editing (see Scheduler#holdPreset). Body: { trackId, slot, preset },
  // preset null to release. A preset is edited by turning the plugin's own knobs, so this is not a
  // convenience: without it a `.preset("<a b>")` swaps the sound out from under the edit.
  'POST /api/presetHold': async (body) => {
    const trackId = String(body?.trackId ?? '');
    const slot = Number(body?.slot ?? 0);
    const name = body?.preset == null ? null : String(body.preset);
    // Picking one in the panel is a deliberate "let me hear this", so it loads even over a plugin
    // you have been turning knobs in (see the hand-editing section) - but never before those knobs
    // have been captured, or the capture would read the preset you switched TO and file it under
    // the one you switched from. Only a real change pays for the capture; the poll's heartbeat
    // goes through the same function without this route.
    if (name != null && presetHolds.get(`${trackId}|${slot}`)?.preset !== name) await flushPluginCaptures();
    const why = setPresetHold(trackId, slot, name, { force: true });
    return { status: 200, body: { held: name, why } };
  },

  // A preset picked in a device window: loaded into the slot now, even over a window holding it by
  // hand - it is a deliberate "play this one" - once what the hands did is captured into the preset
  // it was done on. The window writes the `.preset(...)` into the code as well; this is what makes
  // it heard before the pattern next comes round. Body: { trackId, slot, preset }.
  'POST /api/devicePreset': async (body) => {
    const trackId = String(body?.trackId ?? '');
    const slot = Number(body?.slot ?? 0);
    const name = body?.preset == null ? null : String(body.preset);
    if (name == null) return { status: 200, body: { loaded: false } };
    await flushPluginCaptures();
    const scheduler = schedulers.get(trackId);
    const why = scheduler?.holdPreset(slot, name, { force: true }) ?? null;
    // Loaded, not held: the pattern has it from here, unless the preset panel is holding the slot.
    if (!presetHolds.has(`${trackId}|${slot}`)) scheduler?.holdPreset(slot, null);
    return { status: 200, body: { loaded: !!scheduler, why } };
  },

  // Hold one channel-strip control at the value under a mixer fader/knob while it is dragged, so
  // riding it sounds instead of waiting for the release to write code and evaluate (see
  // Scheduler#holdChannel). Body: { trackId, name, value }, value null to release. Called on every
  // pointermove, so like /api/macros/set it deliberately touches nothing but the in-memory store -
  // the code write happens once, on release.
  'POST /api/channelHold': async (body) => {
    const trackId = String(body?.trackId ?? '');
    const name = String(body?.name ?? '');
    const value = body?.value == null ? null : Number(body.value);
    if (value != null && !Number.isFinite(value)) throw new Error('channelHold: value must be a number');
    const why = setChannelHold(trackId, name, value);
    return { status: 200, body: { held: value, why } };
  },

  // Pop open the native editor window of the plugin in a chain slot (design your supersaw in
  // Serum's own UI, then livecode the modulation). Body: { trackId, slot }.
  //
  // One of poptart's own devices has no window to pop, so the ANSWER is the window: the panel
  // generated from its descriptor, which the editor draws (see the device-window section above,
  // and client.js's showDevicePanel). That is the only thing distinguishing the two cases here -
  // not which build this is, but whether what is in the slot had a window of its own to open.
  'POST /api/showEditor': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const trackId = body.trackId ?? 'default';
    const slot = body.slot ?? 0;
    // The device the code names, when it cannot go in that slot: said, as the evaluation said it,
    // rather than opening whatever the slot held before.
    const refused = body.name ? engine.slotRefusal?.(String(body.name), slot) : null;
    if (refused) throw new Error(refused);
    const device = await deviceInSlot(trackId, slot);
    // The window is up, so the slot's program is yours to change from here: take it now rather than
    // on the editor's next poll, or a swap in between would change the preset out from under the
    // window you just opened - and a knob turned after that would land in the wrong preset. True
    // of a device as well as a plugin: a device's program is its control positions, and a
    // `.preset()` pattern swaps those just the same. A redraw of a window already open after an
    // evaluation is not opening it: the slot stays wherever a click in the code left it, or a
    // `.preset()` just added would be held off by the window showing it.
    if (!body.refresh) takeSlotByHand(trackId, slot);
    if (device) return { status: 200, body: { panel: deviceWindow(device), trackId, slot } };
    engine.showPluginEditor(engineTrack(trackId), slot);
    return { status: 200, body: {} };
  },

  // A control moved in a device window. Body: { trackId, slot, id, position | value, commit }, or
  // { params: [...] } for a gesture that moves several at once.
  'POST /api/deviceParam': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    return { status: 200, body: await setDeviceParam(body) };
  },

  // A device window opened or closed. Only the closing matters here: the browser build also uses
  // this to start and stop the processor reporting where its driven controls are, and here the
  // UGen is simply asked whenever the window polls (see deviceLive).
  'POST /api/deviceWatch': async (body) => {
    const trackId = String(body?.trackId ?? '');
    const slot = Number(body?.slot ?? 0);
    if (!body?.on) await releaseDeviceSlot(trackId, slot);
    return { status: 200, body: { ok: true } };
  },

  // Where the driven controls of an open window are right now, and the pictures they move.
  //
  // Asked of the UGen itself (osc-engine's deviceLive, the /report unit command), which reports
  // each control as the DEVICE last read it - so a knob under an LFO is drawn where the modulator
  // has got to rather than where it was pointed - and what the device says it is doing, the
  // grains a granulator has in the air. The editor polls it while something in the window is
  // driven or a picture is of what the device is doing, and treats a null as "not following".
  'POST /api/deviceLive': async (body) => {
    const trackLabel = String(body?.trackId ?? '');
    const slot = Number(body?.slot ?? 0);
    const state = await deviceInSlot(trackLabel, slot);
    if (!state) return { status: 200, body: { values: null, figures: [] } };
    const live = await engine.deviceLive?.(engineTrack(trackLabel), slot);
    if (!live) return { status: 200, body: { values: null, figures: [] } };
    return { status: 200, body: deviceLiveBody(state, live, trackLabel, slot) };
  },

  // The scale a device tuned to one is on, for its window's degree cells: the whole scale the
  // scheduler last worked out for the slot ([root, period, interval...]), the label its Scale
  // control shows, and the degrees a `.param("Degrees", ...)` picks of it (null for all). Polled by
  // the editor while such a window is open, since a patterned scale or Degrees moves every cycle.
  // The browser host answers the same (web/host.mjs).
  'POST /api/deviceScale': async (body) => {
    const trackId = String(body?.trackId ?? '');
    const slot = Number(body?.slot ?? 0);
    const scale = schedulers.get(trackId)?.scaleInEffect?.(slot) ?? null;
    return { status: 200, body: scale ?? { list: null, label: null, degrees: null } };
  },

  // "I'm back in the code" - the editor sends this on a click in the buffer, and every slot being
  // held by hand goes back to its pattern (see the hand-editing section). No body: a click is not
  // about one slot, it is about which of the two places you are working in.
  'POST /api/releaseEditors': async () => ({ status: 200, body: { released: releaseSlotsHeldByHand() } }),

  // "I'm looking at the browser again" - the editor sends this when the window regains focus, and
  // every plugin window it has open is asked for its program whether or not it ever said it had
  // changed (see captureOpenEditors). This is the only thing that pins a plugin which reports no
  // edits at all. No body, and nothing to say back: a capture that finds no change is meant to be
  // invisible.
  'POST /api/captureEditors': async () => ({ status: 200, body: { queued: captureOpenEditors() } }),

  // Turn "conf" (configure) capture on/off for a track (see handleParamAutomated). Only one
  // track configures at a time; turning it on for a track supersedes any previous one. Body:
  // { trackId, on }.
  'POST /api/confMode': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const trackId = body.trackId ?? 'default';
    if (conf && conf.trackId !== trackId) engine.setConfMode(engineTrack(conf.trackId), false); // release the previous track
    conf = body.on ? { trackId, touched: new Map(), seen: new Set() } : null;
    engine.setConfMode(engineTrack(trackId), !!body.on);
    return { status: 200, body: { on: !!body.on, trackId } };
  },

  // Drain the parameters touched since the last poll while conf mode is on: the editor polls this
  // and writes each into the code. Returns latest-value-per-param (coalesced), then clears, so a
  // knob swept between polls lands once at its final position. Body: { trackId }.
  'POST /api/confPending': async (body) => {
    const trackId = body.trackId ?? 'default';
    // A poll under the name the track had before a rename (see followTrackRenames) is the same
    // session: it is answered, and told the track's name now.
    if (!conf || (conf.trackId !== trackId && conf.was !== trackId)) return { status: 200, body: { active: false, params: [], trackId: null } };
    const params = [...conf.touched.values()];
    conf.touched.clear();
    return { status: 200, body: { active: true, params, trackId: conf.trackId } };
  },

  // --- pattern files (the editor's "files" tab) ---

  // Query: { q } - free text matched against name, @title, @by, @tags and the code itself
  // (`tag:techno`, `by:aria` restrict a term to one field). Returns named saves and
  // work-in-progress sessions separately, newest first. Searching happens here rather than in
  // the browser because it reads file contents.
  'GET /api/patterns': async (query) => {
    const q = query?.q ?? '';
    const keep = (entries) => entries
      .filter((e) => matchesQuery(e, q))
      .sort((a, b) => b.mtime - a.mtime)
      .map(({ code, ...rest }) => rest); // the buffer was only needed for searching
    return { status: 200, body: { patterns: keep(listSavedPatterns()), wip: keep(listWipPatterns()) } };
  },

  // Body: { name, code }. Overwrites silently - "save" in a livecoding tool means "keep this".
  //
  // Written HYDRATED: a saved pattern is a file someone can hand to someone else, or drop into
  // another machine's patterns folder, so it carries its captured plugin states in full rather
  // than handles into a store that machine hasn't got (see blobs.js).
  'POST /api/patterns/save': async (body) => {
    const file = patternFilePath(body.name);
    const { code, missing } = await blobs.hydrate(String(body.code ?? ''));
    ensurePatternDir(file); // a name may put it in a folder ("techno/stomper")
    fs.writeFileSync(file, code, 'utf8');
    // Saved anyway: the patch is worth more than the states it couldn't fill in, and the handles
    // are still in the file - if the store turns up, so do the sounds. But say so.
    return { status: 200, body: { missingStates: missing.length } };
  },

  // Body: { name } -> { code }. The file holds its states in full; the editor is given handles in
  // their place, so the buffer it copies on every keystroke stays kilobytes (see blobs.js). The
  // states themselves are put in the store on the way past, which is also how a patch from another
  // machine gets its programs in here.
  'POST /api/patterns/load': async (body) => {
    const file = patternFilePath(body.name);
    if (!fs.existsSync(file)) throw new Error(`no saved pattern named "${body.name}"`);
    const { code } = await blobs.dehydrate(fs.readFileSync(file, 'utf8'));
    return { status: 200, body: { code } };
  },

  // Body: { name }.
  'POST /api/patterns/delete': async (body) => {
    const file = patternFilePath(body.name);
    if (!fs.existsSync(file)) throw new Error(`no saved pattern named "${body.name}"`);
    fs.unlinkSync(file);
    pruneEmptyPatternDirs(path.dirname(file));
    return { status: 200, body: {} };
  },

  // Body: { from, to }. Either name may put the pattern in a folder, so this doubles as the move:
  // renaming "stomper" to "techno/stomper" files it away.
  'POST /api/patterns/rename': async (body) => {
    const from = patternFilePath(body.from);
    const to = patternFilePath(body.to);
    if (!fs.existsSync(from)) throw new Error(`no saved pattern named "${body.from}"`);
    if (fs.existsSync(to)) throw new Error(`a pattern named "${body.to}" already exists`);
    ensurePatternDir(to);
    fs.renameSync(from, to);
    pruneEmptyPatternDirs(path.dirname(from)); // the folder it left, if it was the last one there
    // The rename follows the song into every playlist that plays it - a set is a list of names,
    // and the name just changed. (A DELETE deliberately does not do this: the slot stays and
    // renders as missing; the playlist is the user's document, not an index to repair.)
    const was = patternRelName(body.from);
    const now = patternRelName(body.to);
    const lib = readLibrary();
    let inSets = false;
    for (const p of lib.playlists) {
      p.items = p.items.map((k) => (k === was || k === body.from ? ((inSets = true), now) : k));
    }
    if (inSets) writeLibrary(lib);
    return { status: 200, body: {} };
  },

  // Body: { paths: [...] } and/or { dirs: [...] } (or { dir }), plus { mode: 'rescan' } -> { library, added, already }.
  // The intake: disk files into the track collection, each one's own tags read for what it can
  // say about itself. A path already in the collection is a no-op that only fills gaps (see
  // importTracks), so this is safe to fire from any gesture that merely USES a file. `rescan` is
  // the asked-for exception that lets a retagged file update what it already said.
  'POST /api/library/import': async (body) => {
    let paths = Array.isArray(body?.paths) ? body.paths : [];
    const dirs = [...(Array.isArray(body?.dirs) ? body.dirs : []), ...(body?.dir ? [body.dir] : [])];
    for (const given of dirs) {
      // A folder imports every playable file anywhere under it. Bounded by the same walk the
      // browser's folder adds use, so a sample-pack-sized tree can't run away with it.
      const dir = path.resolve(String(given));
      let walked;
      try {
        if (!fs.statSync(dir).isDirectory()) throw new Error('not a folder');
        walked = await cachedWalk(`songs:${dir}`, () => walkSongFiles(dir));
      } catch {
        throw new Error(`can't read ${dir}`);
      }
      paths = paths.concat((walked.files ?? []).map((f) => path.join(dir, f)));
    }
    paths = [...new Set(paths)];
    if (paths.length > IMPORT_MAX) throw new Error(`that is more than ${IMPORT_MAX} files - import a folder at a time`);
    const mode = body?.mode === 'rescan' ? 'rescan' : 'fill';
    const { library, added, already } = importTracks(paths, { readTags: readSongTags, mode });
    // What the file said is in; what it did not say gets measured, in the background. A new
    // import almost never carries a tempo tag, so without this a fresh collection has no bpm
    // column worth sorting by.
    const touched = mode === 'rescan' ? [...added, ...already] : added;
    const queued = libAnalyzeQueue(libAnalyzeWanted(touched));
    return {
      status: 200,
      body: { library, added: added.length, already: already.length, queued, analyzing: libAnalyzeState() },
    };
  },

  // Body: { ids?: [...], all?: true, force?: false } -> { queued, analyzing }. Measures tempo and
  // key for tracks whose files never stated them. `force` re-measures even what has been tried.
  // Body: { files: [{ name, size, sha256 } | { path }] } -> { paths }: where each song dropped on
  // the window lives (null for one that is nowhere on the disk), so a drop can load or import it
  // by its path. Found the way a dropped sample is (sample-locate.js); a song can be anywhere.
  'POST /api/library/locate': async (body) => {
    const isSongName = (name) => !!classifySongFile(name);
    const paths = await locateDrops(body?.files, {
      find: (item) => locateDroppedFile({
        name: item.name, size: item.size, sha256: item.sha256, hints: [],
        isAudioName: isSongName, walk: walkSongFiles,
      }),
      verify: (p) => verifyDroppedPath(p, { isAudioName: isSongName }),
    });
    return { status: 200, body: { paths } };
  },

  'POST /api/library/analyze': async (body) => {
    const lib = readLibrary();
    const wanted = Array.isArray(body?.ids) && body.ids.length
      ? lib.tracks.filter((t) => body.ids.map(String).includes(t.id))
      : lib.tracks;
    const queued = libAnalyzeQueue(libAnalyzeWanted(wanted, { force: !!body?.force }));
    return { status: 200, body: { queued, analyzing: libAnalyzeState() } };
  },

  // Stops the pass and forgets what was still queued. What has already been measured stays.
  'POST /api/library/analyze/stop': async () => ({
    status: 200,
    body: { dropped: libAnalyzeStop(), analyzing: libAnalyzeState() },
  }),

  // Body: { id | ids, fields: { title?, artist?, album?, bpm?, key?, rating? } } -> { library }.
  // The one way the collection is edited: a tag field set here is marked as typed by hand, so a
  // later rescan or analysis leaves it alone.
  'POST /api/library/track': async (body) => {
    const library = editTrack(body?.ids ?? body?.id, body?.fields ?? {});
    if (!library) throw new Error('no such track');
    return { status: 200, body: { library, analyzing: libAnalyzeState() } };
  },

  // Body: { ids: [...] } -> { library, forgot }. Out of the collection and out of every set that
  // played them. The files on disk are untouched.
  'POST /api/library/forget': async (body) => {
    const { library, forgot } = forgetTracks(body?.ids);
    return { status: 200, body: { library, forgot, analyzing: libAnalyzeState() } };
  },

  // --- the library (playlists; see pattern-files.js) ---

  // The whole document both ways: the client edits its copy and posts it back coalesced (a drag
  // through a playlist is one write, not one per row). POST returns what was actually kept, so
  // the client's copy converges on the normalized truth.
  // `analyzing` rides along so the window that is open can show a pass running without a second
  // poll of its own; it is not part of the document and writeLibrary ignores it coming back.
  'GET /api/library': async () => ({
    status: 200,
    body: {
      ...readLibrary(),
      analyzing: libAnalyzeState(),
      // What has already been played tonight, and what is on a deck right now - the browser
      // colors its rows by both. Sent with the library rather than polled: the window re-reads
      // it on open and after every deck load, which is exactly when either can have changed.
      playedSession: [...songPlayedSession.keys()],
      playedSaves: [...codePlayedSession],
      onDeck: Object.fromEntries(['a', 'b']
        .filter((d) => songDecks[d]?.path)
        .map((d) => [d, { path: songDecks[d].path, playing: deckPlaying(d) }])),
    },
  }),
  'POST /api/library': async (body) => ({ status: 200, body: { ...writeLibrary(body), analyzing: libAnalyzeState() } }),

  // --- work in progress (the editor autosaves the live buffer here; see wipFilePath) ---

  // Body: { id, code }. Called on a debounce while typing, so it must stay cheap and must never
  // be the thing that interrupts a jam - a blank buffer deletes the session file instead of
  // leaving an empty one behind, and that's the only way a WIP file is removed automatically.
  // Autosave fires every second or so while the user types, and this process also runs the
  // pattern scheduler - so the write is async. Synchronously writing a buffer carrying captured
  // plugin state is milliseconds the scheduler spends not sending notes, against a 150ms
  // lookahead, several times a minute.
  'POST /api/patterns/wip/save': async (body) => {
    const file = wipFilePath(body.id);
    // Machine-local scratch, so it keeps handles - and a buffer that somehow holds states in full
    // (a pasted patch) gives them up here rather than being written out at that size every second
    // or so. This is the write that left 519MB of autosaves on one month of playing.
    const { code } = await blobs.dehydrate(String(body.code ?? ''));
    // The freshest sighting of what the editor is holding, and a complete one - this is the whole
    // buffer - so it replaces rather than adds. It fires a second after a capture is written into
    // the code, where an eval can be an hour later, which is what makes it safe for the sweep's age
    // floor to be short.
    liveStateIds.a = blobs.referencedIds(code); // the wip autosave is the MAIN editor's buffer (deck b's arrives with phase 4)
    if (!code.trim()) {
      await fs.promises.unlink(file).catch(() => {}); // already gone is the wanted state
      return { status: 200, body: { saved: false } };
    }
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, code, 'utf8');
    return { status: 200, body: { saved: true } };
  },

  // --- replays (see replays.js and public/replay-log.js) ---

  // Body: { deck, code, start, name } - one by-hand eval that landed. Handles, like the autosave:
  // a replay is machine-local, and a buffer holding a state in full is written as its handle.
  'POST /api/replays/record': async (body) => {
    const { code } = await blobs.dehydrate(String(body.code ?? ''));
    const res = await replays.record({ deck: body.deck, code, start: body.start, name: body.name });
    schedulePrune(); // the first eval of a day is also when last month's replays expire
    return { status: 200, body: res };
  },

  'GET /api/replays': async () => ({ status: 200, body: { replays: await replays.list(), days: replayKeepDays() } }),

  // Query: { id } -> { id, kept, entries }.
  'GET /api/replays/load': async (q) => ({ status: 200, body: await replays.load(q.id) }),

  // Body: { id, kept }.
  'POST /api/replays/keep': async (body) => ({ status: 200, body: replays.setKept(body.id, !!body.kept) }),

  // Body: { id }.
  'POST /api/replays/delete': async (body) => {
    const res = replays.remove(body.id);
    return { status: 200, body: res };
  },

  // How long unkept replays last, priced like the session retention: GET says what a policy of
  // `days` would delete right now, POST applies it at once.
  'GET /api/replays/retention': async (q) => {
    const days = replayKeepDays();
    const asked = q?.days == null ? days : Number(q.days);
    const { ids, bytes } = replays.olderThan(asked);
    return { status: 200, body: { days, preview: { days: asked, replays: ids.length, bytes } } };
  },
  'POST /api/replays/retention': async (body) => {
    const days = Math.max(0, Math.min(3650, Math.round(Number(body?.days ?? 0)) || 0));
    settings.replayRetentionDays = days;
    saveSettings();
    const { deleted, freed } = days > 0 ? replays.prune(days) : { deleted: 0, freed: 0 };
    const swept = await sweepStates();
    return { status: 200, body: { days, deleted, freed: freed + swept.freed } };
  },

  // Code snapshots - what the editor's URL points at (see snapshots.js). The buffer used to be
  // base64'd into the hash itself, which put a megabyte-URL pushState in front of every eval.
  // Body: { code } -> { id }.
  'POST /api/snapshot': async (body) => {
    // Handles, like the wip autosave and for the same reason: a snapshot is one checkpoint of a
    // buffer that is machine-local by definition (its id means nothing anywhere else).
    const { code } = await blobs.dehydrate(String(body.code ?? ''));
    const id = await putSnapshot(code);
    schedulePrune();
    return { status: 200, body: { id } };
  },

  // Query: { id } -> { code } - or { code: null } for a state pruned away or from another
  // machine, which the editor reports rather than treating as an empty buffer.
  'GET /api/snapshot': async (q) => {
    const code = await getSnapshot(q.id);
    // Snapshots written before the store existed hold their states in full - they are stored on the
    // way back out, so walking Back through old history entries lightens them as it goes.
    return { status: 200, body: { code: code == null ? null : (await blobs.dehydrate(code)).code } };
  },

  // Body: { id } -> { code }. Dehydrated like the saved-pattern load, for the sessions recorded
  // before the store existed.
  'POST /api/patterns/wip/load': async (body) => {
    const file = wipFilePath(body.id);
    if (!fs.existsSync(file)) throw new Error(`no work-in-progress session "${body.id}"`);
    const { code } = await blobs.dehydrate(fs.readFileSync(file, 'utf8'));
    return { status: 200, body: { code } };
  },

  // Body: { id }.
  'POST /api/patterns/wip/delete': async (body) => {
    const file = wipFilePath(body.id);
    if (!fs.existsSync(file)) throw new Error(`no work-in-progress session "${body.id}"`);
    fs.unlinkSync(file);
    await fs.promises.unlink(wipStatesPath(body.id)).catch(() => {}); // its row of states goes with it
    return { status: 200, body: {} };
  },

  // A session's row of editor states (see public/editor-states.mjs), beside its file.
  // Body: { id, row: { at, states: [code, ...] } | null } - a row of fewer than two takes the file
  // away. Handles, like the autosave it sits beside.
  'POST /api/patterns/wip/states': async (body) => {
    const file = wipStatesPath(body.id);
    const states = Array.isArray(body?.row?.states) ? body.row.states : [];
    if (states.length < 2) {
      await fs.promises.unlink(file).catch(() => {});
      return { status: 200, body: { saved: false } };
    }
    const kept = [];
    for (const s of states) kept.push((await blobs.dehydrate(String(s ?? ''))).code);
    const at = Math.min(kept.length - 1, Math.max(0, Math.round(Number(body.row.at) || 0)));
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ at, states: kept }), 'utf8');
    return { status: 200, body: { saved: true } };
  },

  // Body: { id } -> { row } - null when the session has none.
  'POST /api/patterns/wip/states/load': async (body) => {
    const file = wipStatesPath(body.id);
    try {
      return { status: 200, body: { row: JSON.parse(await fs.promises.readFile(file, 'utf8')) } };
    } catch {
      return { status: 200, body: { row: null } };
    }
  },

  // The editor's own two crossings of the same line the routes above handle for it.
  //
  // Body: { code } -> { code, missing } - captured states filled back in, for the file the export
  // action hands to the browser. `missing` names handles this store hasn't got, which the editor
  // reports rather than passing off a patch with silent holes in it as the whole thing.
  'POST /api/blobs/hydrate': async (body) => {
    const { code, missing } = await blobs.hydrate(String(body?.code ?? ''));
    return { status: 200, body: { code, missing } };
  },

  // Body: { code } -> { code, stored } - the reverse, for a patch arriving from outside (an
  // imported file, a pasted buffer): its states go into the store and the editor gets handles.
  'POST /api/blobs/dehydrate': async (body) => {
    const { code, stored } = await blobs.dehydrate(String(body?.code ?? ''));
    return { status: 200, body: { code, stored } };
  },

  // Query: { id } -> { bytes } - what one stored state weighs, which the buffer can no longer say
  // now that it only holds the handle. `bytes: null` for one this store hasn't got.
  'GET /api/blobs/stat': async (q) => {
    const state = await blobs.getBlob(q?.id);
    return { status: 200, body: { bytes: state == null ? null : state.length } };
  },

  // --- prebake (the settings tab's "edit prebake" panel; see runPrebake) ---

  'GET /api/prebake': async () => ({ status: 200, body: { code: readPrebakeFile() } }),

  // Body: { code }. Overwrites prebake.js and re-runs all prebake sources immediately, so an edit
  // applies without a restart. Returns per-block errors (empty on success) for the editor to show.
  // (Removing a Signal.prototype extension still needs a restart - the prototype keeps it.)
  'POST /api/prebake': async (body) => {
    fs.mkdirSync(path.dirname(PREBAKE_FILE), { recursive: true });
    fs.writeFileSync(PREBAKE_FILE, String(body.code ?? ''), 'utf8');
    return { status: 200, body: { errors: runPrebake() } };
  },

  // --- MIDI record (see the "MIDI record" section above) ---

  // Arm a recording. Body: { cycles, grid } - grid is slots per cycle (16 = sixteenth notes at
  // 4 beats/cycle), 0 = unquantized; it is carried back out in the status for the editor, which
  // does the quantizing (into a roll). Starts at the next phrase boundary, pushed on to a multiple
  // of the length for power-of-two takes (see recordStartCycle); the response carries start/end
  // cycles + a transport snapshot so the editor renders the count-in locally.
  'POST /api/midiRecord/start': async (body) => {
    if (!engine || !transport) throw new Error(engineError ?? 'engine not loaded');
    if (midiRec && midiRec.phase !== 'done') throw new Error('a MIDI recording is already armed or running - cancel it first');
    const cycles = Math.min(64, Math.max(1, Math.round(Number(body.cycles) || 4)));
    const grid = Math.max(0, Math.round(body.grid == null ? 16 : Number(body.grid) || 0));
    const armCycle = clockOf('a').cycleAt(engine.getTime());
    const startCycle = patternCore.recordStartCycle(armCycle, cycles, PHRASE_CYCLES);
    if (midiRec?.timer) clearInterval(midiRec.timer);
    midiRec = {
      phase: 'armed',
      armCycle,
      startCycle,
      endCycle: startCycle + cycles,
      cycles,
      grid,
      results: null,
      timer: setInterval(midiRecTick, 50),
    };
    return { status: 200, body: midiRecStatus() };
  },

  'GET /api/midiRecord/status': async () => ({ status: 200, body: midiRecStatus() }),

  // Abort an armed/running recording, or acknowledge a finished one (clears its results).
  'POST /api/midiRecord/cancel': async () => {
    if (midiRec?.timer) clearInterval(midiRec.timer);
    midiRec = null;
    return { status: 200, body: {} };
  },

  // Bounce the master bus to a WAV. Body: { path, seconds }.
  'POST /api/record': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    return { status: 200, body: await engine.record(body.path, body.seconds ?? 4) };
  },

  // --- track record (see the "Track record" section above) ---

  // Open/close a track's meter tap. Body: { label, on }. The editor calls this when a .record()
  // panel opens and closes; it's what makes the panel's meter live before anything is armed.
  'POST /api/trackRecord/tap': async (body) => {
    const label = String(body.label ?? '').trim();
    if (!label) throw new Error('trackRecord/tap needs a block label');
    setRecTap(label, body.on !== false);
    return { status: 200, body: trackRecStatus() };
  },

  // Arm a bounce of one labeled block. Body: { label, cycles, name, wrapTail, normalize }. Starts at the next
  // phrase boundary that leaves room for the pre-roll; the response carries the start/end cycles so
  // the editor can draw the count-in against its own copy of the transport.
  // --- the performance mixer (two decks + the DJ stage; see TODO.md) ---

  // The mix session's state, for the UI to (re)build from. `?desk=1` returns only the desk
  // values (no per-track rows) - the shape the client polls at ~150ms to mirror MIDI-driven
  // knob moves smoothly, so it must stay cheap.
  'GET /api/mix': async (query) => ({
    status: 200,
    body: {
      ...mixDeskBody(),
      tracks: query?.desk ? undefined : mixDeskTracks(),
    },
  }),

  // Learn a multi-position SWITCH in one gesture. Body: { targets } - the controls its positions
  // map to, IN ORDER. Long-polls while the switch is swept from one end to the other and answers
  // { learned: [{ target, device, channel, kind, num }, ...] }, or { learned: null, why } when the
  // sweep did not say enough. See the sweep section for why this is not three separate learns.
  'POST /api/mix/midiswitch': async (body) => {
    const targets = Array.isArray(body?.targets) ? body.targets.map(String) : [];
    if (targets.length < 2) throw new Error('midiswitch needs the targets its positions map to, in order');
    for (const t of targets) {
      if (!MIX_MIDI_TARGETS.has(t)) throw new Error(`"${t}" is not a learnable mix control`);
    }
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    engine.enableMidi();
    mixMidiSwitchFinish('superseded by another learn'); // a second arm replaces a stale one
    if (mixMidiLearn) {
      clearTimeout(mixMidiLearn.timer);
      clearTimeout(mixMidiLearn.settleTimer);
      mixMidiLearn.finish(null);
      mixMidiLearn = null;
    }
    const out = await new Promise((resolve) => {
      mixMidiSwitch = {
        targets,
        seen: [],
        finish: resolve,
        settle: null,
        timer: setTimeout(
          () => mixMidiSwitchFinish('nothing came through - is the switch sending on this port?'),
          MIX_SWITCH_TIMEOUT_MS,
        ),
      };
    });
    return { status: 200, body: out };
  },

  // MIDI-learn for a desk control. Body: { target } arms a learn and waits (long-poll) for the
  // next CC anywhere -> { learned: { device, channel, cc } }, or { learned: null } after 10s.
  // { target, clear: true } unbinds it. Targets: 'xf' or '<deck>:<control>' ("a:djf").
  'POST /api/mix/midilearn': async (body) => {
    // { monitor } alone: the desk's `midi` mode turning on or off. While it is on, every message
    // the hardware sends is named in the console - which is how you find out that a pad speaks
    // notes, or that the control you just brushed is the one already bound to something else.
    if (body.target == null && 'monitor' in body) {
      mixMidiMonitor = !!body.monitor;
      mixMidiSaid.clear();
      if (mixMidiMonitor) {
        if (!engine) throw new Error(engineError ?? 'engine not loaded');
        engine.enableMidi();
      }
      // ...and what is bound already, so arming learn mode can say so. Without this the desk
      // gives no sign which of its controls a hand on the hardware will move, which makes the
      // unbind gesture look like it isn't there at all.
      return {
        status: 200,
        body: {
          monitor: mixMidiMonitor,
          // Whether the surface is being written back to at all (see the TALK-BACK section).
          // Null here is why none of its pads light up, and there is nothing on the desk that
          // would otherwise say so.
          feedback: settings.mixFeedback ?? null,
          bound: Object.entries(settings.mixMidi ?? {}).map(([target, m]) => ({
            target,
            device: m.device,
            channel: m.channel,
            kind: midiKind(m), // normalized: entries learned before the note feed carry neither
            num: midiNum(m),
          })),
        },
      };
    }
    const target = String(body.target ?? '');
    if (!MIX_MIDI_TARGETS.has(target)) throw new Error(`"${target}" is not a learnable mix control`);
    // Whatever this target's pad was last seen doing, it isn't doing it now - a rebind (or an
    // unbind) that left a stale "down" behind would swallow the new pad's first press.
    mixMidiDown.delete(target);
    if (body.clear) {
      if (settings.mixMidi?.[target]) {
        delete settings.mixMidi[target];
        saveSettings();
      }
      return { status: 200, body: { cleared: true } };
    }
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    engine.enableMidi();
    if (mixMidiLearn) {
      clearTimeout(mixMidiLearn.timer);
      clearTimeout(mixMidiLearn.settleTimer);
      mixMidiLearn.finish(null); // a new arm supersedes a stale one
    }
    // `settle` (a boolean from the caller) learns a COMBINATION - see the mixMidiLearn note.
    // Long enough for a hand holding shift to reach a pad, short enough not to feel like a pause -
    // the window a bare cc() in the code is learned with too.
    const settle = body.settle ? patternCore.MIDI_LEARN_SETTLE_MS : 0;
    const learned = await new Promise((resolve) => {
      mixMidiLearn = {
        target,
        settle,
        finish: resolve,
        timer: setTimeout(() => {
          if (mixMidiLearn?.finish === resolve) {
            clearTimeout(mixMidiLearn.settleTimer);
            mixMidiLearn = null;
          }
          resolve(null);
        }, 10000),
      };
    });
    return { status: 200, body: { learned } };
  },

  // A deck's tempo slider / range switch (see deckTempoApply for what it drives per deck kind).
  // Body: { deck, frac? (-1..1, + = faster), range? (6|10|16|100) }.
  // Dj mode on and off, as the mixer reports it when it opens and closes (see mixState.dj).
  // Body: { on }. Turning it OFF does not move the clock: the tempo the desk left in force is
  // the one the room is dancing to, and deck a's next eval drives it again as it always does.
  'POST /api/mix/dj': async (body) => {
    // Outside dj mode the one deck's clock is the room's. A main deck running at a tempo of its
    // own hands that tempo to the room on the way out, so the music does not change speed.
    if (!body.on && mixState.dj && !songDecks.a && !deckLive.a.sync && deckRunning('a') && deckClocks.a) {
      transport.setCps(deckClocks.a.baseCps);
    }
    mixState.dj = !!body.on;
    djDeclaredBpm.a = djDeclaredBpm.b = undefined; // what each deck's code says is learned afresh
    for (const d of ['a', 'b']) deckLiveRelease(d);
    // The leader and the tracklist both read the decks' playing state by sampling it (see
    // deckLeader); while the desk is open that happens on a timer too, not only on desk frames.
    if (mixState.dj && !djSetTimer) {
      djSetTimer = setInterval(deckLeader, 500);
      djSetTimer.unref?.();
      songFollowTimer = setInterval(() => clockFollowSong(), 50);
      songFollowTimer.unref?.();
    } else if (!mixState.dj && djSetTimer) {
      clearInterval(djSetTimer);
      djSetTimer = null;
      clearInterval(songFollowTimer);
      songFollowTimer = null;
    }
    if (!mixState.dj) djSetFinish();
    // Opening the desk is the moment a controller is about to be used, so it is also the moment
    // to re-read CoreMIDI: enabling an already-enabled client rescans its sources, which is what
    // picks up a surface plugged in after the engine came up (see midiEnable in poptart.scd).
    if (mixState.dj && engine) {
      try { engine.enableMidi(); } catch { /* no engine yet; arming `midi` rescans too */ }
    }
    mixNotify();
    return { status: 200, body: { dj: mixState.dj } };
  },

  'POST /api/mix/decktempo': async (body) => {
    if (!transport) throw new Error(engineError ?? 'engine not loaded');
    const deck = body.deck === 'b' ? 'b' : 'a';
    return { status: 200, body: deckTempoApply(deck, body) };
  },

  // A deck's performance loop (see deckLoopApply): hold the next so-many beats from here, and
  // resize it under the hand. Body: { deck, on? (true arms one, false ends it), beats? (a rung
  // of the ladder), scale? (2 or 0.5 - the length buttons) }.
  'POST /api/mix/loop': async (body) => {
    if (!transport) throw new Error(engineError ?? 'engine not loaded');
    const deck = body.deck === 'b' ? 'b' : 'a';
    return { status: 200, body: { deck, ...deckLoopApply(deck, body) } };
  },

  // A deck's jog size (see deckJogApply). Body: { deck, beats? (a rung of the ladder), step? (+-1) }.
  'POST /api/mix/jogsize': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    return { status: 200, body: { deck, ...deckJogApply(deck, body) } };
  },

  // The DJ FX unit's live controls. Body, all optional: { chain (a chain's name, or null to
  // clear the unit), on, held, knob (0..1 - the chain's `fx1`), assign ('a'|'ab'|'b'),
  // editor (a 1-based slot, or true for the first: opens that plugin's own window) }.
  // The headphone section: { level?, mix? }, each 0..1 (see headphonesSet). Answers with both.
  'POST /api/mix/headphones': async (body) => ({ status: 200, body: headphonesSet(body ?? {}) }),
  'GET /api/mix/headphones': async () => ({ status: 200, body: headphonesState() }),

  'POST /api/mix/fx': async (body) => {
    if (body.chain !== undefined && body.chain !== mixState.fx.chain) await fxLoadChain(body.chain);
    const out = mixFxSet(body);
    if (body.editor) {
      // The window opens on deck A's instance unless the unit is assigned to B alone. Whatever
      // is edited there is captured and pinned into the chain's own code (see fxMirrorEdit),
      // then rebuilt onto both decks - so the two never drift apart.
      if (!mixState.fx.chain) throw new Error('mix/fx: no chain on the unit to edit');
      const deck = mixState.fx.assign === 'b' ? 'b' : 'a';
      const slots = fxSchedulers[deck]?.pattern?.fxChain?.length ?? 0;
      const slot = body.editor === true ? 1 : Number(body.editor);
      if (!Number.isInteger(slot) || slot < 1 || slot > slots) {
        throw new Error(`mix/fx: this chain has ${slots} effect${slots === 1 ? '' : 's'} - there is no slot ${slot}`);
      }
      engine.showPluginEditor(engineTrack(FX_KEYS[deck]), slot);
    }
    return { status: 200, body: { ...out, chains: djFxChainNames() } };
  },

  // The FX chains themselves - global by design: a chain written once is in the desk's list in
  // every session. Body:
  //   { save: "name", code, knobWet? }  write (or rewrite) a chain. `code` is chain code with
  //                                     its head left off (".fx(…)…"); `song` is prepended when
  //                                     it is built, and `.wet(fx1)` appended unless knobWet is
  //                                     false. Saving the loaded chain reloads it.
  //   { rename: "old", to: "new" }      keep the code, change the name.
  //   { remove: "name" }                forget it (and clear the unit if it was loaded).
  // A save COMPILES the code first and refuses a chain that doesn't build, so a broken chain is
  // a message in the editor rather than a unit that dies when its pad is pressed mid-set.
  'POST /api/mix/fxchain': async (body) => {
    if (!engine || !mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    const djFx = djFxSettings();
    if (body.save != null) {
      const name = String(body.save).trim();
      if (!name) throw new Error('fxchain: the chain needs a name');
      const code = String(body.code ?? '').trim();
      if (!code) throw new Error('fxchain: the chain needs some code - start it with .fx("…")');
      if (!code.startsWith('.')) throw new Error('fxchain: the code continues `song`, so it starts with a dot - e.g. .fx("Pro-C 2")');
      const knobWet = body.knobWet !== false;
      // Compile it (both the code as written and what the unit will actually build) before it is
      // allowed into the settings file.
      const { code: hydrated } = await blobs.hydrate(code);
      fxBuildSig('a', knobWet ? `${hydrated}.wet(fx1)` : hydrated);
      const { code: stored } = await blobs.dehydrate(code); // inline states -> @handles
      djFx.chains[name] = { code: stored, knobWet };
      saveSettings();
      if (mixState.fx.chain === name) await fxLoadChain(name); // the loaded chain just changed
      else mixNotify();
      return { status: 200, body: { saved: name, chains: djFxChainNames() } };
    }
    if (body.rename != null) {
      const from = String(body.rename);
      const to = String(body.to ?? '').trim();
      if (!djFx.chains[from]) throw new Error(`fxchain: no chain called ${JSON.stringify(from)}`);
      if (!to) throw new Error('fxchain: the new name cannot be empty');
      if (to !== from && djFx.chains[to]) throw new Error(`fxchain: there is already a chain called ${JSON.stringify(to)}`);
      if (to !== from) {
        djFx.chains[to] = djFx.chains[from];
        delete djFx.chains[from];
        if (mixState.fx.chain === from) mixState.fx.chain = to;
        saveSettings();
      }
      mixNotify();
      return { status: 200, body: { renamed: to, chains: djFxChainNames() } };
    }
    if (body.remove != null) {
      const name = String(body.remove);
      if (!djFx.chains[name]) throw new Error(`fxchain: no chain called ${JSON.stringify(name)}`);
      delete djFx.chains[name];
      saveSettings();
      if (mixState.fx.chain === name) await fxLoadChain(null);
      else mixNotify();
      return { status: 200, body: { removed: name, chains: djFxChainNames() } };
    }
    throw new Error('fxchain: nothing to do - pass save, rename or remove');
  },

  // One chain's code, for the editor: hydrated, so the modal holds what the plugins are actually
  // set to, and the names a chain may use. Query: { name } (omitted = the loaded one).
  'GET /api/mix/fxchain': async (query) => {
    const djFx = djFxSettings();
    const name = query?.name != null ? String(query.name) : mixState.fx.chain;
    const chain = name == null ? null : djFx.chains[name];
    const { code } = chain ? await blobs.hydrate(String(chain.code ?? '')) : { code: '' };
    return {
      status: 200,
      body: {
        name: chain ? name : null,
        code,
        knobWet: chain ? chain.knobWet !== false : true,
        chains: djFxChainNames(),
        knobs: fxKnobNames(), // what `fx1`… are called in a chain's scope
        head: 'song', // the grayed-out head the editor shows before the code
      },
    };
  },

  // Set DJ-stage controls, ephemerally (never into code). Body: one { name, value, key? | deck? }
  // or { targets: [...] } of them. A `deck` target broadcasts to every track of that deck AND is
  // remembered for tracks its later evals create; a `key` target is one track's own (and wins
  // over the broadcast).
  'POST /api/mix/set': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    applyMixTargets(Array.isArray(body.targets) ? body.targets : [body]);
    return { status: 200, body: { ok: true } };
  },

  // Swap mode. Body: { on }. With it on, gating a stem IN throws the other deck's same-named
  // stem OUT in the same gesture (see /api/mix/gate) - the phase-continuous stem swap.
  'POST /api/mix/swap': async (body) => {
    mixState.swap = !!body.on;
    // The crossfader curve follows the toggle (see xfGain): re-derive both deck gains from the
    // current fader position under the new curve, so flipping swap is audible immediately.
    if (engine) applyMixTargets([{ name: 'xf', value: mixState.xf }]); // notifies
    else mixNotify();
    return { status: 200, body: { swap: mixState.swap } };
  },

  // Gate one stem in or out (its DJ fader, 1 or 0). In swap mode, gating IN also gates the
  // other deck's same-named stem out - the phase-continuous stem swap. Body: { key, on }.
  'POST /api/mix/gate': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const key = String(body.key ?? '');
    if (!isMixKey(key)) throw new Error(`mix/gate: no playing track "${key}"`);
    const on = !!body.on;
    mixGateSet(key, on);
    // The swap counter runs BOTH ways: gating a stem IN throws its same-named twin out, and
    // gating it back OUT brings the twin back in - so a swap can be toggled back and forth to
    // audition either song's version of the stem.
    let countered = null;
    if (mixState.swap) {
      const base = deckOfKey(key) === 'a' ? key : key.slice(key.indexOf(':') + 1);
      const other = deckOfKey(key) === 'a' ? `b:${base}` : base;
      if (schedulers.has(other)) {
        mixGateSet(other, !on);
        countered = other;
      }
    }
    mixNotify();
    return { status: 200, body: { key, on, countered } };
  },

  // Solo within a deck (cmd+click a gate). Body: { key, add }.
  //   - a stem not yet soloed: it becomes THE solo, every other stem on the deck gating out -
  //     so cmd+clicking another stem mid-solo SWAPS the solo over to it, however many were in
  //     it. With `add` (cmd+shift+click) it joins them instead.
  //   - a soloed stem: it leaves the solo. If others remain they keep playing without it; if it
  //     was the last, the deck returns to the faders it had before the first solo - so taking a
  //     multi-solo apart one stem at a time ends exactly where dismissing it whole does.
  // Deck-local: the other deck is never touched, swap mode or not - a solo is for auditioning
  // a part, not for swapping it. -> { key, deck, solo: [keys soloed after the gesture] }.
  'POST /api/mix/solo': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const key = String(body.key ?? '');
    if (!isMixKey(key)) throw new Error(`mix/solo: no playing track "${key}"`);
    const deck = deckOfKey(key);
    const solo = mixState.solo[deck];
    if (solo.has(key)) {
      solo.delete(key);
      // Re-derived rather than "just gate that one out": the group it was playing through may have
      // been open only for it, and has to shut again with it (see mixSoloFaders).
      if (solo.size === 0) mixSoloEnd(deck);
      else for (const [k, v] of mixSoloFaders(deck)) mixSetFader(k, v);
    } else {
      if (!mixState.soloPrev[deck]) { // first solo on this deck: remember what to come back to
        const prev = new Map();
        for (const k of mixDeskKeys(deck)) prev.set(k, mixState.perTrack.get(k)?.get('fader') ?? 1);
        mixState.soloPrev[deck] = prev;
      }
      if (!body.add) solo.clear();
      solo.add(key);
      for (const [k, v] of mixSoloFaders(deck)) mixSetFader(k, v);
    }
    mixNotify();
    return { status: 200, body: { key, deck, solo: [...solo] } };
  },

  // Gate every stem on one deck out at once (the deck head's `mute all`) - see mixGateAll.
  // Body: { deck }.
  'POST /api/mix/gateall': async (body) => {
    if (!engine) throw new Error(engineError ?? 'engine not loaded');
    const deck = body.deck === 'b' ? 'b' : 'a';
    const gated = mixGateAll(deck);
    mixNotify();
    return { status: 200, body: { deck, gated } };
  },

  // Empty ONE deck - a pane is loading a different song (DJ mode's load button). The old song's
  // schedulers stop, its engine tracks are destroyed (plugins closed: switching songs all night
  // must not accumulate a set's worth of idle plugins), and its song facts and definitions go.
  // The DESK (crossfader, deck gains, EQ, swap, tempo) stays exactly as it stands - clearing a
  // deck mid-mix is part of the performance, not the end of it. Body: { deck }.
  'POST /api/mix/clear': async (body) => {
    if (!mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    const deck = body.deck === 'b' ? 'b' : 'a';
    songUnload(deck); // buffer freed before the track sweep below destroys the track itself
    for (const [key, sch] of [...schedulers]) {
      if (deckOfKey(key) !== deck) continue;
      sch.stop();
      schedulers.delete(key);
      mappedEngine.removeChain(engineTrack(key));
      dropTrack(key);
    }
    for (const key of [...trackIds.keys()]) if (deckOfKey(key) === deck) dropTrack(key);
    mixState.solo[deck].clear();
    mixState.soloPrev[deck] = null;
    deckLoopsPinned[deck] = false; // a new song decides its own regions default (see deckLoopsOn)
    decks[deck] = { scale: null, bpm: null, groove: null };
    if (deck === 'a') {
      patternCore.setGlobalScale(null); // the resting scale was this deck's fact
      patternCore.restoreGlobalGroove(null); // ...and so was the resting feel
    }
    liveStateIds[deck] = new Set();
    patternCore.clearRolls('buffer', deck);
    mixNotify();
    return { status: 200, body: {} };
  },

  // Eject the queued deck - abort the mix. Deck b's schedulers stop through the normal teardown,
  // its engine tracks are destroyed (plugins closed), its song-level facts and definitions are
  // forgotten, and the performance state resets: deck a comes back to a clean desk.
  'POST /api/mix/eject': async () => {
    if (!mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    fxTeardown(); // park every FX send and drop the unit's return tracks (both decks')
    mixFeedbackBlank(); // and put the surface's lamps and meters out - the desk is gone
    songUnload('b'); // the queued song goes with its deck; the track dies in the sweep below
    for (const [key, sch] of [...schedulers]) {
      if (deckOfKey(key) !== 'b') continue;
      sch.stop();
      schedulers.delete(key);
      mappedEngine.removeChain(engineTrack(key));
      dropTrack(key);
    }
    for (const key of [...trackIds.keys()]) if (deckOfKey(key) === 'b') dropTrack(key);
    mixState.perDeck.a.clear();
    mixState.perDeck.b.clear();
    mixState.perTrack.clear();
    // Desk home: the next session opens with the crossfader centered and both channel faders
    // up (see mixState).
    mixState.xf = 0;
    mixState.faders = { a: 1, b: 1 };
    if (mixState.tempoOverride != null) {
      mixState.tempoOverride = null;
      // The surviving deck gets its declared tempo back - as a short glide, not a lurch (it is
      // still playing). A signal tempo re-installs itself; no declaration means the deck's
      // native is the 120 default, and the clock glides home to that.
      if (decks.a.bpm != null && typeof decks.a.bpm !== 'number') transport?.setBpm(decks.a.bpm);
      else if (deckNativeBpm('a') != null) transport?.rampBpm(deckNativeBpm('a'), 2);
    }
    for (const key of mixAllKeys()) neutralizeMix(key);
    mixState.deckTempo = { a: { frac: 0, range: 6 }, b: { frac: 0, range: 6 } };
    for (const d of ['a', 'b']) deckLiveRelease(d);
    // Outside a mix, loop regions are the workflow again - and unpinned, so the next session's
    // songs get to choose for themselves (see deckLoopsOn).
    setDeckLoops('a', true, { pinned: false });
    setDeckLoops('b', true, { pinned: false });
    decks.b = { scale: null, bpm: null, groove: null };
    liveStateIds.b = new Set();
    patternCore.clearRolls('buffer', 'b');
    mixNotify();
    return { status: 200, body: {} };
  },

  // Complete the mix: the queued song IS the set now. The outgoing deck's tracks stop and are
  // destroyed; deck b's schedulers, holds, highlights and definitions re-key to plain labels
  // with ZERO engine churn (the opaque-track-id payoff: the music doesn't blink); its scale and
  // native tempo become the main deck's facts; the performance state resets to neutral. The
  // client then loads deck b's code into the main editor and re-evals as deck a, which finds
  // every track already playing under its new name and reprograms nothing.
  'POST /api/mix/complete': async () => {
    if (!mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    const promoted = [...schedulers.keys()].filter((k) => deckOfKey(k) === 'b');
    if (!promoted.length) throw new Error('deck b has nothing playing - nothing to promote');
    fxTeardown(); // park every FX send and drop the unit's return tracks (both decks')
    mixFeedbackBlank(); // and put the surface's lamps and meters out - the desk is gone
    songUnload('a'); // the outgoing song (if any) goes with its deck...
    for (const [key, sch] of [...schedulers]) {
      if (deckOfKey(key) !== 'a') continue;
      sch.stop();
      schedulers.delete(key);
      mappedEngine.removeChain(engineTrack(key));
      dropTrack(key);
    }
    if (trackIds.has(SONG_KEYS.a)) dropTrack(SONG_KEYS.a); // ...its track too (it has no scheduler)
    // A song riding deck b is promoted alongside the stems: re-keyed BEFORE the leftovers sweep
    // below, or it would be destroyed as never-promoted. Playback and the engine never blink.
    if (songDecks.b) {
      rekeyTrack(SONG_KEYS.b, SONG_KEYS.a);
      songDecks.a = songDecks.b;
      songDecks.b = null;
    }
    for (const key of promoted) rekeyTrack(key, key.slice(key.indexOf(':') + 1));
    // Group membership travels with the stems it describes: the outgoing deck's goes with it, and
    // the promoted deck's is re-keyed, so a promoted member stays a member - not a channel that
    // meters itself (see mixTapDeck) - in the moment before the promotion's re-eval rebuilds it.
    const unprefixed = (k) => k.slice(k.indexOf(':') + 1);
    for (const key of [...groupMembers.keys()]) if (deckOfKey(key) === 'a') groupMembers.delete(key);
    for (const [key, parent] of [...groupMembers]) {
      groupMembers.delete(key);
      groupMembers.set(unprefixed(key), unprefixed(parent));
    }
    for (const key of [...trackIds.keys()]) if (deckOfKey(key) === 'b') dropTrack(key); // never-promoted leftovers
    decks.a = { ...decks.b };
    decks.b = { scale: null, bpm: null, groove: null };
    // The promoted tracks' schedulers keep the clock they were built on, so that clock is the
    // main deck's now, with what the hand had asked of it - and nothing they play moves.
    [deckClocks.a, deckClocks.b] = [deckClocks.b, deckClocks.a];
    [deckLive.a, deckLive.b] = [deckLive.b, deckLive.a];
    [monitorPickers.a, monitorPickers.b] = [monitorPickers.b, null];
    [djDeclaredBpm.a, djDeclaredBpm.b] = [djDeclaredBpm.b, undefined];
    [lastEvalBlocks.a, lastEvalBlocks.b] = [null, null]; // the promotion re-eval keys everything anew
    bufferKeys.b = new Set();
    for (const d of ['a', 'b']) if (fxSchedulers[d] && deckClocks[d]) fxSchedulers[d].transport = deckClocks[d];
    patternCore.setGlobalScale(decks.a.scale ?? null);
    patternCore.restoreGlobalGroove(decks.a.groove ?? null);
    liveStateIds.a = liveStateIds.b;
    liveStateIds.b = new Set();
    patternCore.clearRolls('buffer', 'a'); // the outgoing song's definitions
    patternCore.adoptDefs('b', 'a'); // the promoted song's are the main deck's now
    for (const [prop, o] of protoOwners) if (o.deck === 'b') protoOwners.set(prop, { ...o, deck: 'a' });
    mixState.perDeck.a.clear();
    mixState.perDeck.b.clear();
    mixState.perTrack.clear();
    // Desk home: the next session opens with the crossfader centered and both channel faders
    // up (see mixState).
    mixState.xf = 0;
    mixState.faders = { a: 1, b: 1 };
    // The promoted song's declared tempo takes over on the client's promotion re-eval (override
    // gone, its setbpm drives again) - a no-op when the migration already landed on its native.
    mixState.tempoOverride = null;
    mixState.deckTempo = { a: { frac: 0, range: 6 }, b: { frac: 0, range: 6 } };
    for (const d of ['a', 'b']) deckLiveRelease(d);
    // The promoted deck's loop flag travels with its song: it is deck A now, and leaving DJ
    // mode re-arms the regions either way - the next session opens with them off again, and
    // unpinned, so the songs it opens on choose for themselves (see deckLoopsOn).
    setDeckLoops('a', true, { pinned: false });
    setDeckLoops('b', true, { pinned: false });
    for (const key of mixAllKeys()) neutralizeMix(key);
    mixNotify();
    return { status: 200, body: { promoted: promoted.map((k) => k.slice(k.indexOf(':') + 1)) } };
  },

  // --- song decks (files on a DJ deck - see the song section near mixState) ---

  // Load a file onto a deck's song track, replacing whatever song it held. Body: { deck, path,
  // bpm?, title?, key? }. wav/aiff/flac/mp3 load directly; m4a/aac/caf go through the afconvert
  // cache (~/.poptart/cache/songs). The track is created (or reused) wearing the desk's current
  // state, so a song queued onto deck b arrives at the desk exactly like a queued pattern deck.
  // The song's native bpm - the playlist item's if it says, the file's own tags otherwise
  // (ID3 TBPM/TKEY, vorbis comments, mp4 tmpo - see song-tags.js) - feeds decks[].bpm, which is
  // what its pitch fader rides around; rate-lock (sync) defaults on when it's known.
  // Everything stays editable via /api/song/meta.
  'POST /api/song/load': async (body) => {
    if (!engine || !mappedEngine) throw new Error(engineError ?? 'engine not loaded');
    const deck = body.deck === 'b' ? 'b' : 'a';
    const key = SONG_KEYS[deck];
    const srcPath = String(body.path ?? '');
    // Held across the decode and the buffer read, so the library's measuring pass stands aside
    // for the whole load rather than only once the deck's entry exists (libAnalyzeWhyWait).
    songLoading.add(deck);
    let resolved;
    let meta;
    try {
      resolved = await resolveSongFile(srcPath);
      if (songDecks[deck]) songMarkPaused(deck); // stop the old song's timers before its buffer goes
      const tid = claimEngineTrack(key);
      mappedEngine.createTrack(tid, mixBirthFor(key)); // idempotent - a reload keeps the track warm
      meta = await mappedEngine.songLoad(tid, resolved.path);
    } finally {
      songLoading.delete(deck);
    }
    const duration = meta.sampleRate > 0 ? meta.frames / meta.sampleRate : 0;
    const tags = readSongTags(srcPath);
    const bodyBpm = Number(body.bpm);
    const bpm = Number.isFinite(bodyBpm) && bodyBpm >= 20 && bodyBpm <= 400 ? bodyBpm : tags.bpm;
    // An anchor placed by hand on an earlier load comes back with the track (its library record
    // holds it - see setTrackAnchor), and it comes back AS by-hand: the same precedence that
    // keeps a typed bpm ahead of the analyzer's refinement keeps this anchor ahead of its guess.
    // Out-of-range means the file changed under the path - the analyzer's guess is better then.
    const heldAnchor = (() => {
      try {
        const a = Number(readLibrary().tracks.find((t) => t.path === srcPath)?.anchorSec);
        return Number.isFinite(a) && a >= 0 && a <= duration ? a : null;
      } catch { return null; }
    })();
    // A deck holding a file keeps its rate on the song, and its clock goes back to the room's
    // (its FX unit still reads it) - leaving nothing of a nudge its last track was given.
    deckLive[deck].nudge = 0;
    deckLive[deck].bend = 0;
    if (deckClocks[deck]) {
      deckClocks[deck].setBend(0);
      deckClocks[deck].setSync(true);
      deckClockAlign(deck);
    }
    songDecks[deck] = {
      path: srcPath,
      title: String(body.title ?? '').trim() || path.basename(srcPath),
      duration,
      sampleRate: meta.sampleRate,
      channels: meta.channels,
      frames: meta.frames,
      decoded: resolved.decoded,
      wavPath: resolved.path, // the decoded file this deck is standing on, if it was decoded
      rate: 1,
      playing: false,
      posSec: 0,
      startSec: 0,
      endTimer: null,
      // The performance loop (see deckLoopApply): the window in SONG seconds, and the two timers
      // that send each wrap's seek and move the model when it lands.
      loop: null,
      loopTimer: null,
      loopApplyTimer: null,
      // The musical facts (songs phase 4) - the playlist item's word beats the file's tags,
      // and /api/song/meta edits any of it later.
      bpm,
      bpmByHand: false, // a tempo typed by hand outlives the analysis' guess, as an anchor does
      musicalKey: String(body.key ?? '').trim() || tags.key,
      anchorSec: heldAnchor ?? 0,
      anchorByHand: heldAnchor != null, // a stored anchor IS the hand's - see songSetMeta
      gridDetected: null, // confidence of the fitted beatgrid (null until analyzed / when it failed)
      onsets: null, // transient times (seconds) the anchor and cue gestures snap to
      // Sync and quantize open where the hand last put them on this deck (deckSongPrefs) -
      // sync still only when there is a bpm to sync to.
      sync: bpm != null && (deckSongPrefs[deck].sync ?? true),
      syncMult: 'auto', // tempo octave for sync: 'auto' | 0.5 | 1 | 2 (see songSync.syncOctave)
      keylock: false,
      quantize: deckSongPrefs[deck].quantize ?? true, // the Q button (see deckSongPrefs)
      manualRate: deckTempoMult(deck), // the deck's tempo slider has a position; a loaded track wears it
      nudge: 0,
      bend: 0,
      servo: 0,
      cueSec: 0, // the CUE gesture's home (see songCue) - the top until a press while paused moves it
      cueHeld: false,
    };
    decks[deck].bpm = bpm; // null included: an untagged song reads as the 120 default, never the previous track's
    songApplyRate(deck); // not playing: just settles s.rate so the pane's readout is honest
    fxApplyTo(key); // the FX unit's send is desk state - a fresh song track joins it like a stem
    mixNotify();
    songDetectKick(deck); // fire-and-forget: fills any fact still missing, once analyzed (phase 5)
    return {
      status: 200,
      body: {
        deck, key, duration, sampleRate: meta.sampleRate, channels: meta.channels,
        decoded: resolved.decoded, bpm, musicalKey: songDecks[deck].musicalKey, sync: songDecks[deck].sync,
      },
    };
  },

  // Start playback. Body: { deck, pos? (seconds; default: resume where it stands, or the top
  // after EOF), rate? (manual rate when not synced; 1 = native), now? (skip quantization) }.
  //
  // With the shared clock running, the start lands on the next cycle boundary - a song against
  // a playing deck joins the grid the way a deck-b eval does - and a synced song (phase 4)
  // snaps its own entry point to the nearest BAR of its beatgrid, so the material entering at
  // that boundary is a downbeat. With rate locked to master/native the two grids then stay in
  // step, bar for bar.
  //
  // With NOTHING ELSE PLAYING there is no grid to join, so a synced song becomes the master:
  // it starts immediately, the clock takes its native tempo (so it plays at rate 1 and the
  // other deck stretches to it - unless the hand has already moved the tempo), and the
  // transport is re-based with its cycle boundaries on this song's bar lines
  // (Transport#startAt). This is what makes two songs mix. Only patterns used to start the
  // clock, so a pair of song decks left it frozen forever: the second deck found
  // `transport.paused` true, skipped the quantization AND the beat snap, and started the
  // instant the key was pressed - the two decks could only ever be in time by luck.
  //
  // A joining deck starts FROM ITS CUE, exactly - never from somewhere near it - and waits
  // for the moment the clock's bar phase equals the cue's own (a downbeat cue waits for the
  // next downbeat; a beat-three cue for the next beat three): a bar at most, bar-aligned. An
  // earlier cut moved the entry point instead to shorten the wait, and a play that jumps
  // ahead of the cue you just set is exactly the wrong kind of surprise.
  // Play/resume a deck's song (see songPlayDeck for the quantizing). Body:
  // { deck, pos?, rate?, now? }.
  'POST /api/song/play': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    return { status: 200, body: songPlayDeck(deck, body) };
  },

  // The CUE gesture: press-and-hold previews from the cue point, release drops the playhead
  // back on it, paused. Body: { deck, hold (true = press, false = release), pos? }. `pos` is
  // where the PANE shows the playhead - on a paused deck that is where the cue goes, whatever
  // this side's model says: the hand acted on what it saw. See songCue.
  'POST /api/song/cue': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    const s = songDecks[deck];
    const pos = Number(body.pos);
    if (s && !s.playing && body.hold && Number.isFinite(pos) && Math.abs(pos - s.posSec) > 0.001) {
      // eslint-disable-next-line no-console
      console.warn(`[song] deck ${deck} pane showed ${pos.toFixed(3)}s but the model had ${s.posSec.toFixed(3)}s - taking the pane's`);
      s.posSec = Math.min(Math.max(0, pos), s.duration);
    }
    return { status: 200, body: songCue(deck, !!body.hold) };
  },

  // Pause where it stands; /api/song/play resumes from there. Body: { deck }.
  'POST /api/song/pause': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    if (!songDecks[deck]) throw new Error(`deck ${deck} has no song loaded`);
    songDecks[deck].cueHeld = false;
    songPause(deck);
    mixNotify();
    return { status: 200, body: { deck, pos: songDecks[deck].posSec } };
  },

  // Jump the playhead. Body: { deck, pos (seconds) }. Click-free while playing (the player
  // seeks in place); while paused it just moves the resume point.
  'POST /api/song/seek': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    const to = songSeekTo(deck, Number(body.pos));
    // eslint-disable-next-line no-console
    console.log(`[song] deck ${deck} seek -> ${to.toFixed(3)}s (${songDecks[deck].playing ? 'playing' : 'paused'})`);
    return { status: 200, body: { deck, pos: to } };
  },

  // Stop and rewind to the top (the song stays loaded); { unload: true } forgets it entirely
  // (buffer freed - the track stays warm for the next load). Body: { deck, unload? }.
  'POST /api/song/stop': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    if (!songDecks[deck]) throw new Error(`deck ${deck} has no song loaded`);
    songDecks[deck].cueHeld = false;
    if (engine) {
      try { engine.songStop(engineTrack(SONG_KEYS[deck]), 0); } catch { /* engine between restarts */ }
    }
    songMarkPaused(deck, 0);
    if (body.unload) songUnload(deck);
    mixNotify();
    return { status: 200, body: { deck, unloaded: !!body.unload } };
  },

  // Edit a song's musical facts (songs phase 4) - all of them user-editable, always: the tags
  // are a convenience, not an authority. Body: { deck, bpm? (20..400, or null to clear - which
  // also drops sync), key?, anchorSec? (the beatgrid's downbeat anchor, clamped to the file),
  // sync? (rate-lock to the master clock; needs a bpm), keylock? (the time-stretching player -
  // rate moves time, not pitch; toggling mid-song is a declicked player swap at the playhead) }.
  'POST /api/song/meta': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    return { status: 200, body: songSetMeta(deck, body) };
  },

  // The anchor button's right-click, for when the grid ITSELF is wrong rather than its
  // downbeat: forget the hand's anchor (deck and library record both), drop this file's cached
  // analysis and refit the beatgrid from the audio. A bpm typed by hand still stands - it is
  // the fit's hint, exactly as on a fresh load. Body: { deck }.
  'POST /api/song/reanalyze': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    const s = songDecks[deck];
    if (!s) throw new Error(`deck ${deck} has no song loaded`);
    s.anchorByHand = false;
    s.gridDetected = null;
    try { setTrackAnchor(s.path, null); } catch { /* never stored - nothing to forget */ }
    for (const k of [...songFactsCache.keys()]) {
      if (k.startsWith(`${s.path}|`)) songFactsCache.delete(k);
    }
    songDetectKick(deck); // fire-and-forget, like a load's - the fresh grid adopts when it lands
    mixNotify();
    return { status: 200, body: { deck, reanalyzing: true } };
  },

  // The platter (songs phase 4). Body: { deck, hold?: -1|0|1, jog?: -1|1 }. `hold` is the
  // momentary rate offset (press +-1, release 0 - +-4% while held, the classic push/drag);
  // `jog` steps the phase by one song-beat (the bar-fix after a beat-aligned start; 100ms when
  // no bpm is known). The mixMidi nudge/jog button targets drive the same gesture.
  'POST /api/song/nudge': async (body) => {
    const deck = body.deck === 'b' ? 'b' : 'a';
    return { status: 200, body: songNudge(deck, body) };
  },

  // The SYNC button of a deck playing code (see liveSetSync; a deck holding a file posts its own
  // through /api/song/meta). Body: { deck, sync }.
  'POST /api/mix/livesync': async (body) => {
    if (!transport) throw new Error(engineError ?? 'engine not loaded');
    const deck = body.deck === 'b' ? 'b' : 'a';
    return { status: 200, body: liveSetSync(deck, body.sync) };
  },

  // The song's transient times (seconds, ascending) - what the pane's scrub magnet pulls the
  // playhead onto. Empty until the analysis has run; `ready` says which.
  'GET /api/song/onsets': async (q) => {
    const deck = q.deck === 'b' ? 'b' : 'a';
    const s = songDecks[deck];
    if (!s) throw new Error(`deck ${deck} has no song loaded`);
    return { status: 200, body: { deck, ready: s.onsets != null, onsets: s.onsets ?? [] } };
  },

  // The waveform pane's data (songs phase 3): a high-resolution detail strip plus a full-track
  // overview in one response - per-bucket peak + rms + low/mid/high balance, the recorder's
  // envelope pass generalized (wav.js's songWaveform) and run on the analysis worker so a
  // 5-minute file's read never blocks the note scheduler. aiff/flac sources take an afconvert
  // pass first (Node's WAV reader can't parse them); mp3/m4a reuse their playback decode.
  // Query: { deck }.
  'GET /api/song/waveform': async (q) => {
    const deck = q.deck === 'b' ? 'b' : 'a';
    const s = songDecks[deck];
    if (!s) throw new Error(`deck ${deck} has no song loaded`);
    const resolved = await resolveSongFile(s.path, { wav: true });
    const st = fs.statSync(resolved.path);
    const cacheKey = `${resolved.path}|${Math.round(st.mtimeMs)}|${st.size}`;
    let wave = songWaveCache.get(cacheKey);
    if (!wave) {
      wave = await analysis.songWaveform(resolved.path);
      if (!wave) throw new Error(`couldn't read "${s.title}" for its waveform`);
      songWaveCache.set(cacheKey, wave);
      while (songWaveCache.size > 6) songWaveCache.delete(songWaveCache.keys().next().value);
    }
    return { status: 200, body: { deck, path: s.path, title: s.title, ...wave } };
  },

  // The file browser behind the organize modal's "+ file" (songs phase 2): one directory at a
  // time, subdirectories plus playable audio files - the client can't produce disk paths, so
  // this is how a real file gets into a playlist. Query: { dir? } (absent = ~/Music or home).
  'GET /api/songfiles': async (q) => ({ status: 200, body: browseSongDir(q.dir) }),

  // Every playable file under a folder, filtered by a search - the organize modal's tree
  // search and its whole-folder adds (mirroring /api/findSamples, which does the same for the
  // pack browser over the sample formats). Query: { dir?, q?, limit? } -> { path, files
  // (relative), matched, total, truncated }.
  'GET /api/songfiles/find': async (q) => {
    const dir = path.resolve(String(q.dir ?? '').trim() || defaultSongDir());
    const limit = Math.max(1, Math.min(20000, Number(q.limit) || 500));
    const { matchAudioPaths } = require('@poptart/osc-engine/samples');
    let walked;
    try {
      if (!fs.statSync(dir).isDirectory()) throw new Error('not a folder');
      // cachedWalk is shared with the sample browser - the key prefix keeps a folder walked
      // for songs (mp3s included) apart from the same folder walked for packs.
      walked = await cachedWalk(`songs:${dir}`, () => walkSongFiles(dir));
    } catch {
      throw new Error(`can't read ${dir}`);
    }
    const hits = matchAudioPaths(walked.files, q.q || '');
    return {
      status: 200,
      body: {
        path: dir,
        files: hits.slice(0, limit),
        matched: hits.length,
        total: walked.files.length,
        truncated: !!walked.truncated,
      },
    };
  },

  // Which of a library's file items still exist - a moved or deleted file renders as missing,
  // the same contract as a deleted save. Body: { paths: [...] } -> { exists: { [path]: bool } }.
  'POST /api/songfiles/stat': async (body) => ({ status: 200, body: { exists: statSongPaths(body.paths) } }),

  'POST /api/trackRecord/start': async (body) => {
    if (!engine || !transport) throw new Error(engineError ?? 'engine not loaded');
    if (trackRec && trackRec.phase !== 'done') throw new Error('a bounce is already armed or running - cancel it first');
    const label = String(body.label ?? '').trim();
    if (!label) throw new Error('trackRecord/start needs a block label');
    if (!schedulers.has(label)) throw new Error(`"${label}" isn't playing - only a live block can be bounced`);
    const cycles = Math.min(128, Math.max(1, Math.round(Number(body.cycles) || 4)));

    // Arm for the next phrase boundary far enough out that the pre-roll is still in the future -
    // otherwise the engine would clamp the start to "now" and the trim would cut in the wrong place.
    const now = engine.getTime();
    let startCycle = (Math.floor(transport.cycleAt(now) / PHRASE_CYCLES) + 1) * PHRASE_CYCLES;
    while (transport.secAt(startCycle) - now < REC_MIN_LEAD_SEC) startCycle += PHRASE_CYCLES;
    const startSec = transport.secAt(startCycle);
    const endSec = transport.secAt(startCycle + cycles);

    if (trackRec?.timer) clearInterval(trackRec.timer);
    trackRec = {
      phase: 'armed',
      label,
      cycles,
      startCycle,
      endCycle: startCycle + cycles,
      startSec,
      endSec,
      name: String(body.name ?? '').trim(),
      wrapTail: body.wrapTail === true,
      normalize: body.normalize !== false,
      capture: recordings.captureFile(label),
      result: null,
      error: null,
      timer: setInterval(trackRecTick, 50),
    };

    // The capture path identifies THIS bounce: a reply that arrives after the user cancelled and
    // started another must not finalize (or clobber) the newer one.
    const capture = trackRec.capture;
    // The tap has to be up before the window opens; a panel may already have opened it.
    engine.tapTrack(engineTrack(label), true);
    engine
      .recordTrack(engineTrack(label), trackRec.capture, startSec - REC_PRE_ROLL_SEC, endSec + REC_POST_ROLL_SEC)
      .then((wrote) => {
        if (trackRec?.capture === capture) finalizeTrackRec(wrote);
      })
      .catch((err) => {
        if (trackRec?.capture !== capture) return; // superseded by a newer bounce
        clearInterval(trackRec.timer);
        trackRec.timer = null;
        trackRec.error = err.message ?? String(err);
        trackRec.phase = 'done';
      })
      .finally(() => releaseRecTap(label));
    return { status: 200, body: trackRecStatus() };
  },

  'GET /api/trackRecord/status': async () => ({ status: 200, body: trackRecStatus() }),

  // Abort an armed/running bounce, or acknowledge a finished one (clears its result). The engine
  // side stops with the tap; a cancelled capture is simply never trimmed.
  'POST /api/trackRecord/cancel': async () => {
    if (!trackRec) return { status: 200, body: {} };
    const { label, phase, capture, timer } = trackRec;
    if (timer) clearInterval(timer);
    trackRec = null;
    if (phase !== 'done' && engine) {
      engine.tapTrack(engineTrack(label), false); // frees the DiskOut synth and closes the file mid-flight
      recTapped.delete(label);
      try {
        fs.unlinkSync(capture);
      } catch {
        // the engine may not have created it yet
      }
    }
    return { status: 200, body: {} };
  },

  // --- the mixer modal (ctrl+g) ---

  // Engine-side monitoring on/off. Body: { on }. Off is always accepted (even with the engine
  // down); on needs a live engine to tap.
  'POST /api/mixer/monitor': async (body) => {
    setMixMonitor(!!body.on);
    return { status: 200, body: { on: mixMonitorOn } };
  },

  // What an open mixer polls ~10x/sec: playing track labels, drained meter readings, the latest
  // band frames, and the band centers they're measured at. Also the keep-alive - see mixStatus.
  // `strips` is the comma-joined labels the desk is showing, and steers which tracks the engine
  // analyzes (see mixTapIds); absent, every playing track is tapped as before.
  'GET /api/mixer/status': async (query) => {
    if (query.strips != null) {
      const labels = String(query.strips).split(',').filter(Boolean);
      mixShownLabels = labels.length ? new Set(labels) : null;
    }
    return { status: 200, body: mixStatus() };
  },

  // Every bounce on disk, newest first - the sr() autocomplete's word list and the recordings
  // browser. Reads the filesystem directly, so it works with the engine down.
  'GET /api/recordings': async () => ({
    status: 200,
    body: { root: recordings.recordingsRoot(), items: recordings.listRecordings() },
  }),

  // One folder of the sample library, for se()'s autocomplete: subfolders first, then audio files.
  // Query `dir` is root-relative ("" = the root itself).
  'GET /api/sampleFiles': async (query) => {
    const { browseSamples, samplesRoot } = require('@poptart/osc-engine/samples');
    const listing = browseSamples(query.dir ?? '');
    if (!listing) throw new Error(`can't read ${path.join(samplesRoot(), query.dir ?? '')}`);
    return { status: 200, body: { root: samplesRoot(), ...listing } };
  },

  // --- macros (the editor's "macros" knob bank) ---

  // Knob values are live performance state (in-memory, reset on restart); names persist in
  // settings so a renamed knob keeps its name across sessions.
  'GET /api/macros': async () => ({
    status: 200,
    body: {
      macros: Array.from({ length: patternCore.MACRO_COUNT }, (_, i) => ({
        index: i + 1,
        value: patternCore.macroValue(i + 1),
        name: settings.macroNames?.[i] || `Macro ${i + 1}`,
      })),
    },
  }),

  // Body: { index, value } - value 0..1. Called on every knob move (throttled client-side),
  // so it deliberately touches nothing but the in-memory store.
  'POST /api/macros/set': async (body) => {
    patternCore.setMacro(Number(body.index), Number(body.value));
    return { status: 200, body: {} };
  },

  // Body: { index, name }. An empty name resets to the default "Macro N".
  'POST /api/macros/name': async (body) => {
    const index = Number(body.index);
    if (!Number.isInteger(index) || index < 1 || index > patternCore.MACRO_COUNT) {
      throw new Error(`macro index must be 1..${patternCore.MACRO_COUNT}`);
    }
    const name = String(body.name ?? '').trim().slice(0, 24);
    settings.macroNames = settings.macroNames ?? [];
    settings.macroNames[index - 1] = name;
    saveSettings();
    return { status: 200, body: { name: name || `Macro ${index}` } };
  },

  // --- settings (the editor's "settings" tab) ---

  // How long unnamed work-in-progress sessions are kept. Off by default (`months: 0` - keep them
  // forever), because a session file is the recovery net for work that was never named.
  //
  // GET reports the policy and what applying it would cost right now, so the editor can ask before
  // anything is deleted rather than after. `preview` months lets it price a policy that isn't in
  // force yet - the number in the confirmation dialog.
  'GET /api/patterns/wip/retention': async (q) => {
    const months = Number(settings.wipRetentionMonths ?? 0);
    const asked = q?.months == null ? months : Number(q.months);
    const { ids, bytes } = wipOlderThan(asked);
    return { status: 200, body: { months, preview: { months: asked, sessions: ids.length, bytes } } };
  },

  // Body: { months } - 0 to keep sessions forever. Applies the policy immediately, so what the
  // dialog said would go, goes now rather than at some later sweep.
  'POST /api/patterns/wip/retention': async (body) => {
    const months = Math.max(0, Math.min(120, Number(body?.months ?? 0) || 0));
    settings.wipRetentionMonths = months;
    saveSettings();
    const { deleted, freed } = months > 0 ? pruneWipSessions(months) : { deleted: 0, freed: 0 };
    if (months > 0) setLog.pruneSetLogs(months); // set tracklists expire with the sessions
    // The states those sessions were holding alive can go with them, if nothing else names them.
    const swept = await sweepStates();
    return { status: 200, body: { months, deleted, freed: freed + swept.freed } };
  },

  // Output devices with channel counts, plus the saved selection (null = system default) and the
  // output-channel picture for the device that would be opened: `channels` is what .o(n) wraps at
  // right now, `choices` the counts the tab may offer, `audible` how wide the device really is.
  'GET /api/audioDevices': async (query) => {
    // `?cue=1` answers only where an AUDITION should come out, and answers it from settings -
    // no device enumeration at all. That matters more than it looks: listing the devices means
    // spawning the audio helper, which is ~95ms of SYNCHRONOUS work, and this answer is wanted
    // every time a window that auditions opens (the library browser, the pack panel, the slice
    // and envelope editors) and on every DJ-mode transition. The note scheduler shares this
    // process and looks 150ms ahead, so two of those spawns in one request is a gap in the music
    // on every deck - which is exactly what it was: opening the browser to line up the next
    // track stalled the deck that was playing, and it then rushed to catch up.
    if (query?.cue) {
      return { status: 200, body: cueRoutingBody() };
    }
    const devices = audioOutputDevices();
    const { channels, choices, audible } = outputChannelState(devices);
    return {
      status: 200,
      body: {
        devices,
        selected: settings.audioOutputDevice ?? null,
        outputChannels: channels,
        outputChannelChoices: choices,
        audibleChannels: audible,
        cueAvailable: audioDevices.helperAvailable(),
        // The spare pairs of the output device, so the tab can offer "this controller's own
        // headphone jack" where the hardware has one.
        cuePairs: cuePairChoices(devices),
        ...cueRoutingBody()
      },
    };
  },

  // Body: { device, pair } - the headphone/cue output's device name, or null/"" for no cue, with
  // `pair` the stereo pair inside that device (0 = its first pair). A separate cue device rides
  // the combined (aggregate) device as its last member at pair 0; `device` may also be the OUTPUT
  // device itself with a pair of 1 or more, which is how a DJ controller's own headphone jack is
  // reached - one box, master on channels 1/2 and phones on 3/4. The track SynthDefs compile a
  // cue send only when the engine boots with the pair, so this is a before-the-gig settings
  // choice: it MUTATES the audio configuration and restarts the engine, like every device change.
  'POST /api/audioCueDevice': async (body) => {
    const name = body.device ? String(body.device) : null;
    const pair = Math.max(0, Math.floor(Number(body.pair) || 0));
    if (!name) {
      settings.audioCueDevice = null;
    } else {
      if (!audioDevices.helperAvailable()) {
        throw new Error('the headphone cue needs the poptart-audio helper, which is not available on this system');
      }
      const devices = audioOutputDevices();
      const dev = devices.find((d) => d.name === name && !d.isAggregate);
      if (!dev) throw new Error(`no audio output device named "${name}"`);
      const isOut = dev.uid && dev.uid === plainOutputDevice(devices)?.uid;
      // The output device CAN be the cue device, on one of its other pairs - a four-output
      // controller's channels 3/4 are its headphone jack. What it cannot be is the cue on its
      // own first pair, which is the master out: that is not a cue, it is the mix.
      if (isOut && pair < 1) {
        throw new Error('the cue has to be somewhere other than the main output - pick another device, '
          + 'or one of this device\'s own spare channel pairs if it has any');
      }
      if ((pair + 1) * 2 > dev.channels) {
        throw new Error(`"${dev.name}" has ${dev.channels} output channel(s), so it has no channels `
          + `${pair * 2 + 1}/${pair * 2 + 2} to cue through`);
      }
      settings.audioCueDevice = { uid: dev.uid, name: dev.name, pair };
    }
    let rebuildWarning = null;
    try {
      syncAggregateNow();
    } catch (err) {
      rebuildWarning = {
        message: 'the combined audio device could not be rebuilt - press apply to retry',
        detail: `the combined audio device could not be rebuilt (${err.message}) - the cue pair is not available.`,
      };
      // eslint-disable-next-line no-console
      console.warn(`[poptart] ${rebuildWarning.detail}`);
    }
    saveSettings();
    await restartEngine('the headphone-cue device changed');
    if (!engine) throw new Error(engineError ?? 'engine failed to restart');
    return {
      status: 200,
      body: {
        device: cueName(), // names the channels when the cue is a pair of the output device
        pair: settings.audioCueDevice ? cuePair() : null,
        active: activeCue?.name ?? null,
        warning: rebuildWarning ?? audioDeviceWarning(),
      },
    };
  },

  // Body: { channels } - how many output channels .o(n) may address, as a count of whole stereo
  // pairs. Clamped to what the device can be heard on rather than refused, for the same reason
  // playbackChannels clamps: the saved number outlives the device it was chosen for. Restarts the
  // engine, because the pair count is compiled into every track SynthDef at boot.
  'POST /api/audioOutputChannels': async (body) => {
    // Whole stereo pairs only - a pair is the unit .o(n) addresses, and an odd count would leave
    // one channel no orbit could reach.
    const pairs = Math.max(1, Math.floor(Number(body?.channels) / 2) || 1);
    settings.audioOutputChannels = pairs * 2;
    saveSettings();
    await restartEngine('the output channel count changed');
    if (!engine) throw new Error(engineError ?? 'engine failed to restart');
    const { channels, choices, audible } = outputChannelState();
    return { status: 200, body: { outputChannels: channels, outputChannelChoices: choices, audibleChannels: audible } };
  },

  // Body: { device } - a device name, or null/"" for the system default. Persists the choice
  // and restarts the engine on the new device (scsynth can't switch devices while running),
  // so the response takes a few seconds and any playing tracks stop.
  'POST /api/audioDevice': async (body) => {
    const device = body.device ? String(body.device) : null;
    if (device && !audioOutputDevices().some((d) => d.name === device)) {
      throw new Error(`no audio output device named "${device}"`);
    }
    settings.audioOutputDevice = device;
    // The aggregate is built AROUND the output device - it's the clock master and its channels are
    // the ones playback lands on - so a new output device means a new aggregate. Without this the
    // choice is silently inert: deviceToOpen keeps opening an aggregate built around the device you
    // just stopped using, and picking your speakers changes nothing you can hear.
    let rebuildWarning = null;
    if (aggregateExtraUids().length) {
      try {
        syncAggregateNow();
      } catch (err) {
        // Not fatal, and not a reason to refuse the device the user just asked for: deviceToOpen
        // sees an aggregate that no longer holds it and opens it directly instead. Say so, though -
        // input() loses the extra devices until the aggregate is rebuilt.
        rebuildWarning = {
          message: 'the combined audio device could not be rebuilt - press apply to retry',
          detail: `the combined audio device could not be rebuilt (${err.message}) - playing through `
            + `"${device ?? 'the system default'}" directly, so input() cannot reach the extra devices.`,
        };
        // eslint-disable-next-line no-console
        console.warn(`[poptart] ${rebuildWarning.detail}`);
      }
    }
    saveSettings();
    await restartEngine('the audio output device changed');
    if (!engine) throw new Error(engineError ?? 'engine failed to restart');
    return { status: 200, body: { device, warning: rebuildWarning ?? audioDeviceWarning() } };
  },

  // Input-capable devices, the saved extra-input selection, and the booted channel layout input()
  // resolves against. `available: false` means no poptart-audio helper, so only the booted device's
  // own inputs can be used (absolute channel numbers still work).
  'GET /api/audioInputs': async () => ({
    status: 200,
    body: {
      available: audioDevices.helperAvailable(),
      // Never poptart's own aggregate: it's assembled FROM these, so offering it as one of them
      // is offering to make it a member of itself.
      devices: audioDevices.listInputDevices().filter((d) => d.uid !== audioDevices.AGGREGATE_UID),
      selected: settings.audioInputDevices ?? [],
      // uid -> the name it had when it was applied, so a device that has since been unplugged can
      // still be shown as itself.
      names: settings.audioInputNames ?? {},
      layout: audioInputLayout(),
      active: activeAudioDevice?.name ?? null,
      // Non-null when the combined device has degraded under us - the settings tab is the only
      // place this is visible, because the audio itself gives nothing away.
      warning: audioDeviceWarning(),
    },
  }),

  // Body: { uids } - the extra input devices to aggregate with the output device, in the order
  // their channels should appear. An empty list tears the aggregate down and goes back to opening
  // the output device directly.
  //
  // This MUTATES the machine's audio configuration (the aggregate shows up in Audio MIDI Setup)
  // and then restarts the engine, so any playing tracks stop - which is exactly why it's an
  // explicit settings action and never something an eval can trigger.
  'POST /api/audioInputs': async (body) => {
    const uids = Array.isArray(body.uids) ? body.uids.map(String) : [];
    if (uids.length && !audioDevices.helperAvailable()) {
      throw new Error('combining several input devices needs the poptart-audio helper, which is not available on this system');
    }
    // A device that isn't plugged in right now must NOT fail the whole request - see
    // splitConnected. Build from what's actually here; keep the rest saved, so plugging an
    // interface back in and pressing apply brings it straight back.
    const knownDevices = audioDevices.listDevices();
    const { absent } = audioSelection.splitConnected(uids, knownDevices.map((d) => d.uid));

    settings.audioInputDevices = uids;
    // The output device goes in as the clock master: it's the one whose timing playback is bound
    // to, and every other member gets drift compensation against it. The cue device (if chosen)
    // rides along - see syncAggregateNow.
    syncAggregateNow();
    // Remember what each one is CALLED while it's here to ask. A UID is all that survives an
    // unplug, and on its own it's unreadable - the difference between "EarPods · not plugged in"
    // and "AppleUSBAudioEngine:Apple, Inc.:EarPods:DHK4XW9QTV:2 · not plugged in".
    const nameOf = new Map(knownDevices.map((d) => [d.uid, d.name]));
    settings.audioInputNames = Object.fromEntries(
      uids.map((uid) => [uid, nameOf.get(uid) ?? inputDeviceName(uid)]),
    );
    saveSettings();
    await restartEngine('the input device selection changed');
    if (!engine) throw new Error(engineError ?? 'engine failed to restart');
    const skipped = absent.length
      ? {
        message: `${absent.length} selected ${absent.length === 1 ? 'device was' : 'devices were'} `
          + 'not plugged in and got left out',
        detail: `${absent.length} selected ${absent.length === 1 ? 'device is' : 'devices are'} not `
          + `plugged in and were left out of the combined device (${absent.map(inputDeviceName).join(', ')}). `
          + 'They stay selected - plug them back in and the next engine start brings them in by '
          + 'itself, or untick them to forget them.',
      }
      : null;
    return {
      status: 200,
      body: { selected: uids, layout: audioInputLayout(), warning: skipped ?? audioDeviceWarning() },
    };
  },

  // /api/sampleMap/* - the similarity map (sample-map-api.js).
  ...sampleMapApi.routes,
};

// Full parameter lists keyed by plugin name - Serum 2's is 2,621 entries and round-trips
// through sclang via a temp file, so fetch it once per plugin, not once per eval.
const paramsByPlugin = new Map();

// Plugin loading is a fire-and-forget OSC send, so right after an eval getParams can race the
// plugin's own (potentially slow - Serum takes seconds) open. Poll until it answers.
async function getParamsWhenLoaded(trackId, slot, { tries = 30, delayMs = 500 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await engine.getParams(trackId, slot);
    } catch (err) {
      const stillOpening = /no plugin loaded/i.test(err.message ?? '');
      if (!stillOpening || attempt >= tries) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Plumbing: static file serving + JSON body parsing + route dispatch.
// ---------------------------------------------------------------------------------------------

// The browser engine is served too, at the paths the web build gives it (build-web.mjs), for the
// guide's examples: see serveEmbed.
const WEB_ENGINE_PUBLIC = path.join(WEB_ENGINE_SRC, '..', 'public');
const OSC_ENGINE_DIR = path.dirname(require.resolve('@poptart/osc-engine/package.json'));

const STATIC_ROOTS = [
  { prefix: '/vendor/codemirror/', root: CODEMIRROR_DIR },
  { prefix: '/vendor/acorn/', root: ACORN_DIST_DIR, only: ['acorn.mjs'] },
  { prefix: '/pattern-core/', root: PATTERN_CORE_SRC_DIR },
  { prefix: '/web-engine/src/', root: WEB_ENGINE_SRC },
  { prefix: '/web-engine/worklets/', root: path.join(WEB_ENGINE_PUBLIC, 'worklets') },
  { prefix: '/web-engine/packs/', root: path.join(WEB_ENGINE_PUBLIC, 'packs') },
  { prefix: '/web-engine/devices/', root: path.join(WEB_ENGINE_PUBLIC, 'devices') },
  // The modules of osc-engine both builds share; the rest of that package stays private.
  { prefix: '/osc-engine/', root: OSC_ENGINE_DIR, only: ['sample-map-core.mjs', 'wave-core.mjs', 'song-detect-core.mjs', 'song-tags-core.mjs', 'slice-grid-core.mjs'] },
  // This server's own files the page's desk shares (build-web.mjs's /shared).
  { prefix: '/shared/', root: __dirname, only: ['song-sync.js', 'link-sync.js'] },
  // The ★ library's file format, which the page's host imports from beside itself (build-web.mjs).
  { prefix: '/web/', root: __dirname, only: ['pinned-defs.js'] },
];

function resolveStaticPath(urlPath) {
  // An entry that names its files covers only those: `/web/pinned-defs.js` comes from beside the
  // server, and the rest of `/web/` from the public folder as usual.
  const entry = STATIC_ROOTS.find((e) => urlPath.startsWith(e.prefix)
    && (!e.only || e.only.includes(urlPath.slice(e.prefix.length))));
  const root = entry?.root ?? PUBLIC_DIR;
  const rel = entry ? urlPath.slice(entry.prefix.length) : urlPath;
  const filePath = path.join(root, rel);
  return filePath.startsWith(root) ? filePath : null;
}

// A playable example in the guide is the app at `/?embed`. On this server that page is the
// BROWSER build - the editor with the in-page host and engine booted in front of it, exactly as
// build-web.mjs makes it - rather than one more editor on this server's engine. The guide opens
// in the user's own browser, and an example there plays on that page's own engine with the same
// devices under the same names, so it can never stop, replace or tear down a track the main
// window is playing; its writes are refused besides (request-guard.js's embedRefusal).
let webBuildKit = null;
async function serveEmbed(res) {
  try {
    webBuildKit ??= import('./build-web.mjs');
    const { injectBoot } = await webBuildKit;
    const html = await fs.promises.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'], 'Cache-Control': 'no-cache' });
    res.end(injectBoot(html));
  } catch (err) {
    res.writeHead(500).end(`could not build the example page: ${err?.message ?? err}`);
  }
}

function serveStatic(req, res) {
  // A folder is its index.html - the guide lives at /docs/.
  const [bare, query = ''] = req.url.split('#')[0].split('?');
  const urlPath = bare.endsWith('/') ? `${bare}index.html` : bare;
  if (urlPath === '/index.html' && /(^|&)embed\b/.test(query)) return serveEmbed(res);
  const filePath = resolveStaticPath(urlPath);

  if (!filePath) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    const ext = path.extname(filePath);
    // no-cache (= revalidate, not "don't cache"): without it browsers heuristically cache
    // client.js etc., so after a server update a plain reload can keep running stale UI code.
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------------------------
// Live-reload: the browser holds one SSE stream open (GET /api/devReload) and reloads itself
// when told to. Two signals cover the two kinds of edit:
//   - a change under public/ broadcasts `reload` with the server still running - the engine and
//     the sound are untouched, only the page refreshes;
//   - an edit to server-side code (server.js, pattern-core, osc-engine) restarts the process
//     (npm run dev is `node --watch`), the stream drops, and the reconnecting client sees a new
//     boot id and reloads then. The changed ID - not the dropped connection - is the trigger, so
//     a transient hiccup reconnects without a spurious reload.
// pattern-core's src/ is served to the browser but not watched here on purpose: the server loads
// those same files, so --watch already answers with a restart, and the boot id covers it.
// ---------------------------------------------------------------------------------------------

const BOOT_ID = `${process.pid}:${Date.now()}`;
const reloadClients = new Set();

function serveDevReload(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write(`event: boot\ndata: ${BOOT_ID}\n\n`);
  reloadClients.add(res);
  res.on('close', () => reloadClients.delete(res));
}

// One save can land as several fs events (write + rename, an editor's temp-file dance); the
// browser needs one reload, so broadcasts settle for a beat first.
let reloadTimer = null;
function broadcastReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    for (const res of reloadClients) res.write('event: reload\ndata: 1\n\n');
  }, 80);
}

// The same stream carries ⌘↵ / ⌘. typed into a plugin's own window (see OscEngine#onHotkey): it is
// the one channel every page holds open for as long as it lives, and a browser has too few
// connections to one host to spend another on two keys. Not settled like a reload - each press is
// a press.
function broadcastHotkey(action) {
  for (const res of reloadClients) res.write(`event: hotkey\ndata: ${action}\n\n`);
}

try {
  fs.watch(PUBLIC_DIR, { recursive: true }, (_event, file) => {
    if (file && path.basename(file).startsWith('.')) return; // editor swap files, .DS_Store
    broadcastReload();
  });
} catch {
  // watching is a convenience - a platform without recursive fs.watch just loses auto-reload
}

// Streams a single sample file's raw bytes for the sounds-browser preview (the client decodes
// it with Web Audio). Addressed the same way `s("pack:i")` is - by the file's index in its
// pack's filename-sorted list - so what you preview is exactly what that pattern plays. Kept out
// of the JSON `routes` table because it returns binary audio, not JSON.
const AUDIO_MIME = {
  '.wav': 'audio/wav',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
};

// Song preview bytes - the organize disk pane's audition (the pack browser's, mirrored onto
// the song formats). The browser's own decoder handles wav/mp3/m4a/aac/flac; aiff and caf it
// generally can't, so those take the same afconvert pass (and cache) deck playback uses.
async function serveSongAudio(query, res) {
  const raw = String(query.file ?? '');
  if (!raw || !path.isAbsolute(raw) || !classifySongFile(raw)) {
    res.writeHead(400).end('bad request');
    return;
  }
  let filePath = path.resolve(raw);
  try {
    if (['.aif', '.aiff', '.caf'].includes(path.extname(filePath).toLowerCase())) {
      filePath = (await resolveSongFile(filePath, { wav: true })).path;
    }
  } catch {
    res.writeHead(404).end('not found');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
    res.end(data);
  });
}

function serveSampleAudio(query, res) {
  const { listPackFiles, isAudioName, samplesRoot } = require('@poptart/osc-engine/samples');
  let filePath;
  if (query.file != null) {
    // One file by path - what the pack panel auditions. Absolute, or relative to the samples root
    // (the two spellings a pack entry has). Only audio: the same machine's own files, but this is
    // still a sound preview and not a file server.
    const raw = String(query.file);
    if (!raw || !isAudioName(raw)) {
      res.writeHead(400).end('bad request');
      return;
    }
    filePath = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(samplesRoot(), raw);
  } else {
    const pack = String(query.pack ?? '');
    const i = Number(query.i);
    // Pack is a single folder name under the samples root; reject anything that could escape it.
    if (!pack || pack.includes('/') || pack.includes('\\') || pack.includes('..') || !Number.isInteger(i) || i < 0) {
      res.writeHead(400).end('bad request');
      return;
    }
    filePath = listPackFiles(pack)?.[i];
  }
  if (!filePath) {
    res.writeHead(404).end('not found');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': AUDIO_MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

// Chunks are concatenated as BYTES and decoded once. Decoding each chunk on arrival (`raw +=
// chunk`) splits any multi-byte character that happens to straddle a chunk boundary into two
// replacement characters - which, on a buffer big enough to arrive in several chunks, silently
// corrupts the code being evaluated wherever it holds an accent or an emoji.
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const embedded = embedRefusal({ method: req.method, refererHeader: req.headers.referer });
  if (embedded) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: embedded }));
    return;
  }
  if (LOOPBACK_ONLY) {
    const refusal = blockReason({
      method: req.method,
      hostHeader: req.headers.host,
      originHeader: req.headers.origin,
    });
    if (refusal) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: refusal }));
      return;
    }
  }

  const url = new URL(req.url, 'http://localhost');

  // Binary sample preview - answered outside the JSON route table (see serveSampleAudio).
  if (req.method === 'GET' && url.pathname === '/api/sampleAudio') {
    return serveSampleAudio(Object.fromEntries(url.searchParams), res);
  }

  // Song preview bytes for the organize modal's disk pane - same deal (see serveSongAudio).
  if (req.method === 'GET' && url.pathname === '/api/songAudio') {
    return serveSongAudio(Object.fromEntries(url.searchParams), res);
  }

  // Live-reload stream - long-lived SSE, so also outside the JSON route table.
  if (req.method === 'GET' && url.pathname === '/api/devReload') {
    return serveDevReload(res);
  }

  // The desk push channel (mix mode's knob mirror) - same deal.
  if (req.method === 'GET' && url.pathname === '/api/mix/events') {
    return serveMixEvents(res);
  }

  // The Link push channel: peers and the session's play state, held open while Link is on.
  if (req.method === 'GET' && url.pathname === '/api/link/events') {
    return serveLinkEvents(res);
  }

  // The MIDI that moves the controls drawn in the code - same deal.
  if (req.method === 'GET' && url.pathname === '/api/widgets/events') {
    return serveWidgetEvents(res);
  }

  // The projector feed, for whatever is drawing the code elsewhere - same deal.
  if (req.method === 'GET' && url.pathname === '/api/projector/events') {
    return serveProjectorEvents(res, Object.fromEntries(url.searchParams));
  }

  const handler = routes[`${req.method} ${url.pathname}`];

  if (!handler) {
    if (req.method === 'GET') return serveStatic(req, res);
    res.writeHead(404).end('not found');
    return;
  }

  try {
    // POST handlers receive the parsed JSON body; GET handlers receive the query params.
    const arg = req.method === 'POST'
      ? await readJsonBody(req)
      : Object.fromEntries(url.searchParams);
    const { status, body: responseBody } = await handler(arg);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(responseBody));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    // An evaluation's error also says where in the buffer it points, and carries the stack for
    // the developer console (see blockError).
    res.end(JSON.stringify({ error: err.message ?? String(err), ...(err?.where ? { where: err.where } : {}), ...(err?.detail ? { detail: err.detail } : {}) }));
  }
});

init().then(() => {
  server.listen(PORT, HOST, () => {
    // eslint-disable-next-line no-console
    console.log(`[poptart] listening on http://localhost:${PORT}`);
    // Where the songs are: the first thing to know for a backup, and the only place the
    // non-default cases (POPTART_HOME, a poptart-data folder - see SETUP.md) announce themselves.
    const dataFolder = describeHome();
    // eslint-disable-next-line no-console
    console.log(`[poptart] data folder: ${dataFolder.dir}${dataFolder.why ? ` (${dataFolder.why})` : ''}`);
    // Only now, with the engine up and the port open: the map's cache read is instant, but the
    // library walk behind it is real disk work and should never delay the first eval.
    sampleMapApi.start();
    if (!LOOPBACK_ONLY) {
      // eslint-disable-next-line no-console
      console.warn(
        `[poptart] WARNING: bound to ${HOST} (POPTART_HOST) - anyone who can reach this ` +
          'address can execute code on this machine via /api/evaluate. Only use on networks ' +
          'you trust.',
      );
    }
  });
});

// Shutting down: stop the engine (sclang quits scsynth) and only then exit, whoever asked -
// Ctrl-C in a terminal, the desktop shell quitting (a message over the IPC channel it starts us
// with, because Windows cannot deliver a signal), or the shell vanishing (the channel drops when
// it crashes or is killed, and an engine with nobody driving it must not keep playing).
// Idempotent, since a message and a signal can both arrive. The backstop sits ABOVE
// engine.stop()'s own escalation - 5s for sclang to answer /poptart/quit, then SIGKILL, then
// scsynth by pid - a shorter one used to fire first and abandon the very kill it was there for.
let shuttingDown = false;
function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  djSetFinish(); // the set's tracklist gets its end time - quitting is the end of the set
  // eslint-disable-next-line no-console
  console.log(`[poptart] ${reason} - stopping the engine`);
  setTimeout(() => process.exit(0), 8000).unref();
  // A grid controller left in its programmer mode cannot reach its own settings: switched back first.
  try { controllerModes?.release(); } catch { /* best effort */ }
  Promise.resolve(engine?.stop()).finally(() => process.exit(0));
}
process.on('SIGINT', () => shutdown('interrupted'));
process.on('SIGTERM', () => shutdown('terminated'));
if (process.send) {
  process.on('message', (msg) => {
    if (msg?.type === 'shutdown') shutdown('the desktop shell is quitting');
  });
  process.on('disconnect', () => shutdown('the desktop shell went away'));
}

// Last line of defence: an error thrown where nobody can catch it - a timer callback, an OSC reply
// handler, a stray rejected promise - must not take the server down. Node's default for both of
// these is to print the stack and exit, and exiting is the worst thing that can happen here: the
// browser keeps its code but loses the engine, sclang and scsynth are orphaned holding the audio
// device, and whatever was playing stops mid-set. Staying up is recoverable; the engine can be
// restarted from the settings tab, and the pattern re-evaluated. So log it loudly - to the editor's
// own console as well as this terminal, since the terminal is not what a player is looking at - and
// keep going. This is a backstop, not a licence: the bug it caught first (a VST transport re-sync
// firing at an engine that was being torn down for an audio-device change) got fixed where it was.
for (const [event, label] of [['uncaughtException', 'uncaught error'], ['unhandledRejection', 'unhandled rejection']]) {
  process.on(event, (err) => {
    const detail = err?.stack ?? String(err);
    // eslint-disable-next-line no-console
    console.error(`[poptart] ${label} (the server is staying up):\n${detail}`);
    eventLogQueue.push({ level: 'error', text: `${label}: ${err?.message ?? String(err)} - see the terminal for the full trace` });
    if (eventLogQueue.length > EVENT_LOG_MAX) eventLogQueue.splice(0, eventLogQueue.length - EVENT_LOG_MAX);
  });
}
