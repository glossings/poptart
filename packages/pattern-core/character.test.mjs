// character(): the forms it takes, how an amount scales a preset, and the window's code edits.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHARACTER_KEYS, CHARACTER_OFF, CHARACTER_PRESETS, resolveCharacter, scaleKnob, characterOutputOn, characterVoiceOn,
  normalizeCharacter, findCharacterCallAt, readCharacterCall, characterCallEdits, applyCharacterEdits,
  setGlobalCharacter, globalCharacter, restoreGlobalCharacter, injectLocations,
} from './src/index.mjs';

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('the settings object always has every knob, in order', () => {
  for (const s of [resolveCharacter('analog'), resolveCharacter({ wow: 0.1 }), resolveCharacter()]) {
    assert.deepEqual(Object.keys(s), CHARACTER_KEYS);
    assert.ok(Object.values(s).every((v) => typeof v === 'number' && Number.isFinite(v)));
  }
  assert.equal(CHARACTER_KEYS.length, 11);
});

test('a preset resolves to itself, and no arguments is off', () => {
  assert.deepEqual({ ...resolveCharacter('analog') }, { ...CHARACTER_PRESETS.analog });
  assert.deepEqual({ ...resolveCharacter('lofi') }, { ...CHARACTER_PRESETS.lofi });
  assert.deepEqual({ ...resolveCharacter() }, { ...CHARACTER_OFF });
  assert.equal(characterOutputOn(resolveCharacter()), false);
  assert.equal(characterVoiceOn(resolveCharacter()), false);
  assert.equal(characterOutputOn(resolveCharacter('analog')), true);
});

test('knobs override a preset, and stand alone without one', () => {
  const s = resolveCharacter('analog', { wow: 0.4 });
  assert.equal(s.wow, 0.4);
  assert.equal(s.drift, CHARACTER_PRESETS.analog.drift);
  const k = resolveCharacter({ drift: 0.3, hiss: -70 });
  assert.equal(k.drift, 0.3);
  assert.equal(k.hiss, -70);
  assert.equal(k.wow, 0);
  assert.equal(k.tone, 20000);
});

test('an amount scales every knob from off toward the preset, in its own units', () => {
  const half = resolveCharacter('lofi', 0.5);
  const lofi = CHARACTER_PRESETS.lofi;
  assert.ok(near(half.drift, lofi.drift / 2));
  assert.ok(near(half.wow, lofi.wow / 2));
  assert.ok(near(half.hiss, -120 + (lofi.hiss + 120) / 2), 'dB move linearly from the off floor');
  assert.ok(near(half.bits, 24 - (24 - lofi.bits) / 2));
  assert.ok(near(half.tone, Math.sqrt(20000 * lofi.tone), 1e-6), 'a frequency moves on a log scale');
  assert.ok(near(half.rate, Math.sqrt(48000 * lofi.rate), 1e-6));
  assert.deepEqual({ ...resolveCharacter('lofi', 0) }, { ...CHARACTER_OFF });
  assert.deepEqual({ ...resolveCharacter('lofi', 1) }, { ...lofi });
});

test('an amount past one goes further, held to each knob\'s range', () => {
  const s = resolveCharacter('lofi', 4);
  assert.equal(s.bits, 2);
  assert.equal(s.tone, 1000);
  assert.equal(scaleKnob('hiss', -62, 10), -30);
});

test('the preset, an amount and knobs together (the window writes knobs onto a scaled preset)', () => {
  const s = resolveCharacter('analog', 0.5, { hiss: -70 });
  assert.equal(s.hiss, -70);
  assert.ok(near(s.drift, 0.5));
});

test('mistakes are named', () => {
  assert.throws(() => resolveCharacter('tape'), /no preset called "tape".*analog, lofi/);
  assert.throws(() => resolveCharacter({ wobble: 1 }), /no knob called "wobble"/);
  assert.throws(() => resolveCharacter({ wow: 'lots' }), /wow takes a number in %/);
  assert.throws(() => resolveCharacter('analog', -1), /amount/);
  assert.throws(() => resolveCharacter(42), /object of knobs/);
});

test('values outside a knob\'s range are held to it', () => {
  assert.equal(resolveCharacter({ tone: 50000 }).tone, 20000);
  assert.equal(resolveCharacter({ bits: 0 }).bits, 2);
  assert.deepEqual(normalizeCharacter(null), { ...CHARACTER_OFF });
  assert.equal(normalizeCharacter({ wow: 0.5 }).wow, 0.5);
});

test('the song\'s character is a global the host saves and restores', () => {
  const was = globalCharacter();
  setGlobalCharacter('analog');
  assert.equal(globalCharacter().hiss, -88);
  restoreGlobalCharacter(null);
  assert.equal(globalCharacter(), null);
  restoreGlobalCharacter(was);
});

test('its string arguments are names, not mini notation', () => {
  assert.equal(injectLocations('character("analog", { wow: 0.4 })'), 'character("analog", { wow: 0.4 })');
});

// ---- the window's reads and edits ------------------------------------------------------------

const at = (code, word = 'character') => findCharacterCallAt(code, code.indexOf(word) + 2);
const edit = (code, change) => {
  const call = at(code);
  return applyCharacterEdits(code, characterCallEdits(code, call, change).edits);
};

test('the handle is the name of a real call', () => {
  assert.equal(at("character('analog')").onName, true);
  assert.equal(findCharacterCallAt("// character('analog')", 5), null);
  assert.equal(findCharacterCallAt("x.character('analog')", 4), null);
  assert.equal(findCharacterCallAt('"character(1)"', 3), null);
});

test('reading a call: preset, amount, knobs, and the values they resolve to', () => {
  const code = "character('analog', 0.5, { wow: 0.4, hiss: x })";
  const r = readCharacterCall(code, at(code));
  assert.equal(r.preset.name, 'analog');
  assert.equal(r.amount.value, 0.5);
  assert.equal(r.fields.wow.value, 0.4);
  assert.equal(r.fields.hiss.literal, false);
  assert.equal(r.values.wow, 0.4);
  assert.ok(near(r.values.drift, 0.5));
});

test('a knob moved on a bare preset adds the knobs object', () => {
  assert.equal(edit("character('analog')", { set: { wow: 0.4 } }), "character('analog', { wow: 0.4 })");
  assert.equal(edit("character('analog', 0.5)", { set: { wow: 0.4 } }), "character('analog', 0.5, { wow: 0.4 })");
  assert.equal(edit('character()', { set: { hiss: -70 } }), 'character({ hiss: -70 })');
});

test('a knob already written is rewritten in place, a new one appended', () => {
  assert.equal(edit("character('analog', { wow: 0.4 })", { set: { wow: 0.25, drift: 2 } }), "character('analog', { wow: 0.25, drift: 2 })");
  assert.equal(edit('character({\n  wow: 0.4\n})', { set: { hiss: -70 } }), 'character({\n  wow: 0.4,\n  hiss: -70\n})');
});

test('a knob written as code is left alone', () => {
  const code = 'character({ wow: w })';
  const { edits, skipped } = characterCallEdits(code, at(code), { set: { wow: 1 } });
  assert.deepEqual(edits, []);
  assert.deepEqual(skipped, ['wow']);
});

test('the preset menu rewrites, adds or removes the preset', () => {
  assert.equal(edit("character('analog')", { preset: 'lofi' }), "character('lofi')");
  assert.equal(edit('character("analog", 0.5)', { preset: 'lofi' }), 'character("lofi", 0.5)');
  assert.equal(edit('character({ wow: 0.4 })', { preset: 'analog' }), "character('analog', { wow: 0.4 })");
  assert.equal(edit('character()', { preset: 'lofi' }), "character('lofi')");
  assert.equal(edit("character('analog', 0.5, { wow: 0.4 })", { preset: null }), 'character({ wow: 0.4 })');
  assert.equal(edit("character('analog')", { preset: null }), 'character()');
  assert.equal(edit('character()', { preset: 'lofi', set: { wow: 1 } }), "character('lofi', { wow: 1 })");
});
