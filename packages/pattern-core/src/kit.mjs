// kit(): eight small percussion sounds and a groove for them, played by the Kit instrument (a
// Drum's voice eight times over). The sounds sit an octave apart - 36 is the first, 48 the second,
// up to 120 - and a note within six semitones of a sound's own strikes it that much higher or
// lower, so moving a kit's notes (`.add(note(2))`) moves its pitch, not which sounds play.
//
// A SOUND IS ITS NAME. A row of the kit is named for the sound it plays - `rim_2c9` - its type,
// then the seed (base 36) its settings are thrown from around that type's own. So the code says
// every sound there is, eight short words, and a name typed by hand plays: `rim` alone is the
// type as it stands. The settings are the Drum's controls, in KIT_FIELDS' order - what the Kit
// reads from its Sounds list, eight sounds of them one after another.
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
  'noisetail', 'stutter', 'fm', 'fmratio', 'cutoff', 'resonance', 'filtersweep', 'filterdecay', 'drive', 'level',
]);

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
  pitch: [-48, 48], material: [0, 1], edge: [0, 1], decay: [0.01, 4], ring: [0, 1], drop: [0, 24],
  click: [0, 1], noise: [0, 1], noisetone: [100, 16000], noiselength: [0.01, 2], noisetail: [0, 1],
  stutter: [0, 1], fm: [0, 1], fmratio: [0.25, 8], cutoff: [40, 20000], resonance: [0, 1],
  filtersweep: [-96, 96], filterdecay: [0.005, 4], drive: [0, 1], level: [0, 1],
};

const DEFAULTS = {
  pitch: 0, material: 1, edge: 0, decay: 0.4, ring: 0, drop: 2, click: 0.2, noise: 0.1, noisetone: 3000,
  noiselength: 0.15, noisetail: 0, stutter: 0, fm: 0, fmratio: 1, cutoff: 20000, resonance: 0,
  filtersweep: 0, filterdecay: 0.2, drive: 0, level: 0.8,
};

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
const MIXES = new Set(['material', 'edge', 'ring', 'click', 'noise', 'noisetail', 'stutter', 'fm', 'resonance', 'drive']);

/**
 * A sound's settings, `{ field: value }`: its type's, moved by its seed, then `overrides` - the
 * settings written beside its row - over them. A name that is no sound is the Drum's defaults.
 */
export function kitSound(name, overrides = null) {
  const out = thrownSound(name);
  for (const [k, v] of Object.entries(overrides ?? {})) if (k in RANGES && Number.isFinite(Number(v))) out[k] = clamp(k, Number(v));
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
 * `decay` scales every sound's decays (its body's, its noise's and its filter's), the whole kit at once.
 */
export function kitSoundsList(names, { overrides = [], pitch = 0, decay = 1 } = {}) {
  const out = [];
  const p = Number.isFinite(Number(pitch)) ? Number(pitch) : 0;
  const d = Number.isFinite(Number(decay)) && Number(decay) > 0 ? Number(decay) : 1;
  for (let i = 0; i < KIT_SOUNDS; i++) {
    const s = kitSound(names[i] ?? null, overrides[i]);
    s.pitch = clamp('pitch', s.pitch + p);
    for (const k of TIMES) s[k] = clamp(k, s[k] * d);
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
