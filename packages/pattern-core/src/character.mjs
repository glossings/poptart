// character() - one switch that gives all of poptart a sound: every synth's voices and the final
// output, together. A flavor is a preset of one shared set of knobs:
//
//   character('analog')                   the analog preset
//   character('analog', 0.5)              the preset at half strength
//   character('analog', { wow: 0.4 })     the preset with knobs set over it
//   character({ drift: 0.3, hiss: -70 })  just knobs, no preset
//
// Like setscale() and setgroove() it is a setting of the whole song: the host binds the builder,
// hoists it so the last one in a buffer wins, and hands what it resolved to the engine through
// setCharacter(settings) after the evaluation. A buffer without one is off, which is today's sound.
//
// This file is the language half: the knobs, the presets, how an amount scales a preset, and the
// window's reads and code edits (pure string-in/edit-out, like envctl.mjs).

import { codeMask } from './labels.mjs';
import { formatCtl } from './samplerctl.mjs';
import { CODE, lex, matchClose, objectEntries, skipSpace, trimEnd } from './envctl.mjs';

/**
 * The knobs, in the order the window lays them out.
 *
 *   group   'voice' (inside every synth's voices) or 'output' (the finish on the final output)
 *   unit    what the number is in
 *   off     the value that does nothing; an amount scales from here toward the preset
 *   min/max the range a value is held to, and the window's knob travel
 *   scale   how an amount moves between off and a preset: 'lin' in the knob's own units (dB,
 *           cents, percent), 'log' for a frequency
 *
 * drift, spread and tracking are counted in multiples of the analog preset's amount: 1 is about
 * 1 cent of drift, a spread of about 1.5 cents of tuning, 25 cents of cutoff and 3% of envelope
 * time between voices, and a tracking error of about -3 cents three octaves above C4.
 */
export const CHARACTER_KNOBS = Object.freeze([
  { key: 'drift', group: 'voice', unit: '', off: 0, min: 0, max: 4, scale: 'lin', decimals: 2 },
  { key: 'spread', group: 'voice', unit: '', off: 0, min: 0, max: 4, scale: 'lin', decimals: 2 },
  { key: 'tracking', group: 'voice', unit: '', off: 0, min: 0, max: 4, scale: 'lin', decimals: 2 },
  { key: 'drive', group: 'output', unit: '', off: 0, min: 0, max: 1, scale: 'lin', decimals: 3 },
  { key: 'tone', group: 'output', unit: 'Hz', off: 20000, min: 1000, max: 20000, scale: 'log', decimals: 0 },
  { key: 'bump', group: 'output', unit: 'dB', off: 0, min: 0, max: 12, scale: 'lin', decimals: 1 },
  { key: 'wow', group: 'output', unit: '%', off: 0, min: 0, max: 2, scale: 'lin', decimals: 3 },
  { key: 'flutter', group: 'output', unit: '%', off: 0, min: 0, max: 1, scale: 'lin', decimals: 3 },
  { key: 'hiss', group: 'output', unit: 'dB', off: -120, min: -120, max: -30, scale: 'lin', decimals: 1 },
  { key: 'bits', group: 'output', unit: 'bits', off: 24, min: 2, max: 24, scale: 'lin', decimals: 1 },
  { key: 'rate', group: 'output', unit: 'Hz', off: 48000, min: 2000, max: 48000, scale: 'log', decimals: 0 },
].map((k) => Object.freeze(k)));

/** The knob keys, in order. */
export const CHARACTER_KEYS = Object.freeze(CHARACTER_KNOBS.map((k) => k.key));

const KNOB = new Map(CHARACTER_KNOBS.map((k) => [k.key, k]));

/** Every knob at the value that does nothing. */
export const CHARACTER_OFF = Object.freeze(Object.fromEntries(CHARACTER_KNOBS.map((k) => [k.key, k.off])));

/**
 * The presets. A knob a preset leaves out is off in it.
 *
 * analog: a well-kept synth through a good desk - a cent of slow drift, voices a little apart,
 * keyboard tracking slightly off at the ends, faint odd-order saturation (gain-matched), a gentle
 * rolloff above 12 kHz, a trace of wow and flutter, and hiss at -88 dBFS.
 *
 * lofi: a worn cassette into an old sampler - more drift and spread, audible saturation, the top
 * rolled off above 5 kHz with a lift at 50 Hz, an obvious wobble, audible hiss, 12 bits at 22 kHz.
 */
export const CHARACTER_PRESETS = Object.freeze({
  analog: Object.freeze({
    drift: 1, spread: 1, tracking: 1, drive: 0.1, tone: 18000, bump: 0, wow: 0.015, flutter: 0.01, hiss: -88, bits: 24, rate: 48000,
  }),
  lofi: Object.freeze({
    drift: 3, spread: 2.5, tracking: 2, drive: 0.3, tone: 5000, bump: 2, wow: 0.25, flutter: 0.12, hiss: -62, bits: 12, rate: 22050,
  }),
});

/** The preset names, in menu order. */
export const CHARACTER_PRESET_NAMES = Object.freeze(Object.keys(CHARACTER_PRESETS));

const clampKnob = (knob, v) => Math.min(knob.max, Math.max(knob.min, v));

/** One knob's value at `amount` of the way from off to `value` (see CHARACTER_KNOBS' scale). */
export function scaleKnob(key, value, amount) {
  const knob = KNOB.get(key);
  if (!knob) throw new Error(`[character] there is no knob called ${JSON.stringify(key)}`);
  const v = clampKnob(knob, value);
  if (amount === 1) return v;
  if (knob.scale === 'log') return clampKnob(knob, knob.off * Math.pow(v / knob.off, amount));
  return clampKnob(knob, knob.off + (v - knob.off) * amount);
}

const KEY_LIST = CHARACTER_KEYS.join(', ');
const PRESET_LIST = CHARACTER_PRESET_NAMES.join(', ');

function knobsOf(obj, where) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`[character] ${where} is an object of knobs, such as { wow: 0.4 } - the knobs are ${KEY_LIST}`);
  }
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const knob = KNOB.get(key);
    if (!knob) throw new Error(`[character] there is no knob called ${JSON.stringify(key)} - the knobs are ${KEY_LIST}`);
    const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof num !== 'number' || !Number.isFinite(num)) {
      throw new Error(`[character] ${key} takes a number${knob.unit ? ` in ${knob.unit}` : ''}, not ${JSON.stringify(value)}`);
    }
    out[key] = clampKnob(knob, num);
  }
  return out;
}

/**
 * What a character(...) call sets: every knob as an absolute number, CHARACTER_KEYS in order.
 *
 *   resolveCharacter('analog')
 *   resolveCharacter('analog', 0.5)
 *   resolveCharacter('analog', { wow: 0.4 })
 *   resolveCharacter('analog', 0.5, { wow: 0.4 })   the knobs set over the scaled preset
 *   resolveCharacter({ drift: 0.3, hiss: -70 })
 *   resolveCharacter()                              everything off
 *
 * Throws on a preset or knob that does not exist and on a value that is not a number.
 */
export function resolveCharacter(...args) {
  let rest = args;
  let preset = null;
  let amount = 1;
  if (typeof rest[0] === 'string') {
    const name = rest[0].trim();
    preset = CHARACTER_PRESETS[name];
    if (!preset) throw new Error(`[character] there is no preset called ${JSON.stringify(rest[0])} - the presets are ${PRESET_LIST}`);
    rest = rest.slice(1);
    if (typeof rest[0] === 'number' || (typeof rest[0] === 'string' && rest[0].trim() !== '' && Number.isFinite(Number(rest[0])))) {
      amount = Number(rest[0]);
      if (!Number.isFinite(amount) || amount < 0) throw new Error('[character] the amount is how much of the preset to apply: 0 is none of it, 1 all of it');
      rest = rest.slice(1);
    }
  } else if (rest[0] == null && rest.length <= 1) {
    rest = [];
  }
  if (rest.length > 1) throw new Error('[character] takes a preset, then an amount or an object of knobs - character("analog", { wow: 0.4 })');
  const knobs = rest.length ? knobsOf(rest[0], preset ? 'the second argument' : 'the argument') : {};
  const out = {};
  for (const knob of CHARACTER_KNOBS) {
    if (knob.key in knobs) out[knob.key] = knobs[knob.key];
    else if (preset && knob.key in preset) out[knob.key] = scaleKnob(knob.key, preset[knob.key], amount);
    else out[knob.key] = knob.off;
  }
  return Object.freeze(out);
}

/** Whether a settings object does anything to the output, i.e. whether the finish has to run. */
export function characterOutputOn(settings) {
  if (!settings) return false;
  return (settings.drive > 0) || (settings.tone < 20000) || (settings.bump !== 0)
    || (settings.wow > 0) || (settings.flutter > 0) || (settings.hiss > -120)
    || (settings.bits < 24) || (settings.rate < 48000);
}

/** Whether a settings object does anything to the voices. */
export function characterVoiceOn(settings) {
  if (!settings) return false;
  return settings.drift > 0 || settings.spread > 0 || settings.tracking > 0;
}

/** A settings object from anything an engine might be handed: missing keys off, null all off. */
export function normalizeCharacter(settings) {
  const out = {};
  for (const knob of CHARACTER_KNOBS) {
    const v = Number(settings?.[knob.key]);
    out[knob.key] = Number.isFinite(v) ? clampKnob(knob, v) : knob.off;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The song's character. One per document, as the key and the feel are: the host sets it from the
// buffer's character() call (hoisted, so the last one wins) and clears it before each evaluation,
// so a buffer without one is off.
// ---------------------------------------------------------------------------------------------

let session = null;

/** Sets the song's character from a call's arguments; returns the resolved settings. */
export function setGlobalCharacter(...args) {
  session = resolveCharacter(...args);
  return session;
}

/** The resolved settings the buffer's character() left in force, or null for none. */
export function globalCharacter() {
  return session;
}

/** Puts back what globalCharacter() returned (null for none) - the host's save and restore. */
export function restoreGlobalCharacter(entry) {
  session = entry ?? null;
  return session;
}

// ---------------------------------------------------------------------------------------------
// The window's reads and edits. Double-clicking `character` opens its knobs; a knob moved there is
// written back into the call: into its `{ ... }` when it has one, otherwise as a new one after the
// preset. Only a bare number is the window's to rewrite; anything else in a knob's place is shown
// and left alone, the way env()'s editor does it.
// ---------------------------------------------------------------------------------------------

const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
const STR_RE = /^(["'`])([^"'`\\]*)\1$/;

/**
 * The character(...) call around `idx`, and whether `idx` is on its name - the handle. A
 * commented-out or quoted `character(` is not a call, and neither is a method of that name.
 */
export function findCharacterCallAt(code, idx) {
  const text = String(code);
  const isCode = codeMask(text);
  const kind = lex(text);
  const re = /\bcharacter\s*\(/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (isCode[m.index] !== 1) continue;
    if (m.index > 0 && /[\w$.]/.test(text[m.index - 1])) continue;
    const open = m.index + m[0].length - 1;
    const close = matchClose(text, kind, open);
    if (close < 0) continue;
    if (idx < m.index || idx > close + 1) continue;
    return { start: m.index, open, close, onName: idx >= m.index && idx <= m.index + 'character'.length };
  }
  return null;
}

/** The top-level arguments of a call, trimmed: [{ from, to, text }]. */
function callArgs(text, kind, open, close) {
  const args = [];
  let depth = 0;
  let from = open + 1;
  const push = (to) => {
    const s = skipSpace(text, kind, from, to);
    const e = trimEnd(text, kind, s, to);
    if (e > s) args.push({ from: s, to: e, text: text.slice(s, e) });
  };
  for (let i = open + 1; i < close; i++) {
    if (kind[i] !== CODE) continue;
    const ch = text[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      push(i);
      from = i + 1;
    }
  }
  push(close);
  return args;
}

/**
 * What a character(...) call says. `call` is findCharacterCallAt's answer.
 *
 *   preset   { name, from, to, quote } for a literal preset name, else null
 *   amount   { value, from, to } for a literal amount, else null
 *   object   the knobs' object literal { open, close, entries, multiline, indent }, else null
 *   fields   key -> { text, literal, value, from, to } for every knob the object writes
 *   values   every knob as a number - what the call resolves to where it can be read
 *   opaque   true when an argument is something the window cannot read (a variable, a call)
 */
export function readCharacterCall(code, call) {
  const text = String(code);
  const kind = lex(text);
  const args = callArgs(text, kind, call.open, call.close);
  let preset = null;
  let amount = null;
  let object = null;
  let opaque = false;
  const fields = {};
  let i = 0;
  const str = args[0] && STR_RE.exec(args[0].text);
  if (str) {
    preset = { name: str[2], from: args[0].from, to: args[0].to, quote: str[1] };
    i = 1;
    if (args[1] && NUM_RE.test(args[1].text)) {
      amount = { value: Number(args[1].text), from: args[1].from, to: args[1].to };
      i = 2;
    }
  }
  for (; i < args.length; i++) {
    const a = args[i];
    const braceClose = text[a.from] === '{' ? matchClose(text, kind, a.from) : -1;
    if (i === args.length - 1 && braceClose === a.to - 1) {
      const entries = objectEntries(text, kind, a.from, braceClose);
      const first = entries[0];
      const last = entries[entries.length - 1];
      const multiline = !!first && text.slice(a.from + 1, first.from).includes('\n');
      const lineStart = last ? text.lastIndexOf('\n', last.from - 1) + 1 : a.from;
      const lead = last ? text.slice(lineStart, last.from) : '';
      object = { open: a.from, close: braceClose, entries, multiline, indent: /^\s*$/.test(lead) ? lead : '  ' };
      for (const entry of entries) {
        if (!entry.key || !KNOB.has(entry.key)) continue;
        const t = text.slice(entry.valueFrom, entry.valueTo);
        const literal = NUM_RE.test(t);
        fields[entry.key] = { text: t, literal, value: literal ? Number(t) : null, from: entry.valueFrom, to: entry.valueTo };
      }
    } else {
      opaque = true;
    }
  }
  let values;
  try {
    const knobs = {};
    for (const [key, f] of Object.entries(fields)) if (f.literal) knobs[key] = f.value;
    const lead = preset && CHARACTER_PRESETS[preset.name] ? [preset.name, ...(amount ? [amount.value] : [])] : [];
    values = { ...resolveCharacter(...lead, ...(Object.keys(knobs).length ? [knobs] : [])) };
  } catch {
    values = { ...CHARACTER_OFF };
  }
  return { preset, amount, object, fields, values, opaque, args };
}

const quoted = (name, quote = "'") => `${quote}${name}${quote}`;

/**
 * The edits that make the call say `change`, back to front so they apply in order:
 *
 *   change.set     { key: number } - knobs moved in the window
 *   change.preset  a preset name, or null for none (only when the key is present)
 *
 * A knob the object writes as a literal is rewritten in place; a knob it does not have is added to
 * it; a call with no object gets one after the preset (and amount). A knob written as anything but
 * a number is left alone and reported in `skipped`, as is everything when an argument is opaque.
 */
export function characterCallEdits(code, call, change = {}) {
  const text = String(code);
  const read = readCharacterCall(text, call);
  const edits = [];
  const skipped = [];
  const added = [];
  if (read.opaque) return { edits, skipped: [...Object.keys(change.set ?? {}), ...('preset' in change ? ['preset'] : [])] };
  for (const key of CHARACTER_KEYS) {
    if (!(key in (change.set ?? {}))) continue;
    const num = Number(change.set[key]);
    if (!Number.isFinite(num)) continue;
    const value = formatCtl(clampKnob(KNOB.get(key), num));
    const f = read.fields[key];
    if (f) {
      if (!f.literal) skipped.push(key);
      else if (f.text !== value) edits.push({ from: f.from, to: f.to, text: value });
    } else {
      added.push(`${key}: ${value}`);
    }
  }
  if (added.length) {
    const obj = read.object;
    if (!obj) {
      const body = `{ ${added.join(', ')} }`;
      const after = read.amount ?? read.preset;
      if (after) edits.push({ from: after.to, to: after.to, text: `, ${body}` });
      else edits.push({ from: call.open + 1, to: call.close, text: body });
    } else if (!obj.entries.length) {
      edits.push({ from: obj.open + 1, to: obj.close, text: ` ${added.join(', ')} ` });
    } else {
      const at = obj.entries[obj.entries.length - 1].to;
      const sep = obj.multiline ? `,\n${obj.indent}` : ', ';
      edits.push({ from: at, to: at, text: added.map((p) => `${sep}${p}`).join('') });
    }
  }
  if ('preset' in change) {
    const name = change.preset;
    if (name != null && !CHARACTER_PRESETS[name]) throw new Error(`[character] there is no preset called ${JSON.stringify(name)}`);
    if (read.preset) {
      if (name == null) {
        // The preset and its amount go; the knobs, if any, stay as the only argument.
        const end = read.object ? read.object.open : call.close;
        edits.push({ from: read.preset.from, to: end, text: '' });
      } else if (name !== read.preset.name) {
        edits.push({ from: read.preset.from, to: read.preset.to, text: quoted(name, read.preset.quote) });
      }
    } else if (name != null) {
      if (read.object) edits.push({ from: read.object.open, to: read.object.open, text: `${quoted(name)}, ` });
      else if (!added.length) edits.push({ from: call.open + 1, to: call.close, text: quoted(name) });
      else {
        // The knobs were just written into an empty call; the preset goes in front of them.
        const fresh = edits.find((e) => e.from === call.open + 1 && e.to === call.close);
        fresh.text = `${quoted(name)}, ${fresh.text}`;
      }
    }
  }
  edits.sort((x, y) => y.from - x.from);
  return { edits, skipped };
}

/** `edits` (back to front, as characterCallEdits returns them) applied to `code`. */
export function applyCharacterEdits(code, edits) {
  let out = String(code);
  for (const e of edits) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return out;
}
