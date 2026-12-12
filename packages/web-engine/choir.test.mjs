import test from 'node:test';
import assert from 'node:assert/strict';

import { CHOIR, CHOIR_MAX_SINGERS, ChoirSynth, choirSection } from './src/devices/choir.mjs';
import { CHOIR_SINGERS, CHOIR_SECTIONS, CHOIR_BINS, CHOIR_ENV, CHOIR_MOTION_LENGTH, CHOIR_VOWELS } from './src/devices/choir-data.mjs';
import { midiToHz } from './src/dsp/voice.mjs';

const SR = 48000;
const BLOCK = 128;

const defaults = () => Object.fromEntries(CHOIR.params.map((p) => [p.id, p.default]));
/** Quick to speak and on time, so a short run hears the singers rather than their entries. */
const PROMPT = { 'ampenv.attack': 0.01, scatter: 0 };

/** A synth playing `notes` from the first block, with `settings` over the defaults. */
function playing(settings = {}, notes = [60]) {
  const synth = new ChoirSynth(SR);
  const values = { ...defaults(), ...PROMPT, ...settings };
  synth.setParams(values);
  synth.setBend(0);
  for (const note of notes) synth.queueNoteOn(note, 1, 0);
  return { synth, values };
}

/** `blocks` blocks of both channels; `each(b, values)` may change the controls before block b. */
function render(synth, values, blocks, each = null) {
  const left = new Float32Array(blocks * BLOCK);
  const right = new Float32Array(blocks * BLOCK);
  const l = new Float32Array(BLOCK);
  const r = new Float32Array(BLOCK);
  for (let b = 0; b < blocks; b++) {
    each?.(b, values);
    synth.setParams(values);
    l.fill(0);
    r.fill(0);
    synth.process(l, r, BLOCK);
    left.set(l, b * BLOCK);
    right.set(r, b * BLOCK);
  }
  return { left, right };
}

const rms = (x, from = 0, to = x.length) => {
  let e = 0;
  for (let i = from; i < to; i++) e += x[i] * x[i];
  return Math.sqrt(e / Math.max(1, to - from));
};

/** The power of `x` at `hz`, by a windowed DFT over the second half of the run. */
function powerAt(x, hz) {
  const from = x.length >> 1;
  const n = x.length - from;
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    re += x[from + i] * w * Math.cos((2 * Math.PI * hz * i) / SR);
    im -= x[from + i] * w * Math.sin((2 * Math.PI * hz * i) / SR);
  }
  return re * re + im * im;
}

/** The largest step from one sample to the next, against the run's level: a click stands out. */
function worstStep(x, from = 0) {
  let worst = 0;
  for (let i = from + 1; i < x.length; i++) worst = Math.max(worst, Math.abs(x[i] - x[i - 1]));
  return worst / rms(x, from);
}

test('the tables hold every singer, dynamic, vowel and both envelopes, and a wobble curve each', () => {
  assert.equal(CHOIR_ENV.length, CHOIR_SINGERS.length * 2 * CHOIR_VOWELS.length * 2 * CHOIR_BINS);
  assert.equal(CHOIR_MOTION_LENGTH.length, CHOIR_SINGERS.length);
  for (let i = 0; i < CHOIR_SINGERS.length; i++) assert.ok(CHOIR_MOTION_LENGTH[i] > 100, `${CHOIR_SINGERS[i].id} has a wobble curve`);
  for (const section of CHOIR_SECTIONS) assert.ok(CHOIR_SINGERS.some((s) => s.section === section), `${section} has singers`);
});

test('a note picks its section by register', () => {
  assert.equal(CHOIR_SECTIONS[choirSection(40)], 'bass');
  assert.equal(CHOIR_SECTIONS[choirSection(52)], 'bass');
  assert.equal(CHOIR_SECTIONS[choirSection(53)], 'tenor');
  assert.equal(CHOIR_SECTIONS[choirSection(62)], 'alto');
  assert.equal(CHOIR_SECTIONS[choirSection(69)], 'soprano');
  const { synth, values } = playing({}, [45, 74]);
  render(synth, values, 2);
  const sections = synth.voices.filter((v) => v.active).map((v) => CHOIR_SINGERS[v.singers[0].singer].section).sort();
  assert.deepEqual(sections, ['bass', 'soprano']);
});

test('Singers sets how many sing a note, each a different singer while the section has them', () => {
  for (const n of [1, 4, CHOIR_MAX_SINGERS]) {
    const { synth, values } = playing({ singers: n }, [60]);
    render(synth, values, 2);
    const v = synth.voices.find((x) => x.active);
    assert.equal(v.count, n);
    const ids = v.singers.slice(0, Math.min(n, 4)).map((s) => s.singer);
    assert.equal(new Set(ids).size, ids.length, `${n} singers are different people`);
  }
});

test('the note is sung at its pitch: the harmonics sit on it', () => {
  const { synth, values } = playing({ singers: 1, detune: 0, vibrato: 0, wobble: 0, width: 0 }, [57]);
  const { left } = render(synth, values, 160);
  const hz = midiToHz(57);
  // The fundamental and the next harmonics stand far above the gaps between them.
  for (const h of [1, 2, 3]) assert.ok(powerAt(left, h * hz) > 100 * powerAt(left, (h + 0.5) * hz), `harmonic ${h} stands out`);
});

test('the singers come in a little after the note by Scatter, not all at once', () => {
  const quick = playing({ scatter: 0 }, [60]);
  const late = playing({ scatter: 0.2 }, [60]);
  const a = render(quick.synth, quick.values, 12).left;
  const b = render(late.synth, late.values, 12).left;
  assert.ok(rms(b, 0, 6 * BLOCK) < 0.5 * rms(a, 0, 6 * BLOCK), 'late singers are quieter at first');
});

test('the level does not depend on how many sing', () => {
  const levels = [1, 4, 8].map((n) => {
    const { synth, values } = playing({ singers: n }, [60]);
    const { left, right } = render(synth, values, 200);
    return Math.hypot(rms(left, 100 * BLOCK), rms(right, 100 * BLOCK));
  });
  for (const l of levels) assert.ok(Math.abs(20 * Math.log10(l / levels[1])) < 3, `${levels.map((x) => x.toFixed(3))} stay within 3 dB`);
});

test('each vowel has its own spectrum, and Morph moves between them without a click', () => {
  // Each vowel's first eight harmonics, in decibels against their sum.
  const shapes = CHOIR_VOWELS.map((_, vowel) => {
    const { synth, values } = playing({ vowel, singers: 1, breath: 0, morph: 0, detune: 0, vibrato: 0 }, [57]);
    const { left } = render(synth, values, 120);
    const p = Array.from({ length: 8 }, (_, h) => powerAt(left, (h + 1) * midiToHz(57)));
    const total = p.reduce((x, y) => x + y, 0);
    return p.map((x) => 10 * Math.log10(x / total));
  });
  for (let a = 0; a < shapes.length; a++) {
    for (let b = a + 1; b < shapes.length; b++) {
      const apart = Math.max(...shapes[a].map((x, h) => Math.abs(x - shapes[b][h])));
      assert.ok(apart > 2, `${CHOIR_VOWELS[a]} and ${CHOIR_VOWELS[b]} differ by ${apart.toFixed(1)} dB at most`);
    }
  }
  // u is darker than a above its fundamental.
  const above = (s) => s.slice(2).reduce((x, y) => x + Math.pow(10, y / 10), 0);
  assert.ok(above(shapes[CHOIR_VOWELS.indexOf('u')]) < above(shapes[CHOIR_VOWELS.indexOf('a')]), 'u darker than a');

  const { synth, values } = playing({ vowel: 0, breath: 0, morph: 0.2 }, [57]);
  const { left } = render(synth, values, 240, (b, v) => { v.vowel = b < 120 ? 0 : 4; });
  assert.ok(worstStep(left, 40 * BLOCK) < 1, 'no click across the change of vowel');
});

test('Soft goes from the normal recordings to the soft ones, which are darker', () => {
  const tilt = [0, 1].map((soft) => {
    const { synth, values } = playing({ soft, vowel: 4, breath: 0 }, [57]);
    const { left } = render(synth, values, 160);
    let high = 0;
    for (let h = 6; h <= 12; h++) high += powerAt(left, h * midiToHz(57));
    return high / powerAt(left, midiToHz(57));
  });
  assert.ok(tilt[1] < tilt[0], 'soft is darker');
});

test('Breath at zero takes the breath out, and at 1 it sits well under the voice', () => {
  const with1 = playing({ breath: 1, singers: 4 }, [57]);
  const with0 = playing({ breath: 0, singers: 4 }, [57]);
  const a = render(with1.synth, with1.values, 160).left;
  const b = render(with0.synth, with0.values, 160).left;
  let diff = 0;
  for (let i = 80 * BLOCK; i < a.length; i++) diff += (a[i] - b[i]) ** 2;
  const breath = Math.sqrt(diff / (a.length - 80 * BLOCK));
  const voice = rms(b, 80 * BLOCK);
  assert.ok(breath > 0, 'there is breath at 1');
  const db = 20 * Math.log10(breath / voice);
  assert.ok(db < -20 && db > -60, `breath ${db.toFixed(1)} dB against the voice`);
});

test('Width spreads the singers across the stereo field, and at zero both sides are the same', () => {
  const narrow = playing({ width: 0, singers: 4, breath: 0 }, [60]);
  const { left, right } = render(narrow.synth, narrow.values, 40);
  for (let i = 0; i < left.length; i++) assert.ok(Math.abs(left[i] - right[i]) < 1e-6);
  const wide = playing({ width: 1, singers: 4, breath: 0 }, [60]);
  const w = render(wide.synth, wide.values, 40);
  let diff = 0;
  for (let i = 0; i < w.left.length; i++) diff += (w.left[i] - w.right[i]) ** 2;
  assert.ok(Math.sqrt(diff / w.left.length) > 0.1 * rms(w.left), 'the sides differ');
});

test('a chord stays under full scale at the default Level, and nothing clicks in a held note', () => {
  const { synth, values } = playing({}, [48, 55, 64, 72]);
  const { left, right } = render(synth, values, 400);
  let peak = 0;
  for (let i = 0; i < left.length; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  assert.ok(peak < 1, `peak ${peak.toFixed(3)}`);
  assert.ok(worstStep(left, 40 * BLOCK) < 1, 'no click while the chord holds');
});

test('the same notes play the same way every time', () => {
  const a = playing({}, [52, 60]);
  const b = playing({}, [52, 60]);
  const x = render(a.synth, a.values, 30).left;
  const y = render(b.synth, b.values, 30).left;
  assert.deepEqual(x, y);
});

test('a note-off releases, and a pitch held twice lets go only at its last off', () => {
  const { synth, values } = playing({ 'ampenv.release': 0.05 }, [60]);
  synth.queueNoteOn(60, 1, 0);
  render(synth, values, 4);
  synth.queueNoteOff(60, 0);
  render(synth, values, 4);
  assert.equal(synth.activeVoices, 1, 'still held by the second on');
  synth.queueNoteOff(60, 0);
  render(synth, values, 100);
  assert.equal(synth.activeVoices, 0, 'released');
});

test('a moving bend carries the singers with it', () => {
  const { synth, values } = playing({ singers: 1, detune: 0, vibrato: 0, wobble: 0 }, [57]);
  const bend = new Float32Array(BLOCK).fill(12);
  synth.setBend(bend);
  const { left } = render(synth, values, 160);
  const hz = midiToHz(69);
  assert.ok(powerAt(left, hz) > 100 * powerAt(left, midiToHz(57) * 1.5), 'an octave up');
});

test('a sliding note keeps its singers and glides to the new pitch', () => {
  const { synth, values } = playing({ singers: 2 }, [57]);
  render(synth, values, 20);
  const before = synth.voices.find((v) => v.active).singers.slice(0, 2).map((s) => s.singer);
  synth.queueNoteOn(60, 1, 0, true);
  render(synth, values, 20);
  const v = synth.voices.find((x) => x.active);
  assert.equal(synth.activeVoices, 1);
  assert.equal(v.note, 60);
  assert.deepEqual(v.singers.slice(0, 2).map((s) => s.singer), before);
});

test('eight voices of four singers stay affordable', () => {
  const { synth, values } = playing({}, [45, 50, 55, 59, 62, 66, 69, 74]);
  const blocks = Math.round((SR * 1) / BLOCK);
  const start = performance.now();
  render(synth, values, blocks);
  const ms = performance.now() - start;
  // A second of audio in well under a second, with room for a slow machine and a busy test run.
  assert.ok(ms < 900, `${ms.toFixed(0)} ms for one second`);
});
