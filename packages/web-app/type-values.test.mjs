// Typing a value into a control (double-click), per kind of control: what the text means, where it
// clamps, and what is written back into the code - each through the same write-back the control's
// drag uses. The field itself is widgets/type-field.mjs; the reading is pattern-core's typedValue.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { typedValue, restateParamArg, registerDeviceParams } from '../pattern-core/src/units.mjs';
import { formatTrim, trimEdit } from '../pattern-core/src/mixctl.mjs';
import { clampParam, defaultValues, findParam, normalize } from '../web-engine/src/descriptor.mjs';
import { buildPanel, paramArgFor } from '../web-engine/src/panel.mjs';
import { RESONATOR } from '../web-engine/src/devices/resonator.mjs';
import { DELAY } from '../web-engine/src/devices/delay.mjs';
import { FILTER } from '../web-engine/src/devices/filter.mjs';
import { buildFigures } from '../web-engine/src/figures.mjs';
import { EQ } from '../web-engine/src/devices/eq.mjs';
import { snapValue } from './public/widgets/widget-math.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(here, 'public', 'client.js'), 'utf8');

function grab(name) {
  const at = SRC.indexOf(`function ${name}(`);
  assert.ok(at > 0, `${name} not found in client.js - this test needs updating`);
  let depth = 0;
  let end = SRC.indexOf('{', at);
  for (let i = end; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  return SRC.slice(at, end);
}
const constant = (name) => new RegExp(`^const ${name} = ([^;]+);`, 'm').exec(SRC)[1];

const widgets = (descriptor, values = {}) => buildPanel(descriptor, { ...defaultValues(descriptor), ...values })
  .sections.flatMap((s) => s.widgets);
const widgetOf = (descriptor, id, values) => widgets(descriptor, values).find((w) => w.id === id);

/** What a host does with a typed `{ value }` (host.mjs and server.js's deviceParam): clamp, then the code's argument. */
const hostArg = (descriptor, id, typed) => {
  const p = findParam(descriptor, id);
  const value = typed.position !== undefined ? null : clampParam(p, typed.value);
  return { value, arg: paramArgFor(descriptor, p.id, value) };
};

// --- a device window's knob -------------------------------------------------------------------

test("device knob: -12 on the Resonator's Shift is -12 semitones, written back as the code spells it", () => {
  const shift = widgetOf(RESONATOR, 'shift');
  for (const text of ['-12', '-12st', '-1200ct', '-12.00 st']) assert.deepEqual(typedValue(text, shift), { value: -12 }, text);
  const { value, arg } = hostArg(RESONATOR, 'shift', typedValue('-12', shift));
  assert.equal(value, -12);
  assert.equal(arg, '0.25', 'a bare .param() number is a position: -12 of -24..24');
  // The write-back keeps the spelling the code already uses.
  const target = { value, position: normalize(findParam(RESONATOR, 'shift'), value), unit: 'st', decimals: shift.decimals };
  assert.equal(restateParamArg('"0st"', target), '"-12st"');
  assert.equal(restateParamArg('0.5', target), '0.25');
  assert.equal(typedValue('-40', shift).value, -24, 'clamped to the range');
  assert.equal(typedValue('soon', shift), null, 'text it cannot take');
});

test('device knob: a beyond range is reachable by typing, and no further', () => {
  const feedback = widgetOf(DELAY, 'feedback');
  assert.deepEqual(typedValue('1.5', feedback), { value: 1.5 });
  assert.equal(hostArg(DELAY, 'feedback', typedValue('3', feedback)).value, 1.5);
  const res = widgetOf(FILTER, 'resonance');
  assert.equal(typedValue('-1', res).value, -1, "a filter's resonance below 0");
});

test('device knob: a time that syncs takes a division of the beat at the tempo', () => {
  const time = widgetOf(DELAY, 'time', { sync: 0 });
  assert.ok(time, 'the free Time knob is on the panel');
  assert.equal(time.beats, true);
  assert.deepEqual(typedValue('1/8', time, 0.5), { value: 0.25 });
  assert.deepEqual(typedValue('250ms', time), { value: 0.25 });
});

test('a figure carries the widgets of what it draws, so a value can be typed on it', () => {
  const figures = buildPanel(FILTER, defaultValues(FILTER)).sections.flatMap((s) => s.figures);
  const response = figures.find((f) => f.kind === 'response');
  assert.ok(response.controls.cutoff, 'the cutoff');
  assert.deepEqual(typedValue('880hz', response.controls.cutoff), { value: 880 });
});

// --- the mixer ------------------------------------------------------------------------------

const unitsMod = { typedValue };
const mixer = new Function('unitsMod', `
  const MIXER_FADER_UNITY = ${constant('MIXER_FADER_UNITY')};
  const MIXER_FADER_EXP = ${constant('MIXER_FADER_EXP')};
  const mixerFaderToGain = ${constant('mixerFaderToGain')};
  ${grab('mixerTypedGain')}
  ${grab('mixerTypedPan')}
  return { mixerTypedGain, mixerTypedPan, mixerFaderToGain };
`)(unitsMod);

test('mixer fader: -6 is -6 dB, written as .postgain() as a drag writes it', () => {
  const gain = mixer.mixerTypedGain('-6');
  assert.ok(Math.abs(20 * Math.log10(gain) + 6) < 1e-9);
  assert.equal(mixer.mixerTypedGain('-6 dB'), gain);
  assert.equal(mixer.mixerTypedGain('-∞ dB'), 0);
  assert.ok(Math.abs(mixer.mixerTypedGain('+40') - mixer.mixerFaderToGain(1)) < 1e-9, 'no further than the top of the fader');
  assert.equal(mixer.mixerTypedGain('loud'), null);
  const code = 'kick: s("bd*4")\n';
  const edit = trimEdit(code, 'kick', 'postgain', formatTrim(gain));
  const written = code.slice(0, edit.from) + edit.text + code.slice(edit.to);
  assert.match(written, /\.postgain\(0\.5\)/);
});

test('mixer pan and width: typed as they read', () => {
  assert.equal(mixer.mixerTypedPan('L30'), -0.3);
  assert.equal(mixer.mixerTypedPan('r20'), 0.2);
  assert.equal(mixer.mixerTypedPan('C'), 0);
  assert.equal(mixer.mixerTypedPan('-30'), -0.3);
  assert.equal(mixer.mixerTypedPan('L300'), -1);
  assert.equal(mixer.mixerTypedPan('left'), null);
  assert.deepEqual(typedValue('150%', { unit: '%', min: 0, max: 400 }), { value: 150 });
});

// --- knob() and slider() in the code -------------------------------------------------------

test('inline knob: a number in its range, or an option by name, snapped as a drag snaps', () => {
  // What inline-widgets.mjs hands typedValue for a knob(0.5, 0, 1, 0.01), then setRanged's snap.
  const spec = { min: 0, max: 1, step: 0.01, options: null };
  assert.equal(snapValue(typedValue('0.333', spec).value, 0, 1, 0.01), 0.33);
  assert.equal(typedValue('7', spec).value, 1);
  // A knob handed straight to a list control carries its names.
  const mode = { min: 0, max: 2, step: 1, options: ['svf', 'ladder', 'comb'] };
  assert.deepEqual(typedValue('ladder', mode), { value: 1 });
});

/** A line of the DJ desk's controls (tooltips and wiring), which still reset on double-click. */
const isDeskLine = (line) => /mixDblReset|\$\{title\} - double-click|\b(trim|high|mid|low) \(|one-knob filter|filter's resonance|channel fader|deck \$\{U\} tempo|FX knob|headphone (level|mix)|crossfader/.test(line);

test('every reset is on alt-click now, and the tooltips say so', () => {
  // A layout divider's double-click still puts its size back - that is not a value.
  // The DJ desk keeps its double-click reset (see the next test), so its lines are left out.
  const values = SRC.split('\n').filter((line) => !/seam|resize/.test(line) && !isDeskLine(line)).join('\n');
  assert.doesNotMatch(values, /double-click (resets|to reset|for (straight|as drawn|full|cue only|0))/);
  const html = fs.readFileSync(path.join(here, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /double-click (a slot to put it back|for straight|for as drawn|a point or tab to reset)/);
});

registerDeviceParams([]); // nothing above relies on the catalog

// --- the first press of the double-click --------------------------------------------------------


const before = new Function(`
  const DOUBLE_PRESS_MS = ${constant('DOUBLE_PRESS_MS')};
  ${grab('valueBeforeDouble')}
  return valueBeforeDouble;
`)();

/** A control that jumps to where it is pressed, as a slider does, and takes timed presses. */
function slider(value) {
  const listeners = [];
  const el = { value, addEventListener: (type, fn) => { if (type === 'pointerdown') listeners.push(fn); } };
  el.press = (at, to) => { for (const fn of listeners) fn({ timeStamp: at }); el.value = to; };
  return el;
}

test("a double-click's first press is undone: the value before it is what the field puts back", () => {
  const el = slider(0);
  const was = before(el, () => el.value);
  el.press(1000, 0.4); // the first press jumps the crossfader to where it landed...
  el.press(1180, 0.4); // ...and the second is the same gesture
  assert.equal(was(), 0, 'the value before the double-click');
  el.press(5000, -0.2); // a press on its own, long after, starts a new gesture
  el.press(5100, -0.2);
  assert.equal(was(), 0.4);
});

const figureRestore = new Function(`
  const FIGURE_HIT_PX = ${constant('FIGURE_HIT_PX')};
  const FIGURE_PAD_Y = ${constant('FIGURE_PAD_Y')};
  ${grab('figureLogX')}
  ${grab('figureRestore')}
  return figureRestore;
`)();

test("a figure's press-to-place is put back before the field opens", () => {
  const values = defaultValues(EQ);
  const was = buildFigures(EQ, values, { sampleRate: 48000 }).find((f) => f.kind === 'eq');
  const band = was.bands[1];
  // The press moved this vertex: the restore puts its frequency and gain back where they were.
  const hz = findParam(EQ, band.movesX);
  const moved = buildFigures(EQ, { ...values, [hz.id]: band.hz * 2 }, { sampleRate: 48000 }).find((f) => f.kind === 'eq');
  const out = figureRestore(was, moved);
  assert.deepEqual(out.map((p) => p.id), [band.movesX, band.movesY].filter(Boolean));
  assert.ok(Math.abs(out[0].position - normalize(hz, band.hz)) < 1e-9, 'the frequency, on its knob\'s own curve');
  assert.deepEqual(figureRestore(was, was), [], 'nothing moved, nothing sent');
  // An answer still on its way: the pressed vertex alone is put back after it.
  assert.deepEqual(figureRestore(was, was, { band: band.band }).map((p) => p.id), [band.movesX, band.movesY].filter(Boolean));
});

// --- the DJ desk keeps double-click to reset ---------------------------------------------------

test('DJ desk controls reset on double-click and never open a typing field', () => {
  const reset = new Function(`${grab('mixDblReset')} return mixDblReset;`)();
  const listeners = {};
  const el = { addEventListener: (type, fn) => { listeners[type] = fn; } };
  let resets = 0;
  reset(el, () => { resets++; });
  assert.deepEqual(Object.keys(listeners), ['dblclick'], 'the desk gesture is the double-click, nothing else');
  listeners.dblclick();
  assert.equal(resets, 1);

  // Every desk wiring site goes through it, and the typing helpers the desk once had are gone.
  assert.equal(SRC.includes('function mixTypeIn('), false);
  assert.equal(SRC.includes('function mixAltReset('), false);
  const desk = SRC.slice(SRC.indexOf('const MIX_KNOB_DEFS'));
  assert.doesNotMatch(desk, /mixTypeIn|mixAltReset/);
  for (const site of ["mixDblReset(mixFxKnob", "mixDblReset(knob", "mixDblReset(input", "mixDblReset(document.getElementById('crossfader')", "mixDblReset(el,", "mixDblReset(fader"]) {
    assert.ok(desk.includes(site), `${site} - a desk control that no longer resets on double-click`);
  }
  // Their tooltips say double-click resets, not typing.
  assert.match(desk, /\['eqhi', 'high', 0, 2, `high \(0 is a true kill\) - drag up\/down; double-click resets`\]/);

  // A device window's knob still types on double-click.
  const knob = SRC.slice(SRC.indexOf('function deviceKnob('), SRC.indexOf('function deviceNumber('));
  assert.match(knob, /addEventListener\('dblclick', \(\) => onType\?\.\(\)\)/);
});
