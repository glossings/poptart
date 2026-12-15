'use strict';

// Engine adapter matching the interface packages/pattern-core/src/scheduler.mjs's Scheduler
// expects (see that file's header comment) - implements it over OSC to a spawned `sclang`
// process instead of an in-process N-API addon. sclang owns the actual audio engine (scsynth)
// and plugin hosting (VSTPlugin~ / VSTPluginController) - see sc/poptart.scd.
//
// Call shape mirrors the old NativeEngine on purpose: noteOn/noteOff/setParam/setParamLFO/etc.
// are fire-and-forget (matches Scheduler's synchronous calling convention - it never awaits
// these), while calls that need real data back (scanPlugins/getKnownPlugins/getParams) return a
// Promise resolved when the matching `/poptart/*.reply` OSC message arrives.

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { spawn } = require('node:child_process');
const osc = require('osc');
const { pidfilePath, reapOrphanedEngine, recordEnginePids, clearEnginePids, killAndAwaitExit } = require('./orphans');
const { samplesRoot, listPackFiles, resolveSampleFile, expandPackEntries, sliceEntryFor } = require('./samples');
const { fittedLength, isSliceGrid, gridSlices, assumedFitNote } = require('./slice-grid-core.mjs');
const { splitPackFileRef, pickPackFile } = require('./pack-file-ref');
const { recordingsRoot, resolveRecording } = require('./recordings');
const { speechRoot, cachedSpeech, renderSpeech, parseSpeech, voiceInstalled } = require('./tts');
const { analyzeSlices } = require('./analysis');
const { ensurePoptartExtension, ensureDeviceExtension, userExtensionsDir, sclangStartupFile } = require('./extensions');
const {
  nativeDevice, internalDevice, characterArgs, isStepped, deviceParam, deviceParamArgs, devicePositions, paramPosition, deviceStateText, readDeviceState,
  readDeviceLive,
} = require('./native-devices');
const { wavFrameLength, writeWav } = require('./wav');
const {
  privateScInstalled,
  privateSclangPath,
  privateExtensionsDir,
  privateUgenPluginsPath,
  isPrivateSclang,
  writeSclangConf,
} = require('./private-sc');
const { advertiseOsc } = require('./bonjour');
const { desktopRouting, loopLatencies } = require('./route-desktop');
const { preparePluginScan, scanWarnings, joinPathList, noteProbe, noteProbeDone, markProbeCrashed } = require('./plugin-scan');
const { ScanProgress } = require('./scan-progress');
const { openEngineLog, engineLogPath } = require('./engine-log');
const { DirectPath } = require('./direct');
const { ViewTaps } = require('./view-taps');
const { engineMode, startNodeEngine, stopNodeEngine } = require('./node-engine');

/** A note's id (see OscEngine#notePitch): a positive whole number, or 0 for a note without one. */
const noteIdOf = (opts) => (Number.isInteger(opts?.id) && opts.id > 0 ? opts.id : 0);

// The name a param call uses for input i of the expression on `name` (see setParamExpr).
const EXPR_LEAF = /^~\d+~/;

// Plugin state compression, off the event loop. A Serum program is a couple of megabytes, and
// this process also runs the note scheduler against a 150ms lookahead - gzipSync of that is
// ~35ms the scheduler spends not sending notes. zlib's async form does it on the threadpool.
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// How many inflated plugin programs to keep around (see _inflateState). A patterned .preset()
// cycles through a small set; each entry is a whole program, so this is deliberately a handful.
const STATE_CACHE_ENTRIES = 8;

const SC_SCRIPT_PATH = path.join(__dirname, 'sc', 'poptart.scd');

// Standard SuperCollider install locations to fall back on when `sclang` isn't on PATH - the
// macOS/Windows installers drop the binary inside the app bundle / Program Files but don't put
// it on PATH, which is the single most common "engine failed to start" cause. Keep macOS first
// since that's where the .app-bundle path is genuinely non-obvious to users.
function knownSclangLocations() {
  if (process.platform === 'darwin') {
    return ['/Applications/SuperCollider.app/Contents/MacOS/sclang'];
  }
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\SuperCollider\\sclang.exe',
      'C:\\Program Files (x86)\\SuperCollider\\sclang.exe',
    ];
  }
  return ['/usr/local/bin/sclang', '/usr/bin/sclang'];
}

// Is `name` an executable on the current PATH? Walks PATH ourselves (rather than spawning) so
// resolution stays synchronous - the constructor needs an answer before start(). On Windows a
// bare name also matches name.exe.
function onPath(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? [name, `${name}.exe`] : [name];
  for (const dir of dirs) {
    for (const n of names) {
      try {
        fs.accessSync(path.join(dir, n), fs.constants.X_OK);
        return true;
      } catch {
        // not here - keep looking
      }
    }
  }
  return false;
}

// Decide which sclang to spawn. Priority: explicit POPTART_SCLANG override (points straight at a
// binary, no PATH surgery needed), then poptart's own private copy if one has been fetched (see
// private-sc.js - it outranks the system install because it is the one whose class library and
// Extensions we control), then a bare `sclang` when it's actually on PATH (let spawn resolve it
// normally), then the platform's standard install location. Falls back to 'sclang' so a genuine
// "not installed" still fails with the binary named in the error.
function resolveSclangPath() {
  if (process.env.POPTART_SCLANG) return process.env.POPTART_SCLANG;
  if (privateScInstalled()) return privateSclangPath();
  if (onPath('sclang')) return 'sclang';
  for (const loc of knownSclangLocations()) {
    try {
      fs.accessSync(loc, fs.constants.X_OK);
      return loc;
    } catch {
      // not here - try the next candidate
    }
  }
  return 'sclang';
}

// Is the sclang we would spawn poptart's private copy? When it is, every SC path moves inside
// `~/.poptart/sc` - the class library, the Extensions, the UGen plugins - and the machine's own
// SuperCollider directories stop being consulted at all (see private-sc.js).
function usingPrivateSc() {
  return isPrivateSclang(resolveSclangPath());
}

// The SC Extensions directory poptart installs into: its own when the private copy is in use,
// the platform's user-level one otherwise.
function activeExtensionsDir() {
  return usingPrivateSc() ? privateExtensionsDir() : userExtensionsDir();
}

// Where the VSTPlugin server extension lives when installed per the README. Used only for
// diagnostics - sclang_conf.yaml can include other dirs, so absence here is a strong hint, not
// proof. User dir first (the README's instruction), then the system-wide one.
//
// With the private copy this collapses to a single directory, and that is the whole point: the
// generated sclang_conf.yaml excludes the machine's Extensions folders, so a VSTPlugin sitting
// in one of them is genuinely not available and must not be reported as installed. Everything
// downstream follows from this list - the install destination is its first entry, and
// vstPluginExtensionInstalled() is what decides whether to download.
function vstPluginExtensionDirs() {
  if (usingPrivateSc()) return [path.join(privateExtensionsDir(), 'VSTPlugin')];
  return systemVstPluginExtensionDirs();
}

// The machine's own VSTPlugin locations, whether or not poptart is currently looking at them.
// Kept separate from vstPluginExtensionDirs() so the private-copy tests can ask "is there a
// system VSTPlugin here?" - which is the canary for whether the generated config really does
// exclude the default Extensions paths.
function systemVstPluginExtensionDirs() {
  if (process.platform === 'darwin') {
    return [
      path.join(os.homedir(), 'Library/Application Support/SuperCollider/Extensions/VSTPlugin'),
      '/Library/Application Support/SuperCollider/Extensions/VSTPlugin',
    ];
  }
  if (process.platform === 'win32') {
    return [
      path.join(process.env.LOCALAPPDATA || '', 'SuperCollider', 'Extensions', 'VSTPlugin'),
      'C:\\ProgramData\\SuperCollider\\Extensions\\VSTPlugin',
    ];
  }
  return [
    path.join(os.homedir(), '.local/share/SuperCollider/Extensions/VSTPlugin'),
    '/usr/local/share/SuperCollider/Extensions/VSTPlugin',
    '/usr/share/SuperCollider/Extensions/VSTPlugin',
  ];
}

function vstPluginExtensionInstalled() {
  return vstPluginExtensionDirs().some((d) => fs.existsSync(d));
}

// VSTPlugin skips plugins whose probe crashed on a previous scan (its cache file keeps them in an
// `[ignore]` section) and logs that as "'<path>' is black-listed." Both the wording and the
// information content are poor: the line reads as a verdict on the plugin rather than what it is -
// a plugin that failed to load out-of-process and is being skipped until it's re-probed. Rewrite it
// on the way through, since this log is the only place a missing plugin ever explains itself.
function clarifySclangLine(text) {
  return String(text)
    .replace(
      /'([^']*)' is black-?listed\./gi,
      "'$1' skipped - a previous probe of it crashed (delete it from VSTPlugin's cache file to retry).",
    )
    .replace(/Black-?listed plugin /gi, 'Skipped plugin (a previous probe crashed) ');
}

// sclang's answer when the script it was started with is not a file it can open. It then sits
// idle at its prompt, so without this the boot waits out the whole timeout and the silent-stall
// diagnosis below blames the user's startup.scd for what is an installation fault.
const ENGINE_SCRIPT_UNREADABLE = /file ".*poptart\.scd" does not exist/;

// Map sclang's boot log to a human diagnosis of why /poptart/ready never arrived. The log is
// the only place the real cause appears, and users hitting this are exactly the ones not reading
// it - so pattern-match the handful of failure modes we've actually seen and say what to do.
// Returns null when nothing matches (the raw log tail still gets shown). `vstInstalled` is
// injected (default: filesystem check) so tests can exercise both branches.
function diagnoseSclangOutput(
  output,
  vstInstalled = vstPluginExtensionInstalled(),
  { startupFile = sclangStartupFile(), startupExists = fs.existsSync(startupFile) } = {},
) {
  if (ENGINE_SCRIPT_UNREADABLE.test(output)) {
    return (
      "sclang could not read poptart's engine script, so nothing ran. This is a fault in how " +
      'poptart is installed or was packaged - the script is missing, or sits somewhere another ' +
      'program cannot read - not something in your SuperCollider setup. Please report this log.'
    );
  }
  if (/Library has not been compiled successfully|duplicate Class found|There is a discrepancy/i.test(output)) {
    return (
      "sclang's class library failed to compile, so poptart's engine script never ran. " +
      'The usual cause is a broken class file or extension in your SuperCollider user directory ' +
      '(on macOS: ~/Library/Application Support/SuperCollider/ - check Extensions/ and startup.scd); ' +
      "the ERROR lines in sclang's log name the file. Also: if you ever symlinked sclang onto your " +
      'PATH by hand, delete the symlink - a symlinked sclang cannot find its class library, and ' +
      'poptart auto-detects the real install anyway.'
    );
  }
  if (/unable to bind udp|failed to bind udp|address (already )?in use|Exception in World_OpenUDP/i.test(output)) {
    return (
      "poptart's OSC/audio ports are already taken - usually an orphaned sclang or scsynth from an " +
      'earlier run, or another SuperCollider session. Quit the SuperCollider IDE if it is open and ' +
      'kill leftovers (`pkill -f sclang; pkill -f scsynth`), then retry.'
    );
  }
  if (/could not initialize audio|DriverStart failed|Requested devices could not be found|device .* not found/i.test(output)) {
    return (
      'scsynth (the audio server) could not open the audio device. Check that the selected output ' +
      'device is connected (or pick another in settings), and that no orphaned scsynth is holding it ' +
      '(`pkill -f scsynth`).'
    );
  }
  if (/Class not defined/i.test(output)) {
    if (!vstInstalled) {
      return (
        'the VSTPlugin SuperCollider extension is not installed (looked in ' +
        `${vstPluginExtensionDirs().join(' and ')}). Download the SC extension for your platform ` +
        'from https://git.iem.at/pd/vstplugin/-/releases and unzip its VSTPlugin folder there, ' +
        'then retry.'
      );
    }
    return (
      "a class poptart's engine script needs failed to load - the ERROR lines in sclang's log say " +
      'which. A stale or half-installed extension in your SuperCollider Extensions folder is the ' +
      'usual cause.'
    );
  }
  if (/server failed to start/i.test(output)) {
    return (
      'scsynth (the audio server) failed to boot - usually the audio device being unavailable, or ' +
      'an orphaned scsynth from an earlier run holding it (`pkill -f scsynth`).'
    );
  }
  // --- silent-stall signatures ---
  // Nothing above matched, so the log doesn't contain an explicit error: it just stops. Locate
  // WHERE it stopped via the boot-progress checkpoints sc/poptart.scd postln's (the two
  // "poptart: ..." strings - kept in sync by hand, see the comment there). Deepest checkpoint
  // reached wins. "Booting server"/"Number of Devices"/"SC_AudioDriver" are sclang's and
  // scsynth's own boot lines - their presence means scsynth actually started talking.
  if (/poptart: booting scsynth/.test(output)) {
    if (/Booting server|Number of Devices|SC_AudioDriver/i.test(output)) {
      return (
        'scsynth (the audio server) started opening the audio device but never finished. Usually ' +
        'the device itself is wedged or misreporting: pick a different output device in settings, ' +
        'kill leftovers (`pkill -f scsynth`), and retry. To see the actual complaint, replay the ' +
        "error's boot config in the SuperCollider IDE - see Troubleshooting in poptart's README."
      );
    }
    return (
      'sclang asked scsynth (the audio server) to boot, but scsynth never produced any output - ' +
      'macOS likely blocked it from starting. If SuperCollider was just installed, launch ' +
      'SuperCollider.app once by hand (right-click it in /Applications, choose Open) so Gatekeeper ' +
      'approves it, and check System Settings > Privacy & Security > Microphone for a pending ' +
      'prompt for your terminal. Then retry.'
    );
  }
  if (/Welcome to SuperCollider/i.test(output) && !/poptart: engine script running/.test(output)) {
    // Checked before anything else is blamed: the engine script needs the VSTPlugin class, and
    // without it sclang stops there and prints NOTHING - no "Class not defined", just silence
    // until the timeout. Setup already said the install had failed; this is the same fact
    // arriving where the user reads it.
    if (!vstInstalled) {
      return (
        'the VSTPlugin SuperCollider extension is missing, so the engine script stopped before it ' +
        'could start. poptart installs it on first run, and that download can fail on a flaky ' +
        'connection - starting poptart again retries it. If it keeps failing, install it by hand ' +
        `(see the setup notes) into ${vstPluginExtensionDirs()[0]}.`
      );
    }
    // sclang runs the user's startup file before our script, so one that hangs is the classic
    // cause - but only if there is one. Blaming a file that does not exist (at a macOS path, on
    // Windows) sent the first person to hit this looking for nothing.
    if (startupExists) {
      return (
        "sclang started but never ran poptart's engine script. sclang runs your personal startup " +
        `file first, and you have one: ${startupFile}. If it boots a server, waits on something or ` +
        'opens a GUI, it blocks poptart forever - move it aside and retry.'
      );
    }
    return (
      "sclang started and then went quiet before running poptart's engine script, and there is " +
      `no personal startup file to blame (looked for ${startupFile}). On a first launch this is ` +
      'usually the computer still checking newly installed files - antivirus scanning ' +
      'SuperCollider, on Windows especially - and starting poptart again gets past it. If it ' +
      'keeps happening, please report this log.'
    );
  }
  return null;
}

// Overridable via env so a second poptart stack (or a test run) can coexist with a running
// one - see also POPTART_SCSYNTH_PORT in sc/poptart.scd for the third port involved.
const DEFAULT_NODE_PORT = Number(process.env.POPTART_OSC_NODE_PORT || 57140); // Node listens here for replies from sclang
const DEFAULT_SC_PORT = Number(process.env.POPTART_OSC_SC_PORT || 57150); // sclang listens here for commands from Node
// Where OUTSIDE senders (a tablet controller, a Max patch) reach osc() signals. Its own port, apart
// from the command port above, so a stray user message can never be read as an engine command
// and the number is one to write in a controller's settings. Opened lazily (see enableOsc).
const DEFAULT_OSC_IN_PORT = Number(process.env.POPTART_OSC_IN_PORT || 57160);

const READY_TIMEOUT_MS = 60000; // sclang class-library compile + scsynth boot
const REPLY_TIMEOUT_MS = 10000;
// A device window asks where its controls are every frame, one question at a time; an answer
// later than this is a window that should ask again rather than wait.
const LIVE_TIMEOUT_MS = 1000;
// The points a drawn curve is sampled at before it is sent: the browser engine's SHAPE_POINTS,
// so a device reads the same table on both engines.
const SHAPE_POINTS = 256;

/**
 * A drawn shape's value at phase 0..1: its breakpoints `{ x, y, c }` joined by curves, a duplicate
 * x a vertical step - pattern-core's sampleShape, which this package cannot import (it is an ES
 * module and this is not).
 */
function sampleDrawnShape(points, phase) {
  if (!points.length) return 0;
  const p = Math.min(1, Math.max(0, phase));
  const num = (v) => Number(v) || 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const ax = num(a.x);
    const bx = num(b.x);
    if (p >= ax && (p < bx || (i === points.length - 2 && p <= bx))) {
      const span = bx - ax;
      if (span <= 0) continue;
      const pos = (p - ax) / span;
      const c = num(a.c);
      const y1 = num(a.y);
      const y2 = num(b.y);
      return Math.abs(c) < 0.001 ? y1 + (y2 - y1) * pos : y1 + (y2 - y1) * ((1 - Math.exp(pos * c)) / (1 - Math.exp(c)));
    }
  }
  return num(points[points.length - 1].y);
}
// A first-ever plugin scan probes every installed plugin (out-of-process, ~seconds each, with
// VSTPlugin's own per-plugin timeout skipping any that hang) - can legitimately take minutes.
const SCAN_TIMEOUT_MS = 600000;
// Reading a whole pack into buffers is disk-bound - a gigabyte-scale folder of full-length
// WAVs can legitimately take a minute-plus. The .scd's own read-wait cap stays just under this.
const PACK_LOAD_TIMEOUT_MS = 120000;
// One song file into one buffer: a fraction of a pack, but still a full-length file off disk.
// The .scd's songLoad read-wait cap stays just under this.
const SONG_LOAD_TIMEOUT_MS = 60000;
// How long a missing exact file / recording stays missing before the sampler looks again. An
// `sr("bass")` written before its bounce exists has to start playing once it does, without an
// eval - but not at the cost of a filesystem look per sample event. See _ensurePack.
const MISSING_SOURCE_RETRY_MS = 2000;

// A routed note off a note-less (sampler) source ends this much before the sample event's own
// window does, and never rings shorter than the floor - the sampler's rhythm is what a ducker or
// a sub track hears, and abutting drum events on one pitch need daylight between one note's off
// and the next note's on (the scheduler pulls a synth track's noteOffs early for the same reason).
const NOTE_OFF_EARLY_SEC = 0.005;
const MIN_ROUTE_NOTE_SEC = 0.001;
// What a route fires when neither the call nor the source event names a pitch: a drum track
// driving a ducker. Same value as pattern-core's DEFAULT_TRIG_NOTE, for the same reason.
const DEFAULT_ROUTE_NOTE = 60;

// The mixer's analysis bands: 96 log-spaced centers, 30Hz..17kHz - ~11 per octave (a bit under
// 1/10 octave), which is the resolution at which a filter-bank analyzer starts reading like an
// analyzer rather than a graphic-EQ display. Defined HERE and shipped to sclang with the
// mixMeters on message (which builds the analyzer SynthDef from them), so the engine measures
// exactly the frequencies the client draws - one list, no drift. Rounded to whole Hz so the
// list survives a JSON round-trip bit-identically (sclang compares it against the previous one
// to know whether to rebuild).
const MIX_BAND_COUNT = 96;
const MIX_BAND_LO = 30;
const MIX_BAND_HI = 17000;
const MIX_BAND_FREQS = Array.from({ length: MIX_BAND_COUNT }, (_, i) =>
  Math.round(MIX_BAND_LO * (MIX_BAND_HI / MIX_BAND_LO) ** (i / (MIX_BAND_COUNT - 1))));
// Values each band reports, in order: left, right, mid (L+R), side (L-R). The first two carry
// level and left/right balance; the last two are what make the stereo image a real goniometer -
// mid vs side IS the phase-correlation axis, and without them a magnitude-only display can
// never leave the in-phase ±45° wedge (see the client's imager).
const MIX_SPEC_VALUES_PER_BAND = 4;

// The osc package with `metadata: true` requires args as { type, value } objects - raw JS
// values would throw. Integers map to 'i', other numbers 'f', strings 's'.
const wrap = (i, n) => ((i % n) + n) % n;
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * A sampler event's envelope times, in the seconds the SC voice takes: attack, decay and release
 * as the pattern wrote them, each times `envScale` (.envscale(), 1 when unset). Nothing here knows
 * the note's length - `.envscale(dur())` is how a pattern asks for times that follow it. A negative
 * or non-numeric result is 0, which the voice floors to its declick fade.
 *
 * An unset release is DEFAULT_RELEASE_SEC, not 0: a note that ends while its sample is still loud
 * (a kick under a one-cell pianoroll note, a loop cut at a clip's edge) needs a fade a low
 * frequency can survive, and the declick floor is only a few milliseconds of real fall. It is the
 * control's value like any other, so .envscale() scales it and .release(0) still asks for the floor.
 */
const DEFAULT_RELEASE_SEC = 0.05; // mirrors pattern-core's SAMPLER_CONTROLS / SAMPLER_CTL_DEFAULTS
function envelopeSeconds(cfg) {
  const scale = Number.isFinite(cfg.envScale) ? cfg.envScale : 1;
  const secs = (v) => {
    const out = (Number.isFinite(v) ? v : 0) * scale;
    return out > 0 ? out : 0;
  };
  return { attack: secs(cfg.attack), decay: secs(cfg.decay), release: secs(cfg.release ?? DEFAULT_RELEASE_SEC) };
}

function toOscArgs(values, address = null) {
  return values.map((v, i) => {
    if (typeof v === 'string') return { type: 's', value: v };
    if (Number.isInteger(v)) return { type: 'i', value: v };
    if (typeof v === 'number') return { type: 'f', value: v };
    // Named, because the bare version of this ("cannot encode OSC argument: [object Object]") says
    // nothing at all: not which message, not which argument, not what the thing was. It surfaces
    // as a 500 on /api/evaluate with nothing playing, and the one clue is the word "Object".
    throw new TypeError(`cannot encode OSC argument ${i}${address ? ` of ${address}` : ''}: `
      + `${typeof v} ${describeOscArg(v)}`);
  });
}

/** As much of a thing as is worth putting in an error - a shape, not a dump. */
function describeOscArg(v) {
  if (v === null || v === undefined) return String(v);
  try {
    const json = JSON.stringify(v);
    if (json && json.length <= 120) return json;
    return `${v.constructor?.name ?? 'object'} with keys ${Object.keys(v).slice(0, 8).join(', ')}`;
  } catch {
    return v.constructor?.name ?? 'object';
  }
}

class OscEngine {
  // outDevice: CoreAudio output device name (null = system default). outChannels: that
  // device's output channel count - sclang sizes numOutputBusChannels from it. playChannels: how
  // many of those channels are actually being listened to, which is what the .o(n) stereo-pair
  // selector wraps at - the user's "output channels" setting, floored by what the device can be
  // heard on (see audio-selection.js's playbackChannels). Smaller than outChannels whenever the
  // interface is wider than the pairs in use, and for poptart's aggregate, whose trailing channels
  // belong to the input devices combined in behind the playback device.
  // inChannels: that same device's input channel count (0 for output-only devices) - scsynth opens
  // one device for both in and out, so numInputBusChannels must not exceed what the device offers.
  constructor({ nodePort = DEFAULT_NODE_PORT, scPort = DEFAULT_SC_PORT, sclangPath = null, outDevice = null, outChannels = 2, playChannels = null, inChannels = 0, cueOffset = null, oscInPort = DEFAULT_OSC_IN_PORT, engine = null } = {}) {
    // Which engine runs: 'sclang' (the default) or 'node' (scsynth driven from this process, see
    // node-engine.js). Read once, at construction; a change takes an engine restart.
    this.engineMode = engineMode(engine);
    this.nodePort = nodePort;
    this.scPort = scPort;
    this.oscInPort = oscInPort;
    // An explicit path wins (programmatic intent, e.g. tests); otherwise auto-detect, which
    // honors POPTART_SCLANG and the standard install locations.
    this.sclangPath = sclangPath || resolveSclangPath();
    this.outDevice = outDevice;
    this.outChannels = outChannels;
    this.playChannels = playChannels ?? outChannels;
    this.inChannels = inChannels;
    // First output channel of the headphone-cue pair inside the opened device, or null for no
    // cue: track SynthDefs compile a pre-fader cue send only when this is set (see poptart.scd).
    this.cueOffset = cueOffset;
    this._sclangProcess = null;
    // scsynth's pid, as reported by sclang at /poptart/ready. sclang spawns scsynth, so this is
    // the only handle we get on the process that actually holds the audio device and UDP 57110 -
    // see orphans.js for why we need one.
    this._scsynthPid = null;
    // Per-stack, so a second poptart on other ports reaps its own leftovers and not this one's.
    this._pidfile = pidfilePath(this.nodePort);
    this._port = null;
    this._pending = new Map(); // requestId -> { resolve, reject, timer }
    this._nextRequestId = 1;
    // pack name -> { status: 'loading'|'ready'|'error', files: [{ path, duration, channels,
    // slices }] }. A file's `slices` has three states, because the transient analysis is lazy
    // (see _slicesFor): undefined = not analyzed, an array = its slice points, null = analyzed
    // and there are none to have (a non-WAV, or the analysis failed).
    this._packs = new Map();
    // Named packs (sp("kit") - a _pack() definition): id -> the entries it is made of, as the host
    // last pushed them (see defineSamplePacks). Resolved to files per load, so a folder entry
    // picks up what is in it at the time. A fresh engine starts empty; the host re-pushes.
    this._namedPacks = new Map();
    // The plugin scan's live state, fed by sclang's log and by /poptart/scanState (see
    // scan-progress.js). Exists before the engine starts so a host can ask at any time.
    this._scan = new ScanProgress({
      // Only once start() has said where the journal lives: an engine that was never started
      // (every unit test) must not write into the real ~/.poptart.
      onProbeStart: (p) => this._journalFile && noteProbe(p, { file: this._journalFile }),
      onProbeEnd: (p) => this._journalFile && noteProbeDone(p, { file: this._journalFile }),
      onChange: (s) => this.onScanState?.(s),
    });
    this._journalFile = null; // set by start(), from preparePluginScan
    // Set by stop(), so the server going away can be told apart from the server dying. Quitting
    // poptart during its first scan is an ordinary thing to do, and it must not be reported as a
    // crash or blamed on whichever plugin happened to be under the needle.
    this._stopping = false;
    this._log = null; // the engine's file log for this run (engine-log.js)
    // Plugin-scan feed, (snapshot) - see scanStatus(). Fires on every probe and at both ends of
    // a scan, so a host can show "47 of 312" while nothing else works yet.
    this.onScanState = null;
    this._warned = new Set(); // one-shot warning keys, so per-event problems don't spam the log
    // Where a warning goes besides the terminal: the host points it at the editor's console, as
    // the browser engine's `warn` is.
    this.warn = null;
    // ...and where an informational line for the player goes (a MIDI input found - see
    // /poptart/userLine). Null: the terminal only.
    this.post = null;
    // Which kind of midi() head source each track has, 'dev' or 'track', so a source that changes
    // kind tears the other route down (they live in different tables - see setInputSource).
    this._midiHeadKind = new Map();
    // Which of poptart's own devices is in which slot, as "trackId:slot" - what a `.param()`
    // argument is resolved against (see setParam). Only this half knows: the scheduler sends a
    // name and a value and does not care what is hosting them, exactly as on the web.
    this._slotDevices = new Map();
    this._midiRouted = new Set(); // "track:slot" of the slots notes are routed into (see _tellNoteRoute)
    this._triggerSet = new Set(); // "track:slot" of the slots whose Trigger the code sets
    // The id each control name resolved to, as "trackId:slot|name" (see _controlName).
    this._controlNames = new Map();
    // What expression each track's controls carry, as "slot:name" -> the tree's JSON - which a
    // fresh Scheduler reads back (paramExprs) to leave an unchanged one alone and find one the
    // new pattern dropped. The engine track outlives the Scheduler that installed it.
    this._paramExprs = new Map();
    // Each track's effect slots that have been filled, so a fresh Scheduler knows how far to empty
    // (effectSlots): a chain is as long as the code makes it.
    this._fxSlots = new Map();
    // Each track's routing plan while it has a looped Delay in it, and the loop latencies last
    // sent for it, by slot (see _sendLoops).
    this._loopPlans = new Map();
    this._loopSent = new Map();
    // The drawn lfo() shapes the engine holds, "trackId:slot:param" -> their key (_shapeTables).
    this._shapeKeys = new Map();
    this._shapeFileSerial = 0;
    // Where each of those devices' controls is sitting, as "trackId:slot" -> { paramId: 0..1 },
    // and what is driving any of them -> { paramId: 'lfo' | 'env' | 'cc' | 'osc' | 'pattern' }.
    //
    // A device has no window to ask, the way a plugin does: the UGen is handed a position and
    // there is nothing in scsynth that will read one back. So the half that sends them remembers
    // them, which is what lets a device window open on the settings the song is actually playing
    // rather than on the defaults (see deviceSlot, and web-app's device panel).
    this._devicePositions = new Map();
    this._deviceDriven = new Map();
    // How many whole programs each device slot has had loaded (see programCount).
    this._programs = new Map();
    // Which file is in which of a device control's option slots, as "trackId:slot|controlId" ->
    // { byRef, loaded } - the browser's own bookkeeping for the same controls (see
    // _loadDeviceSample), so an index means the same file on both engines.
    this._deviceFiles = new Map();
    // "trackId:slot" -> the loads onto that slot's device still waiting on their pack (see
    // _loadDeviceSample and sampleSettled).
    this._deviceLoading = new Map();
    // "track:slot|control" -> the lists handed to a device's list control: which option slot each
    // is in, and when each slot was last pointed at (see _loadDeviceList). `_listEpochs` counts the
    // devices a slot has held, so the scheduler knows when a list has to be handed over again.
    this._deviceLists = new Map();
    // "track:slot|control" -> the count each open count was last said to be (see _hintRoom).
    this._roomHints = new Map();
    this._listEpochs = new Map();
    this._listEpoch = 0;
    // What reads a drawn curve: pattern-core's shape functions, installed by the host (it is an
    // ES module and this is not) - { looksLikeShapeData, parseShapePoints, sampleShape,
    // lookupShape }. Without one a curve cannot be set, and saying so is all that happens.
    this.shapeReader = null;
    // The /poptart/deviceLive questions still waiting for sclang's inline answer, by request id.
    this._liveAsks = new Map();
    // Notes and parameter changes straight to scsynth (direct.js). POPTART_DIRECT=0 sends every
    // event through sclang as before, which is what the timing tests compare against.
    this._direct = new DirectPath({
      sendRaw: (bytes) => this._port?.sendRaw(bytes, '127.0.0.1', this._direct.server.port),
      tell: (address, args) => this._port && this._send(address, args),
      now: () => this.getTime(),
      warn: (key, text) => this._warnOnce(key, text),
    });
    this._directOn = process.env.POPTART_DIRECT !== '0';
    this._stateSeq = new Map(); // "trackId|slot" -> latest restore, so a slow inflate can't win
    this._stateAcks = new Map(); // same key -> { seq, resolve }: the one restore still unanswered
    this._stateWork = new Set(); // restores still inflating/writing, so "all sent" is awaitable (see _stateIdle)
    this._stateCache = new Map(); // captured state -> inflated program, LRU (see _inflateState)
    // Resolves a "@id" handle to the state it stands for. A patch keeps its captured programs out
    // of the code (see web-app's blobs.js), so what reaches setPluginState is usually a handle and
    // not the program - but which store that is, and whether there is one at all, is the host's
    // business. Unset, a handle is simply not a state, and says so once.
    this._stateResolver = null;
    // Live CC feed callback, (device, channel 1-16, cc, value 0..1) - set by the host (web-app
    // points it at pattern-core's live-value store). Fired for every /poptart/midiIn message
    // once MIDI is enabled engine-side.
    this.onMidiIn = null;
    // Live OSC feed callback, (address, [numeric args]) - every message that reaches the OSC input
    // port once it is open (see enableOsc), for pattern-core's osc() store.
    this.onOscIn = null;
    // The Bonjour announcement of that port (see bonjour.js), started when sclang confirms the
    // port is open and stopped with the engine.
    this._oscAd = null;
    // Live note feed callback, (trackId, note, velocity 0..1, isOn) - fired for every
    // /poptart/midiNoteIn message, i.e. each note edge of an active midikeys() route (the note
    // as it sounds, post scale-quantization). What web-app's MIDI record collects.
    this.onMidiNoteIn = null;
    // Plugin-GUI parameter-gesture feed, (trackId, slot, paramName, paramIndex, value 0..1) -
    // fired for every /poptart/paramAutomated message, i.e. each parameter a user moves in a
    // plugin's own editor window while that track is in "conf" (configure) capture mode. Drives
    // web-app's conf feature, which writes the touched parameter into the code as .param(name,
    // value); the index lets it disambiguate plugins that reuse a name (see server's conf code).
    this.onParamAutomated = null;
    // Plugin-edited feed, (trackId, slot) - fired whenever the plugin in a chain slot reports
    // that the user changed something in its own editor window: a knob, a program switch, or a
    // preset loaded from the plugin's internal browser (see watchPluginEdits in poptart.scd).
    // Means "this slot's live state no longer matches the code"; drives web-app's auto-pin,
    // which re-captures the state and writes it back into the synth/fx call. Fires per gesture,
    // so consumers must debounce - capturing a state is a disk write plus a gzip.
    this.onPluginEdited = null;
    // Transport-key feed, ('eval' | 'stop') - Cmd/Ctrl+Return or Cmd/Ctrl+. typed while a plugin's
    // own editor window has the keyboard. That window belongs to scsynth, so the browser never sees
    // those keys; poptart's VSTPlugin build sends them here instead of beeping, once
    // POPTART_HOTKEY_PORT names this port (set on the sclang spawn, inherited by scsynth).
    this.onHotkey = null;
    // Track->track MIDI routes for the midi() source builder / .midi() injector when the source
    // is another track (not a device): each { name, targetTrackId, slot, note }. Resolved lazily
    // at note time (see _fanoutMidi) so it doesn't matter which track was evaluated first. slot 0
    // routes to the target's instrument (a midi("track") head source); slot >= 1 injects into
    // that fx (a .midi("track") injector). Device sources ("dev:...") don't use this - they go
    // straight to sclang (setMidiNotes / injectMidiDevice).
    this._midiRoutes = [];
    // Sounding notes per route sink ("target:slot" -> Map(source note -> played note)) - how a
    // note-off finds the pitch its on actually played under a time-varying map (see _heldFor).
    this._routeHeld = new Map();
    // Hardware-device routes whose pitch-op chain is dynamic: sclang forwards raw note edges to
    // Node (defer mode) and Node answers with the mapped /poptart/noteOn - trackId -> { noteMap,
    // held }. Static device routes never appear here; they play direct in sclang.
    this._deferRoutes = new Map();
    // The editor's inline audio displays (.scope(), .spectrum(), ...): taps sclang builds and this
    // process reads straight from scsynth - see view-taps.js.
    this._views = new ViewTaps({
      sendSc: (address, args) => this._send(address, args),
      sendScsynth: (packet, port) => {
        if (!this._port) throw new Error('OscEngine not started');
        // The node engine's port is the engine itself: scsynth is reached by its raw path, and the
        // replies come back to the engine's server socket (see startNodeEngine).
        if (this.engineMode === 'node') this._port.sendRaw(osc.writePacket(packet, { metadata: true }));
        else this._port.send(packet, '127.0.0.1', port);
      },
    });
  }

  // Does the routing name refer to `sourceTrackId`? Track-first: a bare name (or "track:name")
  // matches a track by exact id; a "dev:" name is a device, never a track.
  _nameIsTrack(name, sourceTrackId) {
    if (name.startsWith('dev:')) return false;
    const n = name.startsWith('track:') ? name.slice(6) : name;
    return n === sourceTrackId;
  }

  // The pitch one route fires for a source note at `sec`, or null for a note that shouldn't
  // sound (a rest in a note-map operand). A dynamic route delegates to its noteMap - the pitch-op
  // chain as a closure, sampled at the note's own time (see Scheduler#_buildNoteMap). A static
  // route applies its folded transpose then scale (nearest pitch class, ties downward - the same
  // rule sclang's device route uses, so every path sounds alike). Both are no-ops on an injector
  // route, which carries neither.
  _routePitch(route, note, sec) {
    if (route.noteMap) return route.noteMap(note, sec);
    let out = Math.round(note) + (route.transpose ?? 0);
    const pcs = route.pcs;
    if (pcs && pcs.length > 0) {
      for (let d = 0; d < 12; d++) {
        if (pcs.includes(wrap(out - d, 12))) { out -= d; break; }
        if (pcs.includes(wrap(out + d, 12))) { out += d; break; }
      }
    }
    return Math.min(127, Math.max(0, out));
  }

  // What a route's note-ONs mapped to, per source pitch, so the matching note-off releases the
  // note that is actually sounding - a time-varying map would otherwise off a different pitch
  // and leave the real one hanging. Keyed by sink (target:slot) so the table survives a route
  // being replaced mid-note on re-eval.
  _heldFor(route) {
    const key = `${route.targetTrackId}:${route.slot}`;
    let held = this._routeHeld.get(key);
    if (!held) {
      held = new Map();
      this._routeHeld.set(key, held);
    }
    return held;
  }

  // Route teardown must release what it holds: the source's note-offs stop reaching a removed
  // route, so anything still sounding through it would ring forever (same rule as every other
  // piece of engine state a re-eval drops).
  _flushHeld(targetTrackId, slot) {
    const held = this._routeHeld.get(`${targetTrackId}:${slot}`);
    if (!held) return;
    for (const played of held.values()) {
      this._note(targetTrackId, slot, played, 0, this.getTime(), false);
    }
    held.clear();
  }

  // Fan a track's note edge out to every MIDI route whose source resolves to it. The source's
  // pitch is what the route plays (an instrument route replays it; an injector too, for melodic
  // effects) - a sampler source's pitch travels the same way, see _fanoutMidiSample. Called
  // after the source's own note.
  _fanoutMidi(sourceTrackId, note, velocity, targetTime, isOn) {
    if (this._midiRoutes.length === 0) return;
    for (const r of this._midiRoutes) {
      if (!this._nameIsTrack(r.name, sourceTrackId)) continue;
      // The ON resolves the pitch at its own time and remembers it; the OFF releases what the ON
      // played, never a fresh mapping - a dynamic map may answer differently by then.
      const held = this._heldFor(r);
      let played;
      if (isOn) {
        played = this._routePitch(r, note, targetTime);
        if (played == null) continue; // a rest in the map silences this note on this route
        held.set(note, played);
      } else {
        played = held.get(note);
        if (played == null) continue; // its on was silenced (or predates the route) - nothing to release
        held.delete(note);
      }
      this._note(r.targetTrackId, r.slot, played, velocity, targetTime, isOn);
    }
  }

  // Fan-out for a sampler source: note-on at onset and note-off at offset (there's no separate
  // off edge to hook like noteOff). `eventNote` is the sample event's own pitch - the repitch
  // control, which a pianoroll or an .n() on a sampler track writes - so a melodic sampler line
  // routes as the line it is; a drum pattern sets no pitch and falls back to 60. An injector's
  // explicit .midi(name, { note }) outranks both: that note was asked for by name.
  //
  // The off edge is pulled a few ms early for the same reason the scheduler pulls a synth note's
  // (see NOTE_OFF_EARLY_SEC there): back-to-back sample events - which is what a drum pattern
  // mostly is - would otherwise put one route note's off and the next one's on at the exact same
  // target time on the SAME pitch, and off-after-on silences the new note at birth. The sample
  // itself keeps its untouched window; only the routed note gets the daylight.
  _fanoutMidiSample(sourceTrackId, velocity, onsetSec, offsetSec, eventNote = null) {
    if (this._midiRoutes.length === 0) return;
    const offSec = Math.max(onsetSec + MIN_ROUTE_NOTE_SEC, offsetSec - NOTE_OFF_EARLY_SEC);
    // A repitch can be fractional (any signal drives it); _routePitch rounds and clips it to what
    // MIDI can carry, after the route's pitch ops. On and off are emitted as a pair here, so one
    // mapping (at the onset) serves both edges and no held table is needed.
    const eventPitch = Number.isFinite(eventNote) ? eventNote : null;
    for (const r of this._midiRoutes) {
      if (!this._nameIsTrack(r.name, sourceTrackId)) continue;
      const note = this._routePitch(r, r.note ?? eventPitch ?? DEFAULT_ROUTE_NOTE, onsetSec);
      if (note == null) continue; // a rest in the map silences this event on this route
      this._note(r.targetTrackId, r.slot, note, velocity, onsetSec, true);
      this._note(r.targetTrackId, r.slot, note, 0, offSec, false);
    }
  }

  // Add/replace a track->track MIDI route for (targetTrackId, slot); removes any prior route to
  // the same sink first so a re-eval with a different source doesn't leave a stale one. `opts`
  // carries the head source's pitch handling - { transpose, pcs } folded statics or a { noteMap }
  // closure - which an injector never has. The held table is deliberately NOT cleared on replace:
  // notes sounding through the old route still need their offs to resolve through the new one.
  _addMidiRoute(name, targetTrackId, slot, note, opts = {}) {
    this._midiRoutes = this._midiRoutes.filter((r) => !(r.targetTrackId === targetTrackId && r.slot === slot));
    this._midiRoutes.push({
      name, targetTrackId, slot, note,
      transpose: opts.transpose ?? 0, pcs: opts.pcs ?? null, noteMap: opts.noteMap ?? null,
    });
  }
  _removeMidiRoute(targetTrackId, slot) {
    this._midiRoutes = this._midiRoutes.filter((r) => !(r.targetTrackId === targetTrackId && r.slot === slot));
    this._flushHeld(targetTrackId, slot);
  }

  version() {
    return '0.1.0-osc';
  }

  // --- device / transport ---

  // Spawns sclang, waits for it to boot the server, load VSTPlugin, and report /poptart/ready.
  // Returns a Promise (unlike the old synchronous NativeEngine#start) since none of this can
  // happen synchronously over a subprocess + OSC round-trip - callers (packages/web-app) must
  // await it before driving the engine.
  start(sampleRate = 48000, bufferSize = 256) {
    if (this.engineMode === 'node') {
      return startNodeEngine(this, sampleRate, bufferSize, { MIX_BAND_FREQS, clarify: clarifySclangLine });
    }
    // Instant heads-up for the most common fresh-install gap, instead of a 60s timeout: the
    // engine script cannot compile without the VSTPlugin extension. Warn-only, since
    // sclang_conf.yaml can legitimately include it from a non-standard directory.
    if (!vstPluginExtensionInstalled()) {
      // eslint-disable-next-line no-console
      console.warn(
        `[poptart] VSTPlugin extension not found in ${vstPluginExtensionDirs().join(' or ')} - ` +
          'the engine will likely fail to boot. Download it from https://git.iem.at/pd/vstplugin/-/releases ' +
          "and unzip its sc/VSTPlugin folder there (it's a binary extension, not a Quark).",
      );
    }
    return new Promise((resolve, reject) => {
      // Boot-phase failures reject AND tear the half-started stack down: a timed-out start that
      // leaves its sclang running would hold the OSC port and the audio device, making every
      // retry fail the same way - the "works once, then times out forever" trap.
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        reject(err);
        this.stop().catch(() => {});
      };
      // sclang's boot log is where the real cause of a boot failure appears; keep a tail of it
      // to diagnose and embed in the error, since that error (not the terminal) is what the
      // user actually reads.
      let bootLog = '';
      const logBoot = (chunk) => {
        bootLog = (bootLog + chunk).slice(-8000);
      };
      const bootFailure = (headline) => {
        const diagnosis = diagnoseSclangOutput(bootLog);
        const tail = bootLog.trim().split('\n').slice(-12).join('\n');
        return new Error(
          `${headline}${diagnosis ? ` Likely cause: ${diagnosis}` : ''}` +
            (tail ? `\n--- last sclang output ---\n${tail}` : '\n(sclang produced no output)'),
        );
      };

      this._port = new osc.UDPPort({
        localAddress: '127.0.0.1',
        localPort: this.nodePort,
        remoteAddress: '127.0.0.1',
        remotePort: this.scPort,
        metadata: true,
      });

      this._port.on('error', (err) => {
        fail(err);
        // Surface post-start transport errors (e.g. EMSGSIZE on an oversized datagram) instead
        // of letting them vanish into the already-settled promise.
        // eslint-disable-next-line no-console
        console.error(`[poptart] OSC port error: ${err.message}`);
      });
      this._port.on('message', (msg) => this._handleMessage(msg));

      const readyTimer = setTimeout(() => {
        // sclang spawned but never finished booting - do NOT blame PATH here; discovery
        // demonstrably worked. The boot config rides along so a pasted report carries the
        // device/rate/channel picture even when the .scd's checkpoint line isn't in the tail -
        // it's also what the README's IDE-replay procedure tells the user to copy from.
        fail(Object.assign(bootFailure(
          `sclang started but the engine did not finish booting within ${READY_TIMEOUT_MS / 1000}s ` +
          `(boot config - device: ${this.outDevice ?? 'system default'}, sr: ${sampleRate}, ` +
          `block: ${bufferSize}, out: ${this.outChannels}ch, in: ${this.inChannels}ch).`,
        ), { code: 'BOOT_TIMEOUT' }));
      }, READY_TIMEOUT_MS);

      this._port.once('ready', () => {
        // Nothing of ours should be running at this instant. If something is, it is a leftover
        // from a run that didn't get to shut down - and it is holding the audio device and the
        // port this boot is about to ask for. Kill it here rather than letting scsynth fail with
        // "address in use" and telling the user to run pkill (see orphans.js).
        const reaped = reapOrphanedEngine({ file: this._pidfile });
        if (reaped.length) {
          // eslint-disable-next-line no-console
          console.warn(`[poptart] killed leftover engine processes from an earlier run: ${reaped.join(', ')}`);
        }
        // poptart's own UGen (the keylock) must be in the SC Extensions folder
        // before sclang compiles its class library, which it does on the way up.
        // Decided from this.sclangPath - the binary actually about to be spawned - and not by
        // re-resolving: an explicit sclangPath passed to the constructor can differ from what
        // resolution would pick, and the extension has to land where THAT sclang will look.
        const ext = ensurePoptartExtension({
          extensionsDir: isPrivateSclang(this.sclangPath) ? privateExtensionsDir() : userExtensionsDir(),
        });
        if (ext.skipped) {
          // eslint-disable-next-line no-console
          console.warn(`[poptart] keylock UGen not installed (${ext.skipped}); decks fall back to the SOLA keylock`);
        } else if (ext.installed.length) {
          // eslint-disable-next-line no-console
          console.log(`[poptart] installed SC extension: ${ext.installed.join(', ')}`);
        }
        // poptart's own synths and effects (native/devices/). Independent of the keylock:
        // without it, `synth("Plaits")` warns in the engine log and that slot stays silent,
        // while everything else about the engine is unaffected.
        const devices = ensureDeviceExtension({
          extensionsDir: isPrivateSclang(this.sclangPath) ? privateExtensionsDir() : userExtensionsDir(),
        });
        if (devices.skipped) {
          // eslint-disable-next-line no-console
          console.warn(`[poptart] poptart's own devices not installed (${devices.skipped}); synth("Plaits") and the other built-in devices will not sound`);
        } else if (devices.installed.length) {
          // eslint-disable-next-line no-console
          console.log(`[poptart] installed SC extension: ${devices.installed.join(', ')}`);
        }
        // With the private copy, sclang is handed a generated class-library config (-l) that
        // excludes the default paths, so it compiles our class library and our Extensions and
        // nothing of the machine's. Written here rather than at install time so it always
        // describes where the files are right now. scsynth's matching plugin path rides along
        // in the environment for poptart.scd to apply (see POPTART_UGEN_PLUGINS there).
        let confArgs = [];
        let ugenPluginsPath = null;
        if (isPrivateSclang(this.sclangPath)) {
          try {
            confArgs = ['-l', writeSclangConf()];
            ugenPluginsPath = privateUgenPluginsPath();
          } catch (err) {
            // Booting the private sclang against the machine's default config would silently
            // reintroduce everything the private copy exists to avoid, so this is fatal rather
            // than a degraded boot.
            fail(new Error(`could not write the private SuperCollider config: ${err.message}`));
            return;
          }
        }
        // Everything about the plugin scan is settled here, before anything is spawned: which
        // folders it will walk, which entries would crash it (a file with a plugin extension
        // that isn't a binary this machine can load takes scsynth down with it - see
        // plugin-scan.js), what the last run died on, and how many plugins are out there. The
        // engine script is then handed the result rather than working the folders out again.
        const scan = preparePluginScan();
        this._stopping = false;
        this._journalFile = scan.journalFile;
        this._scan.total = scan.plugins.length;
        for (const line of scanWarnings(scan)) {
          // eslint-disable-next-line no-console
          console.warn(`[poptart] ${line}`);
        }
        // One file per run, rotated, so the afternoon after a crash starts with the log instead
        // of with "can you paste your terminal".
        this._log = openEngineLog();
        this._log.note(
          `engine starting - device: ${this.outDevice ?? 'system default'}, sr: ${sampleRate}, block: ${bufferSize}, ` +
            `sclang: ${this.sclangPath}`,
        );
        this._log.note(
          `plugin scan: ${scan.plugins.length} candidate(s) in ${scan.dirs.join(', ') || '(no plugin folders found)'}` +
            (scan.exclude.length ? `, ${scan.exclude.length} excluded` : ''),
        );
        for (const line of scanWarnings(scan)) this._log.note(line);

        this._sclangProcess = spawn(
          this.sclangPath,
          // -u makes sclang listen for our commands on scPort (its default 57120 would clash
          // with a user's own running SC session anyway).
          [...confArgs, '-u', String(this.scPort), SC_SCRIPT_PATH],
          {
            env: {
              ...process.env,
              ...(ugenPluginsPath ? { POPTART_UGEN_PLUGINS: ugenPluginsPath.join(path.delimiter) } : {}),
              POPTART_NODE_PORT: String(this.nodePort),
              POPTART_HOTKEY_PORT: String(this.nodePort), // read by VSTPlugin's editor windows (see onHotkey)
              POPTART_OSC_IN_PORT: String(this.oscInPort),
              POPTART_SAMPLE_RATE: String(sampleRate),
              POPTART_BLOCK_SIZE: String(bufferSize),
              ...(this.outDevice ? { POPTART_OUT_DEVICE: String(this.outDevice) } : {}),
              POPTART_OUT_CHANNELS: String(this.outChannels),
              POPTART_PLAY_CHANNELS: String(this.playChannels),
              POPTART_IN_CHANNELS: String(this.inChannels),
              ...(this.cueOffset != null ? { POPTART_CUE_OFFSET: String(this.cueOffset) } : {}),
              // Resolved here, not in the .scd, so that what gets scanned and what got checked
              // for crashers are the same list by construction. Left alone when this side found
              // no plugin folders at all: the engine script then falls back to VSTPlugin's own
              // defaults exactly as before, so a location poptart doesn't know about can only
              // cost the pre-check and the progress count, never the plugins themselves.
              ...(scan.dirs.length ? { POPTART_VST_DIRS: joinPathList(scan.dirs) } : {}),
              POPTART_VST_EXCLUDE: joinPathList(scan.exclude),
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );

        // Written down the instant it exists, not at /poptart/ready with scsynth's. Everything
        // between the two is sclang's boot - compiling the class library, then the plugin scan -
        // and that is a long time to be unreapable. A run killed in that window (a watcher
        // restarting the server, a crash, a SIGKILL that runs no shutdown handler) leaves an
        // sclang whose pid was never recorded, so no later boot can know to reap it, and they
        // accumulate one per restart. Recorded here, the worst case is one orphan until the next
        // start, which is what the pidfile is for. scsynth is not ours to record yet: sclang
        // boots it, and reports its pid with the ready.
        recordEnginePids({ sclang: this._sclangProcess.pid ?? null, scsynth: null }, { file: this._pidfile });

        // Forward sclang's output (prefixed) rather than letting it accumulate: an unread pipe
        // fills its OS buffer and then blocks sclang mid-print - and scan/load logs are the
        // main debugging surface for plugin problems anyway.
        this._sclangProcess.stdout.on('data', (d) => {
          logBoot(d);
          // Nothing more is coming: sclang is idle at its prompt. Fail now, not in a minute.
          if (!settled && ENGINE_SCRIPT_UNREADABLE.test(bootLog)) {
            fail(bootFailure("sclang started but could not read poptart's engine script."));
          }
          this._scan.feed(d); // raw, not clarified - the progress parser reads VSTPlugin's own wording
          this._log?.write(String(d));
          this._watchServerDeath(String(d));
          process.stdout.write(`[sclang] ${clarifySclangLine(d)}`);
        });
        this._sclangProcess.stderr.on('data', (d) => {
          logBoot(d);
          this._scan.feed(d);
          this._log?.write(String(d));
          process.stderr.write(`[sclang] ${clarifySclangLine(d)}`);
        });

        this._sclangProcess.on('error', (err) => {
          const hint =
            err.code === 'ENOENT'
              ? " - couldn't find sclang. Install SuperCollider, or set POPTART_SCLANG to the sclang binary's full path."
              : '';
          fail(new Error(`failed to spawn '${this.sclangPath}': ${err.message}${hint}`));
        });
        this._sclangProcess.on('exit', (code) => {
          this._watchServerDeath(`Server exited (sclang exited with code ${code})`);
          this._log?.note(`sclang exited (code ${code})`);
          this._log?.close();
          this._log = null;
          // Dying before ready is a boot failure - reject now with the log's diagnosis instead
          // of leaving the user staring at a 60s timeout.
          if (!settled) {
            fail(bootFailure(`sclang exited (code ${code}) before the engine finished booting.`));
            return;
          }
          if (code !== 0 && code !== null) {
            // eslint-disable-next-line no-console
            console.error(`[poptart] sclang exited with code ${code}`);
          }
        });

        const onReady = (msg) => {
          if (msg.address === '/poptart/ready') {
            settled = true;
            clearTimeout(readyTimer);
            this._port.off('message', onReady);
            // sclang sends scsynth's pid along with the ready. Remember it, and write both pids
            // down: this run kills scsynth with it if sclang dies without taking it along, and
            // the NEXT run reaps whatever this one leaves behind if it never reaches stop().
            const pid = Number(msg.args?.[0]?.value ?? msg.args?.[0]);
            this._scsynthPid = Number.isInteger(pid) && pid > 1 ? pid : null;
            recordEnginePids({ sclang: this._sclangProcess?.pid ?? null, scsynth: this._scsynthPid }, { file: this._pidfile });
            resolve();
          }
        };
        this._port.on('message', onReady);
      });

      this._port.open();
    });
  }

  // Asks sclang to shut down cleanly - which also quits scsynth (see the .scd's quit handler;
  // an orphaned scsynth would keep the audio device and its port wedged for the next start,
  // e.g. across an output-device change) - escalating to SIGKILL if it doesn't exit in time.
  // Await it before starting a replacement engine.
  async stop() {
    this._views.reset(); // the taps go with the server
    if (this.engineMode === 'node') return stopNodeEngine(this);
    // From here on, a server that exits did so because we asked. Clearing the journal matters as
    // much as the flag: an interrupted scan's last probe is innocent, and leaving it recorded
    // would skip a perfectly good plugin on the next start.
    this._stopping = true;
    if (this._journalFile) noteProbe(null, { file: this._journalFile });
    if (this._sclangProcess) {
      const proc = this._sclangProcess;
      this._sclangProcess = null;
      try {
        this._send('/poptart/quit', []);
      } catch {
        // port already gone - fall through to the kill path
      }
      await new Promise((resolve) => {
        if (proc.exitCode != null) return resolve();
        // Resolve at the SIGKILL too, not only on 'exit': a process that never spawned (ENOENT)
        // never emits 'exit', and this promise must not hang on it.
        const killTimer = setTimeout(() => {
          proc.kill('SIGKILL');
          resolve();
        }, 5000);
        proc.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
    // sclang is gone; scsynth should have gone with it. When it hasn't, sclang either got
    // SIGKILLed above or gave up waiting on a scsynth wedged in CoreAudio - which is exactly what
    // an audio device disappearing mid-session does. Either way what's left holds the device and
    // UDP 57110, and leaving it there is what makes the NEXT boot fail (see orphans.js).
    if (this._scsynthPid != null) {
      const pid = this._scsynthPid;
      this._scsynthPid = null;
      // Awaited to the end of the process, not just the signal: stop()'s promise is "the next
      // engine start can open the device", and a killed scsynth holds it until it is gone.
      const { killed, gone } = await killAndAwaitExit(pid);
      if (killed) {
        // eslint-disable-next-line no-console
        console.warn(`[poptart] scsynth (pid ${pid}) outlived sclang - killed it so the next engine start can open the audio device`);
      }
      // eslint-disable-next-line no-console
      if (!gone) console.warn(`[poptart] scsynth (pid ${pid}) is still exiting after a kill - the next engine start may find the audio device busy`);
    }
    // The Bonjour announcement withdraws when its dns-sd exits; the next sclang opens the port
    // afresh and announces again.
    if (this._oscAd) {
      this._oscAd.stop();
      this._oscAd = null;
    }
    clearEnginePids({ file: this._pidfile });
    this._direct.stop();
    // Normally closed by sclang's exit handler; a spawn that failed outright never emits one.
    this._log?.close();
    this._log = null;
    if (this._port) {
      this._port.close();
      this._port = null;
    }
    // The analysis worker is deliberately NOT torn down here. It is one process-wide singleton
    // shared by every engine instance (a restart builds a fresh OscEngine - see web-app's
    // loadEngine), so stopping this engine must not cancel work the next one queued; it unrefs
    // itself while idle, so it never holds the process open either.
  }

  // Node's own wall clock is the scheduling authority (Scheduler computes lookahead deadlines
  // against this); the .scd side converts an incoming absolute target time into a
  // latency-from-now value for Server#sendBundle. See ARCHITECTURE.md's system-overview section.
  getTime() {
    return Date.now() / 1000;
  }

  // Mirrors the host tempo into every open VST as emulated DAW transport (VSTPlugin's
  // setTempo/setTransportPos), applied engine-side in a timestamped bundle at targetTime -
  // this is what makes plugin-internal synced LFOs/delays/arps follow setbpm instead of
  // assuming their own default 120. beatsPos is the song position in beats (4 per cycle,
  // matching setbpm's bpm = cps * 240 convention). Sent on every tempo change and as a
  // periodic re-sync (see web-app server.js), so the plugins' self-advanced transport can't
  // drift against the pattern grid. The same message re-anchors sclang's mirror of the host
  // clock, which MIDI clock out ticks from: `playing` says whether
  // the transport runs (a paused one is frozen at 0 and must not pull the mirror back there),
  // `event` what just happened to it - 'sync' (a tempo change or the periodic re-sync),
  // 'start', 'stop', or 'rebase' (a running clock's phase moved) - which is what MIDI clock's
  // start/stop/locate messages are about.
  //
  // `scope` narrows which tracks' plugins hear it, for a deck running on a clock of its own
  // (see web-app's deckClocks): `{ except: [trackId...] }` is the host clock as ever, with those
  // tracks' plugins left alone; `{ only: [trackId...] }` is another clock's tempo and position
  // for just those tracks' plugins, and leaves sclang's mirror (and so MIDI clock) untouched.
  setTempo(bpm, beatsPos, targetTime, playing = true, event = 'sync', scope = null) {
    const args = [bpm, beatsPos, this._latency(targetTime), playing ? 1 : 0, String(event)];
    if (scope?.only) args.push('only', ...scope.only.map(String));
    else if (scope?.except?.length) args.push('except', ...scope.except.map(String));
    this._send('/poptart/setTempo', args);
  }

  // --- plugin discovery ---
  // Returns { plugins, crashed } like the old NativeEngine, for UI compatibility - `crashed`
  // will typically be empty now since VSTPlugin~'s own scanner (VSTPlugin.search) owns
  // crash/hang isolation instead of us.
  scanPlugins(extraPaths = []) {
    return this._request('/poptart/scanPlugins', [JSON.stringify(extraPaths)], SCAN_TIMEOUT_MS);
  }

  getKnownPlugins() {
    return this._request('/poptart/getKnownPlugins', []);
  }

  // --- track / chain management ---
  /**
   * @param {Record<string, number>} [initial] - channel-control values baked into the synth's
   * birth args (the performance mixer's "born silent"): a plain setParam sent while the track
   * is still being built sclang-side is dropped, so state a new track must wear from its very
   * first sample has to ride the creation itself. Idempotent per trackId (later calls no-op).
   */
  createTrack(trackId, initial) {
    const pairs = Object.entries(initial ?? {}).flatMap(([k, v]) => [k, v]);
    this._send('/poptart/createTrack', [trackId, ...pairs]);
  }
  /**
   * Destroy a track and everything it owns (plugins, modulators, routes, buses). Used by the
   * performance mixer's complete-mix/eject - NOT by the eval sweep, which keeps a dropped
   * label's track warm for its return.
   */
  destroyTrack(trackId) {
    for (const key of this._shapeKeys.keys()) if (key.startsWith(`${trackId}:`)) this._shapeKeys.delete(key);
    // The track's slots go with it, or a track rebuilt under the same name would resolve its
    // controls against whatever the last one had in its chain.
    for (const key of this._slotDevices.keys()) {
      if (key.startsWith(`${trackId}:`)) this._forgetDevice(key);
    }
    this._paramExprs.delete(trackId);
    this._fxSlots.delete(trackId);
    this._loopPlans.delete(trackId);
    this._loopSent.delete(trackId);
    this._send('/poptart/destroyTrack', [trackId]);
  }
  /**
   * Why `name` cannot go in `slot` (0 the instrument, 1.. an effect), as the line the console is
   * given, or null when it can. A name that is not one of poptart's own devices is a plugin's,
   * which only the engine can look up.
   */
  slotRefusal(name, slot) {
    const device = nativeDevice(name);
    if (!device) return null;
    if (slot === 0 && device.kind !== 'synth') return `[poptart] ${device.id} is an effect, not an instrument - use .fx("${device.id}")`;
    if (slot !== 0 && device.kind !== 'fx') return `[poptart] ${device.id} is an instrument, not an effect - use .synth("${device.id}")`;
    return null;
  }
  loadInstrument(trackId, pluginId) {
    const device = nativeDevice(pluginId);
    if (device) {
      // Refused, the slot is emptied rather than left holding the last evaluation's instrument:
      // the track plays what the code says, and here that is nothing.
      const refused = this.slotRefusal(pluginId, 0);
      if (refused) {
        this._warn(refused);
        this.unloadInstrument(trackId);
        return;
      }
      this._rememberDevice(`${trackId}:0`, device);
      this._send('/poptart/loadDevice', [trackId, 0, device.id, ...deviceParamArgs(device)]);
      return;
    }
    this._forgetDevice(`${trackId}:0`);
    this._send('/poptart/loadInstrument', [trackId, pluginId]);
  }
  loadEffect(trackId, pluginId, position = -1) {
    if (position >= 1) {
      if (!this._fxSlots.has(trackId)) this._fxSlots.set(trackId, new Set());
      this._fxSlots.get(trackId).add(position);
    }
    const device = nativeDevice(pluginId);
    if (device) {
      const refused = this.slotRefusal(pluginId, position >= 1 ? position : 1);
      if (refused) {
        this._warn(refused);
        if (position >= 1) this.unloadEffect(trackId, position);
        return;
      }
      // A position of -1 is "the next free slot", which only sclang knows: the scheduler names
      // the slot for every effect in a chain, so this is the hand-written case, and a control on
      // one of those resolves its argument as a plugin's would.
      if (position >= 0) this._rememberDevice(`${trackId}:${position}`, device);
      this._send('/poptart/loadDevice', [trackId, position, device.id, ...deviceParamArgs(device)]);
      if (this._loopPlans.has(trackId)) this._sendLoops(trackId);
      return;
    }
    if (position >= 0) this._forgetDevice(`${trackId}:${position}`);
    this._send('/poptart/loadEffect', [trackId, pluginId, position]);
    if (this._loopPlans.has(trackId)) this._sendLoops(trackId);
  }
  // Empties the instrument slot, so the track is silent. Engine-side no-op if it is already empty.
  unloadInstrument(trackId) {
    this._forgetDevice(`${trackId}:0`);
    this._send('/poptart/unloadInstrument', [trackId]);
  }
  // Empties an effect slot: re-bypasses it and closes the plugin (freeing its memory).
  // Engine-side no-op if the slot is already empty.
  unloadEffect(trackId, slot) {
    this._fxSlots.get(trackId)?.delete(slot);
    this._forgetDevice(`${trackId}:${slot}`);
    this._send('/poptart/unloadEffect', [trackId, slot]);
    if (this._loopPlans.has(trackId)) this._sendLoops(trackId);
  }

  /** A slot is filled by one of poptart's own devices: its controls start where it says they do. */
  _rememberDevice(key, device) {
    const was = this._slotDevices.get(key);
    this._slotDevices.set(key, device);
    // Reloading the same device in the same slot leaves its controls where they are: an
    // evaluation reloads every chain, and resetting to the defaults here would undo the
    // `.param()` calls of the very evaluation doing the reloading.
    if (was?.id === device.id) return;
    this._forgetLists(key);
    this._listEpochs.set(key, ++this._listEpoch);
    this._devicePositions.set(key, devicePositions(device));
    this._deviceDriven.delete(key);
    // A different device in the slot is a different set of controls, so whatever was loaded onto
    // the old one's is gone - which is the same rule the UGen follows (PoptartDevice.cpp's
    // install), and the two have to agree or a control would be pointed at a slot holding
    // nothing.
    for (const held of [...this._deviceFiles.keys()]) {
      if (held.startsWith(`${key}|`)) this._deviceFiles.delete(held);
    }
  }

  /** The slot is empty, or holds a plugin: nothing of the device it held is still true. */
  _forgetDevice(key) {
    this._slotDevices.delete(key);
    this._forgetLists(key);
    this._listEpochs.delete(key);
    this._devicePositions.delete(key);
    this._deviceDriven.delete(key);
    for (const held of this._deviceFiles.keys()) {
      if (held.startsWith(`${key}|`)) this._deviceFiles.delete(held);
    }
  }

  /**
   * What is in a slot and where its controls are, for a host that has to draw it - or null where
   * the slot holds a plugin, which has its own window and its own way of being asked.
   *
   * `positions` is every control of the device, by id, 0..1; `driven` names what is moving any
   * of them, so a window can draw that control as something it does not own.
   */
  /**
   * How late each slot of a track's chain is, in seconds, by slot index - the scheduler plays the
   * track's notes early by the sum (see the browser engine's slotLatencies, which this matches).
   * Only poptart's own devices declare one (`latencySec` in the catalog): a plugin is taken to be
   * on time, since VSTPlugin is not asked what it reports.
   */
  slotLatencies(trackId) {
    const out = [];
    const prefix = `${trackId}:`;
    for (const [key, device] of this._slotDevices) {
      if (!key.startsWith(prefix)) continue;
      const slot = Number(key.slice(prefix.length));
      if (Number.isInteger(slot) && slot >= 0) out[slot] = device.latencySec ?? 0;
    }
    return Array.from(out, (v) => v ?? 0);
  }

  /**
   * Lays a track's chain out: by a routing plan (pattern-core's route.mjs - the branches of
   * .split() and the bands of .bands()), or with none as the plain line of its `count` effects.
   * Every effect is a node of its own that this only moves and rewires (see route-desktop.js and
   * routeApply in poptart.scd), so the devices keep playing and keep their programs; a .bands()
   * crossover is the engine's own Crossover device, never one of the track's slots.
   */
  setRouting(trackId, plan, count = 0) {
    const device = internalDevice('Crossover');
    const spec = desktopRouting(plan, { count, crossover: device ? deviceParamArgs(device) : null });
    for (const line of spec.warnings) this._warnOnce(`routing:${trackId}:${line}`, `[poptart] track ${trackId}: ${line}`);
    if (!device && spec.steps.some((st) => st.k === 'xover')) {
      this._warnOnce('crossover-missing', '[poptart] this build of the device extension has no Crossover, so .bands() plays its bands silent');
    }
    const { warnings: _w, ...wire } = spec;
    this._send('/poptart/setRouting', [trackId, JSON.stringify(wire)]);
    if (plan?.returns) this._loopPlans.set(trackId, plan); else this._loopPlans.delete(trackId);
    this._sendLoops(trackId);
  }

  /**
   * Tells the engine how late the chain in each looped Delay's feedback loop is, from the devices
   * in it (the UGen adds its own block), and that a Delay whose loop has gone has none (-1). Sent
   * when it changes: on a new plan, and when a device opens into or leaves one of the track's slots.
   */
  _sendLoops(trackId) {
    const plan = this._loopPlans.get(trackId);
    const want = plan
      ? loopLatencies(plan, (p) => this._slotDevices.get(`${trackId}:${p}`)?.latencySec ?? 0)
      : {};
    const sent = this._loopSent.get(trackId) ?? new Map();
    for (const [slot, sec] of Object.entries(want)) {
      if (sent.get(Number(slot)) === sec) continue;
      sent.set(Number(slot), sec);
      this._send('/poptart/setRouting', [trackId, 'loop', Number(slot), sec]);
    }
    for (const slot of [...sent.keys()]) {
      if (slot in want) continue;
      sent.delete(slot);
      this._send('/poptart/setRouting', [trackId, 'loop', slot, -1]);
    }
    if (sent.size) this._loopSent.set(trackId, sent); else this._loopSent.delete(trackId);
  }

  /** The highest effect slot the track has filled. */
  effectSlots(trackId) {
    return Math.max(0, ...(this._fxSlots.get(trackId) ?? []));
  }

  /**
   * Resolves once every file named for one slot's device has been handed to it, or at once when
   * none is waiting - a file in a pack the server is still reading is loaded when the pack is in.
   * The browser engine's sampleSettled: a window drawing what it just pointed a control at waits
   * on this, or it draws the empty slot. Never rejects.
   */
  sampleSettled(trackId, slot) {
    const loading = this._deviceLoading.get(`${trackId}:${slot}`);
    return loading ? Promise.all([...loading]).then(() => null) : Promise.resolve(null);
  }

  deviceSlot(trackId, slot) {
    const key = `${trackId}:${slot}`;
    const device = this._slotDevices.get(key);
    if (!device) return null;
    // What has been loaded onto the controls that play a file, by the option slot it went into:
    // the name a window prints on that control, and what a `.param()` written from it says.
    const files = {};
    // And the drawn curves, by control and option slot, as the browser's engine keeps them for its figures.
    let shapes = null;
    // And where each loaded file is on disk, by option slot - { name, path, table } - for the
    // window's picture of it: the outline of a file played as audio, the frames of a table (the
    // browser's engine keeps those itself, as `waves` and `tables`).
    let sources = null;
    for (const [held, one] of this._deviceFiles) {
      if (!held.startsWith(`${key}|`)) continue;
      // Filed by control, or by the bank several controls share - in which case every one of them
      // can play what is in it, and every one lists it.
      const store = held.slice(key.length + 1);
      const controls = (device.params ?? []).filter((p) => (p.bank ?? p.id) === store).map((p) => p.id);
      for (const control of controls.length ? controls : [store]) {
        files[control] = {};
        for (const [ref, index] of one.byRef) files[control][index] = ref;
        // A named curve is filed under its name and its points; the window prints the name.
        for (const [name, index] of one.named ?? []) files[control][index] = name;
      }
      // By control, then slot, as the browser's engine keeps them.
      if (one.tables) for (const control of controls.length ? controls : [store]) shapes = { ...(shapes ?? {}), [control]: { ...one.tables } };
      for (const [ref, index] of one.byRef) {
        const at = one.paths?.get(index);
        if (at?.path) (sources ??= {})[index] = { name: ref, path: at.path, table: at.table };
      }
    }
    // The lists a pattern handed over, named as the browser names them - and the lists
    // themselves, by control and slot, for a figure tuned to one (the browser's deviceState too).
    let lists = null;
    for (const [held, one] of this._deviceLists) {
      if (!held.startsWith(`${key}|`)) continue;
      const control = held.slice(key.length + 1);
      files[control] = { ...(files[control] ?? {}) };
      for (const [index, label] of one.labels) files[control][index] = label;
      lists ??= {};
      lists[control] = {};
      for (const [ref, index] of one.byRef) lists[control][index] = ref === '' ? [] : ref.split(',').map(Number);
    }
    return {
      id: device.id,
      name: device.name ?? device.id,
      kind: device.kind,
      positions: { ...(this._devicePositions.get(key) ?? devicePositions(device)) },
      driven: Object.fromEntries(this._deviceDriven.get(key) ?? []),
      files,
      shapes,
      sources,
      lists,
    };
  }

  /** Something other than a `.param()` value is moving this control - or has stopped. */
  /**
   * One of poptart's own devices' controls, under its one name: the id. A control answers to its
   * id and its display name in any case (`.param("Record")`, the panel's `record`), and everything
   * downstream - the polled control's ramp, its modulators, what a release puts back - is keyed
   * by the name it is given. Two spellings of one control were two ramps, each mapping its own bus
   * onto the same control, and only the last one mapped was heard: a looper's Record touched in
   * its window stopped answering `.param("Record", ...)` for good. Any other name - a plugin's, an
   * expression's input, a name the device does not have - is left as it is.
   */
  _controlName(trackId, slotIndex, paramName) {
    if (EXPR_LEAF.test(String(paramName))) return paramName;
    const key = `${trackId}:${slotIndex}|${paramName}`;
    const device = this._slotDevices.get(`${trackId}:${slotIndex}`);
    // A clear can arrive after its slot was emptied (the evaluation that drops a `.fx()` unloads
    // it first): it is addressed by the spelling the driver was set under, or sclang never finds
    // the driver and it keeps running.
    if (!device) return this._controlNames.get(key) ?? paramName;
    const id = deviceParam(device, paramName)?.id ?? paramName;
    if (id !== paramName) this._controlNames.set(key, id);
    return id;
  }

  _noteDriver(trackId, slotIndex, paramName, by) {
    const key = `${trackId}:${slotIndex}`;
    const device = this._slotDevices.get(key);
    if (!device) return;
    const control = deviceParam(device, paramName);
    if (!control) return;
    if (by === null) {
      this._deviceDriven.get(key)?.delete(control.id);
      return;
    }
    if (!this._deviceDriven.has(key)) this._deviceDriven.set(key, new Map());
    this._deviceDriven.get(key).set(control.id, by);
  }
  getParams(trackId, slotIndex) {
    return this._request('/poptart/getParams', [trackId, slotIndex]);
  }

  // --- song decks ---
  // A full-length audio file played straight through on a DJ deck's track (see server.js's song
  // section). The engine holds one buffer + one persistent player synth per track; all musical
  // bookkeeping (position, quantized starts, end-of-file) is the caller's. `targetTime` on the
  // playback methods is on getTime()'s clock, like every other timestamped send.

  /** Load (replacing any previous song on the track). Resolves { frames, sampleRate, channels }. */
  songLoad(trackId, filePath) {
    this._direct.songLoading(trackId);
    return this._request('/poptart/songLoad', [trackId, filePath], SONG_LOAD_TIMEOUT_MS).then((info) => {
      this._direct.songLoaded(trackId, info);
      return info;
    });
  }

  /** Start (or restart) playback at posSec, at `rate` (1 = native). */
  songStart(trackId, posSec, rate = 1, targetTime = 0, warp = 0) {
    // warp = 1 spawns the keylock player (PoptartKeylock, or SOLA without the extension) instead of the repitch one;
    // restarting with the other flag at the current playhead is how keylock toggles mid-song.
    if (this._directOn && this._direct.songStart(trackId, posSec, rate, targetTime, warp ? 1 : 0)) return;
    this._direct.songStartedByLang(trackId);
    this._send('/poptart/songStart', [trackId, posSec, rate, this._latency(targetTime), warp ? 1 : 0]);
  }

  /** Set one player control: 'run' (0/1 = pause/resume), 'rate', 'amp'. */
  songSet(trackId, name, value, targetTime = 0) {
    if (this._directOn && this._direct.songSet(trackId, name, value, targetTime)) return;
    this._send('/poptart/songSet', [trackId, name, value, this._latency(targetTime)]);
  }

  /** Jump the playhead to posSec (click-free; no-op unless playing). */
  songSeek(trackId, posSec, targetTime = 0) {
    if (this._directOn && this._direct.songSeek(trackId, posSec, targetTime)) return;
    this._send('/poptart/songSeek', [trackId, posSec, this._latency(targetTime)]);
  }

  /** Stop playback (declicked). The song stays loaded for the next songStart. */
  songStop(trackId, targetTime = 0) {
    if (this._directOn && this._direct.songStop(trackId, targetTime)) return;
    this._send('/poptart/songStop', [trackId, this._latency(targetTime)]);
  }

  /** Unload the song and free its buffer. The track itself is destroyTrack's business. */
  songFree(trackId) {
    this._direct.songLoading(trackId);
    this._send('/poptart/songFree', [trackId]);
  }
  // Records the master bus to a WAV at `filePath` for `seconds`; resolves when done.
  record(filePath, seconds) {
    return this._request('/poptart/record', [filePath, seconds], (seconds + 5) * 1000);
  }

  // Tap one track's post-fader output for the recorder: while on, the engine streams its peak
  // level back through onRecLevel (what the editor's record panel draws) and the track is ready
  // to bounce. Idempotent; turning it off frees the tap and cancels any bounce still running.
  tapTrack(trackId, on) {
    this._send('/poptart/tapTrack', [trackId, on ? 1 : 0]);
  }

  // Global mixer monitoring: while on, the engine taps the given tracks (and the master bus) with
  // an analysis synth and streams per-track peak/RMS through onMixLevel plus per-band L/R
  // amplitudes through onMixSpec - what the editor's mixer modal draws. The band centers ride
  // along so the analyzer is built against MIX_BAND_FREQS (see there). `trackIds` is the set to
  // tap - the caller's playing tracks, re-sent whenever that set changes; a track named before it
  // exists is tapped when it appears. Every tapped track gets its own analyzer. Idempotent.
  /**
   * The editor's inline audio displays: arm a view tap on each of `list` - `[{ id, fft }]`, a track
   * id or '*' for the master, `fft` when a spectrum is drawn of it - and disarm the rest. Returns
   * `{ armed, over }`. See view-taps.js.
   */
  viewTaps(list) {
    return this._views.arm(list);
  }

  /** The latest frame of every armed view tap - see ViewTaps#read. */
  viewRead() {
    return this._views.read();
  }

  mixMeters(on, trackIds = []) {
    this._send('/poptart/mixMeters', [on ? 1 : 0, JSON.stringify(MIX_BAND_FREQS), JSON.stringify(trackIds)]);
  }

  // DJ deck meters: while on, one reader synth per deck streams the deck's summed PRE-FADER
  // level (post trim/EQ/filter - the cue tap's point) through onDeckLevel at ~20/sec, for the
  // mix strip's channel meters, and its low/mid/high energy through onDeckBands, which is what
  // colors a livecoded deck's waveform strip. Which tracks sum into which deck is the `mdeck`
  // birth arg (0 = A, 1 = B, -1 = neither); this only starts/stops the readers. Idempotent.
  deckMeters(on) {
    this._send('/poptart/deckMeters', [on ? 1 : 0]);
  }

  /**
   * The song's character (pattern-core's character.mjs): every knob as an absolute number -
   * { drift, spread, tracking, drive, tone, bump, wow, flutter, hiss, bits, rate } - or null for
   * off. The output keys are the engine's own Character device on the main output pair (see
   * \poptart_finish), there while any of them is on and gone when none is; the voice keys go on to
   * every open native synth, and to each as it opens (character[\setVoice] in poptart.scd,
   * E.setVoiceCharacter in engine/character.js). One message carries both halves.
   */
  setCharacter(settings) {
    const device = internalDevice('Character');
    const args = characterArgs(device, settings);
    if (!device && settings && (settings.drive > 0 || settings.tone < 20000 || settings.bump > 0 || settings.wow > 0
      || settings.flutter > 0 || settings.hiss > -120 || settings.bits < 24 || settings.rate < 48000)) {
      this._warnOnce('character-missing', '[poptart] this build of the device extension has no Character device, so character() leaves the output as it is');
    }
    this._send('/poptart/character', args);
  }

  // The headphone section (see \poptart_headphones): `level` the volume and `mix` cue (0) to
  // main mix (1), both 0..1. Inert on an engine booted without a cue pair.
  setHeadphones(level, mix) {
    const clamp = (v, d) => (Number.isFinite(Number(v)) ? Math.min(1, Math.max(0, Number(v))) : d);
    this._send('/poptart/headphones', [clamp(level, 1), clamp(mix, 0)]);
  }

  /** The band centers onMixSpec frames are measured at, lowest first. */
  mixBandFreqs() {
    return [...MIX_BAND_FREQS];
  }

  /** How many values each band contributes to an onMixSpec frame (see MIX_SPEC_VALUES_PER_BAND). */
  mixSpecStride() {
    return MIX_SPEC_VALUES_PER_BAND;
  }

  /**
   * Bounce one track to `filePath`. `startTime`/`stopTime` are absolute times on getTime()'s
   * clock - the same clock note events are scheduled against - so the window lands exactly where
   * the transport says it should. What lands on disk is the whole span between them, pre- and
   * post-roll included: it's the CALLER's job to have asked for a span wider than the wanted
   * window and to trim it (see wav.js's trimRecording, and web-app's track-record flow).
   * Resolves once the file is closed.
   */
  recordTrack(trackId, filePath, startTime, stopTime) {
    const untilStop = this._latency(stopTime);
    return this._request(
      '/poptart/recordTrack',
      [trackId, filePath, this._latency(startTime), untilStop],
      (untilStop + 15) * 1000, // the reply comes after the file is closed, half a second past stop
    );
  }
  showPluginEditor(trackId, slotIndex) {
    this._send('/poptart/showPluginEditor', [trackId, slotIndex]);
  }

  // "conf" (configure) capture: while on, the track's open plugins forward every parameter the
  // user moves in their own editor GUI as /poptart/paramAutomated (see onParamAutomated). Off by
  // default so idle plugin windows never chatter over OSC.
  setConfMode(trackId, on) {
    this._send('/poptart/setConfMode', [trackId, on ? 1 : 0]);
  }

  // --- plugin state (the synth("Serum 2", { state }) round-trip) ---
  // A state is VSTPlugin's own program-file format, and always travels between here and sclang as
  // a file - a Serum state is far beyond any UDP datagram.
  //
  // The string form is what the editor buffer carries (gzip+base64), so a patch describes its own
  // sound with nothing to resolve. The compression at both ends is asynchronous for the reason in
  // the gzip/gunzip comment at the top of this file: it shares an event loop with the scheduler.

  /** Restores a state from a file on disk. Fire-and-forget, like the other chain calls. */
  setPluginStateFile(trackId, slotIndex, stateFile) {
    this._direct.loadAnnounced(trackId, slotIndex, 0, this.getTime());
    this._send('/poptart/setPluginState', [trackId, slotIndex, stateFile]);
  }

  /**
   * How many whole programs have been loaded into one of poptart's own devices in a slot - a
   * preset, a `{ state }` - so a window open on it can tell its controls have all moved at once.
   */
  programCount(trackId, slotIndex) {
    return this._programs.get(`${trackId}:${slotIndex}`) ?? 0;
  }

  /** Captures the current full state of the plugin in a chain slot as an opaque string. */
  async getPluginState(trackId, slotIndex) {
    // One of poptart's own devices is captured here, from the record this half keeps of where
    // its controls are (see _devicePositions) - not from sclang, whose program is positions by
    // index and the desktop's alone. What comes out is the browser's format (deviceStateText),
    // so the same preset opens on either engine.
    const slot = this.deviceSlot(trackId, slotIndex);
    if (slot) return deviceStateText(this._slotDevices.get(`${trackId}:${slotIndex}`), slot.positions, slot.files);
    const reply = await this._request('/poptart/getPluginState', [trackId, slotIndex]);
    const data = await fsp.readFile(reply.path);
    await fsp.unlink(reply.path).catch(() => {}); // sclang's temp copy; already gone is fine
    return (await gzip(data)).toString('base64');
  }

  /**
   * Restores a state captured by getPluginState. Fire-and-forget like the other chain calls;
   * the .scd side waits for the slot's plugin to finish loading before applying.
   *
   * `targetTime` (optional, same clock as getTime()) is when the program should be IN the plugin -
   * that's what a patterned .preset("<a b>") needs, since a swap scheduled a lookahead early would
   * otherwise land a lookahead early. Omitted, it means now, which is what a `{ state }` restore
   * wants. The wait happens sclang-side: the latency has to be measured from the moment the
   * message is sent, and inflating and writing a megabyte program takes some of it.
   *
   * Decompressing off the loop makes this asynchronous, so two states landing on one slot in
   * quick succession (an eval while an earlier one is still inflating) could otherwise arrive
   * out of order and leave the plugin on the older program. `_stateSeq` drops any restore a newer
   * one has already superseded - before it is sent here, and after it, on the .scd side, where a
   * timestamped one waits for its onset.
   *
   * Returns a promise of how it ended: true once the plugin has the program (sclang says so, see
   * '/poptart/stateLanded'), false if it never will - superseded, cancelled, or failed. Until it
   * settles nobody knows which, and that is the point: the scheduler counts a program as loaded
   * from the moment it is sent, and this is the only thing that can tell it otherwise.
   */
  setPluginState(trackId, slotIndex, state, targetTime) {
    const key = `${trackId}|${slotIndex}`;
    const seq = (this._stateSeq.get(key) ?? 0) + 1;
    this._stateSeq.set(key, seq);
    this._settleState(key, false); // the restore this one supersedes will never land
    const landed = new Promise((resolve) => this._stateAcks.set(key, { seq, resolve }));
    this._sendPluginState(trackId, slotIndex, state, targetTime, key, seq);
    return landed;
  }

  // Answers the restore waiting on a slot, if there is one (and, given a seq, only that one).
  _settleState(key, ok, seq) {
    const ack = this._stateAcks.get(key);
    if (!ack || (seq != null && ack.seq !== seq)) return;
    this._stateAcks.delete(key);
    ack.resolve(ok);
  }

  _sendPluginState(trackId, slotIndex, state, targetTime, key, seq) {
    const superseded = () => this._stateSeq.get(key) !== seq;
    // The program takes real time to reach sclang - resolving the handle, inflating and writing
    // the file below are all async - but the notes at the swap's onset go out synchronously the
    // moment the scheduler emits them, on this same stack. So announce the load NOW: a tiny
    // message carrying no program, just "a load with this seq is coming at this time", so the
    // note handlers already know to hold the notes at the onset when they arrive (see waitForLoad
    // in poptart.scd). Without it the '/poptart/setPluginState' below always loses the race and
    // the note at the swap is bundled through the load that then wipes it.
    //
    // Sent for IMMEDIATE restores too (targetTime == null - the initial push of a loaded song's
    // pinned states), not just timestamped swaps: the program still only follows after the async
    // inflate+write below, and on a cold-opening plugin the notes that arrive in that window
    // would sound the INIT preset until it lands. Latency 0: the hold starts now, and the cold
    // path in poptart.scd keeps it up (and then drops the missed notes) until the program is in.
    this._direct.loadAnnounced(trackId, slotIndex, seq, targetTime == null ? this.getTime() : targetTime);
    this._send('/poptart/statePending', [trackId, slotIndex, targetTime == null ? 0 : this._latency(targetTime), seq]);
    const device = this._slotDevices.get(`${trackId}:${slotIndex}`);
    const work = (async () => {
      const read = device ? await this._readDeviceState(device, String(state), trackId, slotIndex) : null;
      const data = device
        ? read && Buffer.from(JSON.stringify({ device: device.id, params: read.positions }), 'utf8')
        : await this._inflateState(String(state), trackId, slotIndex);
      if (superseded()) return;
      if (!data) {
        // The announce above opened a note-hold window, and a state that turns out to be
        // garbage (or a handle the store doesn't have) means no program will ever close it -
        // on a cold-opening plugin the notes would sit held for the whole failsafe. Cancel
        // releases them; the plugin keeps sounding as it is, which is all a bad state gets.
        this.cancelPluginState(trackId, slotIndex);
        return;
      }
      const stateFile = path.join(os.tmpdir(), `poptart-state-${trackId}-${slotIndex}-${Date.now()}.fxp`);
      await fsp.writeFile(stateFile, data);
      if (superseded()) return;
      const latency = targetTime == null ? 0 : this._latency(targetTime);
      // `seq` travels on so the WAIT is cancellable too. A scheduled swap is sent up to a lookahead
      // early and sits on sclang's clock until its onset; anything that changes what the slot should
      // be holding in the meantime - the editor taking a hold, a re-eval, a faster swap - has to be
      // able to drop it, or the older program lands on top of the newer one. Superseding it here
      // only covers the part before it is sent.
      this._send('/poptart/setPluginState', [trackId, slotIndex, stateFile, latency, seq]);
      if (read) {
        // The record follows the preset, so a window opened on it and the next capture both
        // start from what it set. Then the files, through the path `.param("sample", ...)`
        // takes, after the program so the control ends on the slot its file landed in.
        const held = this._devicePositions.get(`${trackId}:${slotIndex}`);
        if (held) Object.assign(held, read.positions);
        this._programs.set(`${trackId}:${slotIndex}`, (this._programs.get(`${trackId}:${slotIndex}`) ?? 0) + 1);
        // A state holds no lists (they are the pattern's, `saved: false`): the scheduler hands the
        // device its lists again, whatever it last sent (see listParams).
        if (this._slotDevices.has(`${trackId}:${slotIndex}`)) this._listEpochs.set(`${trackId}:${slotIndex}`, ++this._listEpoch);
        for (const [id, ref] of Object.entries(read.files)) {
          // A drawn curve is filed the same way as a file, under what `.param()` would say.
          const control = deviceParam(device, id);
          if (control?.takes === 'shape') this._loadDeviceShape(trackId, slotIndex, device, control, ref, targetTime);
          else this._loadDeviceSample(trackId, slotIndex, device, control, ref, targetTime);
        }
      }
    })().catch((e) => {
      this._warnOnce(`state-write:${trackId}:${slotIndex}`, `[poptart] could not restore plugin state for ${trackId}/slot ${slotIndex}: ${e.message ?? e}`);
      if (!superseded()) this.cancelPluginState(trackId, slotIndex); // release the announced hold (see above)
    }).finally(() => this._stateWork.delete(work));
    this._stateWork.add(work);
  }

  // Resolves once every restore that was inflating or writing has either gone out or been
  // dropped - including any started while waiting. The pipeline above is fire-and-forget by
  // design (the scheduler never awaits it), which left "has it been sent yet?" answerable only by
  // sleeping and hoping; the unit tests did exactly that, with a fixed 50ms, and lost the race on
  // a slow machine. This is the signal to wait on instead of a clock.
  async _stateIdle() {
    while (this._stateWork.size) await Promise.all([...this._stateWork]);
  }

  /**
   * Drops any state restore for a slot that hasn't landed yet. A patterned swap is sent up to a
   * lookahead early and then sits on sclang's clock waiting for its onset (see setPluginState), so
   * "stop changing this plugin's program" has to reach the ones already in flight - otherwise
   * taking a plugin over by hand still gets one more swap in your face a moment later. Raising the
   * sequence supersedes them at both ends: here, anything still inflating; there, anything still
   * waiting. Nothing is loaded in their place - the plugin keeps sounding exactly as it is.
   */
  cancelPluginState(trackId, slotIndex) {
    const key = `${trackId}|${slotIndex}`;
    const seq = (this._stateSeq.get(key) ?? 0) + 1;
    this._stateSeq.set(key, seq);
    this._settleState(key, false);
    this._direct.loadCancelled(trackId, slotIndex);
    this._send('/poptart/cancelPluginState', [trackId, slotIndex, seq]);
  }

  /**
   * Teaches the engine how to look a "@id" state handle up. `fn` is (id) => Promise<string|null>,
   * the string being the captured state the handle stands for.
   */
  setStateResolver(fn) {
    this._stateResolver = typeof fn === 'function' ? fn : null;
  }

  // Un-gzips a captured state, remembering the last few. A patterned .preset() comes back around
  // to the same handful of programs every cycle, and re-inflating a couple of megabytes each time
  // is the one avoidable cost in a swap. Small and fixed rather than clever: the cache holds whole
  // programs, so its ceiling matters more than its hit rate.
  /**
   * A captured state for one of poptart's own devices, read for that device (readDeviceState), or
   * null with a warning when it is not one.
   *
   * Not _inflateState: a device's state is the browser's - base64 of plain JSON - and a plugin's
   * is gzipped, so this takes either (and JSON typed out by hand, as the browser does), where a
   * plugin path that took plain bytes would hand a VST garbage. Small enough to read every time.
   */
  async _readDeviceState(device, state, trackId, slotIndex) {
    let text = state.trim();
    if (text.startsWith('@')) {
      text = this._stateResolver ? await this._stateResolver(text.slice(1)) : null;
      if (text == null) {
        this._warnOnce(`state:${trackId}:${slotIndex}`,
          `[poptart] device state ${state} for ${trackId}/slot ${slotIndex} isn't in the store - leaving ${device.id} as it is`);
        return null;
      }
      text = String(text).trim();
    }
    let doc = null;
    try {
      if (text.startsWith('{')) doc = JSON.parse(text);
      else {
        let bytes = Buffer.from(text, 'base64');
        if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);
        doc = JSON.parse(bytes.toString('utf8'));
      }
    } catch { /* reported below, with the other ways of not being a state */ }
    const read = readDeviceState(device, doc);
    if (!read) {
      this._warnOnce(`state:${trackId}:${slotIndex}`,
        `[poptart] the state for ${trackId}/slot ${slotIndex} is not a ${device.id} state - leaving it as it is`);
    }
    return read;
  }

  async _inflateState(state, trackId, slotIndex) {
    // Cached under whatever the code said - a handle is a shorter key for the same program, and
    // the same handle every cycle, which is exactly what this cache is for.
    const hit = this._stateCache.get(state);
    if (hit) {
      this._stateCache.delete(state); // re-insert so the map's order is least-recently-used first
      this._stateCache.set(state, hit);
      return hit;
    }
    let program = state;
    if (state.startsWith('@')) {
      program = this._stateResolver ? await this._stateResolver(state.slice(1)) : null;
      if (program == null) {
        this._warnOnce(
          `state:${trackId}:${slotIndex}`,
          `[poptart] plugin state ${state} for ${trackId}/slot ${slotIndex} isn't in the store - leaving the plugin as it is`,
        );
        return null;
      }
    }
    let data;
    try {
      data = await gunzip(Buffer.from(program, 'base64'));
    } catch (e) {
      this._warnOnce(`state:${trackId}:${slotIndex}`, `[poptart] plugin state for ${trackId}/slot ${slotIndex} is not a valid captured state string (${e.message}) - ignoring`);
      return null;
    }
    this._stateCache.set(state, data);
    while (this._stateCache.size > STATE_CACHE_ENTRIES) {
      this._stateCache.delete(this._stateCache.keys().next().value);
    }
    return data;
  }

  // --- sampler ---

  _warnOnce(key, message) {
    if (this._warned.has(key)) return;
    this._warned.add(key);
    this._warn(message);
  }

  _warn(message) {
    // eslint-disable-next-line no-console
    console.warn(message);
    this.warn?.(message);
  }

  /**
   * The named packs (sp()) the host knows about, wholesale: { id: [entries] }. A pack whose entries
   * changed is dropped from the loaded cache so its next event reloads it with the new files; one
   * whose entries are the same keeps its buffers (this is called after every evaluation, and
   * reloading every pack each time would be a beat of silence per eval). A name no longer in
   * `defs` is forgotten, and any buffers it held are released on the next load of that ref.
   */
  defineSamplePacks(defs) {
    const next = new Map(Object.entries(defs ?? {}).map(([id, entries]) => [String(id), (entries ?? []).map((e) => String(e))]));
    for (const [id, entries] of next) {
      const had = this._namedPacks.get(id);
      if (had && had.length === entries.length && had.every((e, i) => e === entries[i])) continue;
      this._namedPacks.set(id, entries);
      this._packs.delete(`sp:${id}`); // the next event loads the new list
      this._warned.delete(`source:sp:${id}`); // ...and may warn afresh if it is still empty
    }
    for (const id of [...this._namedPacks.keys()]) {
      if (next.has(id)) continue;
      this._namedPacks.delete(id);
      this._packs.delete(`sp:${id}`);
      this._warned.delete(`source:sp:${id}`);
    }
  }

  /**
   * A pack whose files changed on the host's side (a file added to the `files` list): its loaded
   * cache and every "pack:file" source in it are dropped, so the next event loads the new list.
   */
  forgetSamplePack(name) {
    const pack = String(name);
    for (const ref of [...this._packs.keys()]) {
      if (ref !== pack && !ref.startsWith(`${pack}:`)) continue;
      this._packs.delete(ref);
      this._warned.delete(`source:${ref}`);
    }
  }

  /**
   * The pack `.bank()` makes of a pack name: s("bd").bank("808") plays the pack "808_bd". A bank
   * this machine has no pack for warns once and plays the pack the pattern named, so a pattern
   * written for a bank the browser build downloads still plays here. Only a plain pack name takes
   * a bank; a named pack, a file or a recording is played as written.
   */
  _bankRef(ref, bank) {
    const name = String(bank ?? '').trim();
    if (!name || ref.includes(':')) return ref;
    const banked = `${name}_${ref}`;
    if (this._warned.has(`bank:${banked}`)) return ref; // looked once and it was not there, as a missing pack stays missing
    const known = this._packs.get(banked);
    if (known ? known.status !== 'error' : listPackFiles(banked)) return banked;
    this._warnOnce(`bank:${banked}`, `[poptart] .bank(${JSON.stringify(name)}): there is no "${banked}" pack in ${samplesRoot()} - playing "${ref}"`);
    return ref;
  }

  /**
   * What a sampler source ref names on disk. A ref is the mini-notation value with a namespace in
   * front: a bare name is a PACK (s("bd") - a folder, addressed further by index), "sp:<id>" is a
   * NAMED pack (sp("kit") - a hand-picked list of files the host pushed via defineSamplePacks,
   * also addressed by index), "file:<rel>" is one exact file under the samples root (se()),
   * "rec:<name>" is one bounce from the recordings folder (sr()), "say:<voice:text>" one spoken
   * phrase (say(), see tts.js). All five come back as a plain list of paths, so everything
   * downstream - the buffer load, slices, begin/end, fit - is identical for all of them; a one-file
   * source is just a pack of one, whose index wraps to 0. Speech nobody has rendered yet comes back
   * as `render`, a promise of its one path, instead.
   */
  _resolveSource(ref) {
    // One file of a pack by its name (s("files:loop.wav")): a source of one, looked for again on
    // a miss, since the file may be added to the pack after the pattern that names it.
    const named = splitPackFileRef(ref);
    if (named) {
      const whole = this._resolveSource(named.pack);
      const file = pickPackFile(whole.paths, named.want);
      return { paths: file ? [file] : null, what: `"${named.want}" in ${whole.what}`, where: whole.where, stable: false };
    }
    if (ref.startsWith('say:')) {
      const value = ref.slice(4);
      const { voice, text } = parseSpeech(value);
      const what = `speech "${text}"${voice ? ` (voice ${voice})` : ''}`;
      voiceInstalled(voice).then((ok) => {
        if (!ok) this._warnOnce(`voice:${voice}`, `[poptart] say(): no voice called "${voice}" is installed - speaking with the default voice`);
      });
      const file = cachedSpeech(value);
      if (file) return { paths: [file], what, where: speechRoot(), stable: false };
      return { paths: null, render: renderSpeech(value).then((f) => [f]), what, where: speechRoot(), stable: false };
    }
    if (ref.startsWith('sp:')) {
      const id = ref.slice(3);
      const entries = this._namedPacks.get(id);
      if (!entries) return { paths: null, what: `named pack "${id}"`, where: 'a _pack("…") definition in the buffer or prebake', stable: false };
      if (!entries.length) return { paths: null, what: `named pack "${id}"`, where: 'its definition - it has no files yet; pick some in the pack panel', stable: false };
      return { paths: expandPackEntries(entries), what: `named pack "${id}"`, where: entries.join(', '), stable: false };
    }
    if (ref.startsWith('file:')) {
      const rel = ref.slice(5);
      const file = resolveSampleFile(rel);
      return { paths: file ? [file] : null, what: `sample file "${rel}"`, where: samplesRoot(), stable: false };
    }
    if (ref.startsWith('rec:')) {
      const name = ref.slice(4);
      const file = resolveRecording(name);
      return { paths: file ? [file] : null, what: `recording "${name}"`, where: recordingsRoot(), stable: false };
    }
    return { paths: listPackFiles(ref), what: `sample pack "${ref}"`, where: `${samplesRoot()}/${ref}`, stable: true };
  }

  // Kicks off (once) the async load of a source: enumerate its files, have sclang read them into
  // buffers, then analyze WAVs for transient slices. Events that arrive while it's still loading
  // are dropped - a beat of silence on first eval, then everything plays.
  //
  // A failed PACK stays failed (a missing folder doesn't appear mid-session), but a failed exact
  // file or recording is retried on a timer: `sr("bass")` is routinely evaluated before the bounce
  // that creates bass.wav exists, and caching that miss forever would mean the recording never
  // plays until the next restart. The retry is throttled so a miss costs one filesystem look per
  // couple of seconds rather than one per event, and _warnOnce keeps the console quiet either way.
  _ensurePack(ref) {
    const entry0 = this._packs.get(ref);
    if (entry0) {
      const retryable = entry0.status === 'error' && !entry0.stable;
      if (!retryable || Date.now() - (entry0.triedAt ?? 0) < MISSING_SOURCE_RETRY_MS) return entry0;
      this._packs.delete(ref); // fall through and look again
    }
    const entry = { status: 'loading', files: [], stable: true, triedAt: Date.now() };
    this._packs.set(ref, entry);

    const { paths, render, what, where, stable } = this._resolveSource(ref);
    entry.stable = stable;
    if (render) {
      render
        .then((rendered) => this._loadPackFiles(ref, entry, rendered, what))
        .catch((err) => {
          // Not retried: an unknown voice or a machine without `say` stays that way, and a retry
          // would be a fresh spawn every couple of seconds for as long as the pattern plays.
          entry.status = 'error';
          entry.stable = true;
          this._dropWaiting(entry);
          this._warnOnce(`source:${ref}`, `[poptart] ${what} could not be rendered: ${err.message}`);
        });
      return entry;
    }
    if (!paths || paths.length === 0) {
      entry.status = 'error';
      this._warnOnce(`source:${ref}`, `[poptart] ${what} not found (looked in ${where})`);
      return entry;
    }
    this._loadPackFiles(ref, entry, paths, what);
    return entry;
  }

  // The second half of _ensurePack: have sclang read a source's files into buffers.
  _loadPackFiles(ref, entry, paths, what) {

    // The paths JSON can be far bigger than one UDP datagram (macOS caps sends at ~9KB and a
    // 700-file pack is ~70KB), so mirror the .scd's replyOk temp-file scheme in this direction
    // too: send only a file path, sclang reads and deletes the file.
    const pathsFile = path.join(os.tmpdir(), `poptart-pack-${ref.replace(/[^\w-]/g, '_')}-${Date.now()}.json`);
    fs.writeFileSync(pathsFile, JSON.stringify(paths));
    this._request('/poptart/loadSamplePack', [ref, pathsFile], PACK_LOAD_TIMEOUT_MS)
      .then((metas) => {
        entry.files = metas.map((m, i) => ({
          path: paths[i],
          duration: m.sampleRate > 0 ? m.frames / m.sampleRate : 0,
          channels: m.channels,
          bufnum: Number.isInteger(m.bufnum) ? m.bufnum : null, // for the direct path's voices
          // `slices` is deliberately absent: transient analysis reads the whole file, so it waits
          // until a .slice() actually asks for that one file (_slicesFor). Analyzing the pack
          // here is what used to stall the scheduler for seconds on a big break folder, and most
          // packs are never sliced at all.
        }));
        entry.status = 'ready';
        // Whoever asked for one of these files before the pack was in. A device sample is the
        // one caller that cannot just be dropped and retried on the next event: `.param("sample",
        // "break:2")` is a setting rather than a stream of notes, and a dropped one would leave
        // the device silent until something touched that line again.
        const waiting = entry.waiting ?? [];
        entry.waiting = null;
        entry.failed = null;
        // eslint-disable-next-line no-console
        console.log(`[poptart] ${what}: ${entry.files.length} file(s) loaded`);
        for (const fn of waiting) {
          try {
            fn();
          } catch (err) {
            this._warnOnce(`pack-waiter:${ref}`, `[poptart] ${what}: ${err.message}`);
          }
        }
      })
      .catch((err) => {
        entry.status = 'error';
        this._dropWaiting(entry);
        this._warnOnce(`source:${ref}`, `[poptart] ${what} failed to load: ${err.message}`);
      });
  }

  /** A pack that will not load: whoever was waiting on it stops waiting. */
  _dropWaiting(entry) {
    const failed = entry.failed ?? [];
    entry.waiting = null;
    entry.failed = null;
    for (const done of failed) done();
  }

  /**
   * A file's transient slice points, analyzed on first ask. Returns undefined while the analysis
   * is still running - the caller skips the event rather than guessing a window, the same way an
   * event arriving during the pack's own load is dropped. Detection runs on a worker thread
   * (analysis.js), so a long file can't cost the scheduler a tick.
   */
  _slicesFor(file) {
    if (file.slices !== undefined) return file.slices; // an array, or null for "there are none"
    if (!file.slicesJob) {
      file.slicesJob = analyzeSlices(file.path)
        .then((slices) => {
          file.slices = slices;
        })
        .catch((err) => {
          // Record the failure as "no slices" rather than leaving it undefined, or every
          // subsequent event would queue the analysis again and the sound would never play.
          file.slices = null;
          this._warnOnce(`slices:${file.path}`, `[poptart] .slice(): could not analyze ${file.path} (${err.message ?? err}) - playing the whole sample`);
        });
    }
    return undefined;
  }

  /**
   * One sampler event (see Scheduler#_scheduleNoteEdges). `cfg` carries the per-onset values of
   * the pattern's config signals plus `secPerCycle`: { index, begin, end, loop, speed, flip,
   * stretch, fit ('auto' | measures), fitMode (0 repitch | 1 stretch), atLength (the controls that
   * read the sample's length, as .play() does - called with it once the file is known), slice,
   * slices (a hand-drawn set - start positions, or a map
   * of them keyed by file - which `slice` then indexes instead of the file's own transients),
   * note, vel, attack, decay, sustain, release (seconds, bar sustain), envScale (multiplies the three times),
   * loopWrap (0 file | 1 window), loopDir (0 forward | 1 pingpong), stretchMode (0 clean | 1 grain),
   * secPerCycle }.
   * Resolves pack/index/slice/fit
   * down to the plain numbers the SC synth takes; `fit` becomes a speed multiplier so the
   * whole sample lasts exactly the target number of cycles, `note` a further multiplier that
   * repitches around MIDI 60 (= as recorded), `flip` a sign flip plus a re-anchored onset.
   * `vel` scales volume linearly.
   *
   * Returns what it resolved (the loop modes as their names, for the log line) - { index, begin,
   * end, loop, loopWrap, loopDir, speed, stretch,
   * durSec, cut, amp, fileSec }, or { skipped } for an event that makes no sound. Nothing in playback reads it;
   * it exists so .log() can report the numbers the synth is really getting (the fit rate and
   * the window's length in particular are computed here and nowhere else).
   */
  playSample(trackId, ref, cfg, onsetSec, offsetSec) {
    // Any MIDI route off this track plays the event's rhythm, pitch and velocity. Done first, so
    // a ducker/arp keyed off a drum pattern triggers even before the pack finishes loading (when
    // the sample itself would still be silent).
    this._fanoutMidiSample(trackId, cfg.vel ?? 1, onsetSec, offsetSec, cfg.note ?? null);
    if (cfg.bank != null) ref = this._bankRef(ref, cfg.bank);
    const entry = this._ensurePack(ref);
    if (entry.status !== 'ready' || entry.files.length === 0) return { skipped: `source "${ref}" ${entry.status}` };

    const amp = cfg.vel ?? 1;
    if (amp <= 0) return { skipped: 'vel 0' };

    const idx = wrap(Math.round(cfg.index ?? 0), entry.files.length);
    const file = entry.files[idx];

    // What the hand-drawn set (.slices(), the slice editor's) says about THIS file: it is keyed by
    // sample (see samples.js sliceEntryFor), so a set that says nothing about the one playing
    // leaves it exactly as it was - which is what lets one named set follow a .i() across several
    // breaks, each with its own chops and its own fit.
    // A grid (.slices(8), .slices("1/4")) is laid over this file below, once its length is known.
    const grid = isSliceGrid(cfg.slices) ? cfg.slices : null;
    const authored = cfg.slices && !grid ? sliceEntryFor(cfg.slices, file.path) : null;

    const eventSec = offsetSec - onsetSec;
    // .splice(): the begin..end window - usually a slice's - is fitted to ITS OWN event, so
    // "<0 1 2>*8" plays each chop as an 8th note whatever its natural length. Repitch (mode 0)
    // bends the rate the way .fit() would; stretch (mode 1) warps the length and holds the pitch
    // (nonunity stretch routes to the stretch defs below - see stretchMode). Both are the same factor applied to a
    // different control, so .speed()/.note()/.stretch() keep multiplying on top exactly as they
    // do unspliced - double speed fills half the event, .stretch(2) spans two of them.
    const spliced = (cfg.splice ?? 0) > 0.5 && eventSec > 1e-6;
    // The chain's own .fit() first, then whatever the slice set drew this sample against. The
    // pattern always wins: a `.fit()` someone wrote is a statement about the part, while the set's
    // is a property of the file, and the specific instruction beats the general one. A splice
    // beats both: it and fit each set the rate from a length, and the per-event instruction wins
    // over the per-file one.
    const fit = spliced ? null : cfg.fit != null ? cfg.fit : authored?.fit ?? null;
    // The file's natural length in cycles, and the length a fit makes it (null without one).
    const measures = file.duration / cfg.secPerCycle;
    const fitCycles = fittedLength(fit, measures); // slice-grid-core.mjs - the browser uses the same
    // .play(): the controls that read the sample's length - the fitted one, or the natural one -
    // are read now that it is known (see pattern-core's withSampleLength).
    if (typeof cfg.atLength === 'function') cfg = { ...cfg, ...cfg.atLength(fitCycles ?? measures) };

    let begin = clamp01(cfg.begin ?? 0);
    let end = clamp01(cfg.end ?? 1);
    if (cfg.slice != null) {
      // Hand-drawn markers say where the chops are and win over the automatic analysis - they also
      // arrive ON the event, so an authored set never waits for a file to be analyzed and never
      // depends on the file being a WAV.
      // A grid's chops come from the file's length: its fit (the chain's, else the set's - as for
      // the rate, though a splice stands it down there), else the length .fit() would give it. The
      // same layout the browser makes (slice-grid-core.mjs).
      let laid = null;
      if (grid) {
        laid = gridSlices(grid, { fit: cfg.fit ?? authored?.fit ?? null, measures });
        if (laid.assumed) this._warnOnce(`slicegrid:${file.path}`, `[poptart] ${assumedFitNote(grid, path.basename(file.path), laid.cycles)}`);
      }
      const slices = laid ? laid.positions : authored?.marks ?? this._slicesFor(file);
      if (slices === undefined) return { skipped: 'analyzing slices' };
      if (slices?.length) {
        const k = wrap(Math.round(cfg.slice), slices.length);
        begin = slices[k];
        end = slices[k + 1] ?? 1;
      } else {
        this._warnOnce(`slices:${file.path}`, `[poptart] .slice(): no transient analysis for ${file.path} (only WAV files are analyzed) - playing the whole sample`);
      }
    }
    if (end < begin) [begin, end] = [end, begin];

    let speed = cfg.speed ?? 1;
    // .flip() is a switch, not a rate: over 0.5 it negates whatever speed is in force (so it
    // toggles cleanly off any 0..1 signal - .flip(rand()), .flip("<1 0>")) and re-anchors the
    // voice to the step's end below. Sign is all it touches; fit/note keep scaling the magnitude.
    const flip = (cfg.flip ?? 0) > 0.5;
    if (flip) speed *= -1;
    // .grain(): the file is read as a stream of grains cut from around `begin` (see the
    // poptart_sample_grain_ defs). Everything that decides WHICH voice plays defers to it: a
    // granular voice has no playhead to loop, stretch or re-anchor, and it sounds for exactly as
    // long as its event, so it is always gated. speed still sets the pitch of each grain (its
    // sign, their direction), which is what keeps .note(), .fit() and .flip() meaning what they do.
    const grain = (cfg.grain ?? 0) > 0.5;
    let stretch = !grain && cfg.stretch > 0 ? cfg.stretch : 1;
    // The enum controls arrive as NUMBERS (.loopwrap()/.loopdir()/.splicemode() are ordinary
    // patternable channels): 0 = file/forward/repitch, 1 = window/pingpong/stretch. Rounded and
    // wrapped here as well as in the scheduler, so a direct engine call - or any raw value that
    // reached here unnormalised - still names a real mode instead of silently reading as the
    // default.
    const mode = (v, count) => {
      const idx = Math.round(Number(v));
      return Number.isFinite(idx) ? wrap(idx, count) : 0;
    };

    const spanSec = file.duration * (end - begin);
    if (speed === 0 || spanSec <= 0) return { skipped: speed === 0 ? 'speed 0' : 'empty begin..end window' };
    if (spliced) {
      if (mode(cfg.spliceMode ?? 0, 2) === 1) stretch *= eventSec / spanSec;
      else speed *= spanSec / eventSec;
    }
    if (fitCycles != null) {
      // Fit is a property of the whole sample, not the begin..end window: the rate is set so
      // the FULL file lasts the target number of cycles, and begin/end/slice then select a
      // window at that fixed rate. Basing it on the window instead would make a randomized
      // .begin() (s("breaks").fit().vel("1!16").begin(irand(16).div(16))) repitch every hit.
      // .fitmode("stretch") reaches the same length by the stretch voice instead, pitch held - the
      // same factor on the other control, as a splice does. A granular voice has no stretch to
      // apply it to and already sounds for its event, so there it leaves the pitch alone.
      if (mode(cfg.fitMode ?? 0, 2) === 1) {
        if (!grain) stretch *= fitCycles / measures;
      } else {
        speed *= measures / fitCycles;
      }
    }
    // Repitch anchor: MIDI 60 plays the file as recorded (the standard sampler root key). Mirrors
    // DEFAULT_SYNTH_NOTE in pattern-core's signal.mjs - the two are deliberately duplicated across
    // the package boundary, so a change here needs the same change there.
    if (cfg.note != null) speed *= 2 ** ((cfg.note - 60) / 12);

    // Speed is a continuous rate read off `begin`: the playhead leaves `begin` at `speed`, so
    // positive runs up to `end` and 0 holds still. Going the other way it walks BACKWARDS out of
    // `begin`, which only has anywhere to go if the window is a circle - so a negative speed
    // loops by default, wrapping `begin` round to `end`. That makes the rate continuous through
    // zero (begin and end are the same point on the circle) and means .speed(-1) on a plain
    // sample is the familiar "play it backwards from the end", repeating for the event. An
    // explicit .loop(0) opts out: one backwards pass from `end`, then silence. .flip() is a
    // single anchored pass by definition, so it never picks up the auto-loop.
    const loop = !grain && (cfg.loop ?? (speed < 0 && !flip ? 1 : 0)) ? 1 : 0;
    // Where a loop runs and where it enters it (the SC loop defs take the three as arguments, so
    // one def covers both wrap modes). "file" - mode 0, the default - makes the loop the whole
    // sample and `begin` only the entry point, so .begin(0.9).loop() runs out the end and carries
    // on from the top instead of repeating that last tenth; "window" (mode 1) keeps it inside
    // begin..end, which is what a .slice() loop wants. Backwards through a WINDOW enters at its far edge, as it always has;
    // wrapping through the file has somewhere to go from `begin` in either direction, so it starts
    // there and reaches the file's edge in its own time.
    const windowed = mode(cfg.loopWrap ?? 0, 2) === 1;
    const pingpong = mode(cfg.loopDir ?? 0, 2);
    const loopLo = windowed ? begin : 0;
    const loopHi = windowed ? end : 1;
    const loopEntry = windowed && speed < 0 ? end : begin;
    // Natural playback length in seconds - what the one-shot synths' Line runs over. Also for a
    // loop: it's the begin..end window's own length, which is what the ADSR times scale by (a
    // loop's audio has no length of its own - it runs until the event's gate-off).
    let durSec = (spanSec * stretch) / Math.abs(speed);
    // .flip() reverses the window AND re-anchors it: playback runs from one step's worth of audio
    // past `begin` back down to `begin`, landing on `begin` exactly at the step's end, so a
    // flipped hit sweeps *into* the next one (s("sd").flip("<1 0>*2")).
    if (flip && speed < 0 && !loop && !grain) {
      if (durSec > eventSec + 0.005) {
        // Window longer than the step: the start position lands inside it, so trim to that head.
        end = begin + (eventSec * Math.abs(speed)) / stretch / file.duration;
        durSec = eventSec;
      } else {
        // Window shorter than the step: the start position is past `end`, i.e. silence. Rather
        // than read past the window, just delay the voice - unspawned is the same silence - so
        // the whole window still finishes on `begin` at the step's end. Only the audio moves:
        // the MIDI fanout above already fired on the pattern's grid.
        onsetSec = offsetSec - durSec;
      }
    }
    // Sampler events are always gated to their event: a one-shot that would outlast its step
    // gets a gate-off at the step's end instead of ringing its natural length (a sampler's
    // "gate" mode). The event length is whatever the pattern's step grid computed -
    // s() alone means whole steps (a bare s("long") cuts at each cycle); patterned config
    // (.vel()/.note()/.slice()/.i()...) subdivides it further. To let a sample ring longer, make its *event* longer
    // ("long/2", "long@2", "long _"). Loops already gate there; the small margin avoids
    // cutting a voice that ends naturally anyway.
    const cut = grain || (!loop && durSec > eventSec + 0.005) ? 1 : 0;
    const env = envelopeSeconds(cfg);
    const finite = (v, dflt) => (Number.isFinite(v) ? v : dflt);
    const grainSize = finite(cfg.grainSize, 0.08);
    const grainRate = finite(cfg.grainRate, 20);
    const grainPan = finite(cfg.grainPan, 0);
    // A granular voice's buffers and window are made lazily sclang-side, so it stays on that path.
    // How a stretched event is stretched (.stretchmode()): 0 "clean", the keylock's stretcher (the
    // poptart_sample_clean_ defs), 1 "grain", Warp1's grains (the warp_ defs).
    const stretchMode = mode(cfg.stretchMode ?? 0, 2);
    const direct = !grain && this._directOn && this._direct.playSample(trackId, {
      bufnum: file.bufnum, channels: file.channels, begin, end, loop, rate: speed, stretch, stretchMode, dur: durSec,
      onsetSec, offsetSec, amp, cut, atk: env.attack, dec: env.decay, sus: cfg.sustain ?? 1, rel: env.release,
      loopLo, loopHi, entry: loopEntry, pingpong,
    });
    if (!direct) this._send('/poptart/playSample', [
      trackId,
      ref,
      idx,
      begin,
      end,
      loop,
      speed,
      stretch,
      durSec,
      this._latency(onsetSec),
      this._latency(offsetSec),
      amp,
      cut,
      // ADSR amplitude envelope: attack/decay/release in seconds, each times .envscale() (see
      // envelopeSeconds), sustain a 0..1 level. Unset is 0/0/1 and a 50ms release; the zeros floor
      // down to the sampler's tiny declick fades.
      env.attack,
      env.decay,
      cfg.sustain ?? 1,
      env.release,
      loopLo,
      loopHi,
      loopEntry,
      pingpong,
      // The granular voice. Size, rate and pan are the values at this onset of controls the voice
      // goes on reading live off the track (pattern-core's GRAIN_CHANNELS) - sent so its first
      // grain, which fires with it, reads this event's values and not the last poll's. The defaults
      // mirror CHANNEL_DEFAULTS over there, duplicated across the package boundary like the repitch
      // anchor above. posLive says the position is streamed too; otherwise the voice stays on
      // `begin`. The window travels as its breakpoints (a few dozen bytes) rather than as an id
      // Node would have to remember sending: sclang keys its buffers by this very string, so an
      // engine restart needs nothing re-sent.
      grain ? 1 : 0,
      grainSize,
      grainRate,
      grainPan,
      grain && cfg.grainPosLive ? 1 : 0,
      grain && cfg.grainShape ? JSON.stringify(cfg.grainShape) : '',
      stretchMode,
    ]);
    return {
      index: idx, begin, end, loop, speed, stretch, durSec, cut, amp, fileSec: file.duration, fitCycles, ...env,
      loopWrap: windowed ? 'window' : 'file', loopDir: pingpong ? 'pingpong' : 'forward',
      stretchMode: stretchMode ? 'grain' : 'clean',
      ...(grain ? { grain: true, grainSize, grainRate } : {}),
    };
  }

  // --- events (targetTime is seconds, from OscEngine#getTime()'s clock) ---
  // Converted to a latency-from-now (seconds) right before sending, computed against the same
  // clock getTime() uses - sclang just feeds that straight to Server#sendBundle, no clock sync
  // between Node and sclang required. A negative latency (deadline already passed - e.g. a
  // slow tick) is clamped to 0 (fire immediately) rather than sent negative, since
  // Server:sendBundle treats negative latency as "now" inconsistently across versions.
  // The scheduler hands over fractional notes as they were written (a tuning, a fractional
  // degree), and the track's own instrument gets them that way: poptart's devices play them
  // exactly, and sclang rounds for a plugin (see noteKey in poptart.scd). The MIDI fan-out - other
  // tracks' routes, MIDI outputs - is MIDI, so it takes the nearest key. On and off are sent the
  // same way, so a device matches an off to its on exactly. `opts.slide` marks a note to slide
  // (pattern-core's Sig#slide): poptart's own devices glide into it with their envelopes carried
  // on; a plugin and the MIDI fan-out play it as a plain note.
  // `opts.id` (a positive whole number) is a note whose pitch may be moved while it is held
  // (notePitch): a device of ours gives it a voice of its own and ends that voice by the id.
  noteOn(trackId, note, velocity, targetTime, opts = undefined) {
    this._note(trackId, 0, note, velocity, targetTime, true, opts?.slide === true, noteIdOf(opts));
    this._fanoutMidi(trackId, Math.round(note), velocity, targetTime, true);
  }
  noteOff(trackId, note, targetTime, opts = undefined) {
    this._note(trackId, 0, note, 0, targetTime, false, false, noteIdOf(opts));
    this._fanoutMidi(trackId, Math.round(note), 0, targetTime, false);
  }
  /**
   * A held note's new pitch (pattern-core's Sig#intone with a moving amount): the note that went
   * with id `id` glides to `pitch` at `targetTime` without starting again, on one of poptart's own
   * devices. A plugin, and the MIDI fan-out, hear nothing of it.
   */
  notePitch(trackId, id, pitch, targetTime) {
    if (!(id > 0) || !Number.isFinite(pitch)) return;
    if (this._directOn && this._direct.notePitch(trackId, id, pitch, targetTime)) return;
    this._send('/poptart/notePitch', [trackId, id, pitch, this._latency(targetTime)]);
  }
  /**
   * One note edge on a track's slot: straight to scsynth when the direct path has what it needs,
   * through sclang's handlers otherwise (0 = the instrument, see poptartNoteOn; >0 = noteOnSlot).
   */
  _note(trackId, slot, note, velocity, targetTime, isOn, slide = false, id = 0) {
    if (this._directOn && (isOn
      ? this._direct.noteOn(trackId, slot, note, velocity, targetTime, slide, id)
      : this._direct.noteOff(trackId, slot, note, targetTime, id))) return;
    const latency = this._latency(targetTime);
    if (slot === 0) {
      // A slide is a fifth number, 1, which poptartNoteOn hands on to a device of ours, and an id
      // a sixth (an off's fourth).
      if (isOn) {
        const args = [trackId, note, velocity, latency];
        if (slide || id) args.push(slide ? 1 : 0);
        if (id) args.push(id);
        this._send('/poptart/noteOn', args);
      } else {
        this._send('/poptart/noteOff', id ? [trackId, note, latency, id] : [trackId, note, latency]);
      }
    } else if (isOn) {
      this._send('/poptart/noteOnSlot', [trackId, slot, note, velocity, latency]);
    } else {
      this._send('/poptart/noteOffSlot', [trackId, slot, note, latency]);
    }
  }

  // A value for a control, direct when sclang has already built its ramp (see DirectPath#setParam).
  // `step` sets it outright at its time rather than gliding there (native-devices.js's isStepped):
  // a mode list glided through plays every mode on the way, and a control a device reads when a
  // hit starts (a Drum's Material) has to be in place for a hit on the same sample.
  _sendParam(trackId, slotIndex, paramName, value, targetTime, step = false) {
    if (this._directOn) {
      const grainCtl = slotIndex === -1 && /^grain(pos|size|rate|pan)$/.test(String(paramName));
      if (grainCtl ? this._direct.setHeadControl(trackId, String(paramName), value, targetTime)
        : this._direct.setParam(trackId, slotIndex, String(paramName), value, targetTime, step)) return;
    }
    const args = [trackId, slotIndex, paramName, value, this._latency(targetTime)];
    if (step) args.push(1);
    this._send('/poptart/setParam', args);
  }

  setParam(trackId, slotIndex, paramName, value, targetTime) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    // An expression's input ("~i~name") takes a plain number: it is a term in the expression, not
    // a position on one of the device's controls.
    if (EXPR_LEAF.test(String(paramName))) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        this._sendParam(trackId, slotIndex, paramName, value, targetTime);
      }
      return;
    }
    // One of poptart's own devices resolves the argument the way the browser does: an enum takes
    // a label or an index, a toggle takes on and off, and everything else takes the 0..1 position
    // it already is. Done HERE because this is the half that knows which device is in the slot,
    // and skipping it would make `.param("Engine", "Chord")` a line that works on the web build
    // and silently does nothing on the desktop.
    const device = this._slotDevices.get(`${trackId}:${slotIndex}`);
    if (device) {
      // A control that plays a FILE, named rather than numbered: `.param("sample", "break:2")`.
      // The file has to be found, read and handed over before the control can be pointed at it,
      // so this is its own path - see _loadDeviceSample.
      const takesFile = deviceParam(device, paramName);
      if (typeof value === 'string' && takesFile?.takes === 'sample') {
        this._loadDeviceSample(trackId, slotIndex, device, takesFile, value, targetTime);
        return;
      }
      // A DRAWN curve, by name or as its breakpoints: `.param("Mode", "grit")`, or
      // `.param("Window", "0,0 0.2,1 1,0")`. Sampled here and sent as points - see _loadDeviceShape.
      if (typeof value === 'string' && takesFile?.takes === 'shape' && !takesFile.options?.some((o) => o.toLowerCase() === value.trim().toLowerCase())) {
        this._loadDeviceShape(trackId, slotIndex, device, takesFile, value, targetTime);
        return;
      }
      // A LIST - a cycle of levels, a scale - for a control that takes one: see _loadDeviceList.
      if ((takesFile?.takes === 'list' || takesFile?.takes === 'scale') && value && typeof value === 'object' && value.list) {
        this._loadDeviceList(trackId, slotIndex, device, takesFile, value.list, targetTime, value.label);
        return;
      }
      const position = paramPosition(device, paramName, value);
      if (position === null) {
        const control = deviceParam(device, paramName);
        this._warnOnce(`device-param:${device.id}:${paramName}:${value}`, control
          ? `[poptart] ${JSON.stringify(value)} is not a value ${device.id}'s "${control.name}" can take`
          : `[poptart] ${device.id} has no control called "${paramName}"`);
        return;
      }
      // Remembered, because nothing can read it back: this is the only record of where the
      // device's controls are, and a window opened later is drawn from it.
      const control = deviceParam(device, paramName);
      if (control) {
        const held = this._devicePositions.get(`${trackId}:${slotIndex}`);
        if (held) held[control.id] = position;
        // A count with no top (a filter bank's bands) is said to the device NOW, untimed, as well
        // as at its time: the device makes room for it off the audio thread before the count is
        // due, so a desktop bank never plays fewer bands than asked while it grows.
        if (control.open && !control.options) this._hintRoom(trackId, slotIndex, device, control, position);
      }
      this._sendParam(trackId, slotIndex, paramName, position, targetTime, !!control && isStepped(control));
      return;
    }
    // A plugin parameter is a number. A word - an enum label the browser build's devices take -
    // means nothing to a VST and is dropped rather than sent to sclang as the wrong type. NaN is
    // dropped with it: it is typeof number, and it is what a unit conversion returns when it is
    // handed something that was never a quantity.
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    this._sendParam(trackId, slotIndex, paramName, value, targetTime);
  }
  /**
   * `.param("sample", "break:2")`: a file loaded onto a device's control, and the control pointed
   * at it.
   *
   * THE SLOT IT LANDS IN IS THE BROWSER'S RULE, not a convenience: a loaded file takes the next
   * spare entry on the control's own option list, past the entries the descriptor ships with, and
   * when they are all taken the oldest goes (web-audio-engine.mjs's _spareOption). That is what
   * makes `.param("sample", "<a b>")` switch between two loaded files rather than reload one, and
   * `.param("sample", 1)` mean the same file on both engines.
   *
   * The frames themselves never pass through here. sclang has already read the pack into
   * buffers for the sampler, so what goes over is the pack and the file's place in it, and the
   * UGen copies the samples out of that buffer on its own non-realtime thread.
   */
  _loadDeviceSample(trackId, slotIndex, device, control, ref, targetTime) {
    // Controls that load into one store (a `bank`) hand its slots out between them.
    const key = `${trackId}:${slotIndex}|${control.bank ?? control.id}`;
    let held = this._deviceFiles.get(key);
    if (!held) {
      held = { byRef: new Map(), loaded: 0 };
      this._deviceFiles.set(key, held);
    }
    const already = held.byRef.get(ref);
    if (already !== undefined) {
      // Loaded on this control already: this is the ordinary case, because a pattern re-sends
      // the same string every time it is polled.
      this.setParam(trackId, slotIndex, control.id, already, targetTime);
      return;
    }
    const at = String(ref).indexOf(':');
    const pack = at > 0 ? String(ref).slice(0, at).trim().replace(/^sp:/, '') : '';
    const want = at > 0 ? String(ref).slice(at + 1).trim() : '';
    if (!pack || !want) {
      this._warnOnce(`device-sample:${ref}`,
        `[poptart] ${JSON.stringify(ref)} is not a sample - write "pack:index" or "pack:file"`);
      return;
    }
    const entry = this._ensurePack(pack);
    if (entry.status === 'loading') {
      // Applied when the pack is in, rather than dropped: see _ensurePack. Until then the slot is
      // loading, which a window drawing it waits on (see sampleSettled).
      let done;
      const settled = new Promise((resolve) => { done = resolve; });
      (entry.waiting ??= []).push(() => {
        try { this._loadDeviceSample(trackId, slotIndex, device, control, ref, targetTime); } finally { done(); }
      });
      (entry.failed ??= []).push(done);
      const slotKey = `${trackId}:${slotIndex}`;
      const loading = this._deviceLoading.get(slotKey) ?? new Set();
      this._deviceLoading.set(slotKey, loading);
      loading.add(settled);
      settled.then(() => {
        loading.delete(settled);
        if (!loading.size && this._deviceLoading.get(slotKey) === loading) this._deviceLoading.delete(slotKey);
      });
      return;
    }
    if (entry.status !== 'ready') return;    // _ensurePack has already said what went wrong
    const file = this._fileInPack(entry, want);
    if (file === null) {
      this._warnOnce(`device-sample:${ref}`,
        `[poptart] there is no sample called ${JSON.stringify(ref)} - "${pack}" has ${entry.files.length} file(s)`);
      return;
    }
    // The slot it goes in, and the control pointed at it: the control carries a value from here
    // on, so the pattern's next poll is a lookup rather than another load.
    // The next free one past the control's own entries: the list grows by what is loaded.
    const first = control.options ? control.options.length : 0;
    const taken = new Set(held.byRef.values());
    let index = first;
    while (taken.has(index)) index++;
    held.loaded += 1;
    held.byRef.set(ref, index);
    const paramIndex = device.params.findIndex((p) => p.id === control.id);
    // A table is cut at the frame length its file declares, which only the file's header says.
    const frameLength = control.sampleAs === 'wavetable' ? wavFrameLength(entry.files[file]?.path) : 0;
    // Where the file is, for the window's picture of it (see deviceSlot's `sources`).
    (held.paths ??= new Map()).set(index, { path: entry.files[file]?.path ?? null, table: control.sampleAs === 'wavetable' });
    this._send('/poptart/deviceSample', [trackId, slotIndex, paramIndex, index, pack, file, frameLength]);
    this.setParam(trackId, slotIndex, control.id, index, targetTime);
  }

  /**
   * `.param("Mode", "grit")` on a control that takes a drawn curve: the curve sampled into a
   * table and handed to the device, and the control pointed at the option slot it went into.
   *
   * The browser's _loadShapeParam, rule for rule, so a song means the same curve on both engines:
   * a curve arrives as a NAME (a `_shape(...)` definition in the buffer) or as its breakpoints; a
   * name keeps the slot it already holds, so redrawing a curve edits it in place rather than
   * filling the menu with copies; and the curve is sampled with pattern-core's own sampler at the
   * browser engine's SHAPE_POINTS, since a curve drawn in the editor and a curve played by the
   * device have to be the same curve. The table goes first and the control second, as there: the
   * other way round the device plays a block of the slot with no curve in it.
   */
  _loadDeviceShape(trackId, slotIndex, device, control, data, targetTime) {
    const reader = this.shapeReader;
    if (!reader) {
      this._warnOnce('device-shape-reader', '[poptart] this build cannot read drawn shapes, so a curve cannot be set here');
      return;
    }
    // Controls that load into one store (a `bank`) hand its slots out between them.
    const key = `${trackId}:${slotIndex}|${control.bank ?? control.id}`;
    let held = this._deviceFiles.get(key);
    if (!held) {
      held = { byRef: new Map(), loaded: 0 };
      this._deviceFiles.set(key, held);
    }
    let points;
    let name = null;
    let ref = data; // what the loaded table is filed under: a name AND its points, or the points
    if (reader.looksLikeShapeData(data)) {
      points = reader.parseShapePoints(data);
    } else {
      const defined = reader.lookupShape?.(data) ?? null;
      if (!defined) {
        this._warnOnce(`device-shape:${data}`, `[poptart] there is no shape called ${JSON.stringify(data)} - draw one from the device's window, or define it with _shape(${JSON.stringify(data)}, "0,0 0.5,1 1,0")`);
        return;
      }
      name = data;
      points = defined;
      ref = `${data}=${JSON.stringify(defined)}`;
    }
    const already = held.byRef.get(ref);
    if (already !== undefined) {
      this.setParam(trackId, slotIndex, control.id, already, targetTime);
      return;
    }
    if (!points?.length) {
      this._warnOnce(`device-shape:${data}`, `[poptart] ${JSON.stringify(data)} has no points in it`);
      return;
    }
    held.named ??= new Map(); // name -> the slot each named curve holds
    let index = name != null ? held.named.get(name) : undefined;
    if (index === undefined) {
      index = this._spareDeviceOption(held, control, ref);
      for (const [other, at] of held.named) if (at === index) held.named.delete(other);
      if (name != null) held.named.set(name, index);
    } else {
      for (const [other, at] of held.byRef) if (at === index) held.byRef.delete(other);
      held.byRef.set(ref, index);
    }
    this._sendDeviceShape(trackId, slotIndex, device, control, index, points, held, name ?? data);
    this.setParam(trackId, slotIndex, control.id, index, targetTime);
  }

  /** An open count on its way, said to the device ahead of its time (see setParam). Once per change. */
  _hintRoom(trackId, slotIndex, device, control, position) {
    const count = Math.max(control.min, Math.round(control.min + (control.max - control.min) * position));
    const key = `${trackId}:${slotIndex}|${control.id}`;
    if (this._roomHints.get(key) === count) return;
    this._roomHints.set(key, count);
    const paramIndex = device.params.findIndex((p) => p.id === control.id);
    this._send('/poptart/deviceShape', [trackId, slotIndex, paramIndex, -1, count]);
  }

  /** Whatever lists the device in a slot was handed: gone with it. */
  _forgetLists(key) {
    for (const held of [...this._roomHints.keys()]) {
      if (held.startsWith(`${key}|`)) this._roomHints.delete(held);
    }
    for (const held of [...this._deviceLists.keys()]) {
      if (held.startsWith(`${key}|`)) this._deviceLists.delete(held);
    }
  }

  /**
   * The controls on a slot's device that take a LIST rather than a number (the catalog's takes
   * 'list' and 'scale'), which the scheduler reads a whole cycle of a pattern for - or the track's
   * scale - and sends as `{ list }`. The browser's listParams, rule for rule.
   */
  listParams(trackId, slotIndex) {
    const key = `${trackId}:${slotIndex}`;
    const device = this._slotDevices.get(key);
    const wants = (device?.params ?? []).filter((p) => p.takes === 'list' || p.takes === 'scale');
    if (!wants.length) return null;
    const epoch = this._listEpochs.get(key) ?? 0;
    return wants.map((p) => ({ id: p.id, name: p.name, takes: p.takes, epoch }));
  }

  /**
   * A list for a control that takes one, handed to the device as a drawn curve is - its floats
   * outright, over /poptart/deviceShape, into an option slot of its own - and the control pointed
   * at that slot at `targetTime`, which is what puts the list on its beat: the table goes now, the
   * select is timestamped like any control.
   *
   * The browser's _loadListParam, rule for rule (and its spareListSlot): the same list keeps its
   * slot; a new one takes the first slot past the control's own entries that is neither the one in
   * force now nor one pointed at for later.
   */
  _loadDeviceList(trackId, slotIndex, device, control, list, targetTime, label = null) {
    const key = `${trackId}:${slotIndex}|${control.id}`;
    let held = this._deviceLists.get(key);
    if (!held) {
      held = { byRef: new Map(), at: new Map(), labels: new Map() };
      this._deviceLists.set(key, held);
    }
    const table = Array.from(list, (v) => Math.fround(Number(v) || 0));
    const ref = table.join(',');
    const now = this.getTime();
    let index = held.byRef.get(ref);
    if (index === undefined) {
      let active = -1;
      let activeAt = -Infinity;
      for (const [slot, at] of held.at) if (at <= now && at > activeAt) { active = slot; activeAt = at; }
      index = control.options ? control.options.length : 1;
      for (;; index++) {
        const at = held.at.get(index);
        if (at === undefined || (index !== active && at <= now)) break;
      }
      for (const [other, at] of held.byRef) if (at === index) held.byRef.delete(other);
      held.byRef.set(ref, index);
      const paramIndex = device.params.findIndex((p) => p.id === control.id);
      // An empty list cannot cross /shape (a curve of no points is no curve): a cycle of rests is
      // sent as the one triple that covers nothing.
      this._send('/poptart/deviceShape', [trackId, slotIndex, paramIndex, index, ...(table.length ? table : [0, 0, 0])]);
    }
    held.at.set(index, Math.max(held.at.get(index) ?? -Infinity, targetTime));
    // What the window prints on the control: a scale's name, or "pattern" (see deviceSlot).
    held.labels.set(index, label ?? 'pattern');
    const position = paramPosition(device, control.id, index);
    if (position === null) return;
    const positions = this._devicePositions.get(`${trackId}:${slotIndex}`);
    if (positions) positions[control.id] = position;
    this._sendParam(trackId, slotIndex, control.id, position, targetTime);
  }

  /** A control's next free option slot past its own entries. The list grows by what is loaded. */
  _spareDeviceOption(held, control, ref) {
    const first = control.options ? control.options.length : 0;
    const taken = new Set(held.byRef.values());
    let index = first;
    while (taken.has(index)) index++;
    held.loaded += 1;
    held.byRef.set(ref, index);
    return index;
  }

  /** The curve as the device reads it: SHAPE_POINTS samples of it, evenly spaced, sent outright. */
  _sendDeviceShape(trackId, slotIndex, device, control, index, points, held, label) {
    // A curve played against a note (a Kick's Pitch Env) is twice as long: see sampleShapeTable.
    const table = this.shapeReader.sampleShapeTable(points, SHAPE_POINTS, !!control.follow);
    // Kept for the window's picture of the curve, which reads the same table the device does.
    (held.tables ??= {})[index] = { name: label, data: label, points: table };
    const paramIndex = device.params.findIndex((p) => p.id === control.id);
    this._send('/poptart/deviceShape', [trackId, slotIndex, paramIndex, index, ...table]);
  }

  /**
   * Re-reads every named curve a device holds against the shape definitions as they stand now,
   * and re-sends the ones whose definition changed - into the slot they already hold, WITHOUT
   * moving a control onto them. Called after each evaluation, as the browser's engine is: a
   * redrawn shape has to reach a device on it even when nothing sets the control again.
   */
  refreshNamedShapes() {
    const reader = this.shapeReader;
    if (!reader?.lookupShape) return;
    for (const [key, held] of this._deviceFiles) {
      if (!held.named?.size) continue;
      const bar = key.indexOf('|');
      const slotKey = key.slice(0, bar);
      const device = this._slotDevices.get(slotKey);
      const control = device && deviceParam(device, key.slice(bar + 1));
      if (!control) continue;
      const colon = slotKey.lastIndexOf(':');
      const trackId = slotKey.slice(0, colon);
      const slotIndex = Number(slotKey.slice(colon + 1));
      for (const [name, index] of held.named) {
        const points = reader.lookupShape(name);
        if (!points?.length) continue;
        const ref = `${name}=${JSON.stringify(points)}`;
        if (held.byRef.get(ref) === index) continue;
        for (const [other, at] of held.byRef) if (at === index) held.byRef.delete(other);
        held.byRef.set(ref, index);
        this._sendDeviceShape(trackId, slotIndex, device, control, index, points, held, name);
      }
    }
  }

  /**
   * Where a device's controls ACTUALLY are, and what it says it is doing - asked of the UGen, so
   * a control under a modulator is drawn where the modulator has got to rather than where it was
   * pointed. Resolves to `{ positions: { id: 0..1 }, report }` (the report in the shape the
   * browser's processor gives, or null), or to null when there is no device to ask or no answer.
   */
  deviceLive(trackId, slotIndex) {
    const device = this._slotDevices.get(`${trackId}:${slotIndex}`);
    if (!device || !this._port) return Promise.resolve(null);
    const requestId = this._nextRequestId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._liveAsks.delete(requestId);
        resolve(null);
      }, LIVE_TIMEOUT_MS);
      this._liveAsks.set(requestId, (values) => {
        clearTimeout(timer);
        this._liveAsks.delete(requestId);
        // The device may have changed while the question was out: an answer about another one
        // is no answer.
        if (this._slotDevices.get(`${trackId}:${slotIndex}`) !== device) { resolve(null); return; }
        resolve(readDeviceLive(device, values));
      });
      this._send('/poptart/deviceLive', [requestId, trackId, slotIndex]);
    });
  }

  /** A file's place in a pack, by index or by name, or null. */
  _fileInPack(entry, want) {
    const n = Number(want);
    if (Number.isInteger(n) && n >= 0) return entry.files.length ? n % entry.files.length : null;
    const lower = want.toLowerCase();
    const found = entry.files.findIndex((f) => {
      const base = String(f.path).split('/').pop().toLowerCase();
      return base === lower || base.replace(/\.[^.]+$/, '') === lower;
    });
    return found >= 0 ? found : null;
  }

  // The pattern is about to drive this parameter by poll: sclang reads what it is now and keeps
  // it, and releaseParam puts it back - so a `.param()` that stops speaking for a parameter (the
  // off side of a .when(), a call deleted in an eval) leaves the plugin as if it had never been.
  //
  // `steady` says the value is one the code SETS rather than a pattern: `.param("Mode", "asym")`,
  // which is what a device window's own pickers write (and evaluate) on a pick. That is a setting,
  // and the window stays free to change it - it is not recorded as a driver. A pattern is: it
  // would put its own value back over anything set by hand, so the window names it and refuses.
  // Without this, picking a curve on the Distort locked the picker on the very name it had just
  // written (hit live, 2026-10-28).
  holdParam(trackId, slotIndex, paramName, { steady = false } = {}) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, steady ? null : 'pattern');
    // sclang is told too: a setting is one a hand in the plugin's own window may take (see takeHand).
    this._send('/poptart/holdParam', [trackId, slotIndex, paramName, steady ? 1 : 0]);
  }
  // Hands back the controls a hand took in a plugin's window, for the poll to set again: one, by
  // slot and name, or every one on the track (an evaluation - see Scheduler#setPattern).
  releaseParamHands(trackId, slotIndex = null, paramName = null) {
    if (slotIndex == null || paramName == null) {
      this._send('/poptart/releaseHands', [trackId]);
      return;
    }
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._send('/poptart/releaseHands', [trackId, slotIndex, paramName]);
  }
  releaseParam(trackId, slotIndex, paramName, targetTime) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, null);
    this._direct.rampReleased(trackId, slotIndex, String(paramName));
    this._send('/poptart/releaseParam', [trackId, slotIndex, paramName, this._latency(targetTime)]);
  }
  // ir: { shape: 'sine'|'saw'|'isaw'|'tri'|'square'|'rand', rateHz, phaseCycles, min, max } for
  // the basic shapes, or { shape: 'custom', points, mode, ... } for lfo() drawn shapes - see
  // signal.mjs / shape.mjs.
  // sclang maps a control bus to the VST parameter once and drives it with an internal UGen
  // (SinOsc.kr etc.) inside the track's SynthDef - the SC equivalent of the old native LFO.h,
  // zero further OSC traffic after this call. Drawn shapes go through a separate handler: each
  // shape is sampled into a table, written to a file and read into a Buffer that one generic
  // modulator synth plays (see _shapeTables), so no SynthDef is built for one.
  setParamLFO(trackId, slotIndex, paramName, ir) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, 'lfo');
    if (ir.shape === 'custom') {
      // Every shape the pattern can reach, read up front: a swap has to be a timestamped switch
      // between ready tables, not a file read (which is async and would land late).
      const shapes = ir.shapes ?? [ir.points];
      this._send('/poptart/setParamShapeLFO', [
        trackId,
        slotIndex,
        paramName,
        ir.mode ?? 'free',
        ir.rateHz,
        ir.phaseCycles ?? 0,
        ir.min,
        ir.max,
        ...this._shapeTables(trackId, slotIndex, paramName, shapes),
        // How long a swap takes to glide, as a fraction of one LFO period. 0 jumps.
        ir.glide ?? 0,
        // 1 when the rate is a pattern whose changes arrive timestamped with the phase anchors
        // (see anchorParamLFO): a re-send then leaves a running modulator's rate alone.
        ir.rateFromAnchors ? 1 : 0,
      ]);
      return;
    }
    this._send('/poptart/setParamLFO', [
      trackId,
      slotIndex,
      paramName,
      ir.shape,
      ir.rateHz,
      ir.phaseCycles,
      ir.min,
      ir.max,
      ir.rateFromAnchors ? 1 : 0, // as above
    ]);
  }
  // Which of a patterned lfo("<a b>")'s shapes is in force from `targetTime`. The engine restarts
  // the new shape from its beginning and glides across the step if the lfo() asked for one; in the
  // note-gated modes it holds the change until the next note rather than cutting a shape short.
  // A patterned rate passes `rateHz`, the rate the new shape starts at (see anchorParamLFO).
  setParamShape(trackId, slotIndex, paramName, index, targetTime, rateHz = null) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    const args = [trackId, slotIndex, paramName, index, this._latency(targetTime)];
    this._direct.shapeSent(trackId); // note-ons wait for sclang until it has seen this (a swap may be pending)
    this._send('/poptart/setParamShape', rateHz == null ? args : [...args, rateHz]);
  }
  /**
   * A drawn lfo()'s shapes as [key, pathsJSON]: the key says which shapes they are (the engine
   * compares it to tell an edit from a re-send), and the paths are files holding each shape
   * sampled into a table, which sclang reads into Buffers and deletes. The tables go by file
   * because a shape has no size limit and a datagram does (about 9KB on macOS). A re-send of the
   * shapes the engine already holds writes nothing and sends no paths.
   *
   * A table is at least 4096 points, and more for a shape with many breakpoints (sixteen points
   * per breakpoint), so a step reads as a step at any rate an LFO runs at. Curves are read as the
   * editor draws them (pattern-core's sampleShape).
   */
  _shapeTables(trackId, slotIndex, paramName, shapes) {
    const at = `${trackId}:${slotIndex}:${paramName}`;
    const key = crypto.createHash('sha1').update(JSON.stringify(shapes)).digest('hex');
    if (this._shapeKeys.get(at) === key) return [key, '[]'];
    this._shapeKeys.set(at, key);
    const paths = shapes.map((points) => {
      const list = Array.isArray(points) ? points : [];
      const size = Math.max(4096, 2 ** Math.ceil(Math.log2(Math.max(1, list.length * 16))));
      const data = new Float32Array(size);
      for (let i = 0; i < size; i++) data[i] = sampleDrawnShape(list, i / (size - 1));
      const file = path.join(os.tmpdir(), `poptart-shape-${process.pid}-${++this._shapeFileSerial}.wav`);
      writeWav(file, { sampleRate: 48000, channels: 1, data });
      return file;
    });
    return [key, JSON.stringify(paths)];
  }
  clearParamLFO(trackId, slotIndex, paramName) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, null);
    this._shapeKeys.delete(`${trackId}:${slotIndex}:${paramName}`);
    this._send('/poptart/clearParamLFO', [trackId, slotIndex, paramName]);
  }
  // Re-pins a free-running LFO's phase (0..1) to the scheduler's clock at targetTime - the
  // periodic drift correction described at scheduler.mjs's LFO_ANCHOR_INTERVAL_SEC. sclang
  // resets the modulator's phase in a timestamped bundle, same path as note events. A patterned
  // rate also passes `rateHz`, the rate it runs at from that moment: its changes travel this way,
  // on the step they belong to, rather than as an immediate setParamLFO re-send.
  anchorParamLFO(trackId, slotIndex, paramName, phase01, targetTime, rateHz = null) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    if (this._directOn && this._direct.anchorLfo(trackId, slotIndex, String(paramName), phase01, targetTime, rateHz)) return;
    const args = [trackId, slotIndex, paramName, phase01, this._latency(targetTime)];
    this._send('/poptart/anchorParamLFO', rateHz == null ? args : [...args, rateHz]);
  }
  // ADSR envelope retriggered by the track's note on/offs - same set-once Tier-2 contract as
  // setParamLFO (see the poptart_env SynthDef + gate wiring in sc/poptart.scd). With `ir.latch`
  // it is the bare `vel` instead: the velocity of each note-on, held (poptart_vel), which has no
  // times of its own.
  setParamEnv(trackId, slotIndex, paramName, ir) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, ir.latch ? 'vel' : 'env');
    this._send('/poptart/setParamEnv', [
      trackId,
      slotIndex,
      paramName,
      ir.attack ?? 0,
      ir.decay ?? 0,
      ir.sustain ?? 1,
      ir.release ?? 0,
      ir.curve ?? -4,
      ir.min,
      ir.max,
      // Every note restarts the attack, not only the first of an overlapping run.
      ir.retrigger ? 1 : 0,
      ir.latch === 'vel' ? 1 : 0,
      // A rhythm's env() (pattern-core's Sig#env): its hits gate it (gateParamEnv), not the notes.
      ir.hits ? 1 : 0,
    ]);
  }
  // One edge of a rhythm's env(): open at a hit's onset, closed at its end, at `targetTime` -
  // timestamped as a note is, straight to scsynth when the direct path knows the envelope.
  gateParamEnv(trackId, slotIndex, paramName, on, targetTime) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    if (this._directOn && this._direct.gateEnv(trackId, slotIndex, String(paramName), on, targetTime)) return;
    this._send('/poptart/gateParamEnv', [trackId, slotIndex, paramName, on ? 1 : 0, this._latency(targetTime)]);
  }
  clearParamEnv(trackId, slotIndex, paramName) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, null);
    this._send('/poptart/clearParamEnv', [trackId, slotIndex, paramName]);
  }

  // --- MIDI input (see the "live MIDI input" section of sc/poptart.scd) ---

  // Idempotent: sclang initializes CoreMIDI and starts forwarding CC events back as
  // /poptart/midiIn (consumed via onMidiIn above). The native paths below enable MIDI on their
  // own; this exists for patterns whose only MIDI use is Tier-1 (a cc signal inside arithmetic),
  // which is sampled Node-side and would otherwise never get its live feed.
  enableMidi() {
    this._send('/poptart/midiInit', []);
  }

  // Connected CoreMIDI sources as the "device name" strings midicc()/midikeys() patterns are
  // matched against. Enables MIDI input as a side effect (see poptart.scd).
  getMidiDevices() {
    return this._request('/poptart/getMidiDevices', []);
  }

  // Connected CoreMIDI destinations, named like the sources ("<device> <port>"): what MIDI clock
  // out can be pointed at. Enables MIDI as a side effect, like getMidiDevices.
  getMidiDestinations() {
    return this._request('/poptart/getMidiDestinations', []);
  }

  // Point MIDI clock out at a destination (case-insensitive substring of its name, like
  // midicc()'s device names), or turn it off with '' / null. sclang ticks 24 per beat from its
  // mirror of the host clock (see setTempo) and relocates sequencers on start/rebase. Resolves
  // { active: name | null }; rejects when nothing matches, naming what is connected.
  setMidiClockOut(name) {
    return this._request('/poptart/midiClockOut', [name ? String(name) : '']);
  }

  // Point the desk's TALK-BACK port at a destination (same substring match as the clock's), or
  // turn it off with '' / null. This is what a control surface is written to: its level meters
  // and the lamps in its buttons. Resolves { active: name | null }; rejects when nothing matches.
  setMidiFeedback(name) {
    return this._request('/poptart/midiFeedback', [name ? String(name) : '']);
  }

  /**
   * Short messages to that port: `[[kind, channel, num, value], ...]`, kind 'cc' or 'note',
   * channel 0-15, the rest 0-127. Fire and forget, and nothing at all when no port is chosen -
   * a meter feed writes on every reading whether or not anybody is listening.
   */
  midiOut(messages) {
    if (!messages?.length) return;
    const flat = [];
    for (const [kind, channel, num, value] of messages) {
      flat.push(kind === 'note' ? 1 : 0, Number(channel) | 0, Number(num) | 0, Math.round(Number(value) || 0));
    }
    this._send('/poptart/midiOut', flat);
  }

  /**
   * A system-exclusive message - `bytes`, F0 to F7 - to the MIDI destination named `dest`, exactly
   * as getMidiDestinations() names it, or else to one of the device whose input is named so (as the
   * MIDI feed reports it), at once. What switches a grid controller into the mode it
   * takes lights in (see pattern-core's controller-modes.mjs). Nothing when there is no such
   * destination.
   */
  midiSysexTo(dest, bytes) {
    if (!dest || !bytes?.length) return;
    this._send('/poptart/midiSysexTo', [String(dest), ...bytes.map((b) => Number(b) & 0xff)]);
  }

  /**
   * Seconds from a note's time to it leaving the audio device: one block of the server's, as it
   * boots (POPTART_BLOCK_SIZE at POPTART_SAMPLE_RATE, see poptart.scd). The device's own output
   * latency is not reported to poptart, so it is not in here. What the lights on a controller are
   * delayed by, to change when a step is heard (see pattern-core's widget-lights.mjs).
   */
  outputLatency() {
    const block = Number(process.env.POPTART_BLOCK_SIZE) || 256;
    const rate = Number(process.env.POPTART_SAMPLE_RATE) || 48000;
    return block / rate;
  }

  /**
   * Short messages to the output of the device whose INPUT is named `device` (a name as the MIDI
   * feed reports it): `[[kind, channel, num, value], ...]` as midiOut takes them. Independent of the
   * desk's talk-back port - what the controls drawn in the code light on the controller they are
   * bound to (see pattern-core's widget-lights.mjs). Nothing when that device has no output.
   */
  midiOutTo(device, messages) {
    if (!device || !messages?.length) return;
    const flat = [String(device)];
    for (const [kind, channel, num, value] of messages) {
      flat.push(kind === 'note' ? 1 : 0, Number(channel) | 0, Number(num) | 0, Math.round(Number(value) || 0));
    }
    this._send('/poptart/midiOutTo', flat);
  }

  // Route a device's live performance stream (notes/velocity/bend/aftertouch/raw CC) to the
  // track's instrument, entirely engine-side - live playing never goes through the lookahead
  // scheduler. channel 0 = all channels. Device names match by case-insensitive substring.
  // scalePcs/transpose are the FOLDED form of the chain's pitch ops (see Scheduler#_routePitchArgs)
  // and are applied in sclang - transpose first, then the scale quantize - so a static chain adds
  // no latency at all. A dynamic chain arrives as `noteMap` (a per-note closure) instead: sclang
  // can't run it, so the route goes to DEFER mode - sclang forwards each raw note edge to Node
  // (the same /poptart/midiNoteIn feed MIDI record listens to) and plays nothing itself; Node maps
  // the pitch and answers with /poptart/noteOn|noteOff (see _handleMessage). That's one localhost
  // round trip per note edge - a millisecond or two on top of the MIDI driver's own latency.
  // `call` is the userland call that asked, which the console names (midikeys, or midi for a
  // midi("device") track source).
  setMidiNotes(trackId, device, channel = 0, scalePcs = null, transpose = 0, noteMap = null, call = 'midikeys') {
    if (noteMap) {
      const prev = this._deferRoutes.get(trackId);
      // Keep the held table across re-evals, same as _addMidiRoute: sounding notes still need
      // their offs to resolve to the pitch their on actually played.
      this._deferRoutes.set(trackId, { noteMap, held: prev?.held ?? new Map() });
      this._send('/poptart/midiRoute', [trackId, device, channel, '', 0, 1, call]);
    } else {
      this._dropDeferRoute(trackId);
      this._send('/poptart/midiRoute', [trackId, device, channel, (scalePcs ?? []).join(','), transpose, 0, call]);
    }
  }
  /**
   * Release everything sounding on a track, now: its sample voices (at their own release floor),
   * the plugins' held notes (each released by name; MIDI all-notes-off as well for a VST2 plugin,
   * the only kind that has one) and the env modulators' gates. The host sends it
   * when a stopped track is played again: a stop lets everything ring out (every event already
   * sent plays on to its own gate-off - a fitted break to the end of its bar - and that is wanted),
   * but the restart must not play the top of the bar over the old copy. `againSec` repeats the
   * release that far ahead, for a caller hushing while events are still in flight (sent a
   * lookahead early, they spawn after the first release).
   */
  hush(trackId, againSec = 0) {
    this._direct.heldReset(trackId);
    this._send('/poptart/hush', [trackId, againSec]);
  }
  /**
   * Whether a track's pattern is playing, from `atTime` (null for now): what a looper follows,
   * playing out its pass on a stop. Told to the devices on the track as they are now and as they
   * open later; a plugin is not told (it has a transport of its own).
   */
  setTrackRunning(trackId, running, atTime = null) {
    const latency = Number.isFinite(atTime) ? this._latency(atTime) : 0;
    this._send('/poptart/trackRunning', [trackId, running ? 1 : 0, latency]);
  }
  /**
   * A grid controller poptart drives (`device`, as getMidiDestinations() names it): its pads are not
   * notes for every midikeys() on it. `trackId` is the one route they play - `table` the 128 notes
   * its pad numbers map to (-1 for none), applied before the route's own pitch ops, so a pad is a
   * key like any other of that track - and '' leaves every route deaf to the device. `table` null
   * hands the device back: its routes hear it as they always did. Done in the MIDI input itself.
   */
  setPadKeys(device, trackId = '', table = null) {
    if (!device) return;
    this._send('/poptart/padKeys', [String(device), table ? 1 : 0, String(trackId ?? ''), table ? table.map((n) => Math.trunc(n)).join(',') : '']);
  }
  clearMidiNotes(trackId) {
    this._dropDeferRoute(trackId);
    this._direct.heldReset(trackId); // clearMidiRoute zeroes the held count sclang-side too
    this._send('/poptart/clearMidiRoute', [trackId]);
  }

  // Removing a defer route releases what it holds (see _flushHeld for why), then forgets it.
  _dropDeferRoute(trackId) {
    const route = this._deferRoutes.get(trackId);
    if (!route) return;
    for (const played of route.held.values()) this._note(trackId, 0, played, 0, this.getTime(), false);
    this._deferRoutes.delete(trackId);
  }

  // ir: { device, cc, channel (null = all), min, max }. sclang registers a MIDIdef that writes
  // the scaled value to a control bus mapped onto the parameter - the CC sibling of
  // setParamLFO's mechanism, zero per-event traffic from Node and no poll latency.
  setParamCC(trackId, slotIndex, paramName, ir) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, 'cc');
    this._send('/poptart/setParamCC', [trackId, slotIndex, paramName, ir.device, ir.cc, ir.channel ?? 0, ir.min, ir.max]);
  }
  clearParamCC(trackId, slotIndex, paramName) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, null);
    this._send('/poptart/clearParamCC', [trackId, slotIndex, paramName]);
  }

  // --- OSC input (see the "live OSC input" section of sc/poptart.scd) ---

  // Idempotent: sclang opens the OSC input port (oscInPort, POPTART_OSC_IN_PORT) and starts
  // forwarding every message it receives there back as /poptart/oscIn (consumed via onOscIn
  // above). The native path below opens it on its own; this exists for patterns whose only OSC
  // use is Tier-1 (an osc() signal inside arithmetic), which is sampled Node-side.
  enableOsc() {
    this._send('/poptart/oscInit', []);
  }

  // ir: { osc: address, index, min, max }. sclang registers an OSCdef on the input port that
  // writes the scaled argument to a control bus mapped onto the parameter - setParamCC's
  // mechanism with an OSC address in place of a device/cc/channel binding.
  setParamOSC(trackId, slotIndex, paramName, ir) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, 'osc');
    this._send('/poptart/setParamOSC', [trackId, slotIndex, paramName, ir.osc, ir.index ?? 0, ir.min, ir.max]);
  }
  clearParamOSC(trackId, slotIndex, paramName) {
    paramName = this._controlName(trackId, slotIndex, paramName);
    this._noteDriver(trackId, slotIndex, paramName, null);
    this._send('/poptart/clearParamOSC', [trackId, slotIndex, paramName]);
  }

  // --- midi()/audio() source + injector routing ---
  //
  // A routing `name` is either another track (bare, or "track:label") or a hardware input
  // ("dev:substring"). Track-first resolution: bare names are treated as track names here (MIDI
  // fanned out in Node, audio bussed in sclang); only "dev:" names hit a device path.

  _isDevice(name) {
    return String(name).startsWith('dev:');
  }
  _deviceName(name) {
    return String(name).slice(4); // strip "dev:"
  }

  // Live head input from the midi()/audio() source builders. io 'midi': play the source's notes
  // on this track's instrument (slot 0) - a track source fans out in Node, a device reuses the
  // midikeys note-route. io 'audio': feed the source's audio into the chain input (sclang).
  //
  // `hwChans` is [left, right] absolute 0-indexed hardware channels for an input() source (right
  // -1 = mono, centered engine-side), already resolved against the device layout in pattern-core;
  // null for a track/bus source or a legacy audio("dev:...") string, which default to channels 0+1.
  //
  // A midi() source's pitch-op chain (.add()/.scale()/... - see Sig#_routeBinop) reaches both
  // kinds of source: folded statics apply in sclang for a device and in the fan-out for a track
  // route; a dynamic chain travels as the noteMap closure (a track route calls it in the fan-out,
  // a device route defers its notes through Node - see setMidiNotes).
  setInputSource(trackId, io, name, channel = 0, scalePcs = null, hwChans = null, transpose = 0, noteMap = null) {
    if (io === 'midi') {
      // A device route lives engine-side and a track route here: one replacing the other must
      // take the other down, or a source changed from a device to a track would play both.
      const kind = this._isDevice(name) ? 'dev' : 'track';
      const prev = this._midiHeadKind.get(trackId);
      if (prev && prev !== kind) {
        if (prev === 'dev') this.clearMidiNotes(trackId);
        else this._removeMidiRoute(trackId, 0);
      }
      this._midiHeadKind.set(trackId, kind);
      if (kind === 'dev') this.setMidiNotes(trackId, this._deviceName(name), channel, scalePcs, transpose, noteMap, 'midi');
      // slot 0 = instrument, null note = pass the source's own pitch through
      else this._addMidiRoute(name, trackId, 0, null, { transpose, pcs: scalePcs, noteMap });
    } else if (io === 'audio') {
      const [chA, chB] = hwChans ?? [0, 1];
      this._send('/poptart/setAudioInput', [trackId, name, chA, chB]);
    }
  }
  // What an audio source name goes down as - which the scheduler diffs its routes on. This engine
  // takes names as written; the host's wrapper answers with the track id a label resolves to.
  audioSourceRef(trackId, name) {
    return name;
  }
  clearInputSource(trackId) {
    this._midiHeadKind.delete(trackId);
    this._removeMidiRoute(trackId, 0);
    this.clearMidiNotes(trackId); // no-op unless a device note-route was set for this track
    this._send('/poptart/clearAudioInput', [trackId]);
  }

  // Route a track's output to one or more named audio buses (Sig#bus). `sends` is an array of
  // { name, amount, i }; the whole set replaces the track's current sends. The engine allocates
  // each bus on first use (any number of tracks on the same name sum into it) and frees it when
  // unreferenced. The dry path is untouched (see the 'dry' channel param); read a bus's sum with
  // the audio("name") head source (setInputSource io 'audio'). `i` is the send's index among the
  // pattern's, which is how the routing plan names a send written inside the chain (see
  // route-desktop.js): the engine taps that one where the plan says instead of after the strip.
  setBusSends(trackId, sends = []) {
    const triples = sends.flatMap(({ name, amount, i }, k) => [String(name), amount ?? 1, Number.isInteger(i) ? i : k]);
    this._send('/poptart/setBusSends', [trackId, ...triples]);
  }
  clearBusSends(trackId) {
    this._send('/poptart/clearBusSends', [trackId]);
  }
  // Move one already-routed send's level (a signal-valued .bus() amount, polled by the scheduler).
  // `index` is the send's position in the set setBusSends last established. Deliberately NOT a
  // setParam: that maps a ramp synth's bus onto the control, which setBusSends' plain .set could
  // then no longer move. The SynthDef lags busSendK instead, so a poll-rate .set is already smooth.
  setBusSendAmount(trackId, index, amount, targetTime) {
    if (this._directOn && this._direct.busSendAmount(trackId, index, amount, targetTime)) return;
    this._send('/poptart/setBusSendAmount', [trackId, index, amount, this._latency(targetTime)]);
  }

  // The DJ FX send (the performance desk's FX unit): point a track's dedicated fxOut/fxSend tap
  // at a named bus, at `amount`. Deliberately its own send rather than one of the four .bus()
  // slots - those belong to the song code and are replaced wholesale on every eval, while the
  // desk's routing has to survive evals it had no part in. An empty name parks the tap.
  setFxSend(trackId, busName, amount) {
    this._send('/poptart/setFxSend', [trackId, String(busName ?? ''), amount ?? 0]);
  }

  // Inject audio into the plugin at `slot` as its aux/sidechain input (Sig#audio injector). A
  // track source: sclang allocates a cross-track bus, maps it into that slot's VSTPlugin aux bus,
  // adds a send from the source track's output, and orders the source ahead so the send lands the
  // same block. A "dev:" source: sclang feeds SoundIn into the aux bus. gain scales the send.
  // `hwChans` is as in setInputSource - the resolved channels of an .audio(input(n)) sidechain.
  injectAudio(trackId, slot, name, gain = 1, hwChans = null) {
    const [chA, chB] = hwChans ?? [0, 1];
    this._send('/poptart/injectAudio', [trackId, slot, name, gain, chA, chB]);
  }
  clearAudioInject(trackId, slot) {
    this._send('/poptart/clearAudioInject', [trackId, slot]);
  }

  // A param expression: a `.param()` value that combines signals - audio from other tracks or
  // buses, modulators, polled values, constants - evaluated per sample in scsynth (see
  // installExpr in sc/poptart.scd). `tree` is plain JSON:
  //   {k:'const', v} | {k:'in', i, rate, source?} | {k:'op', op, a:[x, y]} | {k:'fn', op, a:[x]}
  //   | {k:'map', min, max, curve, a:[x]}
  // An `in` without a source is fed by ordinary param calls on the leaf name `~i~name` (setParam,
  // setParamLFO, setParamEnv, ...); one with a source is wired from that track or bus here. A tree
  // that differs from the last only in its constants updates the running synth in place.
  setParamExpr(trackId, slot, name, tree) {
    const json = JSON.stringify(tree);
    if (!this._paramExprs.has(trackId)) this._paramExprs.set(trackId, new Map());
    this._paramExprs.get(trackId).set(`${slot}:${name}`, json);
    this._noteDriver(trackId, slot, name, 'expr');
    this._send('/poptart/setParamExpr', [trackId, slot, String(name), json]);
  }
  clearParamExpr(trackId, slot, name) {
    this._paramExprs.get(trackId)?.delete(`${slot}:${name}`);
    this._noteDriver(trackId, slot, name, null);
    this._send('/poptart/clearParamExpr', [trackId, slot, String(name)]);
  }
  /** What expressions this track's controls carry, as `"slot:name" -> JSON.stringify(tree)`. */
  paramExprs(trackId) {
    return new Map(this._paramExprs.get(trackId) ?? []);
  }

  // Inject MIDI into the plugin at `slot` from a named source (Sig#midi injector, named form). A
  // track source fans out in Node (its notes replay to the plugin); a "dev:" source routes the
  // hardware device's MIDI to the plugin in sclang. `note` pins the pitch the route fires; null
  // (no `{ note }` in the call) means the source's own pitch, and DEFAULT_ROUTE_NOTE for a
  // source that has none - a drum pattern, which is what a ducker is usually keyed off.
  injectMidi(trackId, slot, name, note = null) {
    this._midiRouted.add(`${trackId}:${slot}`);
    this._tellNoteRoute(trackId, slot);
    if (this._isDevice(name)) {
      this._send('/poptart/injectMidiDevice', [trackId, slot, this._deviceName(name), note ?? DEFAULT_ROUTE_NOTE]);
      return;
    }
    this._addMidiRoute(name, trackId, slot, note);
  }
  clearMidiInject(trackId, slot) {
    this._midiRouted.delete(`${trackId}:${slot}`);
    this._tellNoteRoute(trackId, slot);
    this._removeMidiRoute(trackId, slot);
    this._send('/poptart/clearMidiInject', [trackId, slot]); // frees any device MIDIdefs for this sink
  }

  /**
   * "notes are (no longer) routed to this slot", for one of poptart's own devices.
   *
   * The ducker is the device that asks: with a route set its dip fires on those notes and not on
   * the clock, and the one thing it cannot work out for itself is the route being taken AWAY -
   * no notes arriving is also what a quiet bar sounds like. A plugin needs no telling, so a slot
   * holding one sends nothing. Trigger set on a device that has one says the same: struck, not
   * left to run (see triggerRoute).
   */
  _tellNoteRoute(trackId, slot) {
    const key = `${trackId}:${slot}`;
    if (!this._slotDevices.get(key)) return;
    const routed = this._midiRouted.has(key) || this._triggerSet.has(key);
    this._send('/poptart/deviceNoteRoute', [trackId, slot, routed ? 1 : 0]);
  }

  /**
   * The code sets (or no longer sets) the Trigger control of the device in a slot. A device that
   * has one rests between strikes as it does with notes routed in, so it is told the same way.
   */
  triggerRoute(trackId, slot, on) {
    const key = `${trackId}:${slot}`;
    const device = this._slotDevices.get(key);
    if (!device || !deviceParam(device, 'trigger')) return;
    if (on) this._triggerSet.add(key);
    else this._triggerSet.delete(key);
    this._tellNoteRoute(trackId, slot);
  }

  /**
   * One hit of a rhythm on a device's Trigger (see pattern-core's _scheduleStrikes): it strikes
   * the device at `targetTime` as a routed note does, a note and its off a moment later, by the
   * same way a routed note takes (see _note). A device with no Trigger is told nothing.
   */
  strikeDevice(trackId, slot, velocity, targetTime) {
    const device = this._slotDevices.get(`${trackId}:${slot}`);
    if (!device || !deviceParam(device, 'trigger')) return;
    this._note(trackId, slot, DEFAULT_ROUTE_NOTE, velocity, targetTime, true);
    this._note(trackId, slot, DEFAULT_ROUTE_NOTE, 0, targetTime + MIN_ROUTE_NOTE_SEC, false);
  }

  // --- internals ---

  _latency(targetTime) {
    return Math.max(0, targetTime - this.getTime());
  }

  _send(address, args) {
    if (!this._port) throw new Error('OscEngine not started - call start() first');
    this._port.send({ address, args: toOscArgs(args, address) });
  }

  _request(address, args, timeoutMs = REPLY_TIMEOUT_MS) {
    if (!this._port) return Promise.reject(new Error('OscEngine not started - call start() first'));

    const requestId = this._nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(requestId);
        reject(new Error(`${address} timed out waiting for a reply after ${timeoutMs}ms`));
      }, timeoutMs);

      this._pending.set(requestId, { resolve, reject, timer });
      this._port.send({ address, args: toOscArgs([requestId, ...args]) });
    });
  }

  // What the plugin scan is doing right now: { scanning, phase, probed, total, current, ... }.
  // The host shows it (the first run of a fresh machine is minutes of nothing otherwise) and the
  // engine's own "no such plugin" answers consult it.
  scanStatus() {
    return this._scan.snapshot();
  }

  // Where this run's engine log is being written, for doctor.js and for anyone being asked to
  // send one in.
  engineLogFile() {
    return engineLogPath();
  }

  // sclang says "Server 'poptart' exited with exit code 0" when scsynth dies - including when it
  // dies of a signal, which is how the exit code is 0 for a segfault. Nothing else noticed: the
  // UI kept claiming a working engine and a scan minutes in vanished without a word. Say it
  // loudly, and say what was lost, because what was lost is the whole scan: VSTPlugin writes its
  // plugin cache only when a search finishes, so an interrupted one leaves nothing behind.
  _watchServerDeath(text) {
    if (!/Server ['"]?\w*['"]? exited|Server exited/i.test(text)) return;
    if (this._stopping) {
      this._scan.cancel(); // expected; nothing to report
      return;
    }
    const died = this._scan.abort('the audio server exited during the scan');
    if (!died) return;
    const elapsed = Math.round(died.elapsedMs / 1000);
    const lines = [
      `the audio server exited during the plugin scan, after ${died.probed} of ${died.total || '?'} ` +
        `plugin(s) in ${elapsed}s. Those results were NOT saved - the plugin cache is only written ` +
        'when a scan finishes, so the next run starts over.',
    ];
    if (died.current) {
      if (this._journalFile) markProbeCrashed({ file: this._journalFile });
      lines.push(
        `it was probing ${died.current} at the time; poptart will skip that one on the next start ` +
          `(see ${this._journalFile ?? 'the scan journal in poptart\'s data folder'}).`,
      );
    }
    for (const line of lines) {
      // eslint-disable-next-line no-console
      console.error(`[poptart] ${line}`);
      this._log?.note(line);
    }
  }

  _handleMessage(msg) {
    if (this._views.handle(msg)) return;
    if (this._direct.handle(msg)) return;
    if (msg.address === '/fail') {
      // scsynth answering a command the direct path sent: the repair is sclang's (see
      // poptartServerFail), so it hears it as if it had sent the command itself.
      const args = (msg.args ?? []).map((a) => a?.value ?? a);
      const m = String(args[1] ?? '').match(/[0-9]+/);
      const id = Number.isInteger(args[2]) ? args[2] : m ? Number(m[0]) : null;
      if (['/n_set', '/u_cmd', '/s_new'].includes(String(args[0]))) this._direct.serverFailed(id);
      if (this._port) this._send('/poptart/fail', args.map((a) => (typeof a === 'number' || typeof a === 'string' ? a : String(a))));
      return;
    }
    if (msg.address === '/poptart/scanState') {
      // The engine script's own bracketing of a scan: ['started', folders] | ['folder', how many
      // are done] | ['finished', plugin count]. The
      // per-plugin counting comes from the log (see scan-progress.js); this is what says a scan
      // is running at all, which nothing downstream could otherwise know.
      const [state, count] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (String(state) === 'started') {
        this._scan.begin();
      } else if (String(state) === 'folder') {
        // One search directory finished: its plugins are in the dict and in the cache from this
        // moment, which is the host's cue to refetch the list.
        this._scan.folderDone(Number(count) || 0);
        return;
      } else {
        this._scan.end({ found: Number(count) || 0 });
        // A finished scan is proof that nothing in it was fatal, whatever the last probe printed.
        if (this._journalFile) noteProbe(null, { file: this._journalFile });
      }
      const at = this._scan.snapshot();
      this._log?.note(
        String(state) === 'started'
          ? `plugin scan started (${at.total || '?'} candidate(s))`
          : `plugin scan finished: ${at.found} plugin(s), ${at.probed} probed in ${Math.round(at.elapsedMs / 1000)}s`,
      );
      return;
    }
    if (msg.address === '/poptart/userLine') {
      // A line meant for the player's console rather than the engine log: [level, text], level
      // 'warn' or 'info' (a MIDI name that matches no input; the input one did match).
      const [level, text] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (String(level) === 'warn') this._warn(String(text));
      else {
        // eslint-disable-next-line no-console
        console.log(String(text));
        this.post?.(String(text));
      }
      return;
    }
    if (msg.address === '/poptart/midiIn') {
      // Live input feed: [deviceName, channel (1-16), number, value 0..1, kind]. `kind` is 'cc'
      // or 'note' - a cc 7 and a note 7 are different controls, and the DJ desk's learned
      // buttons are usually notes while its knobs and platters are ccs (see the forwarding
      // MIDIdefs in poptart.scd). Absent on an older sclang: read as 'cc', which is all that
      // was ever sent then.
      const [device, channel, num, value, kind] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onMidiIn === 'function') {
        this.onMidiIn(String(device), Number(channel), Number(num), Number(value), kind ? String(kind) : 'cc');
      }
      return;
    }
    if (msg.address === '/poptart/oscOpen') {
      // sclang has the OSC input port open (see oscEnable in poptart.scd): announce it so a
      // controller app's host browser finds this machine. Once per engine life - sclang sends
      // this once too, but a re-send is harmless.
      if (!this._oscAd) {
        const port = Number(msg.args?.[0]?.value ?? msg.args?.[0]) || this.oscInPort;
        this._oscAd = advertiseOsc(port);
        if (this._oscAd.pid != null) {
          recordEnginePids({ sclang: this._sclangProcess?.pid ?? null, scsynth: this._scsynthPid, 'dns-sd': this._oscAd.pid }, { file: this._pidfile });
        }
      }
      return;
    }
    if (msg.address === '/poptart/oscIn') {
      // Live OSC feed: [address, ...args] - one message as it reached the input port. Numeric
      // arguments only reach the store (see feedOsc); the address is the first argument.
      const [address, ...args] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onOscIn === 'function') this.onOscIn(String(address), args);
      return;
    }
    if (msg.address === '/poptart/songPos') {
      // A song player's actual playhead (song-seconds on the sample clock), ~2/sec while one
      // plays - the drift servo's measurement (see server.js's song section): [trackId, posSec].
      const [track, pos] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onSongPos === 'function') this.onSongPos(String(track), Number(pos));
      return;
    }
    if (msg.address === '/poptart/recLevel') {
      // Meter feed for a tapped track, ~20/sec while a record panel is open: [trackId, peak, rms],
      // both already reduced across the two channels engine-side.
      const [track, peak, rms] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onRecLevel === 'function') this.onRecLevel(String(track), Number(peak), Number(rms));
      return;
    }
    if (msg.address === '/poptart/mixLevel') {
      // Mixer meter feed for one monitored track, ~20/sec while the mixer is on:
      // [key, peakL, rmsL, peakR, rmsR]. Key "*" is the master bus.
      const [track, peakL, rmsL, peakR, rmsR] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onMixLevel === 'function') {
        this.onMixLevel(String(track), Number(peakL), Number(rmsL), Number(peakR), Number(rmsR));
      }
      return;
    }
    if (msg.address === '/poptart/masterLevel') {
      // The master meter's feed, ~20/sec for as long as the engine is up: [peak, rms] of every
      // hardware output summed to one stereo pair (the headphone cue pair aside), louder side.
      // A peak above 1 is an over.
      const [peak, rms] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onMasterLevel === 'function') this.onMasterLevel(Number(peak), Number(rms));
      return;
    }
    if (msg.address === '/poptart/deckLevel') {
      // DJ deck meter feed, ~20/sec per deck while deckMeters is on:
      // [deck (0 = A, 1 = B), peakL, rmsL, peakR, rmsR], pre-fader (see deckMeters).
      const [deck, peakL, rmsL, peakR, rmsR] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onDeckLevel === 'function') {
        this.onDeckLevel(Number(deck), Number(peakL), Number(rmsL), Number(peakR), Number(rmsR));
      }
      return;
    }
    if (msg.address === '/poptart/deckBands') {
      // The same feed's band energies: [deck, low, mid, high], mean-square per band over the
      // frame (see poptart_deck_meter). Shares, not levels - what colors the deck's waveform.
      const [deck, low, mid, high] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onDeckBands === 'function') {
        this.onDeckBands(Number(deck), Number(low), Number(mid), Number(high));
      }
      return;
    }
    if (msg.address === '/poptart/mixSpec') {
      // Mixer band-analyzer frame, ~20/sec: [key, then MIX_SPEC_VALUES_PER_BAND values per band]
      // in mixBandFreqs() order.
      const [track, ...values] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onMixSpec === 'function') this.onMixSpec(String(track), values.map(Number));
      return;
    }
    if (msg.address === '/poptart/midiNoteIn') {
      // Live note feed from an active midikeys()/midi() device route: [trackId, note, velocity
      // 0..1, isOn]. For a route in DEFER mode (a dynamic pitch-op chain - see setMidiNotes) the
      // edge arrives RAW and unplayed: map it here, answer sclang with the note to sound, and
      // hand the observers (MIDI record) the note as it sounds - the same post-transform feed a
      // direct route gives them.
      const [track, note, vel, on] = (msg.args ?? []).map((a) => a?.value ?? a);
      const trackId = String(track);
      const isOn = Number(on) !== 0;
      const defer = this._deferRoutes.get(trackId);
      if (defer) {
        let played;
        if (isOn) {
          played = defer.noteMap(Number(note), this.getTime());
          if (played == null) return; // a rest in the map: this key silently doesn't sound
          defer.held.set(Number(note), played);
          this._note(trackId, 0, played, Number(vel), this.getTime(), true);
        } else {
          played = defer.held.get(Number(note));
          if (played == null) return; // its on was silenced - nothing sounding to release
          defer.held.delete(Number(note));
          this._note(trackId, 0, played, 0, this.getTime(), false);
        }
        if (typeof this.onMidiNoteIn === 'function') this.onMidiNoteIn(trackId, played, Number(vel), isOn);
        return;
      }
      if (typeof this.onMidiNoteIn === 'function') this.onMidiNoteIn(trackId, Number(note), Number(vel), isOn);
      return;
    }
    if (msg.address === '/poptart/paramAutomated') {
      // A parameter moved in a plugin's own editor GUI: [trackId, slot, paramName, paramIndex, value 0..1].
      const [track, slot, name, index, value] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onParamAutomated === 'function') this.onParamAutomated(String(track), Number(slot), String(name), Number(index), Number(value));
      return;
    }
    if (msg.address === '/poptart/stateLanded') {
      // A program restore finished: [trackId, slot, seq, ok] (see setPluginState).
      const [track, slot, seq, ok] = (msg.args ?? []).map((a) => a?.value ?? a);
      this._settleState(`${track}|${Number(slot)}`, Number(ok) > 0, Number(seq));
      return;
    }
    if (msg.address === '/poptart/serverLoad') {
      // How full the audio server is, every few seconds: [nodes, limit, voices, peakCPU]. The
      // server cannot be asked how much REAL-TIME memory is left (scsynth does not report it), so
      // the node table is the proxy - what consumes that memory is nodes. Run out and scsynth
      // stops being able to create anything at all, and only a restart fixes it, so this exists to
      // be seen BEFORE that: on stage nobody is reading a log.
      const [nodes, limit, voices, cpu] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onServerLoad === 'function') {
        this.onServerLoad({ nodes: Number(nodes), limit: Number(limit), voices: Number(voices), cpu: Number(cpu) });
      }
      return;
    }
    if (msg.address === '/poptart/pluginEdited') {
      // The user changed something in a plugin's own editor window: [trackId, slot].
      const [track, slot] = (msg.args ?? []).map((a) => a?.value ?? a);
      if (typeof this.onPluginEdited === 'function') this.onPluginEdited(String(track), Number(slot));
      return;
    }
    if (msg.address === '/poptart/hotkey') {
      // A transport key typed into a plugin's editor window: ['eval' | 'stop'] (see onHotkey).
      const action = String(msg.args?.[0]?.value ?? msg.args?.[0] ?? '');
      if ((action === 'eval' || action === 'stop') && typeof this.onHotkey === 'function') this.onHotkey(action);
      return;
    }
    if (msg.address === '/poptart/deviceLive.data') {
      // A device's live state, answered inline: [requestId, count, position..., reportCount, report...]
      // (see the deviceLive OSCdef in poptart.scd).
      const args = (msg.args ?? []).map((a) => a?.value ?? a);
      this._liveAsks.get(args[0])?.(args.slice(1).map(Number));
      return;
    }
    if (!msg.address.endsWith('.reply')) return;

    const args = msg.args ?? [];
    const requestId = args[0]?.value ?? args[0];
    const pending = this._pending.get(requestId);
    if (!pending) return; // not one of ours (or already timed out) - ignore

    clearTimeout(pending.timer);
    this._pending.delete(requestId);

    const payloadArg = args[1];
    const payload = payloadArg?.value ?? payloadArg;
    if (msg.address.endsWith('.error.reply')) {
      pending.reject(new Error(String(payload)));
      return;
    }
    // Success replies carry a temp-file path, not inline JSON - payloads routinely exceed the
    // ~64KB UDP datagram limit (see replyOk in sc/poptart.scd).
    try {
      const json = fs.readFileSync(payload, 'utf8');
      fs.unlinkSync(payload);
      pending.resolve(JSON.parse(json));
    } catch (e) {
      pending.reject(new Error(`malformed reply for ${msg.address}: ${e.message}`));
    }
  }
}

module.exports = {
  OscEngine,
  envelopeSeconds,
  MIX_BAND_FREQS,
  resolveSclangPath,
  knownSclangLocations,
  onPath,
  diagnoseSclangOutput,
  clarifySclangLine,
  vstPluginExtensionDirs,
  systemVstPluginExtensionDirs,
  vstPluginExtensionInstalled,
  usingPrivateSc,
  activeExtensionsDir,
};
