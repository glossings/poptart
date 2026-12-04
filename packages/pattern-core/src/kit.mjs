// kit(): eight small percussion sounds and a groove for them, played by the Kit instrument (a
// Drum's voice eight times over). The sounds sit an octave apart - 36 is the first, 48 the second,
// up to 120 - and a note within six semitones of a sound's own strikes it that much higher or
// lower, so moving a kit's notes (`.add(note(2))`) moves its pitch, not which sounds play.
//
// A SOUND IS ITS NAME. A row of the kit is named for the sound it plays - `rim_2c9` - its type,
// then the seed (base 36) its settings are thrown from around that type's own. So the code says
// every sound there is, eight short words, and a name typed by hand plays: `rim` alone is the
// type as it stands. The settings are the Drum's controls, in KIT_FIELDS' order - what the Kit
// reads from its Sounds list, eight sounds of them one after another. The list is made here at
// every evaluation, never written into the code, so the code only ever holds names and settings.
//
// A SETTING NOT WRITTEN FOLLOWS THE OLD RULE where the Drum has since given it a control of its
// own: Drop Time is DROP_SHARE of the sound's Decay and FM Decay is its Filter Decay, after the
// kit's decay has scaled them, and FM Snap is off, so a ratio plays as written. That is how the
// Drum played every sound before those controls were there, so a kit written then sounds as it did.
// Written beside a row, each is the sound's own (`algorithm` by its name or its index).
//
// A KIT IS THROWN BY SLOT. The first sound is a low one, the second a backbeat (a rim, a clap, a
// snare), the third a short bright tick, and the other five any of the rest, no type twice. A
// groove is thrown the same way: the low sound on the beat, the backbeat sparse, the tick on the
// offbeats, and the rest scattered thin and off the grid. Throwing the sounds again keeps each
// slot's part and leaves the held ones alone.
//
// Kept dependency-free, like acid.mjs: the editor throws and draws with this same code.

/** The Kit's controls for one sound, in the order its Sounds list holds them. */
export const KIT_FIELDS = Object.freeze([
  'pitch', 'material', 'edge', 'decay', 'ring', 'drop', 'click', 'noise', 'noisetone', 'noiselength',
  'noisetail', 'stutter', 'fm', 'fmratio', 'cutoff', 'resonance', 'filtersweep', 'filterdecay', 'drive',
  'droptime', 'fmdecay', 'fmsnap', 'fmfeedback', 'fmnoise', 'fm2', 'fm2ratio', 'algorithm', 'level',
]);
/** The Drum's Algorithm options, by index. */
export const KIT_ALGORITHMS = Object.freeze(['series', 'parallel', 'pair']);
/** The share of Decay a sound's Drop falls back over when no Drop Time is written (the Drum's DROP_SHARE). */
const DROP_SHARE = 0.12;

/** How many sounds a kit has, and the note the first is played by. */
export const KIT_SOUNDS = 8;
export const KIT_FIRST_NOTE = 36;
/** The note sound `i` is struck by, as written: an octave apart. */
export const kitNoteOf = (i) => KIT_FIRST_NOTE + 12 * i;
// How loud a thrown sound is, and how far either way: several hits land on one step, and eight
// sounds at the Drum's own level together go past full scale.
const KIT_LEVEL = 0.4;
const KIT_LEVEL_MOVE = 0.1;

/** How many steps a thrown groove has. */
export const KIT_STEPS = 16;

// The Drum's own ranges, which every thrown value is kept in.
const RANGES = {
  pitch: [-48, 48], material: [0, 1], edge: [0, 1], decay: [0.01, 4], ring: [0, 1], drop: [0, 48],
  click: [0, 1], noise: [0, 1], noisetone: [100, 16000], noiselength: [0.01, 2], noisetail: [0, 1],
  stutter: [0, 1], fm: [0, 1], fmratio: [0.25, 8], cutoff: [40, 20000], resonance: [0, 1],
  filtersweep: [-96, 96], filterdecay: [0.005, 4], drive: [0, 1], droptime: [0.001, 2], fmdecay: [0.005, 4],
  fmsnap: [0, 1], fmfeedback: [0, 1], fmnoise: [0, 1], fm2: [0, 1], fm2ratio: [0.25, 8], algorithm: [0, 2],
  level: [0, 1],
};

const DEFAULTS = {
  pitch: 0, material: 1, edge: 0, decay: 0.4, ring: 0, drop: 2, click: 0.2, noise: 0.1, noisetone: 3000,
  noiselength: 0.15, noisetail: 0, stutter: 0, fm: 0, fmratio: 1, cutoff: 20000, resonance: 0,
  filtersweep: 0, filterdecay: 0.2, drive: 0, fmsnap: 0, fmfeedback: 0, fmnoise: 0, fm2: 0, fm2ratio: 1,
  algorithm: 0, level: 0.8,
};
// The settings that follow another when not written (see the header): Drop Time and FM Decay.
const FOLLOWS = { droptime: (s) => DROP_SHARE * s.decay, fmdecay: (s) => s.filterdecay };

// Each type: where it sits (on the Drum's controls), how far a throw moves it - `pitch` in
// semitones either way, `time` the decays and lengths by up to that many octaves either way, `mix`
// the 0..1 controls by up to that much - and its part in a groove.
const TYPES = {
  boom: { part: 'low', moves: { pitch: 4, time: 0.5, mix: 0.1 },
    at: { pitch: -18, material: 0.2, decay: 0.45, drop: 6, click: 0.2, noise: 0.04, noisetone: 500, noiselength: 0.05, cutoff: 160, resonance: 0.6, filtersweep: 36, filterdecay: 0.08 } },
  thud: { part: 'low', moves: { pitch: 4, time: 0.5, mix: 0.1 },
    at: { pitch: -15, material: 0.9, decay: 0.35, drop: 3, click: 0.15, noise: 0.03, noisetone: 900, noiselength: 0.04, cutoff: 600, resonance: 0.2, filtersweep: 24, filterdecay: 0.05 } },
  doum: { part: 'low', moves: { pitch: 4, time: 0.5, mix: 0.1 },
    at: { pitch: -10, material: 1, decay: 0.6, drop: 0.5, click: 0.2, noise: 0.03, noisetone: 1000, noiselength: 0.08 } },
  rim: { part: 'back', moves: { pitch: 5, time: 0.4, mix: 0.15 },
    at: { pitch: 10, material: 0.75, edge: 0.3, decay: 0.025, drop: 0, click: 1, noise: 0.7, noisetone: 2500, noiselength: 0.015 } },
  clap: { part: 'back', moves: { pitch: 0, time: 0.4, mix: 0.15 },
    at: { pitch: 0, material: 0, decay: 0.1, drop: 0, click: 0, noise: 1, noisetone: 1200, noiselength: 0.09, noisetail: 0.3, stutter: 0.5 } },
  snap: { part: 'back', moves: { pitch: 4, time: 0.4, mix: 0.15 },
    at: { pitch: -2, material: 0.2, decay: 0.08, drop: 3, click: 0.3, noise: 0.8, noisetone: 3500, noiselength: 0.06 } },
  tick: { part: 'tick', moves: { pitch: 6, time: 0.4, mix: 0.1 },
    at: { pitch: 30, material: 0, decay: 0.012, drop: 0, click: 0.8, noise: 0.5, noisetone: 9000, noiselength: 0.01 } },
  hiss: { part: 'tick', moves: { pitch: 0, time: 0.5, mix: 0.1 },
    at: { pitch: 24, material: 0, decay: 0.01, drop: 0, click: 0.1, noise: 1, noisetone: 8000, noiselength: 0.03 } },
  clave: { part: 'tick', moves: { pitch: 5, time: 0.4, mix: 0.1 },
    at: { pitch: 38, material: 0, decay: 0.05, drop: 0, click: 0.1, noise: 0, noisetone: 6000, noiselength: 0.02 } },
  block: { part: 'perc', moves: { pitch: 6, time: 0.4, mix: 0.15 },
    at: { pitch: 26, material: 1, decay: 0.2, drop: 0, click: 0.5, noise: 0.3, noisetone: 3000, noiselength: 0.03 } },
  tock: { part: 'perc', moves: { pitch: 6, time: 0.4, mix: 0.15 },
    at: { pitch: 5, material: 0.6, decay: 0.12, drop: 2, click: 0.5, noise: 0.1, noisetone: 2000, noiselength: 0.03, cutoff: 800, resonance: 0.7, filtersweep: 36, filterdecay: 0.02 } },
  conga: { part: 'perc', moves: { pitch: 5, time: 0.4, mix: 0.1 },
    at: { pitch: -8, material: 1, decay: 0.5, drop: 0.5, click: 0.3, noise: 0.1, noisetone: 800, noiselength: 0.06 } },
  bongo: { part: 'perc', moves: { pitch: 5, time: 0.4, mix: 0.15 },
    at: { pitch: 4, material: 0.85, edge: 0.4, ring: 0.5, decay: 0.15, drop: 0.5, click: 0.3, noise: 0.25, noisetone: 1500, noiselength: 0.04 } },
  tom: { part: 'perc', moves: { pitch: 6, time: 0.4, mix: 0.1 },
    at: { pitch: -10, material: 0.05, decay: 0.3, drop: 2, click: 0.15, noise: 0.02, noisetone: 1500, noiselength: 0.05 } },
  ping: { part: 'perc', moves: { pitch: 7, time: 0.5, mix: 0.1 },
    at: { pitch: 19, material: 0, decay: 0.15, drop: 0, click: 0.05, noise: 0, noisetone: 3000, noiselength: 0.02 } },
  bell: { part: 'perc', moves: { pitch: 7, time: 0.4, mix: 0.15 },
    at: { pitch: 14, material: 0.5, ring: 0.7, decay: 0.35, drop: 0, click: 0.2, noise: 0, fm: 0.4, fmratio: 2.71, filterdecay: 0.2 } },
  zip: { part: 'perc', moves: { pitch: 6, time: 0.4, mix: 0.15 },
    at: { pitch: 12, material: 0, decay: 0.08, drop: 18, click: 0.2, noise: 0, fm: 0.5, fmratio: 1.5, cutoff: 1500, resonance: 0.7, filtersweep: 48, filterdecay: 0.04 } },
};

/** Every type of sound, by name. */
export const KIT_TYPES = Object.freeze(Object.keys(TYPES));
const PARTS = ['low', 'back', 'tick'];
const typesOf = (part) => KIT_TYPES.filter((t) => TYPES[t].part === part);

/** The part a slot plays: the first three their own, the rest any perc. */
export const kitPartOf = (slot) => PARTS[slot] ?? 'perc';

// A small PRNG: the same numbers for the same seed, here and in the editor.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hashText = (s) => {
  let h = 2166136261;
  for (const ch of String(s)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
};

const SEED_SPAN = 36 ** 4;
/** A new seed for a sound or a throw. */
export const newKitSeed = (random = Math.random) => Math.floor(random() * SEED_SPAN);

/** A sound's name: its type, and its seed when it has one. */
export const kitSoundName = (type, seed = null) => (seed == null ? type : `${type}_${Math.trunc(seed).toString(36)}`);

/** A row's name read as a sound: `{ type, seed }` (seed null for the type as it stands), or null. */
export function parseKitSound(name) {
  const m = /^([a-z]+)(?:_([0-9a-z]+))?$/.exec(String(name ?? '').trim());
  if (!m || !TYPES[m[1]]) return null;
  return { type: m[1], seed: m[2] === undefined ? null : parseInt(m[2], 36) };
}

const clamp = (k, v) => Math.min(RANGES[k][1], Math.max(RANGES[k][0], v));
const TIMES = new Set(['decay', 'noiselength', 'filterdecay']);

/** A written setting as a number: Algorithm also by its option's name. */
function settingValue(k, v) {
  if (k === 'algorithm' && typeof v === 'string') {
    const i = KIT_ALGORITHMS.indexOf(v.trim().toLowerCase());
    return i >= 0 ? i : NaN;
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  return Number(v);
}
const MIXES = new Set(['material', 'edge', 'ring', 'click', 'noise', 'noisetail', 'stutter', 'fm', 'resonance', 'drive']);

/**
 * A sound's settings, `{ field: value }`: its type's, moved by its seed, then `overrides` - the
 * settings written beside its row - over them. A name that is no sound is the Drum's defaults.
 */
export function kitSound(name, overrides = null) {
  return soundAt(name, overrides, 1);
}

/**
 * kitSound with the kit's decay `d` scaling its times - the body's, the noise's, the filter's and
 * Drop Time and FM Decay where written - before the ones not written follow (see the header).
 */
function soundAt(name, overrides, d) {
  const out = thrownSound(name);
  const t = parseKitSound(name);
  const at = t ? TYPES[t.type].at : {};
  const written = new Set(Object.keys(FOLLOWS).filter((k) => k in at));
  for (const [k, v] of Object.entries(overrides ?? {})) {
    const n = settingValue(k, v);
    if (k in RANGES && Number.isFinite(n)) {
      out[k] = clamp(k, n);
      if (k in FOLLOWS) written.add(k);
    }
  }
  if (d !== 1) {
    for (const k of TIMES) out[k] = clamp(k, out[k] * d);
    for (const k of written) out[k] = clamp(k, out[k] * d);
  }
  for (const [k, follow] of Object.entries(FOLLOWS)) if (!written.has(k)) out[k] = clamp(k, follow(out));
  return out;
}

function thrownSound(name) {
  const s = parseKitSound(name);
  const out = { ...DEFAULTS };
  if (!s) return out;
  const t = TYPES[s.type];
  Object.assign(out, t.at);
  if (s.seed == null) return out;
  const r = prng(hashText(s.type) ^ s.seed);
  const pm = () => r() * 2 - 1;
  out.pitch = clamp('pitch', out.pitch + pm() * t.moves.pitch);
  for (const k of TIMES) out[k] = clamp(k, out[k] * 2 ** (pm() * t.moves.time));
  for (const k of MIXES) out[k] = clamp(k, out[k] + pm() * t.moves.mix);
  out.noisetone = clamp('noisetone', out.noisetone * 2 ** (pm() * 0.6));
  out.level = clamp('level', KIT_LEVEL + pm() * KIT_LEVEL_MOVE);
  return out;
}

/** A sound's settings as the Kit reads them: KIT_FIELDS' values in order. */
export const kitSoundValues = (name, overrides = null) => {
  const s = kitSound(name, overrides);
  return KIT_FIELDS.map((k) => s[k]);
};

/**
 * The Kit's Sounds list for these names, in order: eight sounds' values, the missing ones defaults.
 * `overrides[i]` are sound i's own settings; `pitch` moves every sound by that many semitones and
 * `decay` scales every sound's decays (its body's, its noise's, its filter's, its Drop's and its
 * FM's), the whole kit at once.
 */
export function kitSoundsList(names, { overrides = [], pitch = 0, decay = 1 } = {}) {
  const out = [];
  const p = Number.isFinite(Number(pitch)) ? Number(pitch) : 0;
  const d = Number.isFinite(Number(decay)) && Number(decay) > 0 ? Number(decay) : 1;
  for (let i = 0; i < KIT_SOUNDS; i++) {
    const s = soundAt(names[i] ?? null, overrides[i], d);
    s.pitch = clamp('pitch', s.pitch + p);
    out.push(...KIT_FIELDS.map((k) => s[k]));
  }
  return out;
}

// A type for a slot, none of `taken`, from `r`.
function pickType(slot, taken, r) {
  const pool = typesOf(kitPartOf(slot)).filter((t) => !taken.has(t));
  const from = pool.length ? pool : typesOf(kitPartOf(slot));
  return from[Math.min(from.length - 1, Math.floor(r() * from.length))];
}

/**
 * Eight sound names thrown from `seed`. With `names` and `held` (slots), the held slots keep their
 * sounds and the others are thrown again, each in its slot's part, no type twice.
 */
export function throwKitSounds(seed, names = [], held = new Set()) {
  const r = prng(seed);
  const taken = new Set([...held].map((i) => parseKitSound(names[i])?.type).filter(Boolean));
  const out = [];
  for (let i = 0; i < KIT_SOUNDS; i++) {
    if (held.has(i) && names[i]) {
      out.push(names[i]);
      continue;
    }
    const type = pickType(i, taken, r);
    taken.add(type);
    out.push(kitSoundName(type, Math.floor(r() * SEED_SPAN)));
  }
  return out;
}

/** One slot's row of a groove: `steps` cells, `x` a hit and `.` a rest, thrown for its part. */
export function throwKitRow(part, steps = KIT_STEPS, r = Math.random) {
  const on = new Array(steps).fill(false);
  const beat = steps / 4;
  if (part === 'low') {
    // On the beat, the whole bar or every other beat; now and then one more just before a beat.
    const every = r() < 0.65 ? beat : beat * 2;
    for (let i = 0; i < steps; i += every) on[Math.round(i)] = true;
    if (r() < 0.4) on[steps - 2 - Math.floor(r() * 2) * beat * 2] = true;
  } else if (part === 'back') {
    // Sparse: the second and fourth beats, or one offbeat late in the bar.
    if (r() < 0.5) {
      on[beat] = true;
      on[beat * 3] = true;
    } else on[beat * 3 + 2] = true;
    if (r() < 0.3) on[Math.floor(r() * steps)] = true;
  } else if (part === 'tick') {
    // The offbeats, with a sixteenth either side now and then.
    for (let i = beat / 2; i < steps; i += beat) on[Math.round(i)] = true;
    for (let i = 1; i < steps; i += 2) if (r() < 0.2) on[i] = true;
  } else {
    // Thin, and mostly off the grid: one to four hits, the odd sixteenths likelier.
    const hits = 1 + Math.floor(r() * 4);
    for (let k = 0; k < hits * 4 && on.filter(Boolean).length < hits; k++) {
      const i = Math.floor(r() * steps);
      if (i % 2 === 1 || r() < 0.3) on[i] = true;
    }
  }
  return on.map((x) => (x ? 'x' : '.')).join(' ');
}

/** A groove for eight slots, thrown from `seed`: a row of `steps` cells each. */
export function throwKitGroove(seed, steps = KIT_STEPS) {
  const r = prng(seed ^ 0x9e3779b9);
  return Array.from({ length: KIT_SOUNDS }, (_, i) => throwKitRow(kitPartOf(i), steps, r));
}

/** The kit as the call's first argument: a row per sound, one to a line. */
export function kitRowsText(names, rows, indent = '  ') {
  const lines = names.map((n, i) => `${indent}${n}: "${rows[i] ?? ''}"`);
  return `{\n${lines.join(',\n')}\n}`;
}

// The kits that come built in: eight sounds each, a name and the settings written beside it, in
// row order, and the kit-wide options some of them set. A built-in is loaded as a kept kit preset
// is (the web app's Kit window): row i takes sound i's name and settings and keeps its cells, and
// the kit's pitch, decay, spread and drift are written, or taken out where it has none. Each keeps
// to the slots' parts - a low sound first, a backbeat second, a short bright one third - so a
// groove still sits on it, and no level is left at a bare type's own, which is meant for one sound
// alone.
const kitPreset = (rows, options = {}) => Object.freeze({
  sounds: Object.freeze(Object.entries(rows).map(([name, settings]) => Object.freeze({ name, settings: Object.freeze({ ...settings }) }))),
  options: Object.freeze({ ...options }),
});

/** The built-in kits by name, each `{ sounds: [{ name, settings }], options }` (widget-calls' kitSoundsOf shape). */
export const KIT_PRESETS = Object.freeze({
  // short and dry, every sound clipped, nothing moving
  tight: kitPreset({
    thud: { pitch: -14, decay: 0.2, level: 0.55 },
    rim: { decay: 0.02, level: 0.4 },
    tick: { decay: 0.01, level: 0.3 },
    clave: { pitch: 36, decay: 0.03, level: 0.25 },
    tock: { decay: 0.07, level: 0.4 },
    block: { decay: 0.07, level: 0.3 },
    snap: { decay: 0.05, noiselength: 0.04, level: 0.4 },
    hiss: { noiselength: 0.02, level: 0.25 },
  }, { spread: 0, drift: 0 }),
  // crisp and quick: a clicky low, a high snap, a bright short hat
  snappy: kitPreset({
    thud: { pitch: -10, decay: 0.18, click: 0.7, level: 0.55 },
    snap: { pitch: 4, decay: 0.06, noisetone: 5500, noiselength: 0.08, level: 0.45 },
    tick: { pitch: 30, decay: 0.01, noisetone: 12000, level: 0.3 },
    rim: { pitch: 18, decay: 0.015, level: 0.35 },
    clap: { noisetone: 2400, noiselength: 0.05, stutter: 0.25, level: 0.4 },
    tom: { pitch: 2, decay: 0.1, drop: 6, level: 0.4 },
    hiss: { noisetone: 11000, noiselength: 0.04, level: 0.25 },
    clave: { pitch: 42, decay: 0.03, level: 0.25 },
  }, { decay: 0.7, spread: 0.1 }),
  // a pitch-dropping boom, a full snare, zaps and a ringing clap
  electro: kitPreset({
    boom: { pitch: -16, decay: 0.6, drop: 12, level: 0.55 },
    snap: { pitch: -7, material: 0.8, decay: 0.2, noise: 0.5, noisetone: 7000, noiselength: 0.19, level: 0.45 },
    tick: { noisetone: 11000, level: 0.3 },
    zip: { pitch: 16, drop: 24, level: 0.35 },
    clap: { noisetone: 1600, noisetail: 0.4, stutter: 0.7, level: 0.4 },
    tom: { pitch: -6, decay: 0.25, drop: 8, level: 0.4 },
    hiss: { noisetone: 9000, noiselength: 0.15, level: 0.25 },
    ping: { pitch: 24, decay: 0.08, level: 0.3 },
  }),
  // a long driven boom, a clap and a snare with big tails, an open hat
  huge: kitPreset({
    boom: { pitch: -19, decay: 0.9, drop: 8, click: 0.4, drive: 0.3, level: 0.6 },
    clap: { noisetone: 1300, noisetail: 0.7, stutter: 0.7, level: 0.5 },
    hiss: { noisetone: 7000, noiselength: 0.25, noisetail: 0.4, level: 0.25 },
    snap: { pitch: -2, material: 0.8, decay: 0.2, noisetone: 6000, noiselength: 0.1, noisetail: 0.8, level: 0.4 },
    tom: { pitch: -12, decay: 0.5, drop: 6, level: 0.45 },
    tick: { level: 0.3 },
    ping: { pitch: 12, decay: 0.5, level: 0.25 },
    bell: { level: 0.3 },
  }, { decay: 1.3 }),
  // a long sub boom under a stuttered clap and needle-thin ticks
  subby: kitPreset({
    boom: { pitch: -24, decay: 2, drop: 4, cutoff: 120, level: 0.65 },
    clap: { noisetone: 1100, noisetail: 0.3, stutter: 0.6, level: 0.45 },
    tick: { pitch: 34, decay: 0.01, level: 0.3 },
    hiss: { noisetone: 8000, noiselength: 0.2, level: 0.25 },
    rim: { pitch: 6, decay: 0.04, level: 0.35 },
    tom: { pitch: -14, decay: 0.6, drop: 10, level: 0.45 },
    snap: { pitch: 2, noisetone: 5000, level: 0.35 },
    ping: { pitch: 19, decay: 0.2, level: 0.25 },
  }),
  // a rounded short boom, a low rim, soft congas, slow drift
  deep: kitPreset({
    boom: { pitch: -17, decay: 0.6, drop: 3, cutoff: 200, level: 0.6 },
    rim: { pitch: 2, decay: 0.04, noisetone: 1800, level: 0.35 },
    hiss: { noisetone: 7000, noiselength: 0.05, level: 0.3 },
    conga: { pitch: -6, decay: 0.4, level: 0.4 },
    clap: { noisetone: 1000, noisetail: 0.5, level: 0.4 },
    bongo: { pitch: 2, decay: 0.12, level: 0.35 },
    tock: { pitch: -2, level: 0.35 },
    ping: { pitch: 15, decay: 0.25, level: 0.25 },
  }, { drift: 0.3 }),
  // everything long and a little low, the snare trailing off
  dub: kitPreset({
    boom: { pitch: -22, decay: 1.2, level: 0.6 },
    rim: { pitch: 5, decay: 0.06, level: 0.4 },
    hiss: { noisetone: 6000, noiselength: 0.12, level: 0.25 },
    tom: { pitch: -16, decay: 0.7, level: 0.5 },
    conga: { pitch: -10, decay: 0.8, level: 0.45 },
    clave: { pitch: 30, decay: 0.08, level: 0.25 },
    snap: { pitch: -8, noisetone: 1800, noiselength: 0.2, noisetail: 0.5, level: 0.35 },
    ping: { pitch: 7, decay: 0.4, level: 0.3 },
  }, { pitch: -3, decay: 1.5 }),
  // a long driven low with a second rumbling one under it
  rumble: kitPreset({
    boom: { pitch: -24, decay: 1.6, cutoff: 200, drive: 0.5, level: 0.55 },
    rim: { pitch: 8, level: 0.4 },
    tick: { decay: 0.02, noisetone: 7000, level: 0.3 },
    thud: { pitch: -20, decay: 0.9, cutoff: 300, drive: 0.6, level: 0.45 },
    clap: { noisetone: 1000, noisetail: 0.5, level: 0.4 },
    hiss: { noiselength: 0.08, level: 0.25 },
    tock: { pitch: 0, level: 0.35 },
    zip: { pitch: 0, cutoff: 600, level: 0.3 },
  }, { decay: 1.2 }),
  // struck metal: ringing, FM-bent and driven
  metal: kitPreset({
    boom: { pitch: -20, fm: 0.3, fmratio: 0.5, drive: 0.7, level: 0.45 },
    snap: { ring: 1, material: 0.5, noisetone: 2200, drive: 0.6, level: 0.4 },
    tick: { pitch: 34, material: 0.5, ring: 1, fm: 0.6, fmratio: 3.3, level: 0.3 },
    bell: { decay: 0.6, ring: 1, fm: 0.7, fmratio: 1.41, level: 0.35 },
    zip: { drive: 0.6, level: 0.35 },
    block: { material: 0.5, ring: 0.9, fm: 0.5, fmratio: 2.2, level: 0.3 },
    tock: { drive: 0.8, level: 0.35 },
    hiss: { noisetone: 5000, noiselength: 0.3, drive: 0.5, level: 0.25 },
  }),
  // every sound pushed hard into the saturator
  crunch: kitPreset({
    thud: { pitch: -15, decay: 0.4, drive: 0.9, level: 0.35 },
    snap: { noisetone: 2500, noiselength: 0.15, drive: 0.9, level: 0.35 },
    hiss: { noisetone: 6000, noiselength: 0.05, drive: 0.8, level: 0.3 },
    tom: { pitch: -8, drive: 0.9, level: 0.35 },
    tock: { pitch: -3, cutoff: 1200, drive: 1, level: 0.3 },
    clap: { noisetone: 1500, drive: 0.8, level: 0.35 },
    zip: { pitch: 4, drive: 0.9, level: 0.3 },
    block: { pitch: 22, drive: 0.7, level: 0.3 },
  }),
  // tiny clicks and blips, high and scattered
  glitch: kitPreset({
    thud: { pitch: -10, decay: 0.08, drop: 12, level: 0.5 },
    snap: { decay: 0.03, noiselength: 0.02, stutter: 1, level: 0.4 },
    tick: { pitch: 40, decay: 0.01, level: 0.3 },
    zip: { pitch: 30, decay: 0.03, drop: 24, level: 0.3 },
    hiss: { noisetone: 14000, noiselength: 0.01, level: 0.3 },
    clave: { pitch: 46, decay: 0.015, level: 0.25 },
    ping: { pitch: 36, decay: 0.02, fm: 0.8, fmratio: 7, level: 0.25 },
    block: { pitch: 34, decay: 0.03, level: 0.3 },
  }, { spread: 0.5 }),
  // pitch dives and FM zaps, nothing acoustic
  laser: kitPreset({
    boom: { pitch: -14, drop: 24, decay: 0.5, level: 0.5 },
    zip: { level: 0.4 },
    tick: { pitch: 42, drop: 24, fm: 0.8, fmratio: 6.5, level: 0.25 },
    ping: { pitch: 30, drop: 24, decay: 0.15, fm: 0.5, fmratio: 1.5, level: 0.3 },
    tom: { pitch: 0, drop: 24, decay: 0.2, fm: 0.6, fmratio: 0.5, level: 0.35 },
    tock: { pitch: 10, filtersweep: 72, resonance: 0.9, decay: 0.2, level: 0.3 },
    bell: { drop: 12, fm: 0.9, fmratio: 7, decay: 0.3, level: 0.25 },
    clave: { pitch: 20, drop: 24, fm: 0.4, fmratio: 2, decay: 0.1, level: 0.3 },
  }),
  // small and high, plastic and tinny
  toy: kitPreset({
    thud: { pitch: -4, decay: 0.12, level: 0.5 },
    snap: { pitch: 8, decay: 0.04, noisetone: 6000, level: 0.35 },
    clave: { pitch: 44, decay: 0.03, level: 0.25 },
    ping: { pitch: 31, decay: 0.1, level: 0.3 },
    block: { pitch: 36, decay: 0.08, level: 0.3 },
    bongo: { pitch: 16, decay: 0.08, level: 0.35 },
    zip: { pitch: 24, decay: 0.05, drop: 10, level: 0.3 },
    bell: { pitch: 31, decay: 0.15, level: 0.25 },
  }, { pitch: 5 }),
  // muffled and gritty, wandering in pitch and time
  dusty: kitPreset({
    doum: { pitch: -12, decay: 0.5, cutoff: 900, drive: 0.3, level: 0.5 },
    snap: { pitch: -5, noisetone: 2000, cutoff: 3000, drive: 0.4, level: 0.45 },
    hiss: { noisetone: 5000, noiselength: 0.05, cutoff: 7000, level: 0.7 },
    conga: { cutoff: 1200, drive: 0.4, level: 0.4 },
    block: { pitch: 20, cutoff: 2500, level: 0.5 },
    clap: { noisetone: 900, cutoff: 2500, level: 0.4 },
    tom: { cutoff: 800, drive: 0.5, level: 0.4 },
    tock: { drive: 0.5, level: 0.35 },
  }, { spread: 0.4, drift: 0.6 }),
  // soft and round: no stick, everything lowpassed
  felt: kitPreset({
    doum: { pitch: -14, decay: 0.45, click: 0, cutoff: 500, level: 0.6 },
    snap: { pitch: -6, click: 0, noisetone: 1500, cutoff: 2500, level: 0.8 },
    hiss: { click: 0, noisetone: 3500, noiselength: 0.06, cutoff: 4500, level: 0.7 },
    tom: { pitch: -9, click: 0, cutoff: 600, level: 0.5 },
    conga: { click: 0, cutoff: 900, level: 0.45 },
    ping: { pitch: 12, click: 0, decay: 0.3, level: 0.3 },
    block: { pitch: 17, click: 0, cutoff: 1500, level: 0.7 },
    clap: { noisetone: 800, cutoff: 1500, level: 0.7 },
  }, { spread: 0.1, drift: 0.3 }),
  // mostly noise: breathy lows, washes and sizzles
  airy: kitPreset({
    thud: { pitch: -12, noise: 0.5, noisetone: 300, noiselength: 0.2, level: 0.65 },
    clap: { noisetone: 2600, noisetail: 0.6, stutter: 0.2, level: 0.4 },
    hiss: { noisetone: 12000, noiselength: 0.05, level: 0.35 },
    snap: { noise: 1, noisetone: 900, noiselength: 0.3, level: 0.35 },
    rim: { noise: 1, noisetone: 4000, noiselength: 0.1, level: 0.35 },
    tick: { noise: 1, noisetone: 4500, noiselength: 0.4, noisetail: 0.3, level: 0.2 },
    tock: { noise: 0.9, noisetone: 1500, noiselength: 0.08, level: 0.35 },
    clave: { noise: 1, noisetone: 14000, noiselength: 0.15, level: 0.25 },
  }),
  // wooden bars and skins: a log drum, claves, blocks, congas
  wood: kitPreset({
    doum: { pitch: -12, decay: 0.5, level: 0.55 },
    rim: { pitch: 12, material: 1, edge: 0.45, ring: 0.5, decay: 0.1, level: 0.4 },
    clave: { pitch: 35, decay: 0.07, level: 0.3 },
    block: { pitch: 24, level: 0.35 },
    conga: { level: 0.45 },
    bongo: { level: 0.4 },
    tock: { cutoff: 1500, level: 0.35 },
    tom: { pitch: -4, material: 0.9, decay: 0.25, level: 0.4 },
  }),
  // hand drums: congas, bongos, a hand clap and a shaker, loose
  hand: kitPreset({
    conga: { pitch: -12, decay: 0.6, level: 0.55 },
    clap: { noisetone: 1200, stutter: 0.5, noisetail: 0.1, level: 0.45 },
    hiss: { noisetone: 6500, noiselength: 0.08, level: 0.35 },
    bongo: { pitch: 6, decay: 0.2, level: 0.4 },
    doum: { pitch: -6, decay: 0.4, level: 0.45 },
    tom: { pitch: -2, material: 0.95, edge: 0.4, ring: 0.4, decay: 0.3, level: 0.4 },
    snap: { pitch: 6, material: 0.9, edge: 0.4, noisetone: 2500, level: 0.35 },
    block: { pitch: 30, level: 0.3 },
  }, { spread: 0.5, drift: 0.3 }),
  // pitched skins and bars on one key, ringing
  tuned: kitPreset({
    doum: { pitch: -12, decay: 0.9, level: 0.5 },
    block: { pitch: 19, ring: 0.6, decay: 0.3, level: 0.35 },
    clave: { pitch: 31, decay: 0.08, level: 0.25 },
    ping: { pitch: 24, decay: 0.6, level: 0.3 },
    bell: { pitch: 28, decay: 0.7, fm: 0.2, level: 0.3 },
    tom: { pitch: -5, material: 0.85, ring: 0.8, decay: 0.8, level: 0.4 },
    bongo: { pitch: 7, ring: 0.8, decay: 0.35, level: 0.35 },
    conga: { pitch: 0, ring: 0.5, decay: 0.6, level: 0.4 },
  }),
  // inharmonic bells and gongs
  chime: kitPreset({
    doum: { pitch: -12, ring: 0.6, fm: 0.3, fmratio: 2.71, decay: 0.8, level: 0.45 },
    block: { pitch: 22, material: 0.5, ring: 0.9, fm: 0.3, fmratio: 3.5, level: 0.3 },
    clave: { pitch: 40, ring: 1, material: 0.5, fm: 0.4, fmratio: 4.2, decay: 0.15, level: 0.2 },
    bell: { level: 0.3 },
    ping: { pitch: 26, fm: 0.5, fmratio: 2.4, decay: 0.5, level: 0.25 },
    tom: { pitch: 2, material: 0.5, ring: 1, fm: 0.4, fmratio: 1.41, decay: 0.9, level: 0.3 },
    bongo: { pitch: 12, material: 0.5, ring: 1, fm: 0.3, fmratio: 2.76, decay: 0.6, level: 0.3 },
    zip: { pitch: 19, drop: 0, fm: 0.6, fmratio: 3.14, decay: 0.4, cutoff: 6000, level: 0.25 },
  }),
  // FM through and through: a thump, a noise-bent snare, a metal hat, a zap, a bell, a two-tone
  // blip, a cowbell and a tom
  digital: kitPreset({
    thud: { pitch: -31, material: 0, decay: 0.5, drop: 30, droptime: 0.025, click: 0.3, noise: 0.25, noisetone: 2000, noiselength: 0.01, cutoff: 20000, resonance: 0, filtersweep: 0, fm: 0.35, fmratio: 1, fmdecay: 0.04, fmfeedback: 0.2, level: 0.55 },
    snap: { pitch: -7, material: 0.8, decay: 0.15, drop: 7, droptime: 0.015, click: 0.1, noise: 0.55, noisetone: 5500, noiselength: 0.14, fm: 0.6, fmratio: 1, fmdecay: 0.12, fmnoise: 0.7, level: 0.45 },
    tick: { pitch: 18, material: 0, decay: 0.05, click: 0.2, noise: 0.5, noisetone: 9000, noiselength: 0.04, fm: 0.7, fmratio: 4.7, fmdecay: 0.05, fmfeedback: 0.7, fmnoise: 0.4, level: 0.3 },
    zip: { pitch: 0, material: 0, decay: 0.3, drop: 36, droptime: 0.06, click: 0, cutoff: 20000, resonance: 0, filtersweep: 0, fm: 0.5, fmratio: 1, fmdecay: 0.15, fmfeedback: 0.3, level: 0.35 },
    bell: { pitch: 12, material: 0, ring: 0, decay: 1.2, click: 0.05, noise: 0.6, noisetone: 10000, noiselength: 0.01, fm: 0.35, fmratio: 3.5, fmdecay: 0.8, level: 0.3 },
    ping: { pitch: 12, material: 0, decay: 0.09, drop: 12, droptime: 0.006, click: 0, fm: 0.25, fmratio: 2, fmdecay: 0.04, fm2: 0.35, fm2ratio: 2, algorithm: 2, level: 0.3 },
    block: { pitch: 12.3, material: 0, decay: 0.25, drop: 0, click: 0.2, noise: 0, cutoff: 2500, resonance: 0.3, fm: 0.15, fmratio: 2, fmdecay: 0.25, fm2: 0.8, fm2ratio: 1.48, algorithm: 2, level: 0.3 },
    tom: { pitch: -17, material: 0, decay: 0.45, drop: 12, droptime: 0.04, click: 0.2, noise: 0.03, fm: 0.25, fmratio: 1, fmdecay: 0.08, fmsnap: 1, level: 0.4 },
  }, { spread: 0.1, drift: 0 }),
});
