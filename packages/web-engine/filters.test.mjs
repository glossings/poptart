// The filters: measured, not asserted. A filter test that checks a function returns a number
// says nothing about where the corner sits, and the ladder's corner was in the wrong place for
// as long as nothing measured it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { FILTER_MODES, FORMANT_NEUTRAL_HZ, Ladder, MultiFilter, SVF_MODES, Svf, VOWEL_GRID } from './src/dsp/filters.mjs';

const SR = 48000;

/** The gain of a filter at one frequency, in decibels: a sine in, its level out once settled. */
function gainDb(makeFilter, hz, { settle = 4096, measure = 8192 } = {}) {
  const f = makeFilter();
  let inEnergy = 0;
  let outEnergy = 0;
  for (let i = 0; i < settle + measure; i++) {
    const x = Math.sin((2 * Math.PI * hz * i) / SR) * 0.1;
    const y = f(x);
    if (i >= settle) { inEnergy += x * x; outEnergy += y * y; }
  }
  return 10 * Math.log10(outEnergy / inEnergy);
}

const lowpass = (cutoff, resonance) => () => {
  const svf = new Svf(SR);
  svf.setCutoff(cutoff, resonance);
  return (x) => svf.next(x, SVF_MODES.indexOf('lowpass'));
};

/** One of the device's modes, through the filter a device actually runs. */
const mode = (name, cutoff, resonance = 0) => () => {
  const f = new MultiFilter(SR);
  const m = FILTER_MODES.indexOf(name);
  f.setCutoff(cutoff, resonance, m);
  return (x) => f.next(x, m);
};

const ladder = (cutoff, resonance, drive = 1) => () => {
  const l = new Ladder(SR);
  l.drive = drive;
  l.setCutoff(cutoff, resonance);
  return (x) => l.next(x);
};

test('the clean lowpass sits six decibels down at its cutoff, wherever the cutoff is', () => {
  for (const cutoff of [200, 1000, 5000, 12000]) {
    const at = gainDb(lowpass(cutoff, 0), cutoff);
    assert.ok(Math.abs(at + 6) < 1, `at ${cutoff} Hz the corner measured ${at.toFixed(2)} dB`);
  }
  // The slope, an octave up, where an octave up is still well inside the band.
  for (const cutoff of [200, 1000, 5000]) {
    const at = gainDb(lowpass(cutoff, 0), cutoff);
    const octaveUp = gainDb(lowpass(cutoff, 0), cutoff * 2);
    assert.ok(octaveUp < at - 7, `an octave above ${cutoff} Hz it should fall off: ${octaveUp.toFixed(2)} dB`);
  }
});

test('the ladder sits twelve decibels down at its cutoff, wherever the cutoff is', () => {
  // This is the calibration the naive cascade lost above five kilohertz: its per-stage pole
  // drifted, the corner rose and the slope collapsed. Four poles at the cutoff is minus twelve.
  for (const cutoff of [200, 1000, 5000, 10000]) {
    const at = gainDb(ladder(cutoff, 0), cutoff);
    assert.ok(Math.abs(at + 12) < 1.5, `at ${cutoff} Hz the ladder's corner measured ${at.toFixed(2)} dB`);
    const octaveUp = gainDb(ladder(cutoff, 0), cutoff * 2);
    assert.ok(octaveUp < at - 15, `an octave above ${cutoff} Hz a four-pole should fall fast: ${octaveUp.toFixed(2)} dB`);
  }
});

test('the ladder\'s resonance peaks at the cutoff, high and low alike', () => {
  for (const cutoff of [500, 5000]) {
    let best = -Infinity;
    let bestHz = 0;
    for (let ratio = 0.5; ratio <= 2; ratio *= 1.05) {
      const hz = cutoff * ratio;
      const g = gainDb(ladder(cutoff, 0.85), hz);
      if (g > best) { best = g; bestHz = hz; }
    }
    assert.ok(Math.abs(bestHz / cutoff - 1) < 0.12, `resonance at ${cutoff} Hz peaked at ${bestHz.toFixed(0)} Hz`);
  }
});

test('the ladder is stable at full resonance and full drive, and never produces a NaN', () => {
  const l = new Ladder(SR);
  l.drive = 8;
  l.setCutoff(15000, 1);
  let peak = 0;
  for (let i = 0; i < 48000; i++) {
    const y = l.next(Math.sin(i * 0.3));
    assert.ok(Number.isFinite(y), `sample ${i} was ${y}`);
    peak = Math.max(peak, Math.abs(y));
  }
  assert.ok(peak < 4, `the saturation should keep it bounded, peak was ${peak}`);
});

test('a filter that follows another is tuned identically, which is what a stereo pair needs', () => {
  const a = new Svf(SR);
  a.setCutoff(3210, 0.4);
  const b = new Svf(SR);
  b.follow(a);
  assert.deepEqual([b.g, b.k, b.a1, b.a2, b.a3], [a.g, a.k, a.a1, a.a2, a.a3]);
  const la = new Ladder(SR);
  la.drive = 3;
  la.setCutoff(777, 0.6);
  const lb = new Ladder(SR);
  lb.follow(la);
  assert.deepEqual([lb.G, lb.G4, lb.k, lb.drive], [la.G, la.G4, la.k, la.drive]);
});

// --- the slopes, and the modes that are not a slope ---------------------------------------------

test('each slope falls off at the rate its name claims', () => {
  // Measured BETWEEN TWO POINTS IN THE STOPBAND, not from the corner: every one of these has a
  // different gain at its own corner (a one-pole is three decibels down there and a resonant
  // two-pole is six), so a fall measured from it is the corner's offset plus the slope. Two
  // octaves apart, well past the corner and well short of Nyquist, is the asymptote - which is
  // what the name claims. (Near Nyquist these fall faster than their slope: a lowpass in this
  // form is exactly zero there, so a measurement taken up against it flatters every mode.)
  for (const [name, perOctave] of [['lowpass 6', 6], ['lowpass', 12], ['lowpass 24', 24]]) {
    const near = gainDb(mode(name, 1000), 2000);
    const far = gainDb(mode(name, 1000), 8000);
    const fall = near - far;
    assert.ok(Math.abs(fall - perOctave * 2) < perOctave * 0.35, `${name} fell ${fall.toFixed(1)} dB over two octaves`);
  }
  // And the highpasses, the same way round.
  for (const [name, perOctave] of [['highpass 6', 6], ['highpass', 12], ['highpass 24', 24]]) {
    const near = gainDb(mode(name, 1000), 250);
    const far = gainDb(mode(name, 1000), 62.5);
    const fall = near - far;
    assert.ok(Math.abs(fall - perOctave * 2) < perOctave * 0.35, `${name} fell ${fall.toFixed(1)} dB over two octaves`);
  }
});

test('resonance sharpens a band rather than making it louder', () => {
  // The bug this pins: the core's bandpass output has a gain of one over the damping at its
  // center, so turning the resonance up used to add thirty decibels as well as narrowing the
  // band - a volume control nobody asked for, and a clipped track at the top of the knob.
  for (const name of ['bandpass', 'bandpass 24']) {
    for (const resonance of [0, 0.5, 1]) {
      const center = gainDb(mode(name, 1000, resonance), 1000);
      assert.ok(Math.abs(center) < 3, `${name} at resonance ${resonance} measured ${center.toFixed(1)} dB at its center`);
    }
    // ...and it does narrow.
    const wide = gainDb(mode(name, 1000, 0), 400);
    const tight = gainDb(mode(name, 1000, 1), 400);
    assert.ok(tight < wide - 6, `${name} should be tighter at high resonance: ${tight.toFixed(1)} against ${wide.toFixed(1)}`);
  }
});

test('a bandpass passes its center and stops both sides, at either slope', () => {
  for (const name of ['bandpass', 'bandpass 24']) {
    const center = gainDb(mode(name, 1000), 1000);
    assert.ok(gainDb(mode(name, 1000), 100) < center - 12, `${name} stops below`);
    assert.ok(gainDb(mode(name, 1000), 10000) < center - 12, `${name} stops above`);
  }
});

test('a notch removes its center and a peak lifts it, leaving the rest alone', () => {
  const notch = gainDb(mode('notch', 1000, 0.9), 1000);
  assert.ok(notch < -12, `a notch should take the center out, measured ${notch.toFixed(1)} dB`);
  assert.ok(Math.abs(gainDb(mode('notch', 1000, 0.9), 60)) < 1.5, 'and leave what is well below it');

  const peak = gainDb(mode('peak', 1000, 0.9), 1000);
  assert.ok(peak > 6, `a peak should lift the center, measured ${peak.toFixed(1)} dB`);
  assert.ok(Math.abs(gainDb(mode('peak', 1000, 0.9), 60)) < 1.5, 'and leave what is well below it');
});

test('a comb cancels at the odd multiples of the note it is tuned to', () => {
  // The definition of a comb: a signal against a copy of itself one period late. At the tuning
  // the two are in phase, and half an octave-ish away - the odd half-multiples - they cancel.
  const tuned = gainDb(mode('comb', 500, 0), 500);
  const between = gainDb(mode('comb', 500, 0), 750);
  assert.ok(tuned - between > 12, `the teeth should be deep: ${tuned.toFixed(1)} against ${between.toFixed(1)}`);
  // And it rings when it is fed back.
  assert.ok(gainDb(mode('comb', 500, 0.9), 500) > tuned + 3, 'resonance rings the tuned note');
});

test('an allpass cascade notches without changing what it passes overall', () => {
  // Every section has unity gain, so what comes out is the phase turn - and summed back with
  // the input that is a set of notches rather than a filter with a corner.
  const deep = gainDb(mode('allpass', 800, 0), 800);
  const away = gainDb(mode('allpass', 800, 0), 60);
  assert.ok(away > deep, `the notch is at the tuning, not at the bottom: ${deep.toFixed(1)} vs ${away.toFixed(1)}`);
  assert.ok(Math.abs(away) < 2, 'and what is well away from it comes through');
});

// --- the formant bank: a vowel on two axes ------------------------------------------------------

/** The formant mode at a point on the vowel plane. */
const vowel = (morph, open, cutoff = FORMANT_NEUTRAL_HZ, resonance = 0.9, drive = 1) => () => {
  const f = new MultiFilter(SR);
  const m = FILTER_MODES.indexOf('formant');
  f.drive = drive;
  f.morph = morph;
  f.open = open;
  f.setCutoff(cutoff, resonance, m);
  return (x) => f.next(x, m);
};

/** The loudest frequency within `span` either side of `near`, in steps of one percent. */
function loudestNear(makeFilter, near, span = 1.2) {
  let best = -Infinity;
  let at = near;
  for (let hz = near / span; hz <= near * span; hz *= 1.01) {
    const db = gainDb(makeFilter, hz, { settle: 6000, measure: 4096 });
    if (db > best) { best = db; at = hz; }
  }
  return at;
}

/** The corners and edges of the plane, as (morph, open), and the vowel the table puts there. */
const PLANE = [[0, 0], [1, 0], [0, 0.5], [1, 0.5], [0, 1], [1, 1]];

test('the formant bank puts each vowel of the plane on its table frequencies', () => {
  for (const [morph, open] of PLANE) {
    const row = VOWEL_GRID[open * 2];
    const { name, hz } = row[morph];
    for (const i of [0, 1, 2]) {
      // Within a twelfth: ee's third peak has the fourth a ninth above it, and as loud.
      const found = loudestNear(vowel(morph, open), hz[i], 1.08);
      assert.ok(Math.abs(Math.log2(found / hz[i])) < 0.04,
        `${name} peak ${i + 1}: ${hz[i]} Hz in the table, ${Math.round(found)} Hz measured`);
    }
  }
});

test('Morph is back to front and Open is closed to open, on the vowel chart', () => {
  // The second peak is the front of the mouth: far higher for ee than for oo. The first is how
  // open it is: far higher for ah than for oo.
  const f2Back = loudestNear(vowel(0, 0), 900);
  const f2Front = loudestNear(vowel(1, 0), 2070);
  assert.ok(f2Front > f2Back * 2, `front raises the second peak: ${Math.round(f2Back)} to ${Math.round(f2Front)} Hz`);
  const f1Closed = loudestNear(vowel(0, 0), 320);
  const f1Open = loudestNear(vowel(0, 1), 700);
  assert.ok(f1Open > f1Closed * 2, `open raises the first peak: ${Math.round(f1Closed)} to ${Math.round(f1Open)} Hz`);
});

test('Cutoff moves every formant peak by the same ratio and leaves the vowel alone', () => {
  // A decade of Cutoff is a third of a decade of the peaks: eight times the neutral Cutoff is
  // twice the peaks, an eighth is half.
  for (const [cutoff, ratio] of [[FORMANT_NEUTRAL_HZ * 8, 2], [FORMANT_NEUTRAL_HZ / 8, 0.5]]) {
    for (const [morph, open, table] of [[1, 0.5, VOWEL_GRID[1][1].hz], [0, 1, VOWEL_GRID[2][0].hz]]) {
      for (const i of [0, 1]) {
        const found = loudestNear(vowel(morph, open, cutoff), table[i] * ratio);
        assert.ok(Math.abs(Math.log2(found / (table[i] * ratio))) < 0.04,
          `at ${cutoff} Hz peak ${i + 1} should be at ${Math.round(table[i] * ratio)} Hz, measured ${Math.round(found)}`);
      }
    }
  }
});

/** The level of a 110 Hz saw through the bank, in decibels against the saw. */
function sawDb(makeFilter, { amp = 0.5, n = SR } = {}) {
  const f = makeFilter();
  let e = 0;
  let c = 0;
  for (let i = 0; i < n; i++) {
    const y = f(amp * (2 * ((i * 110 / SR) % 1) - 1));
    if (i > n / 4) { e += y * y; c++; }
  }
  return 20 * Math.log10(Math.sqrt(e / c) / (amp / Math.sqrt(3)));
}

test('the formant bank plays at one loudness across the vowel plane', () => {
  for (const resonance of [0, 0.4, 0.6]) {
    const levels = [];
    for (const open of [0, 0.25, 0.5, 0.75, 1]) for (const morph of [0, 0.5, 1]) levels.push(sawDb(vowel(morph, open, FORMANT_NEUTRAL_HZ, resonance)));
    const spread = Math.max(...levels) - Math.min(...levels);
    assert.ok(spread < 5, `at resonance ${resonance} the plane spans ${spread.toFixed(1)} dB: ${levels.map((l) => l.toFixed(1)).join(' ')}`);
    for (const l of levels) assert.ok(Math.abs(l) < 4, `about the saw's own level: ${l.toFixed(1)} dB`);
  }
});

test('the top of Resonance narrows the formant peaks until they ring', () => {
  // The three-peak bank stopped at a Q of 8.4; the top of the knob now reaches a few hertz.
  const m = FILTER_MODES.indexOf('formant');
  for (const [morph, open] of PLANE) {
    const f = new MultiFilter(SR);
    f.morph = morph;
    f.open = open;
    f.setCutoff(FORMANT_NEUTRAL_HZ, 1, m);
    for (const band of f.formant) assert.ok(1 / band.k > 100, `a Q of ${(1 / band.k).toFixed(0)} at the top`);
    f.setCutoff(FORMANT_NEUTRAL_HZ, 0, m);
    for (const band of f.formant) assert.ok(1 / band.k < 5, `a Q of ${(1 / band.k).toFixed(1)} at the bottom`);
  }
  // And a ringing vowel is still a vowel at a sensible level, not a blown-up track.
  const ringing = sawDb(vowel(1, 0.5, FORMANT_NEUTRAL_HZ, 1), { amp: 1 });
  assert.ok(ringing > -24 && ringing < 12, `ringing at ${ringing.toFixed(1)} dB`);
});

test('Drive saturates the formant peaks, and stays bounded', () => {
  // Up high Drive changes the sound, not just its level, and no setting runs away: a full-scale
  // low saw, the hardest thing to put through it, peaks under twelve at every corner.
  const clean = vowel(0, 1, FORMANT_NEUTRAL_HZ, 0.5, 1)();
  const driven = vowel(0, 1, FORMANT_NEUTRAL_HZ, 0.5, 8)();
  let e = 0;
  let d = 0;
  for (let i = 0; i < SR / 2; i++) {
    const x = 0.5 * (2 * ((i * 110 / SR) % 1) - 1);
    const a = clean(x) * 8;
    const b = driven(x);
    e += a * a;
    d += (a - b) * (a - b);
  }
  assert.ok(10 * Math.log10(d / e) > -10, `eight times the drive is more than eight times the level: ${(10 * Math.log10(d / e)).toFixed(1)} dB of difference`);
  for (const resonance of [0, 0.5, 1]) {
    for (const [cutoff, morph, open] of [[20, 0, 0], [2000, 1, 0], [20000, 0, 1], [2000, 1, 1], [20000, 0.3, 0.7]]) {
      const f = vowel(morph, open, cutoff, resonance, 8)();
      let loudest = 0;
      for (let i = 0; i < SR / 2; i++) {
        const y = f(2 * ((i * 55 / SR) % 1) - 1);
        assert.ok(Number.isFinite(y));
        loudest = Math.max(loudest, Math.abs(y));
      }
      assert.ok(loudest < 12, `drive 8 at ${cutoff} Hz, resonance ${resonance}: ${loudest.toFixed(1)}`);
    }
  }
});

test('every mode is finite, bounded and silent on silence, at any setting', () => {
  // The guard the whole device rests on: a mode that blows up takes the track with it, and a
  // mode that sounds on a rest is an effect that cannot be left in a chain.
  for (const name of FILTER_MODES) {
    for (const cutoff of [20, 200, 2000, 19000]) {
      for (const resonance of [0, 0.5, 1]) {
        const m = FILTER_MODES.indexOf(name);
        const f = new MultiFilter(SR);
        f.drive = 8;
        f.setCutoff(cutoff, resonance, m);
        let loudest = 0;
        for (let i = 0; i < 8192; i++) {
          const y = f.next(Math.sin((2 * Math.PI * 220 * i) / SR), m);
          assert.ok(Number.isFinite(y), `${name} at ${cutoff} Hz, resonance ${resonance}: sample ${i} was ${y}`);
          loudest = Math.max(loudest, Math.abs(y));
        }
        assert.ok(loudest < 12, `${name} at ${cutoff} Hz, resonance ${resonance} reached ${loudest.toFixed(1)}`);

        const quiet = new MultiFilter(SR);
        quiet.setCutoff(cutoff, resonance, m);
        for (let i = 0; i < 4096; i++) assert.equal(quiet.next(0, m), 0, `${name} sounds on silence`);
      }
    }
  }
});
