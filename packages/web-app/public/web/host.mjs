// The server, in the page.
//
// The editor talks to poptart over a table of `"METHOD /path"` handlers, through one function
// that does the asking. On the desktop that function is a fetch and the table lives in a Node
// process; here the table lives in this file and the asking is a direct call. Keeping the SHAPE -
// a route table, an async call, a JSON-ish body - is what let the editor stay as it is, and it
// is also what leaves room for the host to move into a worker or a sandboxed frame later without
// the editor noticing.
//
// THREE KINDS OF ROUTE, and the difference is the honest part of this file:
//
//   - Served. The pattern language, the transport, storage, the device catalog. These are the
//     web build, and they do here what they do there.
//   - Answered empty. Things the editor asks about at startup that have no meaning without a
//     desktop: the plugin list, MIDI devices, the tempo-sharing session. An empty answer is
//     correct - there are none - and the editor's own code for "none" is already written.
//   - Refused, by name. Anything that would silently do nothing. A refusal reaches the editor's
//     console with a sentence saying what is missing and why, which is the same rule the engine
//     follows for the things it cannot do.
//
// The last two are listed explicitly rather than falling through a default, so that adding a
// route to the desktop and forgetting it here shows up as an unknown route rather than as a
// feature that quietly does nothing.

// Nothing is imported from the engine package here on purpose. The catalog and the storage are
// handed in, so this file works the same in a test with a stand-in graph as it does in a page,
// and the static build does not have to reproduce a relative path between two packages.

import { originOf } from './remote-packs.mjs';
import { registerPacks } from './samples.mjs';
import { createLiveNotes } from './live-notes.mjs';
import { createTrackRecorder } from './track-record.mjs';
import { finishTake, mintName } from './takes.mjs';

/** Where this program's source is. AGPL section 13 asks a page served over a network to say. */
const SOURCE_URL = 'https://github.com/glossings/poptart';

/** What the editor is told when it asks for something this build does not have. */
/**
 * How long a control dragged in the device panel takes to reach where it was put.
 *
 * Longer than the engine's own glide, and for a reason that is about gestures rather than taste:
 * a device reads each parameter once per audio block, so a value in motion is a staircase at the
 * block rate, and what decides whether that staircase is audible is how far the value travels
 * per step. A drag sends a new position every frame, so thirty milliseconds spreads each frame's
 * worth of movement over about a dozen steps instead of three.
 */
const PANEL_GLIDE_SEC = 0.03;
// How long an audition may sound: an event this long never gates a chop, so it plays out as
// recorded, and a whole long file still has an end. The desktop host uses the same figure.
const PREVIEW_SLICE_MAX_SEC = 600;

/**
 * Figure kinds that are a picture of what a device is DOING rather than of how it is set. These
 * are redrawn on every live poll whatever is or is not being driven, because nothing on a knob
 * says when they change: a granulator's grains move on their own, and an auto gain works out
 * its own correction.
 */
const LIVE_FIGURES = new Set(['sample', 'meter', 'transfer', 'eq', 'shaper', 'sweep', 'duck', 'bands', 'loop']);

class Unsupported extends Error {
  constructor(what, why) {
    super(`${what} is not in the browser build${why ? ` - ${why}` : ''}`);
    this.name = 'Unsupported';
    this.unsupported = true;
  }
}

/** Routes that exist on the desktop and have nothing to say here. The value is the empty answer. */
const EMPTY_ANSWERS = {
  // Each of these is the desktop's answer with nothing in it, field for field: the settings
  // tab reads every one of these names, and a missing one is a row that throws while drawing.
  'GET /api/link': { enabled: false, peers: 0, playing: false, bpm: null, available: false },
  // The settings tab draws these two rows as the page loads, so they answer rather than refuse.
  // The library is every pack the page knows, under the pack panel's root (see sample-map.mjs),
  // and neither plugin format is preferred because neither is here. Saving either is refused
  // below, where the reason belongs.
  'GET /api/samplesDir': { dir: '/packs', envOverride: false },
  'GET /api/preferVst3': { enabled: false },
  // One engine here, the page's own.
  'GET /api/audioEngine': { node: false, fromEnv: false, available: false },

  'POST /api/captureEditors': { ok: true },
};

/** Where samples() keeps what it downloads (remote-packs.mjs, manifestsOf and its listings). */
const REMOTE_PREFIX = 'remote/';

/** The pack panel's root here: every pack the page knows, as folders (see 'GET /api/browseDir'). */
const PACK_ROOT = '/packs';
const PACK_ROOT_PREFIX = /^\/packs\//;

/** Routes that are refused by name, with the reason the editor's console will show. */
const REFUSALS = {
  'POST /api/locateSample': ['finding a dropped file on disk', 'a page cannot see your disk'],
  'GET /api/pasteboardFiles': ['reading the clipboard for files', 'a page cannot see your disk'],
  'POST /api/samplesDir': ['choosing a sample folder', 'a page cannot see your disk'],
  'POST /api/preferVst3': ['choosing between plugin formats', 'there are no plugins to host'],
  'POST /api/audioEngine': ['choosing the desktop engine', 'the browser build has one engine'],
  'POST /api/patterns/wip/retention': ['expiring old sessions', 'nothing here is deleted on its own'],
};

export function createHost({
  patternCore,
  engine,
  transport,
  evaluator,
  storage,
  samples,
  catalog,
  panel = null,
  // The wavetable frames a `wavetable` figure is drawn from, as a function so the hundred
  // milliseconds of harmonic sums are not paid by a build that never opens a device window.
  tables = null,
  // Reading a file as a stack of wavetable frames, for the browser's preview. Handed in like
  // the panel is, so this file keeps knowing nothing about where a device comes from.
  wavetables = null,
  builtIn = [],
  builtInUrl = null,
  // The shipped packs' short names (`bd` is pt_kit's kick), as { id, of, file } - see samples.mjs.
  shortNames = [],
  library = { packs: [], problems: [] },
  remotePacks = null,
  // Lines for the editor's console that arrive between requests (samples() finishing a download,
  // a collision): drained by the same poll that carries plugin edits. Each is a string or
  // { text, level, fix } - see client.js's logLine.
  drainNotes = () => [],
  // The sample library: a folder on this computer, read where it lives (see local-folder.mjs).
  localFolder = null,
  // The sample map over every pack (see sample-map.mjs). Absent, the map routes say so.
  sampleMap = null,
  // The DJ desk (desk.mjs) and the folder its songs come from (music-folder.mjs). Absent, the
  // desk's routes say so.
  desk = null,
  musicFolder = null,
  // The music library's collection, its imports and its measuring pass (library.mjs). Absent,
  // the library is the playlists alone, as storage keeps them.
  musicLibrary = null,
  version = '0.1.1-web',
  // Which device the page plays to (see audio-output.mjs). Absent in a host built without a
  // page around it, which then answers as a machine with only the system default.
  outputs = null,
  // The page's MIDI access (see midi.mjs). Absent where the browser has none, or in a test.
  midi = null,
  // The page's audio inputs (see audio-input.mjs). Absent in a test, or a page with no inputs.
  inputs = null,
  // The transient detector the sampler slices with, for the slice editor's auto-slice: the
  // engine's own, handed in so the markers drawn are the chops a pattern with no set plays.
  slicing = null,
  // The prebake and the ★ library, run in the page (see prebake.mjs). Absent, both are kept and
  // said not to run.
  prebake = null,
  // The page's key-value store, for the settings kept here rather than in a song: the code view
  // mixer's controller mappings. Absent in a test or an isolated window, which keeps them in memory.
  settingsStore = null,
}) {
  const macroNames = {};

  // The code view mixer's controls learned on a controller, kept beside the desk's own mappings
  // (desk.mjs keeps those under settings/mix-midi). Loaded once, bound at once.
  const TRACK_MIDI_KEY = 'settings/track-midi';
  let trackMidiHeld = null;
  const trackMidi = {
    async load() {
      if (trackMidiHeld) return trackMidiHeld;
      const held = await settingsStore?.get?.(TRACK_MIDI_KEY).catch?.(() => null);
      trackMidiHeld = Array.isArray(held) ? held : [];
      return trackMidiHeld;
    },
    async save(binds) {
      trackMidiHeld = binds;
      await settingsStore?.put?.(TRACK_MIDI_KEY, binds)?.catch?.(() => {});
    },
  };
  trackMidi.load().then((binds) => {
    patternCore.setTrackBindings?.(binds);
    // Learned controls work from the start, as the desk's do: the page was let use MIDI when they were learned.
    if (binds.length && midi?.available) midi.enable().catch(() => {});
  }).catch(() => {});

  /**
   * The devices in the shape the editor's plugin browser and its `synth("`/`fx("` completion
   * read - on the desktop that list comes from the plugin scan, and here it is the catalog. The
   * format is what the browser prints beside each name.
   */
  function devicesAsPlugins() {
    return catalog.list().map((d) => ({ name: d.id, format: 'built in', isInstrument: d.kind === 'synth' }));
  }

  /** Every pack the page knows, built-in first, each with where its files are. */
  function allPacks() {
    const out = [];
    // A folder in the sample library with a shipped pack's name plays in its place, so it is listed
    // in its place too.
    const local = localFolder?.packs() ?? [];
    const mine = new Set(local.map((p) => p.manifest.id));
    for (const m of builtIn) if (!mine.has(m.id)) out.push({ manifest: m, urlFor: builtInUrl });
    for (const m of library.packs) out.push({ manifest: m, urlFor: library.urlFor ?? null });
    for (const p of remotePacks?.packs() ?? []) out.push(p);
    for (const p of local) out.push(p);
    return out;
  }

  /** What the pack panel browses and the sample map covers: every pack, and the files added here. */
  /**
   * For each samples() pack, the root a kit entry of one of its files starts with - the file's
   * origin less the file (remote-packs.mjs, originOf) - so the pack panel writes the entry as where
   * the file lives rather than as a name only this session's samples() lines give it.
   */
  function packOrigins() {
    const out = {};
    for (const { manifest: m } of remotePacks?.packs() ?? []) {
      const probe = originOf(m.base, '\u0000');
      if (probe) out[m.id] = probe.slice(0, probe.indexOf('\u0000')).replace(/\/$/, '');
    }
    return out;
  }

  function browsablePacks() {
    const added = (samples.addedPacks?.() ?? []).filter((m) => m.files.length && m.id !== 'wt' && m.id !== 'rec' && !samples.ownHidden?.(m.id));
    return [...allPacks().map((p) => p.manifest), ...added];
  }

  /** Where one file of a pack is served from, or null when the pack is not known here. */
  /** A sampler source's files, in index order, each with the key a slice set names it by. */
  function filesOfRef(ref) {
    if (ref.startsWith('rec:')) {
      const name = ref.slice(4);
      return (samples.names?.('rec') ?? []).includes(name) ? [{ key: `rec:${name}.wav`, name: `${name}.wav` }] : [];
    }
    if (ref.startsWith('file:')) return [];
    const id = ref.startsWith('sp:') ? ref.slice(3) : ref;
    const manifest = allPacks().find((p) => p.manifest.id === id)?.manifest ?? samples.addedPack?.(id);
    if (!manifest) {
      // A definition's files are keyed where they live, as the engine keys them (samples.mjs, fileKey).
      return (samples.definitionFiles?.(id) ?? []).map(({ pack, index }) => {
        const key = samples.fileKey?.(pack, index);
        return key ? { key, name: key.split('/').pop() } : null;
      }).filter(Boolean);
    }
    return manifest.files.map((f) => ({ key: `${id}/${f.file}`, name: String(f.file).split('/').pop() }));
  }

  /**
   * What samples() has kept here: the total, and a row per repository (at its commit) - the files
   * live under the repository whichever way a samples() line named it (the whole of it, one
   * folder, a prefix), so those spellings are one row, shown as the plainest of them. A kit's
   * files from a repository are the same files under the same keys, so they count toward it too.
   */
  async function downloadsNow() {
    const total = (await samples.downloaded?.(REMOTE_PREFIX)) ?? { bytes: 0, files: 0 };
    const groups = new Map(); // the repository's bases -> { keys, sources, bases }
    for (const r of (await remotePacks?.kept?.()) ?? []) {
      const id = [...r.bases].sort().join(' ');
      const g = groups.get(id) ?? { keys: [], sources: [], bases: r.bases };
      g.keys.push(r.key);
      g.sources.push(r.source);
      groups.set(id, g);
    }
    const repos = [];
    for (const g of groups.values()) {
      let bytes = 0;
      let files = 0;
      for (const base of g.bases) {
        const d = (await samples.downloaded?.(`${REMOTE_PREFIX}${base}`)) ?? { bytes: 0, files: 0 };
        bytes += d.bytes;
        files += d.files;
      }
      const source = [...g.sources].sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
      repos.push({ keys: g.keys, source, bytes, files });
    }
    repos.sort((a, b) => b.bytes - a.bytes || a.source.localeCompare(b.source));
    return { ...total, repos };
  }

  /** The pack and index a slice-set key names, or null. */
  function fileOfKey(key) {
    // The pack panel's own spelling, "/packs/pack/file", is the same file as "pack/file".
    const k = String(key ?? '').replace(PACK_ROOT_PREFIX, '');
    const origin = samples.originFile?.(k);
    if (origin) return { ...origin, name: k.split('/').pop() };
    if (k.startsWith('rec:')) {
      const name = k.slice(4).replace(/\.wav$/i, '');
      const names = samples.names?.('rec') ?? [];
      const index = names.indexOf(name);
      return index < 0 ? null : { pack: 'rec', index, name };
    }
    const cut = k.indexOf('/');
    if (cut < 0) return null;
    const pack = k.slice(0, cut);
    const file = k.slice(cut + 1);
    const manifest = allPacks().find((p) => p.manifest.id === pack)?.manifest ?? samples.addedPack?.(pack);
    const index = (manifest?.files ?? []).findIndex((f) => f.file === file);
    return index < 0 ? null : { pack, index, name: file };
  }

  // Object URLs for files that live only in this browser's store, made once each.
  const storedUrls = new Map();
  async function urlOfFile({ pack, index }) {
    const remote = fileUrlOf(pack, index);
    if (remote) return remote;
    const key = `${pack}/${index}`;
    if (storedUrls.has(key)) return storedUrls.get(key);
    const bytes = await samples.bytes?.(pack, index);
    if (!bytes || typeof URL?.createObjectURL !== 'function') return null;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
    storedUrls.set(key, url);
    return url;
  }

  function fileUrlOf(packId, index) {
    const found = allPacks().find((p) => p.manifest.id === packId);
    if (!found) {
      // A pack written as a list of other packs' files (a short name like `bd`, a _pack definition).
      const via = samples.resolveEntry?.(packId, index);
      return via && via.pack !== packId ? fileUrlOf(via.pack, via.index) : null;
    }
    const entry = found.manifest.files[index];
    if (!entry || !found.urlFor) return null;
    return found.urlFor(packId, entry.file);
  }

  /**
   * What a figure needs and a knob does not: the frames a wavetable picture draws, and the rate a
   * response curve is computed at. The tables are the shared built-in set, which is the same set
   * the synth in the audio thread is reading - a picture of a different copy would be a picture of
   * a different sound.
   */
  const figureOpts = (state = null, report = null) => ({
    // The shipped tables, then whatever this slot loaded into the spare slots: a loaded file's
    // frames are kept on the engine side for exactly this picture.
    tables: tables ? withLoadedTables(tables(), state?.tables) : null,
    // And the outline of any file loaded as audio rather than as a table.
    waves: state?.waves ?? null,
    // ...and any curve somebody drew for a control that takes one.
    shapes: state?.shapes ?? null,
    // ...and the lists a pattern handed over (a scale), for a picture tuned to one.
    lists: state?.lists ?? null,
    extras: state?.extras ?? null,
    // What the processor says it is doing right now, where it has been asked - the grains a
    // granulator has in the air. Only the live poll has one; a panel being built has not.
    report,
    sampleRate: engine.sampleRate ?? engine.context?.sampleRate ?? undefined,
    // The tempo the device is running at, for a picture drawn on the beat grid.
    bpm: state?.bpm ?? undefined,
  });

  /**
   * A table's frames small enough to draw and to send: a stack of a few dozen outlines, not a
   * megabyte of samples. Frames past the first few dozen are skipped evenly rather than
   * truncated, so the shape of the WHOLE table is what shows.
   */
  function drawableStack(frames) {
    const MAX_DRAWN = 48;
    const POINTS = 96;
    const step = Math.max(1, Math.ceil(frames.length / MAX_DRAWN));
    const stack = [];
    for (let f = 0; f < frames.length; f += step) {
      const frame = frames[f];
      const out = new Array(POINTS);
      for (let i = 0; i < POINTS; i++) out[i] = frame[Math.floor((i / POINTS) * frame.length)];
      stack.push(out);
    }
    return stack;
  }

  /**
   * The names a control that takes a sample can be pointed at, on the control itself.
   *
   * A wavetable control's list is the wavetable folder, which is a setting rather than part of
   * the device - so the device cannot carry it and the panel is where the two meet. Picking one
   * is an ordinary edit: it loads the file into a slot and writes the name into the code.
   */
  /**
   * Every control on a built panel, wherever it is drawn: in a section's own row, or on the
   * heading of a figure that took it over (a table control is drawn on the picture of the
   * table). Anything asking "what is this control's list" has to look in both places.
   */
  function widgetsOf(built) {
    const fromFigures = (figures) => figures.flatMap((f) => f.widgets ?? []);
    return [
      ...built.sections.flatMap((s) => [...s.widgets, ...fromFigures(s.figures)]),
      ...fromFigures(built.figures),
    ];
  }

  function withLoadable(built) {
    for (const widget of widgetsOf(built)) {
      if (widget.takes !== 'sample') continue;
      // Which pack a file added from the picker lands in: a table goes to the wavetable folder,
      // anything played goes in with the other added files.
      widget.pack = widget.sampleAs === 'wavetable' ? 'wt' : 'files';
    }
    return built;
  }

  function withLoadedTables(shipped, loaded) {
    if (!loaded) return shipped;
    const out = [...shipped];
    for (const [index, table] of Object.entries(loaded)) out[Number(index)] = table;
    return out;
  }

  /** A device's parameters in the shape the params panel and autocomplete expect. */
  function paramsOf(deviceId) {
    const descriptor = catalog.get(deviceId);
    if (!descriptor) return [];
    return descriptor.params.map((p, index) => ({
      name: p.name, label: p.unit, index, id: p.id, min: p.min, max: p.max,
      default: p.default, ui: p.ui, options: p.options ? [...p.options] : null, rate: p.rate,
      curve: p.curve ?? 'lin', curveExp: p.curveExp ?? null, step: p.step ?? null,
    }));
  }

  // ---- a device edited by hand -----------------------------------------------------------------
  //
  // Turning a knob in a device window is the same gesture as turning one in a plugin's own window
  // on the desktop, so it is filed the same way: the device's whole state is captured and the
  // editor writes it into the code under a name, as a `_preset(...)` definition with a
  // `.preset("name")` on the chain (see the editor's auto-pin section). Nothing is written per
  // control. A synth is a couple of dozen settings, and a window of knobs that each wrote their
  // own `.param()` call buried the pattern under a paragraph of numbers - and none of it could be
  // swapped, because a sound scattered across thirty calls has no name to swap.
  //
  // `conf` is the other half, and the reason it still exists: while it is on for a track, a
  // finished gesture writes the `.param()` call after all. That is the one somebody wants when
  // they are about to pattern a single control rather than save a sound.
  //
  // A capture happens WHEN THE WINDOW CLOSES, and never while it is open. That is the whole
  // difference from the desktop, and it is not a compromise - it is the thing a page can do that
  // a plugin host cannot. A plugin never says when you are finished with it, so the desktop has
  // to guess with a debounce, and every guess that fires mid-session writes the code, re-
  // evaluates, and pushes the state it captured a moment ago back over the knob now under your
  // hand. Here the window IS ours: closing it is the end of the edit, said out loud, so one
  // capture is taken, once, with nothing to fight.
  const dirty = new Map();      // "label|slot" -> { label, slot, preset } touched, not yet taken
  const captured = new Map();   // "label|slot" -> the edit the next poll drains
  let captureSeq = 0;
  let conf = null;              // { label, touched: Map } while a track is configuring

  // Slots whose window is open, and which therefore belong to your hands rather than to the
  // pattern. While one is held, nothing pushes a WHOLE PROGRAM into it - a `.preset("<a b>")`
  // coming round, a preset re-sent by an evaluation - because the sound in there is one nothing
  // else has yet: you made it a moment ago and the capture of it is still on its way to the code.
  // Without this the slot audibly flips to the old sound for a cycle and then back. Nothing else
  // stops: the notes play, the modulators run, every other track carries on.
  const heldByHand = new Set(); // "label|slot"

  function holdSlot(label, slot, on) {
    const key = `${label}|${slot}`;
    const scheduler = evaluator.schedulers?.get(label);
    if (on) {
      heldByHand.add(key);
      scheduler?.holdPluginState?.(slot, true);
      return;
    }
    if (!heldByHand.delete(key)) return;
    scheduler?.holdPluginState?.(slot, false);
    // What the slot holds now is whatever your hands left, which is not what the pattern last
    // sent - so the next swap loads rather than being skipped as already there.
    scheduler?.forgetAppliedState?.(slot);
  }

  /** "I am back in the code": every window's slot goes back to its pattern. */
  function releaseHeldSlots() {
    for (const key of [...heldByHand]) {
      const at = key.lastIndexOf('|');
      holdSlot(key.slice(0, at), Number(key.slice(at + 1)), false);
    }
  }

  /**
   * One finished gesture: a `.param()` call if that track is configuring, and otherwise a note
   * that this slot has been edited. Nothing is read out of the device here - see takeCapture.
   */
  function noteDeviceEdit(label, slot, param, arg) {
    // A control a state never holds (a looper's Record) is played, not edited: nothing to file.
    if (param.saved === false) return;
    if (conf?.label === label) {
      conf.touched.set(`${slot}:${param.id}`, { slot, name: param.name, id: param.id, value: arg });
      return;
    }
    const key = `${label}|${slot}`;
    if (dirty.has(key)) return;
    dirty.set(key, {
      label,
      slot,
      // Which named preset this slot was playing when the edit STARTED: the capture belongs in
      // that definition rather than in a new one, or shaping one preset by ear would file the
      // result under whichever name came round while you were working.
      preset: evaluator.schedulers?.get(label)?.livePreset?.(slot) ?? null,
    });
  }

  /**
   * Reads an edited slot's device and queues the capture for the editor's next poll. Called when
   * the window closes, and on a flush - anything about to write the buffer out somewhere it has
   * to be true (a save, an export, a share link) takes what is in the device now.
   */
  async function takeCapture(label, slot) {
    const key = `${label}|${slot}`;
    const edit = dirty.get(key);
    if (!edit) return;
    dirty.delete(key);
    const tid = evaluator.trackIds.get(label) ?? label;
    const state = engine.deviceState(tid, slot);
    if (!state) return;
    const held = await engine.getPluginState?.(tid, slot);
    if (!held) return;
    // A device window on the DJ FX unit's return belongs to the chain, not to the buffer: what it
    // left is pinned into the chain's own code (see the desk's fxPinState).
    if (desk?.isFxKey?.(label)) {
      await desk.fxPinState(slot, held);
      return;
    }
    captured.set(key, {
      trackId: label,
      slot,
      plugin: state.descriptor.id,
      preset: edit.preset,
      state: held,
      seq: ++captureSeq,
      // A capture of one of our devices carries every setting it has, so the `.param()` calls
      // that set those same controls are now a second, quieter copy of the preset - and the one
      // that wins, since a polled control is re-sent every tick. The editor drops them.
      replacesParams: true,
      // Gestures rather than settings (a looper's Record): never in the capture, so a `.param()`
      // setting one is the only thing saying it and stays.
      keepParams: state.descriptor.params.filter((p) => p.saved === false).flatMap((p) => [p.id, p.name]),
    });
  }

  /** Every slot with an edit still in it, taken now. */
  const takeAllCaptures = () => Promise.all([...dirty.values()].map(({ label, slot }) => takeCapture(label, slot)));

  // ---- live notes, and the MIDI that plays them -------------------------------------------------

  // Every note played by hand, per track label - what capture and the MIDI recorder read.
  // The header's capture keeps each live source's movement as it arrives (pattern-core's
  // motion.mjs), filed on a deck's clock when asked; a stopped deck has no position for it.
  patternCore.setMotionClock?.({
    now: () => engine.getTime(),
    cycleAt: (deck, sec) => {
      const c = evaluator.clockOf?.(deck) ?? transport;
      return c.paused ? null : c.cycleAt(sec);
    },
  });
  const liveNotes = createLiveNotes({
    nowCycle: () => transport.cycleAt(engine.getTime()),
    recordStartCycle: patternCore.recordStartCycle,
    snapshot: () => evaluator.transportForEditor(),
  });
  const labelOf = (id) => {
    for (const [label, tid] of evaluator.trackIds ?? []) if (tid === id) return label;
    return id;
  };
  // A device's note as it sounded on an instrument, logged under the track's label.
  engine.onLiveNote = (trackId, note, vel, isOn) => {
    liveNotes.edge(labelOf(trackId), note, vel, isOn);
    patternCore.stepRecordNote(labelOf(trackId), note, isOn && vel > 0); // step record (see pattern-core's stepRecordEdge)
  };
  // ...and the notes a pads() hit played on a track, the same way (see pattern-core's pads.mjs).
  patternCore.onPadPlayed?.((label, ev) => liveNotes.hit(label, ev));
  // A pattern named a MIDI device: ask for access now (the browser's prompt, once).
  engine.onMidiWanted = () => {
    midi?.enable().then(reportMidiNames, (err) => { if (!midiRefused) { midiRefused = true; console.warn(`[poptart] ${err.message}`); } });
  };
  let midiRefused = false;
  // Which input each MIDI device name in the code found, said in the console once per call and
  // name - or that it found none, and what is connected - as the desktop engine says when it
  // binds. Without it a wired controller and a misspelled one look the same until something sounds.
  const midiNamesSaid = new Set();
  const midiLines = [];
  async function reportMidiNames() {
    if (!midi?.enabled) return;
    const wanted = [
      ...(engine.midiRoutes?.deviceCalls?.() ?? []),
      ...(patternCore.midiDeviceCalls?.() ?? []).filter((w) => w.call === 'midicc'),
    ].filter((w) => !midiNamesSaid.has(`${w.call}|${w.device}`));
    if (!wanted.length) return;
    const names = await midi.inputs();
    for (const { call, device } of wanted) {
      midiNamesSaid.add(`${call}|${device}`);
      const hit = names.find((n) => n.toLowerCase().includes(device.toLowerCase()));
      midiLines.push(hit
        ? `${call}("${device}"): ${hit}`
        : { level: 'warn', text: `${call}("${device}"): no MIDI input matches - connected: ${names.join(', ') || 'none'}` });
    }
  }
  // Keys the computer keyboard has down, per label, so a stop can let them go.
  const kbHeld = new Map();

  // Bouncing a track to a recording, kept in this browser's recordings for sr("name").
  const recorder = typeof engine.recordTrack === 'function' ? createTrackRecorder({
    engine,
    transport,
    idOf: (label) => evaluator.trackIds.get(label) ?? label,
    labelOf,
    snapshot: () => evaluator.transportForEditor(),
    finishTake,
    mintName,
    names: () => samples.names?.('rec') ?? [],
    keep: async (name, bytes) => {
      await samples.addFile(`${name}.wav`, bytes, 'rec');
      if (patternCore?._pack && samples.addedPack) registerPacks(patternCore, [samples.addedPack('rec')]);
    },
  }) : null;
  const needRecorder = () => {
    if (!recorder) throw new Unsupported('recording', 'this host has no recorder');
    return recorder;
  };

  /** Runs `fn` with new definitions filed under the deck the body names (deck A when absent). */
  function liveOnDeck(body, fn) {
    patternCore.setDefOwner?.(body?.deck === 'b' ? 'b' : 'a');
    try {
      return fn();
    } finally {
      patternCore.setDefOwner?.('a');
    }
  }

  let replaysExpired = false; // see the replay routes
  const routes = {
    // ---- what the editor asks before anything else -------------------------------------------

    'GET /api/status': async () => ({
      loaded: true,
      error: null,
      scale: patternCore.globalScale(),
      tunings: patternCore.registeredTunings?.() ?? [], // none are read from files here; registered ones still travel
      groove: patternCore.globalGroove()
        ? { shape: patternCore.globalGroove().text, depth: patternCore.globalGroove().depth }
        : null,
      scan: null,
      // The desktop's audio server can fill up and stop being able to create anything; a page's
      // WebAudio graph has no such table to exhaust, so there is nothing to gauge and the editor
      // reads null as "no reading" rather than as a number.
      load: null,
      build: 'web',
      version,
    }),

    // The knob bank: one row per macro, named as the desktop names them.
    'GET /api/macros': async () => ({
      macros: Array.from({ length: patternCore.MACRO_COUNT }, (_, i) => ({
        index: i + 1,
        value: patternCore.macroValue(i + 1),
        name: macroNames[i + 1] || `Macro ${i + 1}`,
      })),
    }),
    'POST /api/macros/set': async (body) => {
      patternCore.setMacro(Number(body.index), Number(body.value));
      return {};
    },
    'POST /api/macros/name': async (body) => {
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 1 || index > patternCore.MACRO_COUNT) {
        throw new Error(`macro index must be 1..${patternCore.MACRO_COUNT}`);
      }
      const name = String(body.name ?? '').trim().slice(0, 24);
      macroNames[index] = name;
      return { name: name || `Macro ${index}` };
    },

    // ---- playing ------------------------------------------------------------------------------

    'POST /api/evaluate': async (body) => {
      // A repository named with samples() is read before the pattern is built, so the first
      // evaluate already knows its pack names (remote-packs.mjs; bounded wait).
      await remotePacks?.prepare(body.code ?? '');
      const result = await evaluator.evaluate(body.code ?? '', {
        start: body.start,
        arrangeFrom: body.arrangeFrom,
        deck: body.deck === 'b' ? 'b' : 'a',
        fresh: body.fresh === true,
        name: body.name ?? null,
      });
      // A shape the evaluation redefined reaches the devices already on it, playing or not.
      engine.refreshNamedShapes?.();
      // A midicc() read in the pattern itself (not bound to a parameter) wants MIDI too, and only
      // the language knows it was written.
      if (midi && !midi.enabled && patternCore.midiInUse?.()) engine.onMidiWanted?.();
      reportMidiNames().catch(() => {});
      globalThis.__poptartControllerModes?.(); // a grid controller in its programmer mode while notes are bound to it
      return result;
    },

    'POST /api/stop': async (body) => {
      // Keys still down on the computer keyboard are let go, so nothing is left sounding.
      const at = engine.getTime();
      for (const [label, held] of kbHeld) {
        const tid = evaluator.trackIds.get(label) ?? label;
        for (const { note, index } of held.values()) {
          engine.noteOff(tid, note, at);
          liveNotes.edge(label, note, 0, false, index);
        }
      }
      kbHeld.clear();
      // `deck` stops one deck of the DJ desk and leaves the other playing; `hush` takes its
      // voices too, which is how an audition ends as the finger comes up.
      return evaluator.stop(body?.deck === 'a' || body?.deck === 'b' ? body.deck : null, { hush: !!body?.hush });
    },

    // `deck` narrows the window to one deck's tracks, counted on that deck's own clock.
    'GET /api/highlight': async (_body, query) => evaluator.highlightWindow(
      Number(query.get('from') ?? 0),
      Number(query.get('count') ?? 32),
      query.get('deck'),
    ),

    // ---- the editor's inline widgets (pattern-core's widget-host.mjs, shared with the desktop) --

    // A control moved: its signal reads the new value on its next poll, no evaluation needed.
    'POST /api/widgets/set': async (body) => {
      const deck = body?.deck === 'b' ? 'b' : 'a';
      // `ago`: how long the edit waited in the editor, which a button's press is stamped back by.
      const ok = patternCore.setWidgetValue(deck, Number(body?.at), body?.value, body?.lit, Number(body?.ago) || 0);
      // The hand let go: a .record() on this control ends its take (see pattern-core's motion.mjs).
      if (body?.release) patternCore.releaseWidget?.(deck, Number(body?.at));
      return { ok };
    },
    // Learning a control from a MIDI controller - { on } - or a binding just learned, live before
    // the next evaluation - { deck, at, bind } (see pattern-core's widget-midi.mjs). Either wants
    // MIDI input, which here is the browser's prompt, once.
    'POST /api/widgets/learn': async (body) => {
      if (body?.bind !== undefined) patternCore.bindWidget(body?.deck === 'b' ? 'b' : 'a', Number(body?.at), body.bind);
      if (body?.tracing !== undefined) patternCore.traceWidget(body?.deck === 'b' ? 'b' : 'a', Number(body?.at), !!body.tracing);
      // { colors }: each bound control's track color, by where its call is - what its pads are lit in.
      if (body?.colors !== undefined) patternCore.setWidgetColors(body?.deck === 'b' ? 'b' : 'a', body.colors);
      // { names }: what the controller map calls each bound control, by where its call is.
      if (body?.names !== undefined) patternCore.setWidgetNames(body?.deck === 'b' ? 'b' : 'a', body.names);
      if (body?.on !== undefined) patternCore.setWidgetLearn(!!body.on);
      if ((body?.on || body?.bind) && midi && !midi.enabled) engine.onMidiWanted?.();
      if (body?.on !== undefined) globalThis.__poptartControllerModes?.();
      return { ok: true };
    },
    // The controller map: what each connected controller does now (see the desktop's route).
    'GET /api/widgets/map': async () => patternCore.controllerMap(midi?.enabled ? await midi.outputs() : []),
    // The code view mixer's controls bound to a controller (see the desktop's route): kept in this
    // browser's store beside the desk's own mappings, as the desk keeps those.
    'GET /api/mixer/midi': async () => ({ binds: await trackMidi.load() }),
    'POST /api/mixer/midi': async (body) => {
      if (body?.colors !== undefined) patternCore.setTrackColors(body?.deck === 'b' ? 'b' : 'a', body.colors);
      if (body?.flags !== undefined) patternCore.setTrackFlags(body?.deck === 'b' ? 'b' : 'a', body.flags);
      let binds = await trackMidi.load();
      if (body?.label && ['mute', 'solo', 'fader'].includes(body?.ctl)) {
        const deck = body.deck === 'b' ? 'b' : 'a';
        const rest = binds.filter((t) => !(t.deck === deck && t.label === body.label && t.ctl === body.ctl));
        binds = body.bind ? [...rest, { deck, label: String(body.label), ctl: body.ctl, bind: body.bind, device: body.device ?? null }] : rest;
        await trackMidi.save(binds);
        patternCore.setTrackBindings(binds);
        if (midi && !midi.enabled) engine.onMidiWanted?.();
        globalThis.__poptartControllerModes?.();
      }
      return { binds };
    },
    // Performance mode, the open track and the rings of a knob controller (see the desktop's route).
    'GET /api/widgets/performance': async () => patternCore.performanceState(),
    'POST /api/widgets/performance': async (body) => {
      if (body?.on !== undefined) patternCore.setPerformance(!!body.on);
      if (body?.device !== undefined) patternCore.setDeviceTrack(body.device?.deck, body.device?.label ?? null);
      if (body?.rings !== undefined) patternCore.setKnobRings(body?.deck === 'b' ? 'b' : 'a', body.rings);
      return patternCore.performanceState();
    },
    // Focus: the widget the editor is on, and each deck's tracks with such a widget (see the desktop's route).
    'POST /api/widgets/focus': async (body) => {
      if (body?.tracks !== undefined) patternCore.setFocusTracks(body?.deck === 'b' ? 'b' : 'a', body.tracks);
      if (body?.colors !== undefined) patternCore.setFocusTrackColors(body?.deck === 'b' ? 'b' : 'a', body.colors);
      if (body?.quantize !== undefined) patternCore.setCaptureQuantize(body.quantize);
      if (body?.focus !== undefined) patternCore.setFocus(body.focus);
      if (body?.knobs) patternCore.setFocusKnobs(body.knobs.deck, body.knobs.at, body.knobs.knobs ?? {}, body.knobs.pool ?? null);
      if (body?.span) patternCore.setFocusSeqSpan(body.span.deck, body.span.at, body.span.span, body.span.scale);
      return { ok: true };
    },
    // A row option written as a signal, read as the row's pass begins (see widget-host.mjs's option).
    'GET /api/widgets/option': async (_body, query) => evaluator.widgets?.option(query.get('deck') === 'b' ? 'b' : 'a', query.get('at'), query.get('key'), query.get('pos'))
      ?? { value: null },
    'GET /api/widgets/window': async (_body, query) => evaluator.widgets?.window(query.get('deck') === 'b' ? 'b' : 'a', query.get('from'), query.get('count'))
      ?? { from: 0, count: 0, views: [] },
    // Polled while a display of sound is on screen, which is also what keeps its tap armed.
    'GET /api/widgets/frames': async (_body, query) => evaluator.widgets?.frames(query.get('deck') === 'b' ? 'b' : 'a')
      ?? { frames: {}, over: [], now: {} },

    'GET /api/arrange': async (_body, query) => ({ arrange: evaluator.arrangeClockOf?.(query?.get('deck') === 'b' ? 'b' : 'a')?.snapshot() ?? evaluator.arrangeClock?.snapshot() ?? null }),

    'POST /api/arrangeEnd': async (body) => {
      // A deck ran off the end of its arrangement. Stopping it is the whole behavior - one deck
      // of the DJ desk, the other playing on. `ended` is what the editor waits for before it
      // lands its own stop - without it, it asks again every quarter second.
      const deck = body?.deck === 'b' ? 'b' : 'a';
      const result = evaluator.stop(desk ? deck : null);
      return { ended: true, ...result, arrange: evaluator.arrangeClockOf?.(deck)?.snapshot() ?? null };
    },
    'POST /api/arrangeUnlock': async (body) => {
      // app+L: let a looping region go. The clock answers with what it released, if anything.
      const deck = body?.deck === 'b' ? 'b' : 'a';
      const clock = evaluator.arrangeClockOf?.(deck) ?? evaluator.arrangeClock;
      if (!clock) return { released: null, arrange: null };
      const released = clock.release((evaluator.clockOf?.(deck) ?? transport).cycleAt(engine.getTime()));
      return { released, arrange: clock.snapshot() };
    },

    // A key on the computer keyboard (the roll's ⌨), played now and logged, as on the desktop.
    'POST /api/keyNote': async (body) => {
      const label = String(body.trackId ?? '');
      if (!label) return { ok: false, reason: 'no track' };
      const note = Math.round(Number(body.note));
      if (!Number.isFinite(note)) throw new Error('keyNote: note must be a number');
      const index = body.index == null ? null : Number(body.index);
      const key = Number.isFinite(index) ? `${note}:${Math.max(0, Math.round(index))}` : String(note);
      const tid = evaluator.trackIds.get(label) ?? label;
      const at = engine.getTime();
      let held = kbHeld.get(label);
      if (!held) kbHeld.set(label, (held = new Map()));
      if (body.isOn) {
        const vel = Math.max(0, Math.min(1, Number(body.vel ?? 1)));
        if (vel <= 0) return { ok: true };
        // A key pressed again without a keyup between: a new hit, cleanly.
        if (held.has(key)) {
          if (!held.get(key).struck) engine.noteOff(tid, note, at);
          liveNotes.edge(label, note, 0, false, index);
        }
        // A sampler answers no note-on: the key strikes the file, as the roll's audition does.
        const strike = body.sample ? patternCore.keyStrike?.(body.sample, { note, index, vel }) : null;
        if (strike) engine.playSample(tid, strike.ref, { ...strike.cfg, secPerCycle: 1 / transport.cps }, at, at + PREVIEW_SLICE_MAX_SEC);
        else engine.noteOn(tid, note, vel, at);
        held.set(key, { note, index, struck: !!strike }); // a struck file rings out: no note-off for it
        liveNotes.edge(label, note, vel, true, index);
      } else {
        if (!held.has(key)) return { ok: true };
        if (!held.get(key).struck) engine.noteOff(tid, note, at);
        held.delete(key);
        liveNotes.edge(label, note, 0, false, index);
      }
      return { ok: true };
    },
    'POST /api/previewNote': async (body) => routes['POST /api/keyNote'](body),

    // The header's capture: the latest phrase of every drawn control's movement, as takes.
    'POST /api/captureMotion': async () => ({ takes: patternCore.captureMotion() }),
    // A kit() setting turned in the Kit's window, kept for the capture as a device control moved
    // by hand is (see pattern-core's kitMove).
    'POST /api/kitMove': async (body) => {
      patternCore.feedParamMove(patternCore.kitMove(body));
      return {};
    },
    // A seq() head slider moved: played now, ahead of the evaluation its let-go writes (see
    // pattern-core's setSeqHand), and kept for the capture the same way (see pattern-core's seqMove).
    'POST /api/seqMove': async (body) => {
      patternCore.setSeqHand(body?.deck === 'b' ? 'b' : 'a', Number(body?.at), body?.option, body?.value);
      patternCore.feedParamMove(patternCore.seqMove(body));
      return {};
    },
    // An env() setting moved in its editor, kept for the capture (see pattern-core's feedEnvMoves).
    'POST /api/envMove': async (body) => {
      patternCore.feedEnvMoves(body ?? {});
      return {};
    },

    // What a track has had played on it lately, held keys closed at now - the roll's capture.
    // A track's pads take as piano roll notes (see the desktop's route and pattern-core's padsRollNotes).
    'POST /api/widgets/padsRoll': async (body) => {
      const sch = evaluator.schedulers?.get(String(body?.trackId ?? ''));
      if (!sch?.pattern) return { notes: [], mode: 'note' };
      return patternCore.padsRollNotes(sch.pattern, { cycles: Number(body?.cycles), grid: Number(body?.grid) });
    },
    'POST /api/liveNotes': async (body) => {
      const now = transport.cycleAt(engine.getTime());
      return { events: liveNotes.eventsFor(String(body?.trackId ?? ''), -Infinity, now), now, transport: evaluator.transportForEditor() };
    },

    // ---- track record: tap, arm, poll, cancel - and the master bus --------------------------------
    'POST /api/trackRecord/tap': async (body) => needRecorder().tap(String(body?.label ?? ''), !!body?.on),
    'POST /api/trackRecord/start': async (body) => needRecorder().start(body ?? {}),
    'GET /api/trackRecord/status': async () => needRecorder().status(),
    'POST /api/trackRecord/cancel': async () => needRecorder().cancel(),
    'POST /api/record': async (body) => needRecorder().recordMaster(body ?? {}),
    // The recordings, newest first, for sr("'s completion - a flat list, as on the desktop.
    'GET /api/recordings': async () => ({
      root: '',
      items: (samples.names?.('rec') ?? []).slice().reverse().map((name) => ({ name, month: '' })),
    }),

    // ---- MIDI record: arm, poll, cancel - the desktop's answers, from the same log ------------------
    'POST /api/midiRecord/start': async (body) => liveNotes.start(body ?? {}),
    'GET /api/midiRecord/status': async () => liveNotes.status(),
    'POST /api/midiRecord/cancel': async () => liveNotes.cancel(),

    // ---- MIDI devices ----------------------------------------------------------------------------

    // The inputs' names, for midicc("/midikeys(" completion. Asking is what prompts, and typing a
    // MIDI builder is the moment somebody means to use MIDI.
    'GET /api/midiDevices': async () => {
      if (!midi) return [];
      return midi.inputs();
    },
    // `ask=1` is the picker being reached for: the one moment this listing may prompt for access.
    'GET /api/midiClock': async (_body, query) => {
      const ask = query?.get('ask') === '1';
      if (!midi) {
        if (ask) throw new Unsupported('MIDI clock out', 'this browser has no MIDI');
        return { destinations: [], selected: null, active: null };
      }
      return midi.clockState({ ask });
    },
    // With no desk in this host there is no talk-back port to choose: an empty picker, as the
    // clock's is with no MIDI. (The page's desk answers this itself - see desk.mjs.)
    'GET /api/mix/feedback': async () => ({ destinations: [], selected: null, active: null, meters: false }),
    'POST /api/midiClock': async (body) => {
      if (!midi) throw new Unsupported('MIDI clock out', 'this browser has no MIDI');
      return midi.setClock(body?.device ?? null);
    },

    // ---- the pattern language's own registries -------------------------------------------------

    // What the pickers list. A library definition's contents ride along - a pack's files, a slice
    // set's markers, an automation's points - because unlike a buffer's they are nowhere in the
    // code the editor can read.
    'GET /api/rolls': async () => {
      const inLibrary = (p) => (p.library ? 'prebake' : null);
      return {
        rolls: patternCore.rollIds(),
        shapes: patternCore.shapeIds(),
        presets: patternCore.presetIds(),
        packs: patternCore.packIds().map((p) => ({ ...p, files: patternCore.lookupPack(p.id, inLibrary(p))?.files ?? [] })),
        sliceSets: patternCore.sliceSetIds().map((p) => ({ ...p, set: patternCore.lookupSlices(p.id, inLibrary(p)) ?? [] })),
        autos: patternCore.autoIds().map((p) => ({ ...p, points: patternCore.lookupAuto(p.id, inLibrary(p)) ?? [] })),
        grooves: patternCore.grooveIds().map((p) => ({ ...p, table: patternCore.lookupGroove(p.id, inLibrary(p)) ?? null })),
        pinned: prebake ? await prebake.pinnedList() : [],
      };
    },
    // A panel's live re-file of a definition lands in the deck whose buffer it is editing - each
    // deck has its own names. Body: { deck? }, deck A when absent.
    'POST /api/liveRoll': async (body) => {
      const id = body?.id;
      if (typeof id !== 'number' && typeof id !== 'string') throw new Error('liveRoll needs the roll id');
      liveOnDeck(body, () => patternCore.liveRoll(id, String(body.notes ?? ''), body.opts ?? {}));
      return { ok: true };
    },
    'POST /api/liveAuto': async (body) => ({ ok: liveOnDeck(body, () => patternCore.liveAuto(body.id, body.points)) !== undefined }),
    // A drawn shape being dragged: see the desktop server's route of the same name.
    'POST /api/liveShape': async (body) => {
      if (!Array.isArray(body?.from) || !Array.isArray(body?.to)) throw new Error('liveShape needs the shape before and after');
      let took = 0;
      const onB = body.deck === 'b';
      for (const [label, sched] of evaluator.schedulers ?? []) {
        if (String(label).startsWith('b:') === onB) took += sched.liveShape?.(body.from, body.to) ?? 0;
      }
      took += patternCore.liveShapeDef(onB ? 'b' : 'a', body.from, body.to); // a control's take
      return { ok: true, took };
    },
    'POST /api/liveGroove': async (body) => ({ ok: liveOnDeck(body, () => patternCore.liveGroove(body.id, String(body.table ?? ''))) !== undefined }),
    'POST /api/liveSlices': async (body) => ({ ok: liveOnDeck(body, () => patternCore.liveSlices(body.id, body.set)) !== undefined }),

    // ---- devices --------------------------------------------------------------------------------

    'POST /api/params': async (body) => ({ params: paramsOf(body.plugin ?? body.device) }),

    'GET /api/chainParams': async () => {
      // Every device on every playing track, with its parameters - one row per slot, which is
      // what the editor's parameter autocomplete and the params panel are built from.
      const slots = [];
      for (const [label, t] of evaluator.hlTracks) {
        const chain = [t.sig.instrument, ...(t.sig.fxChain ?? [])];
        chain.forEach((id, slot) => {
          if (id) slots.push({ track: label, slot, plugin: id, params: paramsOf(id) });
        });
      }
      return { slots };
    },

    // A double-click on a synth("…")/fx("…") name. On the desktop this opens the plugin's own
    // window and the answer says nothing; here there is no window to open, so the answer IS the
    // window: the panel generated from the device's descriptor, which the editor draws. That is
    // what tells the two builds apart at the one place they differ - an answer carrying a panel.
    'POST /api/showEditor': async (body) => {
      if (!panel) throw new Unsupported('opening a device window', 'this host was built without a panel');
      const label = String(body?.trackId ?? '');
      const slot = Number(body?.slot ?? 0);
      const tid = evaluator.trackIds.get(label) ?? label;
      // The device the code names, when it cannot go in that slot: said, as the evaluation said
      // it, rather than opening whatever the slot held before.
      const refused = body?.name ? engine.slotRefusal?.(String(body.name), slot) : null;
      if (refused) throw new Error(refused);
      const state = engine.deviceState(tid, slot);
      if (!state) throw new Error(`there is no device in slot ${slot} of "${label}" - evaluate the buffer and try again`);
      // The processor starts reporting where its controls are, so a control something else is
      // driving is drawn where it is rather than where it was set. Stopped when the window closes.
      engine.watchDevice?.(tid, slot, true);
      // The window is up, so the slot is yours until it closes (see holdSlot). A redraw of a window
      // already open after an evaluation is not opening it: the slot stays wherever a click in the
      // code left it, or a `.preset()` just added would be held off by the window showing it.
      if (!body?.refresh) holdSlot(label, slot, true);
      return {
        panel: withLoadable(panel.buildPanel(state.descriptor, state.values, state.driven, figureOpts(state))),
        trackId: label,
        slot,
      };
    },

    // A preset picked in a device window: loaded into the slot now, even over the window's own
    // hold - a deliberate "play this one" - once what the hands did is captured into the preset it
    // was done on (see the desktop's route of the same name).
    'POST /api/devicePreset': async (body) => {
      const label = String(body?.trackId ?? '');
      const slot = Number(body?.slot ?? 0);
      const name = body?.preset == null ? null : String(body.preset);
      if (name == null) return { loaded: false };
      await takeCapture(label, slot);
      const scheduler = evaluator.schedulers?.get(label);
      const why = scheduler?.holdPreset?.(slot, name, { force: true }) ?? null;
      scheduler?.holdPreset?.(slot, null);
      return { loaded: !!scheduler, why };
    },

    // The window closed: the processor can stop reporting.
    'POST /api/deviceWatch': async (body) => {
      const label = String(body?.trackId ?? '');
      const slot = Number(body?.slot ?? 0);
      const tid = evaluator.trackIds.get(label) ?? label;
      // The window closing is the end of the edit, so this is where the sound is read out of the
      // device - before the hold is lifted, so nothing can have pushed a program in first.
      if (!body?.on) {
        await takeCapture(label, slot);
        holdSlot(label, slot, false);
      }
      return { ok: !!engine.watchDevice?.(tid, slot, !!body?.on) };
    },

    // Where the driven controls of an open window are right now, and the pictures they move.
    // Polled by the editor while a window with something driven in it is open; the values come
    // from the processor's own reports, which is the only place a modulated control can be read.
    'POST /api/deviceLive': async (body) => {
      const label = String(body?.trackId ?? '');
      const slot = Number(body?.slot ?? 0);
      const tid = evaluator.trackIds.get(label) ?? label;
      const state = engine.deviceState(tid, slot);
      const live = state ? engine.liveValues?.(tid, slot) : null;
      if (!state || !live) return { values: null, figures: [] };
      const report = engine.liveReport?.(tid, slot) ?? null;
      const driven = [...state.driven.keys()];
      const values = {};
      for (const id of driven) {
        const p = panel.findParam(state.descriptor, id);
        if (p) values[id] = { value: live[id], position: panel.normalize(p, live[id]), text: panel.formatValue(p, live[id], state.extras?.[id] ?? null, { ...state.values, ...live }) };
      }
      const merged = { ...state.values, ...live };
      const opts = figureOpts(state, report);
      // A figure is redrawn where one of its parameters is being driven - and, whatever is
      // driving anything, where the picture is of what the device is DOING rather than of how it
      // is set. A granulator's grains move with nothing on a knob at all.
      const figures = (state.descriptor.figures ?? [])
        .filter((f) => LIVE_FIGURES.has(f.kind) || Object.values(f.params).some((id) => state.driven.has(id)))
        .map((f) => panel.figuresFor(state.descriptor, Object.values(f.params).find((id) => state.driven.has(id)) ?? Object.values(f.params)[0], merged, opts))
        .flat();
      const seen = new Set();
      return { values, figures: figures.filter((f) => (seen.has(f.id) ? false : seen.add(f.id))) };
    },

    // The scale a device tuned to one is on, for its window's degree cells - the desktop's route of
    // the same name, answer for answer.
    'POST /api/deviceScale': async (body) => {
      const label = String(body?.trackId ?? '');
      const slot = Number(body?.slot ?? 0);
      const scale = evaluator.schedulers?.get(label)?.scaleInEffect?.(slot) ?? null;
      return scale ?? { list: null, label: null, degrees: null };
    },

    // A knob moved in that panel. The gesture sends a 0..1 position and this turns it into a
    // real value on the parameter's own curve, because the units and the curve belong to the
    // descriptor and the panel should not have to carry a second copy of them. What comes back
    // is what to print under the knob and what to write in the code, so that a value set live
    // and a value written down can never disagree about how the same number is spelled.
    'POST /api/deviceParam': async (body) => {
      if (!panel) throw new Unsupported('setting a device parameter', 'this host was built without a panel');
      const label = String(body?.trackId ?? '');
      const slot = Number(body?.slot ?? 0);
      const tid = evaluator.trackIds.get(label) ?? label;
      const state = engine.deviceState(tid, slot);
      if (!state) throw new Error(`there is no device in slot ${slot} of "${label}"`);
      // A gesture that moves TWO controls at once - an equalizer vertex, which is a frequency
      // and a gain and has no business picking one of them per frame. Each is set the way a
      // single one would be, and the answer carries the pictures of all of them once.
      if (Array.isArray(body?.params)) {
        const done = [];
        const mark = patternCore.moveMark?.() ?? 0;
        for (const one of body.params) done.push(await routes['POST /api/deviceParam']({ ...one, trackId: label, slot, commit: false }));
        // Moved together, so captured together (see pattern-core's paramMovesTogether).
        patternCore.paramMovesTogether?.(mark, label, slot, done.map((r) => r.id));
        if (body.commit) {
          for (const one of body.params) {
            const p = panel.findParam(state.descriptor, String(one.id ?? ''));
            const after = engine.deviceState(tid, slot);
            if (p) noteDeviceEdit(label, slot, p, panel.paramArgFor(state.descriptor, p.id, after.values[p.id], after.extras));
          }
        }
        const seen = new Set();
        return { batch: done, figures: done.flatMap((r) => r.figures ?? []).filter((f) => (seen.has(f.id) ? false : seen.add(f.id))) };
      }
      const id = String(body?.id ?? '');
      const found = panel.findParam(state.descriptor, id);
      if (!found) throw new Error(`"${state.descriptor.id}" has no parameter called ${JSON.stringify(id)}`);
      // A file named for a parameter that takes one, or a curve drawn for a parameter that takes
      // one, is handed to the engine as written: it loads or samples it and points the control
      // at the slot it landed in. Everything else lands as a value.
      if (typeof body.sample === 'string' && (found.takes === 'sample' || found.takes === 'shape')) {
        engine.setParam(tid, slot, found.id, body.sample, engine.getTime(), 0);
        // The file is read and cut into frames after the call returns, so the answer waits for
        // it: a panel that drew the table straight away would draw the empty slot it was on a
        // moment ago, and the picture would sit there stale until something else redrew it.
        await engine.sampleSettled?.(tid, slot);
        const after = engine.deviceState(tid, slot);
        const value = after.values[found.id];
        if (body?.commit) noteDeviceEdit(label, slot, found, panel.paramArgFor(state.descriptor, found.id, value, after.extras));
        return {
          id: found.id, value, position: panel.normalize(found, value), name: found.name,
          text: panel.formatValue(found, value, after.extras?.[found.id] ?? null, after.values),
          arg: panel.paramArgFor(state.descriptor, found.id, value, after.extras),
          options: widgetsOf(panel.buildPanel(state.descriptor, after.values, after.driven, figureOpts(after))).find((w) => w.id === found.id)?.options ?? null,
          figures: panel.figuresFor ? panel.figuresFor(state.descriptor, found.id, after.values, figureOpts(after, engine.liveReport?.(tid, slot) ?? null)) : [],
        };
      }
      const value = body.position === undefined
        ? panel.clampParam(found, Number(body.value))
        : panel.valueFromPosition(state.descriptor, found.id, body.position);
      // Kept for the header's capture (pattern-core's feedParamMove): a sweep or a switch, not a
      // choice, a file or a control a state never holds. In the units `.param()` takes: a
      // position 0..1 for a sweep, the value itself for a count.
      const count = panel.isCount(found);
      if (!found.options && !found.takes && found.saved !== false) {
        const toggle = found.ui === 'toggle';
        const swept = !toggle && !count;
        patternCore.feedParamMove?.({
          deck: label.startsWith('b:') ? 'b' : 'a', trackId: label, slot, id: found.id, name: found.name,
          ...(swept
            ? { min: 0, max: 1, curve: 'lin', curveExp: null, step: null, value: panel.normalize(found, value) }
            : { min: found.min, max: found.max, curve: found.curve ?? 'lin', curveExp: found.curveExp ?? null, step: found.step ?? null, value }),
          widget: toggle ? 'toggle' : 'knob',
        });
      }
      // A control being dragged moves for as long as the gesture does, and a device reads each
      // parameter once per block - so the value is glided over a few blocks rather than stepped,
      // or the staircase is heard as a buzz over the sound. A setting that picks between named
      // states is stepped instead: gliding through an enum sweeps the ones in between.
      const stepped = !!(found.options || found.step || found.ui === 'toggle');
      // The engine takes what `.param()` takes: a position for a sweep, an index for a choice, the
      // count itself for a count.
      const arg = found.options ? Math.round(value)
        : found.ui === 'toggle' ? (value >= 0.5 ? 1 : 0)
          : count ? value : panel.normalize(found, value);
      // The hand's value stays rather than the code's being polled back over it; the editor writes
      // it into the code's `.param()`, and the next evaluation plays that.
      if (found.saved !== false) evaluator.schedulers?.get(label)?.takeParamByHand?.(slot, [found.id, found.name]);
      engine.setParam(tid, slot, found.id, arg, engine.getTime(), stepped ? 0 : PANEL_GLIDE_SEC);
      // The end of a gesture. What a finished gesture is WRITTEN as is decided in one place, so
      // that a knob, a number box and a drag on a picture all behave the same (see noteDeviceEdit).
      if (body?.commit) noteDeviceEdit(label, slot, found, panel.paramArgFor(state.descriptor, found.id, value, state.extras));
      return {
        id: found.id,
        value,
        position: panel.normalize(found, value),
        text: panel.formatValue(found, value, state.extras?.[found.id] ?? null, state.values),
        // The argument, not the whole call: the editor overwrites the argument of a `.param()`
        // that is already there rather than appending a second one.
        name: found.name,
        arg: panel.paramArgFor(state.descriptor, found.id, value, state.extras),
        // The pictures this parameter appears in, redrawn - a wavetable's waveform, a filter's
        // response, an envelope's curve. Only the ones that name it: a drag sends a parameter per
        // frame, and answering with all of them would rebuild a table stack to move a cutoff.
        figures: panel.figuresFor
          // Drawn with what the device is doing too, as the live poll's are: a ducker's lane lays
          // itself on the beat grid only with a report, and without one here it flipped between
          // that and the plain dip on every frame of a drag.
          ? panel.figuresFor(state.descriptor, found.id, { ...state.values, [found.id]: value }, figureOpts(state, engine.liveReport?.(tid, slot) ?? null))
          : [],
      };
    },

    // What has been captured since the last poll, for the editor to write into the code. The
    // editor polls this twice a second whatever else is happening, so it is also where the
    // scheduler's `.log()` lines are drained - which is why it answers rather than refusing even
    // when nothing here ever captures anything.
    'POST /api/pluginEdits': async (body) => {
      // About to write the buffer out somewhere it has to be true - a save, an export, a share
      // link. A window still open holds an edit that is not in the code yet, so take it now.
      if (body?.flush) await takeAllCaptures();
      const edits = [...captured.values()];
      captured.clear();
      // Nothing pending: capturing a parameter map is instant and interrupts nothing, so there is
      // never a gesture waiting for a quiet moment the way a plugin's is. The holds are drawn on
      // the code, so an open window shows which `.preset(...)` name it is keeping still.
      const holds = [...heldByHand].map((key) => {
        const at = key.lastIndexOf('|');
        const label = key.slice(0, at);
        const slot = Number(key.slice(at + 1));
        return { trackId: label, slot, preset: evaluator.schedulers?.get(label)?.livePreset?.(slot) ?? null, why: 'hand' };
      });
      // Never anything pending: an edit is taken the moment its window closes, which is now, so
      // there is no held gesture for the editor to warn about the way there is on the desktop.
      // Takes a control's .record() finished since the last poll (see pattern-core's motion.mjs).
      // ...and bare cc() calls a knob has filled in (see pattern-core's midi-learn.mjs).
      // How many whole programs the open window's device has had loaded, so the window redraws
      // when a preset lands in it.
      const shown = body?.panel ? evaluator.trackIds.get(String(body.panel.trackId)) ?? String(body.panel.trackId) : null;
      const panelProgram = shown != null ? engine.programCount?.(shown, Number(body.panel.slot ?? 0)) ?? null : null;
      return {
        edits, logs: [...drainNotes(), ...midiLines.splice(0)], pending: 0, holds, panelProgram, motionTakes: patternCore.takeMotionTakes?.() ?? [],
        ccLearns: patternCore.takeMidiLearns(), ccWaiting: patternCore.midiLearnWaiting(),
        // `params`: moves made in a plugin's own window, which this build has no plugins to make.
        params: [],
      };
    },

    // A control a hand took, given back to the code (the desktop's plugin windows - see server.js).
    'POST /api/paramHandBack': async (body) => {
      const label = String(body?.trackId ?? '');
      evaluator.schedulers?.get(label)?.releaseParamByHand?.(Number(body?.slot ?? 0), [String(body?.name ?? '')]);
      return { ok: true };
    },

    // A click in the buffer: every open window's slot goes back to its pattern (see holdSlot).
    'POST /api/releaseEditors': async () => {
      await takeAllCaptures();
      releaseHeldSlots();
      return { released: true };
    },

    // Turn "conf" capture on or off for a track: while it is on, a finished gesture in that
    // track's device windows writes a `.param()` call instead of being captured into a preset.
    // Only one track at a time, which is the desktop's rule too.
    'POST /api/confMode': async (body) => {
      const label = String(body?.trackId ?? '');
      conf = body?.on ? { label, touched: new Map() } : null;
      return { on: !!body?.on, trackId: label };
    },

    // Drain what was touched since the last poll, latest value per control, so a knob swept
    // between two polls lands once at the position it ended on.
    'POST /api/confPending': async (body) => {
      const label = String(body?.trackId ?? '');
      if (conf?.label !== label) return { active: false, params: [], trackId: null };
      const params = [...conf.touched.values()];
      conf.touched.clear();
      // The name the track goes by (the desktop answers a renamed track's new one; nothing renames
      // a track's session here, so it is the one asked about).
      return { active: true, params, trackId: conf.label };
    },

    // On the desktop these are the plugin scan. Here the answer is the same either way and a
    // "rescan" costs nothing, but it has to answer with the list: the editor replaces what it
    // knows with whatever comes back, so an empty answer would empty the browser and the
    // completion behind it.
    'GET /api/knownPlugins': async () => devicesAsPlugins(),
    'POST /api/scanPlugins': async () => ({ plugins: devicesAsPlugins(), crashed: [] }),

    // ---- the mixer's meters and plots -----------------------------------------------------------
    //
    // The desk polls the status about ten times a second while it is open, and the poll carries
    // which strips it is showing - so a folded group hands its analyzers back to its members.
    // Nothing is analyzed until the panel says so: every tap is built on the first poll after
    // monitoring goes on and thrown away when it goes off.

    'POST /api/mixer/monitor': async (body) => ({ on: engine.setMixMonitor?.(!!body?.on) ?? false }),

    'GET /api/mixer/status': async (_body, query) => {
      const asked = String(query.get('strips') ?? '').split(',').filter(Boolean);
      const labels = [...evaluator.hlTracks.keys()];
      // An empty list is the first poll, before the strips are built: everything playing.
      const shown = asked.length ? asked.filter((l) => labels.includes(l)) : labels;
      const read = engine.mixRead?.(shown.map((l) => evaluator.trackIds.get(l) ?? l))
        ?? { on: false, levels: {}, spec: {} };
      // Back into the labels the desk knows: the engine keys everything by track id, and '*' is
      // the master, which is nobody's track.
      const byLabel = (held) => {
        const out = {};
        for (const label of shown) {
          const value = held[evaluator.trackIds.get(label) ?? label];
          if (value !== undefined) out[label] = value;
        }
        if (held['*'] !== undefined) out['*'] = held['*'];
        return out;
      };
      return {
        on: read.on,
        tracks: labels,
        levels: byLabel(read.levels),
        spec: byLabel(read.spec),
        bandFreqs: engine.mixBandFreqs?.() ?? [],
        transport: evaluator.transportForEditor(),
      };
    },

    // ---- sample packs -----------------------------------------------------------------------------

    // The sounds tab's list, in the shape the desktop's folder scan produces: a name and the
    // files in index order, so a row can copy `s("pack:idx")`. `root` is the folder the desktop
    // tells somebody to fill when there is nothing here; there is no folder in this build.
    'GET /api/samples': async () => ({
      root: '',
      packs: [
        ...allPacks().map(({ manifest }) => ({
          name: manifest.id,
          files: manifest.files.map((f) => f.file),
          loaded: samples.has(manifest.id),
        })),
        // The files somebody added to this browser: one-offs under `files`, a wavetable folder
        // under `wt`. Listed only once there is something in them.
        ...(samples.addedPacks?.() ?? []).filter((m) => m.files.length && !samples.ownHidden?.(m.id)).map((m) => ({
          name: m.id,
          files: m.files.map((f) => f.file),
          loaded: true,
        })),
        // The short names, where no pack of that name plays instead.
        ...shortNames.filter((sn) => !allPacks().some((p) => p.manifest.id === sn.id)).map((sn) => ({
          name: sn.id,
          files: [sn.file],
          loaded: samples.has(sn.of),
        })),
      ],
      problems: library.problems,
    }),
    // A file added from the page - a wavetable, an impulse response, a sample - kept in this
    // browser's store under the `files` pack and answered with the name a `.param()` or `s()`
    // reaches it by.
    'POST /api/files/add': async (body) => {
      if (typeof samples.addFile !== 'function') throw new Unsupported('adding a file', 'this host has no file store');
      const name = String(body?.name ?? '').trim();
      if (!name) throw new Error('a file needs a name');
      if (!(body?.bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(body?.bytes)) throw new Error('a file needs its bytes');
      const pack = String(body?.pack ?? 'files');
      // A caller reading a whole folder passes `defer`, and finishes with /api/files/flush. Both
      // the manifest write and the registration below are O(the pack), so doing them per file is
      // quadratic - which a two-thousand-table library is large enough to feel.
      const defer = body?.defer === true;
      const added = await samples.addFile(name, body.bytes, pack, { defer });
      // Registered again so the language resolves the new name: `sp("wt:2")` and a table named in
      // a `.param()` both go through the pack the same way.
      if (!defer && patternCore?._pack && samples.addedPack) registerPacks(patternCore, [samples.addedPack(pack)]);
      return { ref: added.ref, index: added.index, name: added.name };
    },
    // The sample library folder: what the settings row says, and the four things it can do. A
    // folder arrives as the handle the page's own picker returned, or as the files of an ordinary
    // folder chooser - both are objects of this page, handed across without being copied.
    'GET /api/sampleFolder': async () => localFolder?.status() ?? { state: 'none', name: '', packs: 0, files: 0, truncated: false },
    'POST /api/sampleFolder': async (body) => {
      if (!localFolder) throw new Unsupported('choosing a sample folder', 'this host has no way to read one');
      await localFolder.choose(body?.source);
      return localFolder.status();
    },
    'POST /api/sampleFolder/reconnect': async () => {
      if (!(await localFolder?.reconnect())) throw new Error('the browser did not allow reading the folder');
      return localFolder.status();
    },
    'POST /api/sampleFolder/keep': async () => {
      if (!(await localFolder?.keepCopy())) throw new Error('there is no folder from this visit to keep a copy of');
      return localFolder.status();
    },
    // What samples() has downloaded and kept - a repository's files and the lists of them - and
    // letting it go. Everything under `remote/` in the store (remote-packs.mjs); the sample map's
    // analysis of those files is kept apart and stays, so a repository used again is on the map
    // without being read again.
    'GET /api/downloads': async () => downloadsNow(),
    // Body: { keys } lets one repository go - its files, and every list of them the ways it was
    // named (a row's `keys`); no keys, everything samples() downloaded.
    'POST /api/downloads/forget': async (body) => {
      const keys = Array.isArray(body?.keys) ? body.keys.map(String) : null;
      if (!keys?.length) {
        await samples.forgetDownloads?.(REMOTE_PREFIX);
        return downloadsNow();
      }
      const kept = (await remotePacks?.kept?.()) ?? [];
      const bases = new Set(kept.filter((r) => keys.includes(r.key)).flatMap((r) => r.bases));
      for (const base of bases) await samples.forgetDownloads?.(`${REMOTE_PREFIX}${base}`);
      for (const key of keys) await remotePacks?.forgetListing?.(key);
      return downloadsNow();
    },
    'POST /api/sampleFolder/forget': async () => {
      await localFolder?.forget();
      return localFolder?.status() ?? null;
    },
    // ---- the pack panel's browser, over packs -----------------------------------------------------
    //
    // The desktop's panel browses folders on the disk. Here the "folders" are the packs the page
    // knows, under one root: `/packs` lists them and `/packs/<pack>` lists its files, so a pick is
    // written into a `_pack()` list as "pack/file" - which the sample store plays - exactly as a
    // pick under the desktop's library is written relative to it.
    'GET /api/browseDir': async (_body, query) => {
      const at = String(query.get('path') ?? '').replace(/\/+$/, '');
      const pack = at.startsWith(`${PACK_ROOT}/`) ? browsablePacks().find((m) => m.id === at.slice(PACK_ROOT.length + 1)) : null;
      if (pack) return { path: `${PACK_ROOT}/${pack.id}`, parent: PACK_ROOT, dirs: [], files: pack.files.map((f) => f.file), samplesRoot: PACK_ROOT, origins: packOrigins() };
      return { path: PACK_ROOT, parent: null, dirs: browsablePacks().map((m) => m.id).sort(), files: [], samplesRoot: PACK_ROOT, origins: packOrigins() };
    },
    // Every file under a "folder" - the root or one pack - relative to it, filtered by the words
    // in `q`, all of which must appear in the path.
    'GET /api/findSamples': async (_body, query) => {
      const at = String(query.get('path') ?? PACK_ROOT).replace(/\/+$/, '') || PACK_ROOT;
      const limit = Math.max(1, Math.min(20000, Number(query.get('limit')) || 500));
      const only = at.startsWith(`${PACK_ROOT}/`) ? at.slice(PACK_ROOT.length + 1) : null;
      const all = [];
      for (const m of browsablePacks()) {
        if (only && m.id !== only) continue;
        for (const f of m.files) all.push(only ? f.file : `${m.id}/${f.file}`);
      }
      const terms = String(query.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const hits = terms.length ? all.filter((p) => terms.every((t) => p.toLowerCase().includes(t))) : all;
      return { path: only ? `${PACK_ROOT}/${only}` : PACK_ROOT, files: hits.slice(0, limit), matched: hits.length, total: all.length, truncated: false, origins: packOrigins() };
    },

    // ---- the sample map ---------------------------------------------------------------------------

    // Opening the map is what builds it, when it is behind the packs (see sample-map.mjs).
    'GET /api/sampleMap': async () => {
      if (!sampleMap) throw new Unsupported('the sample map', 'this host has none');
      const status = await sampleMap.ensure();
      return { ...sampleMap.snapshot(), status };
    },
    'GET /api/sampleMap/status': async () => sampleMap?.status() ?? { building: false, phase: 'idle', count: 0, sources: [] },
    'GET /api/sampleMap/sources': async () => {
      await sampleMap?.load();
      return { sources: sampleMap?.sources() ?? [], suggested: PACK_ROOT };
    },
    'POST /api/sampleMap/sources': async (body) => {
      if (!sampleMap) throw new Unsupported('the sample map', 'this host has none');
      return sampleMap.setSources(Array.isArray(body?.sources) ? body.sources : []);
    },
    'POST /api/sampleMap/rebuild': async (body) => {
      if (!sampleMap) throw new Unsupported('the sample map', 'this host has none');
      sampleMap.refresh({ force: !!body?.force });
      return sampleMap.status();
    },
    'GET /api/sampleMap/neighbors': async (_body, query) => {
      const file = String(query.get('path') ?? '');
      const k = Math.max(1, Math.min(50, Number(query.get('k')) || 15));
      const point = sampleMap?.pointOf(file) ?? null;
      return { indexed: !!point, point, neighbors: point ? sampleMap.neighbors(file, k) : [] };
    },
    'GET /api/sampleMap/point': async (_body, query) => ({ point: sampleMap?.pointOf(String(query.get('path') ?? '')) ?? null }),
    'POST /api/sampleMap/unique': async (body) => {
      const kit = Array.isArray(body?.kit) ? body.kit.map(String) : [];
      const opts = {};
      if (Array.isArray(body?.types)) opts.types = body.types;
      if (Array.isArray(body?.sources)) opts.sources = body.sources.map(Number);
      if (Array.isArray(body?.exclude)) opts.exclude = body.exclude.map(String);
      if (body?.typical === false) opts.typical = false;
      const file = sampleMap?.unique(kit, opts) ?? null;
      return { path: file, point: file ? sampleMap.pointOf(file) : null };
    },
    'POST /api/sampleMap/reshuffle': async (body) => {
      const kit = Array.isArray(body?.kit) ? body.kit.map(String) : [];
      const out = sampleMap?.reshuffle(kit) ?? kit;
      return { kit: out, points: out.map((p) => sampleMap?.pointOf(p) ?? null) };
    },
    'POST /api/sampleMap/newKit': async (body) => {
      const opts = Array.isArray(body?.types) ? { types: body.types.map(String) } : {};
      const out = sampleMap?.newKit(opts) ?? { kit: [], types: [], missing: opts.types ?? [] };
      return { ...out, points: out.kit.map((p) => sampleMap?.pointOf(p) ?? null) };
    },

    // The end of such a batch: the manifest written once and the pack registered once.
    'POST /api/files/flush': async (body) => {
      const pack = String(body?.pack ?? 'files');
      const manifest = (await samples.flushPack?.(pack)) ?? samples.addedPack?.(pack) ?? null;
      if (manifest && patternCore?._pack) registerPacks(patternCore, [manifest]);
      return { pack, count: manifest?.files.length ?? 0 };
    },
    // What is in one of those packs - the wavetable folder's files, for the table control's list
    // and for the settings row that says how many are kept.
    // The credits: what license this is, where its source is, and whose code each device is.
    // The device rows come from the catalog rather than a list kept by hand, which is what the
    // descriptor's license and source fields exist for. The notices file itself is served at
    // the root of the site beside this page (see build-web.mjs).
    'GET /api/about': async () => ({
      version,
      license: 'AGPL-3.0-only',
      source: SOURCE_URL,
      notices: 'THIRD-PARTY-NOTICES.md',
      devices: typeof catalog?.licenses === 'function' ? catalog.licenses() : [],
    }),
    'GET /api/files': async (_body, query) => {
      const pack = String(query.get('pack') ?? 'files');
      const manifest = samples.addedPack?.(pack) ?? null;
      return {
        pack,
        files: manifest ? manifest.files.map((f) => f.file) : [],
        // What this pack is costing the browser, so the settings row can say so rather than
        // leaving somebody to guess what a folder of two thousand files did to their quota.
        ...(await samples.packSize?.(pack) ?? { count: 0, bytes: 0 }),
      };
    },

    /**
     * One file drawn as the wavetable it would become: the frames, small, for the browser to
     * show before anything is loaded into a device.
     *
     * Cut here rather than in the device, and without the band-limited pyramid: a picture needs
     * the frames and nothing else, and building the pyramid for a file somebody is only looking
     * at would be a second of work per click.
     */
    'POST /api/wavetablePreview': async (body) => {
      if (!wavetables) throw new Unsupported('previewing a wavetable', 'this host was built without the table reader');
      const ref = String(body?.ref ?? '');
      const at = ref.indexOf(':');
      // A name with no pack in front of it is one of the device's own tables, which is not a
      // file at all - it is drawn from the frames the synth itself reads.
      if (at < 0) {
        const table = (tables?.() ?? []).find((t) => t?.name === ref);
        if (!table) throw new Error(`there is no table called ${JSON.stringify(ref)}`);
        const frames = table.mips.map((m) => m[0]);
        return { ref, name: ref, frameCount: table.frameCount, frameLength: frames[0].length, stack: drawableStack(frames) };
      }
      if (at === 0) throw new Error(`${JSON.stringify(ref)} is not a file - write "pack:name"`);
      const pack = ref.slice(0, at);
      const index = samples.indexOf?.(pack, ref.slice(at + 1));
      if (index == null) throw new Error(`there is no file called ${JSON.stringify(ref)} here`);
      const bytes = await samples.bytes?.(pack, index);
      if (!bytes) throw new Error(`${JSON.stringify(ref)} could not be read`);
      const wav = wavetables.decodeWav(bytes);
      let mono = wav.channels[0];
      if (wav.channels.length > 1) {
        mono = new Float32Array(wav.channels[0].length);
        for (const c of wav.channels) for (let i = 0; i < mono.length; i++) mono[i] += c[i] / wav.channels.length;
      }
      const frames = wavetables.framesOf(mono, wav.frameLength ?? 2048);
      return { ref, name: ref.slice(at + 1), frameCount: frames.length, frameLength: frames[0].length, sampleRate: wav.sampleRate, stack: drawableStack(frames) };
    },
    /**
     * One file drawn as its waveform, for the picker's preview of a sample.
     *
     * Peaks rather than samples: the picture is a couple of hundred columns wide and the file may
     * be minutes long, so what is sent is the loudest sample either way per column - which is
     * what a waveform IS at that width, not an approximation of one.
     */
    'POST /api/samplePreview': async (body) => {
      const ref = String(body?.ref ?? '');
      const at = ref.indexOf(':');
      if (at <= 0) throw new Error(`${JSON.stringify(ref)} is not a file - write "pack:name"`);
      const pack = ref.slice(0, at);
      const index = samples.indexOf?.(pack, ref.slice(at + 1));
      if (index == null) throw new Error(`there is no file called ${JSON.stringify(ref)} here`);
      // A pack the page has only registered is downloaded here. The picker can wait for it; the
      // engine, which asks inside a tick, cannot - which is why this is a route of its own.
      await samples.ready?.(pack);
      const held = samples.get?.(pack, index);
      if (!held?.buffer) throw new Error(`${JSON.stringify(ref)} could not be read`);
      const buffer = held.buffer;
      const COLUMNS = 220;
      const channels = buffer.numberOfChannels ?? 1;
      const data = buffer.getChannelData ? buffer.getChannelData(0) : (buffer.channels?.[0] ?? []);
      const per = Math.max(1, Math.floor(data.length / COLUMNS));
      const peaks = [];
      for (let i = 0; i + 1 < data.length; i += per) {
        let lo = 0;
        let hi = 0;
        for (let j = i; j < i + per && j < data.length; j++) {
          if (data[j] < lo) lo = data[j];
          if (data[j] > hi) hi = data[j];
        }
        peaks.push([lo, hi]);
      }
      return { ref, name: ref.slice(at + 1), channels, seconds: buffer.duration ?? data.length / (buffer.sampleRate || 48000), peaks };
    },

    'POST /api/files/clear': async (body) => {
      if (typeof samples.clearPack !== 'function') throw new Unsupported('forgetting files', 'this host has no file store');
      const pack = String(body?.pack ?? 'files');
      await samples.clearPack(pack);
      if (patternCore?._pack && samples.addedPack) registerPacks(patternCore, [samples.addedPack(pack)]);
      return { ok: true };
    },
    // A row held down in that list. The desktop streams the bytes from this path; a page has
    // nothing to stream from, so the answer is where the file already is and the editor fetches
    // it from there.
    'GET /api/sampleAudio': async (_body, query) => {
      // By key, as the slice editor and the pack player ask ("pack/file" or "rec:name.wav").
      if (query.get('file')) {
        const found = fileOfKey(query.get('file'));
        if (!found) throw new Error(`there is no sample called ${JSON.stringify(query.get('file'))} here`);
        const url = await urlOfFile(found);
        if (!url) throw new Error(`${query.get('file')} is not in this browser's store`);
        return { url };
      }
      const pack = query.get('pack');
      const index = Number(query.get('i') ?? 0);
      const url = fileUrlOf(pack, index) ?? await urlOfFile({ pack, index });
      if (!url) throw new Error(`there is no sample ${JSON.stringify(`${pack}:${index}`)} here`);
      return { url };
    },

    // ---- the slice editor --------------------------------------------------------------------------

    // One file of a sampler source, and the key a slice set names it by: "pack/file", or
    // "rec:name.wav" for a recording - the same key the engine looks the markers up by.
    'GET /api/sampleFile': async (_body, query) => {
      const ref = String(query.get('ref') ?? '').trim();
      if (!ref) throw new Error('sampleFile needs a source ref');
      const files = filesOfRef(ref);
      if (!files.length) return { ref, file: null, count: 0 };
      const n = Number(query.get('i'));
      const i = ((Math.round(Number.isFinite(n) ? n : 0) % files.length) + files.length) % files.length;
      const body = { ref, file: files[i].key, key: files[i].key, index: i, count: files.length };
      if (query.get('names')) body.names = files.map((f) => f.name);
      return body;
    },

    // A file's transients at a sensitivity: the detector .slice() chops on, so at 1 the markers
    // drawn are the slices a pattern with no set plays.
    'GET /api/sampleSlices': async (_body, query) => {
      const key = String(query.get('file') ?? '').trim();
      const found = fileOfKey(key);
      if (!found) throw new Error(`there is no sample called ${JSON.stringify(key)} here`);
      const sensitivity = Math.min(8, Math.max(1 / 8, Number(query.get('sensitivity')) || 1));
      const got = found.pack === 'rec' ? samples.named?.('rec', found.name) : samples.get(found.pack, found.index);
      const buffer = got?.buffer ?? got;
      if (!buffer || !slicing) return { file: key, sensitivity, slices: null };
      return { file: key, sensitivity, slices: slicing.detectOnsets(slicing.monoOf(buffer), buffer.sampleRate, { sensitivity }) };
    },

    // A chop played through the track, as the editor draws it or as the roll's slice rows name it.
    'POST /api/previewSlice': async (body) => {
      const label = String(body?.trackId ?? '');
      const tid = evaluator.trackIds.get(label);
      if (!label || !tid) return { ok: false, why: 'track not evaluated' };
      if (body.stop) { engine.hush(tid); return { ok: true }; }
      const ref = String(body.ref ?? '');
      const begin = Number(body.begin);
      const end = Number(body.end);
      if (!ref || !Number.isFinite(begin) || !Number.isFinite(end)) return { ok: false, why: 'bad request' };
      const now = engine.getTime();
      const cfg = { index: Math.round(Number(body.index) || 0), begin, end, vel: 1, secPerCycle: 1 / transport.cps };
      for (const key of ['attack', 'decay', 'sustain', 'release', 'speed', 'stretch', 'note']) {
        const v = Number(body[key]);
        if (body[key] != null && Number.isFinite(v)) cfg[key] = v;
      }
      const k = Number(body.slice);
      if (body.slice != null && Number.isFinite(k)) {
        cfg.slice = Math.round(k);
        const set = evaluator.schedulers?.get(label)?.sliceSetAt?.(now);
        if (set) cfg.slices = set;
      }
      const info = engine.playSample(tid, ref, cfg, now, now + PREVIEW_SLICE_MAX_SEC);
      return { ok: !info?.skipped, why: info?.skipped ?? null, durSec: info?.durSec ?? null };
    },
    // The `se("` completion walks a samples folder on disk. There is no folder here, so the
    // listing is empty and the popup simply stays shut.
    'GET /api/sampleFiles': async () => ({ root: '', dirs: [], files: [] }),

    // ---- storage --------------------------------------------------------------------------------

    'GET /api/patterns': async (_body, query) => storage.listAll(query.get('q') ?? ''),
    'POST /api/patterns/save': async (body) => {
      // What leaves this store carries its captured state in full, so the file is the whole
      // patch and opens on a machine that has never seen this browser.
      const { code, missing } = await storage.hydrateForExport(body.code ?? '');
      await storage.writePattern(body.name, code);
      return { ok: true, missing };
    },
    'POST /api/patterns/load': async (body) => {
      const code = await storage.readPattern(body.name);
      if (code == null) throw new Error(`there is no pattern called ${JSON.stringify(body.name)}`);
      return storage.dehydrateOnLoad(code);
    },
    'POST /api/patterns/delete': async (body) => {
      await storage.deletePattern(body.name);
      return { ok: true };
    },
    'POST /api/patterns/rename': async (body) => {
      await storage.renamePattern(body.from, body.to);
      return { ok: true };
    },

    // The playlists. A write answers with what was kept, which the editor takes as its copy.
    'GET /api/library': async () => storage.readLibrary(),
    'POST /api/library': async (body) => storage.writeLibrary(body),

    // Sessions are never expired here: nothing in this store is deleted on its own.
    'GET /api/patterns/wip/retention': async (_body, query) => ({
      months: 0,
      preview: { months: Number(query.get('months') ?? 0), sessions: 0, bytes: 0 },
    }),

    'POST /api/patterns/wip/save': async (body) => {
      await storage.writeWip(body.id, (await storage.dehydrateOnLoad(body.code ?? '')).code);
      return { ok: true };
    },
    'POST /api/patterns/wip/load': async (body) => {
      const code = await storage.readWip(body.id);
      if (code == null) throw new Error('that session is not here');
      return { code };
    },
    'POST /api/patterns/wip/delete': async (body) => {
      await storage.deleteWip(body.id);
      return { ok: true };
    },
    // A session's row of editor states, beside it - as the desktop keeps it.
    'POST /api/patterns/wip/states': async (body) => {
      const states = Array.isArray(body?.row?.states) ? body.row.states : [];
      if (states.length < 2) {
        await storage.writeWipStates(body.id, null);
        return { saved: false };
      }
      const kept = [];
      for (const s of states) kept.push((await storage.dehydrateOnLoad(String(s ?? ''))).code);
      const at = Math.min(kept.length - 1, Math.max(0, Math.round(Number(body.row.at) || 0)));
      await storage.writeWipStates(body.id, { at, states: kept });
      return { saved: true };
    },
    'POST /api/patterns/wip/states/load': async (body) => ({ row: await storage.readWipStates(body.id) }),

    // Replays (see storage.mjs). Old ones without a star expire on the first eval of a page load:
    // this build has no timer of its own to do it on.
    'POST /api/replays/record': async (body) => {
      const { code } = await storage.dehydrateOnLoad(body.code ?? '');
      const res = await storage.recordReplay({ deck: body.deck, code, start: body.start, name: body.name });
      if (!replaysExpired) {
        replaysExpired = true;
        await storage.pruneReplays(await storage.replayDays());
      }
      return res;
    },
    'GET /api/replays': async () => ({ replays: await storage.listReplays(), days: await storage.replayDays() }),
    'GET /api/replays/load': async (_body, query) => storage.loadReplay(query.get('id')),
    'POST /api/replays/keep': async (body) => storage.setReplayKept(body.id, !!body.kept),
    'POST /api/replays/delete': async (body) => storage.deleteReplay(body.id),
    'GET /api/replays/retention': async (_body, query) => {
      const days = await storage.replayDays();
      const asked = query.get('days') == null ? days : Number(query.get('days'));
      const { ids, bytes } = await storage.replaysOlderThan(asked);
      return { days, preview: { days: asked, replays: ids.length, bytes } };
    },
    'POST /api/replays/retention': async (body) => {
      const days = Math.max(0, Math.min(3650, Math.round(Number(body?.days ?? 0)) || 0));
      const { deleted, freed } = await storage.setReplayDays(days);
      return { days, deleted, freed };
    },

    'POST /api/snapshot': async (body) => ({ id: await storage.putSnapshot(body.code ?? '') }),
    // A snapshot that is gone is `code: null`, which the editor reads as a pruned link and says
    // so; an error here would read as a broken page instead.
    'GET /api/snapshot': async (_body, query) => ({ code: (await storage.getSnapshot(query.get('id'))) ?? null }),

    'GET /api/snippets': async (_body, query) => ({ snippets: await storage.listSnippets(query.get('q') ?? '') }),
    // Body: { name, title?, tags?, body, defs } - what the editor posts, as the desktop takes it.
    'POST /api/snippets/save': async (body) => {
      await storage.saveSnippet({
        name: body?.name,
        title: String(body?.title ?? ''),
        tags: body?.tags ?? [],
        body: String(body?.body ?? ''),
        defs: body?.defs,
      });
      return { name: String(body?.name ?? '').trim() };
    },
    'POST /api/snippets/delete': async (body) => {
      await storage.deleteSnippet(body.name);
      return { ok: true };
    },
    'POST /api/snippets/rename': async (body) => {
      await storage.renameSnippet(body.from, body.to);
      return { ok: true };
    },
    // The ★ library and the prebake, run in the page as the desktop runs them (see prebake.mjs).
    'POST /api/snippets/resolveDefs': async (body) => ({
      defs: prebake
        ? await prebake.resolveDefs(Array.isArray(body?.want) ? body.want : [])
        : (Array.isArray(body?.want) ? body.want : []).map((w) => ({ kind: String(w?.kind ?? ''), id: String(w?.id ?? ''), scope: String(w?.scope ?? ''), code: null, why: 'this host does not run the library' })),
    }),

    'GET /api/pinned': async () => ({ pinned: prebake ? await prebake.pinnedList() : [] }),
    'POST /api/pinned': async (body) => {
      if (!prebake) throw new Unsupported('the star library', 'this host does not run it');
      return prebake.pin(body ?? {});
    },
    'POST /api/pinned/remove': async (body) => {
      if (!prebake) throw new Unsupported('the star library', 'this host does not run it');
      return prebake.unpin({ kind: String(body?.kind ?? ''), id: String(body?.id ?? ''), scope: String(body?.scope ?? '') });
    },

    'GET /api/prebake': async () => ({ code: (await storage.readPrebake()) ?? '' }),
    'POST /api/prebake': async (body) => {
      await storage.writePrebake(body.code ?? '');
      return { ok: true, errors: prebake ? await prebake.run() : ['kept, but this host does not run the prebake'] };
    },

    'POST /api/blobs/hydrate': async (body) => storage.hydrateForExport(body.code ?? ''),
    'POST /api/blobs/dehydrate': async (body) => storage.dehydrateOnLoad(body.code ?? ''),
    'GET /api/blobs/stat': async (_body, query) => {
      const state = await storage.getBlob(query.get('id'));
      return { bytes: state == null ? null : state.length };
    },

    // ---- carrying work in and out ------------------------------------------------------------------

    // `audio=1` carries the files added here, the wavetables and the recordings too.
    'GET /api/export': async (_body, query) => storage.exportAll({ audio: query?.get?.('audio') === '1' }),
    'POST /api/import': async (body) => {
      const result = await storage.importAll(body.bundle, { overwrite: !!body.overwrite });
      // Imported audio is in the store; the sample store reads its lists again and decodes the
      // new files, and the language learns the packs' new names.
      if (result.audio?.written && typeof samples.loadFiles === 'function') {
        const packs = await samples.loadFiles();
        if (patternCore?._pack) registerPacks(patternCore, packs.filter((m) => m.files.length));
      }
      return result;
    },

    // ---- leases the desktop's panels take ------------------------------------------------------------

    // A mixer drag asks to hold a channel value while it lasts. Refused by name, which the
    // editor already handles: it drops the hold and lets the rest of the drag write code.
    'POST /api/channelHold': async (body) => ({ held: body?.value ?? null, why: 'the browser build does not hold a channel; the drag writes code instead' }),
    'POST /api/presetHold': async () => ({ why: 'presets are not held in the browser build' }),
  };

  // The output device. The desktop restarts its engine to change one; here only the context's
  // destination moves, so the answer comes straight back and nothing stops playing.
  const NO_OUTPUTS = {
    devices: [], selected: null, outputChannels: 2, outputChannelChoices: [2], audibleChannels: 2,
    cueAvailable: false, cueSelected: null, cueActive: null, canReveal: false, canChoose: false,
    warning: null,
  };
  // The inputs picked in settings. Opening one is instant here - nothing restarts - and the
  // language hears the new channel layout at once, so input("name", n) resolves on the next eval.
  routes['GET /api/audioInputs'] = async () => (inputs
    ? inputs.describe()
    : { available: false, devices: [], selected: [], names: {}, layout: null, active: null, warning: null, canReveal: false });
  routes['POST /api/audioInputs'] = async (body) => {
    if (!inputs) throw new Unsupported('choosing audio inputs', 'this page has none');
    if (body?.reveal) { await inputs.want(); return inputs.describe(); }
    return inputs.choose(Array.isArray(body?.uids) ? body.uids : []);
  };

  // How many output channels, and the counts this device can take - the engine's to say.
  const channelInfo = () => (typeof engine.outputChannelChoices === 'function'
    ? { outputChannels: engine.outputChannels, outputChannelChoices: engine.outputChannelChoices(), audibleChannels: Math.max(...engine.outputChannelChoices()) }
    : {});
  // The headphone cue's fields, as a host with no output to route one on answers them (the page's
  // own come from audio-output.mjs). Answered rather than left out - the settings tab reads every
  // one of them as the panel opens, and a missing field there is a row that logs an error instead
  // of drawing itself.
  const NO_CUE = {
    cueAvailable: false,
    cueSelected: null,
    cuePair: null,
    cuePairs: { device: null, pairs: [] },
    cuePreviewDevice: null,
    cueActive: null,
    cueDevices: false,
    cueWarning: 'this page has no audio output to send a headphone cue to',
  };
  routes['GET /api/audioDevices'] = async () => ({ ...NO_CUE, ...(outputs ? await outputs.describe() : structuredClone(NO_OUTPUTS)), ...channelInfo() });
  // More than two outputs: .o(n) reaches the other pairs. Instant here, as the device switch is.
  routes['POST /api/audioOutputChannels'] = async (body) => {
    if (typeof engine.setOutputChannels !== 'function') throw new Unsupported('choosing output channels', 'this engine is stereo only');
    const n = engine.setOutputChannels(Number(body?.channels) || 2);
    try { globalThis.localStorage?.setItem('poptart.outputChannels', String(n)); } catch { /* storage off */ }
    return channelInfo();
  };
  routes['POST /api/audioDevice'] = async (body) => {
    if (!outputs) throw new Unsupported('choosing an audio output', 'this host was built without one');
    if (body?.reveal) return outputs.reveal();
    const answer = await outputs.choose(body?.device ?? null);
    return { ...answer, warning: null };
  };

  // The headphone cue: on a pair of this output, or on a second device (see audio-output.mjs).
  // Instant here - nothing restarts - and the desk's cue buttons act on it at once.
  routes['POST /api/audioCueDevice'] = async (body) => {
    if (!outputs?.chooseCue) throw new Unsupported('the headphone cue', 'this host was built without an audio output');
    const answer = await outputs.chooseCue({ device: body?.device ?? null, pair: Number(body?.pair) || 0 });
    desk?.notify?.();
    return answer;
  };

  // ---- the DJ desk and the songs on its decks ---------------------------------------------------
  if (desk) Object.assign(routes, desk.routes);
  if (musicLibrary) Object.assign(routes, musicLibrary.routes);

  // The music folder (music-folder.mjs): what the settings row says, and what it can do. A folder
  // arrives as the handle the page's own picker returned, or as an ordinary chooser's files.
  const needMusic = () => {
    if (!musicFolder) throw new Unsupported('a music folder', 'this host has no way to read one');
    return musicFolder;
  };
  routes['GET /api/musicFolder'] = async () => musicFolder?.status() ?? { state: 'none', name: '', songs: 0, truncated: false };
  routes['POST /api/musicFolder'] = async (body) => {
    await needMusic().choose(body?.source);
    return musicFolder.status();
  };
  routes['POST /api/musicFolder/reconnect'] = async () => {
    if (!(await needMusic().reconnect())) throw new Error('the browser did not allow reading the folder');
    return musicFolder.status();
  };
  routes['POST /api/musicFolder/forget'] = async () => {
    await needMusic().forget();
    return musicFolder.status();
  };
  // The organize window's disk source, over the music folder: one directory at a time, the
  // desktop's browseSongDir shape, and every song under one for its tree search.
  routes['GET /api/songfiles'] = async (_body, query) => {
    if (!musicFolder || musicFolder.status().state === 'none') return { dir: '/music', parent: null, entries: [], empty: true };
    return musicFolder.browse(query.get('dir') || null);
  };
  routes['GET /api/songfiles/find'] = async (_body, query) => {
    const walked = needMusic().walk(query.get('dir') || null);
    const terms = String(query.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const hits = terms.length ? walked.files.filter((f) => terms.every((t) => f.toLowerCase().includes(t))) : walked.files;
    const limit = Math.max(1, Math.min(20000, Number(query.get('limit')) || 500));
    return { path: walked.path, files: hits.slice(0, limit), matched: hits.length, total: walked.files.length, truncated: walked.truncated };
  };
  routes['POST /api/songfiles/stat'] = async (body) => {
    const exists = {};
    for (const p of (Array.isArray(body?.paths) ? body.paths : []).slice(0, 2000)) {
      if (typeof p === 'string') exists[p] = !!musicFolder?.has(p);
    }
    return { exists };
  };
  // The organize window's preview player fetches a song's bytes from this path on the desktop;
  // here the page reads the file itself and answers with a URL for it.
  routes['GET /api/songAudio'] = async (_body, query) => {
    const file = await needMusic().file(String(query.get('file') ?? ''));
    return { url: URL.createObjectURL(file) };
  };

  for (const [key, answer] of Object.entries(EMPTY_ANSWERS)) {
    routes[key] = async () => structuredClone(answer);
  }
  for (const [key, [what, why]] of Object.entries(REFUSALS)) {
    routes[key] = async () => { throw new Unsupported(what, why); };
  }

  /**
   * What the editor calls in place of a request.
   *
   * The signature is the editor's own `api(method, path, body)`, and the contract is the same:
   * resolve with the answer, reject with an Error whose message is worth showing. A route that
   * does not exist rejects by name rather than resolving empty, because a typo in a path that
   * quietly returned nothing is a feature that appears to work and does not.
   */
  async function call(method, path, body = null) {
    const [pathname, search = ''] = String(path).split('?');
    const handler = routes[`${method} ${pathname}`];
    if (!handler) throw new Error(`no route for ${method} ${pathname} in the browser build`);
    return handler(body, new URLSearchParams(search));
  }

  /**
   * The push channels the desktop serves as event streams: the desk's, `/api/mix/events`, and the
   * controls' MIDI, `/api/widgets/events`.
   * `listener(kind, data)` hears what an EventSource would deliver: 'message' for an unnamed
   * frame and the event's name otherwise. Returns the close.
   */
  function events(path, listener) {
    if (String(path).split('?')[0] === '/api/mix/events') {
      if (!desk) throw new Unsupported('the DJ desk', 'this host has none');
      return desk.subscribe(listener);
    }
    // The MIDI that moves the controls drawn in the code (see the desktop's serveWidgetEvents).
    if (String(path).split('?')[0] === '/api/widgets/events') return patternCore.onWidgetMidi((msg) => listener('message', msg));
    throw new Error(`no event stream ${path} in the browser build`);
  }

  return { call, routes, events, Unsupported };
}

export { Unsupported };
