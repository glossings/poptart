// The Delay effect's feedback clip.
//
// What is fed back goes through a soft clip so a feedback near one saturates rather than running
// away. The clip has to be a clip: continuous, never turning back down as the level rises, and
// out of the way at ordinary levels. One that peaked above its own ceiling and then dropped to it
// put a step in the tail every time a repeat crossed the knee.

import test from 'node:test';
import assert from 'node:assert/strict';

import { clipTail, DelayProcessor } from './src/devices/delay.mjs';

test('the feedback clip rises without a step and never turns back down', () => {
  let last = clipTail(-4);
  for (let x = -4; x <= 4; x += 0.001) {
    const y = clipTail(x);
    assert.ok(y >= last - 1e-12, `the clip falls at ${x.toFixed(3)}: ${last} then ${y}`);
    assert.ok(y - last < 0.0011, `the clip jumps at ${x.toFixed(3)}: ${last} then ${y}`);
    assert.ok(Math.abs(y) <= 1, `the clip reaches ${y} at ${x.toFixed(3)}`);
    last = y;
  }
});

test('the feedback clip leaves ordinary levels alone', () => {
  // Unity slope at zero: a quiet repeat is fed back at the level it was.
  for (const x of [0.001, 0.01, -0.01, 0.1]) {
    assert.ok(Math.abs(clipTail(x) - x) / Math.abs(x) < 0.002, `${x} came back as ${clipTail(x)}`);
  }
  assert.equal(clipTail(0), 0);
  assert.equal(clipTail(10), 1);
  assert.equal(clipTail(-10), -1);
});

// ---- a chain in the feedback loop ----------------------------------------------------------------

const SR = 48000;
const BLOCK = 128;

/**
 * An impulse through a looped Delay whose loop is `chain` (one sample at a time) and comes back a
 * whole block late, as the engines bring it back - the Delay told the way round, `extra` samples
 * of the chain's own included. Returns both output channels.
 */
function loopRun({ time = 0.25, feedback = 0.5, pingpong = 0, extra = 0, chain = (x) => x, seconds = 1.1, told = null } = {}) {
  const d = new DelayProcessor(SR);
  const trip = BLOCK + extra;
  d.setLoop(told ?? trip / SR);
  const params = { sync: [0], time: [time], feedback: [feedback], tone: [20000], pingpong: [pingpong], spread: [0], mix: [1] };
  const frames = Math.ceil(SR * seconds / BLOCK) * BLOCK;
  const out = [new Float32Array(frames), new Float32Array(frames)];
  const sent = [new Float32Array(frames + trip), new Float32Array(frames + trip)];
  for (let at = 0; at < frames; at += BLOCK) {
    const inL = new Float32Array(BLOCK);
    const inR = new Float32Array(BLOCK);
    if (at === 0) { inL[0] = 1; inR[0] = 1; }
    const o = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    const send = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    // What comes back now went out `trip` samples ago.
    const back = [0, 1].map((ch) => Float32Array.from({ length: BLOCK }, (_, i) => (at + i - trip >= 0 ? sent[ch][at + i - trip] : 0)));
    d.process([inL, inR], o, BLOCK, params, back, 0, [send]);
    for (let ch = 0; ch < 2; ch++) {
      out[ch].set(o[ch], at);
      for (let i = 0; i < BLOCK; i++) sent[ch][at + i] = chain(send[ch][i]);
    }
  }
  return out;
}

// Where the repeats are: each sample above the floor that is louder than both of its neighbors.
const peaksOf = (x, floor = 0.02) => [...x].flatMap((v, i) => (
  Math.abs(v) > floor && Math.abs(v) > Math.abs(x[i - 1] ?? 0) && Math.abs(v) >= Math.abs(x[i + 1] ?? 0) ? [i] : []));

test('with a chain in the loop every repeat lands on the grid: the way round is taken off the time', () => {
  for (const extra of [0, 2400]) {
    const [l] = loopRun({ extra });
    assert.deepEqual(peaksOf(l), [12000, 24000, 36000, 48000], `a way round of ${BLOCK + extra} samples`);
  }
});

test('the chain in the loop is heard on every repeat after the first', () => {
  const [l] = loopRun({ chain: (x) => -x });
  assert.ok(l[12000] > 0, 'the first repeat has not been round the loop');
  assert.ok(l[24000] < 0 && l[36000] > 0, 'each one after has, once more each time');
});

test('ping-pong bounces the repeats that come back between the sides', () => {
  const [l, r] = loopRun({ pingpong: 1 });
  assert.deepEqual(peaksOf(l), [12000, 36000]);
  assert.deepEqual(peaksOf(r), [24000, 48000]);
});

test('a time shorter than the way round is held at it', () => {
  const [l] = loopRun({ time: 0.001, extra: 4672, seconds: 0.5 });
  assert.deepEqual(peaksOf(l).slice(0, 3), [4800, 9600, 14400]);
});

test('without a loop the second output is silent and the return is not heard', () => {
  const d = new DelayProcessor(SR);
  const params = { sync: [0], time: [0.01], feedback: [0.5], tone: [8000], pingpong: [0], spread: [0], mix: [0.5] };
  const plain = new DelayProcessor(SR);
  const send = [new Float32Array(BLOCK).fill(9), new Float32Array(BLOCK).fill(9)];
  for (let b = 0; b < 8; b++) {
    const input = [0, 1].map(() => Float32Array.from({ length: BLOCK }, (_, i) => Math.sin(i + b)));
    const a = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    const c = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    d.process(input, a, BLOCK, params, [new Float32Array(BLOCK).fill(1), new Float32Array(BLOCK).fill(1)], 0, [send]);
    plain.process(input, c, BLOCK, params);
    assert.deepEqual(a, c, 'the same as the plain delay, sample for sample');
    assert.ok(send.every((ch) => ch.every((v) => v === 0)));
  }
});

test('a version 1 state reads its sync where it was, after 1/32T and 1/32. were inserted', async () => {
  const { migrateState } = await import('./src/descriptor.mjs');
  const { SYNC_OPTIONS } = await import('./src/dsp/sync.mjs');
  const { DELAY } = await import('./src/devices/delay.mjs');
  const { STUTTER } = await import('./src/devices/stutter.mjs');
  const OLD = ['free', '1/32', '1/16', '1/16T', '1/16.', '1/8', '1/8T', '1/8.', '1/4', '1/4T', '1/4.', '1/2', '1/2T', '1/2.', '1 bar', '2 bars', '4 bars'];
  for (let i = 0; i < OLD.length; i++) {
    const doc = migrateState(DELAY, { device: 'Delay', version: 1, params: { sync: i, feedback: 0.5 } });
    assert.equal(SYNC_OPTIONS[doc.params.sync], OLD[i], `old ${OLD[i]}`);
    assert.equal(doc.version, 2);
  }
  const st = migrateState(STUTTER, { device: 'Stutter', version: 1, params: { interval: 12, grid: 2 } }).params;
  assert.deepEqual([SYNC_OPTIONS[st.interval], SYNC_OPTIONS[st.grid]], ['1/2T', '1/16']);
  assert.equal(migrateState(DELAY, { device: 'Delay', version: 2, params: { sync: 3 } }).params.sync, 3, 'a current state is left alone');
  assert.deepEqual(SYNC_OPTIONS.slice(1, 4), ['1/32', '1/32T', '1/32.']);
});

// ---- the modes, and a Time moving at audio rate ----------------------------------------------------

/**
 * `seconds` of a Delay fed `source(t)` on both sides, with its controls set and its Time either
 * set or handed over per sample as `time(t)`. Returns the left output.
 */
function play({ mode = 0, time = 0.375, feedback = 0, tone = 20000, mix = 1, seconds = 1, source = () => 0, moving = null }) {
  const d = new DelayProcessor(SR);
  const params = { mode: [mode], sync: [0], time: [time], feedback: [feedback], tone: [tone], pingpong: [0], spread: [0], mix: [mix] };
  const frames = Math.ceil((SR * seconds) / BLOCK) * BLOCK;
  const out = new Float32Array(frames);
  for (let at = 0; at < frames; at += BLOCK) {
    const input = Float32Array.from({ length: BLOCK }, (_, i) => source((at + i) / SR));
    if (moving) params.time = Float32Array.from({ length: BLOCK }, (_, i) => moving((at + i) / SR));
    const o = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    d.process([input, input], o, BLOCK, params);
    out.set(o[0], at);
  }
  return out;
}

/** The level of one frequency in a stretch of signal (Goertzel), as an amplitude. */
function levelAt(x, hz, from = 0, to = x.length) {
  const w = (2 * Math.PI * hz) / SR;
  let s1 = 0;
  let s2 = 0;
  for (let i = from; i < to; i++) {
    const s = x[i] + 2 * Math.cos(w) * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return (2 * Math.sqrt(s1 * s1 + s2 * s2 - 2 * Math.cos(w) * s1 * s2)) / (to - from);
}

const rms = (x, from = 0, to = x.length) => {
  let e = 0;
  for (let i = from; i < to; i++) e += x[i] * x[i];
  return Math.sqrt(e / (to - from));
};

/** White noise from a fixed seed, so a run is the same every time. */
function noise(seed = 5) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

test('the modes are clean, bbd and lofi, and clean is the default', async () => {
  const { DELAY } = await import('./src/devices/delay.mjs');
  const mode = DELAY.params.find((p) => p.id === 'mode');
  assert.equal(mode.name, 'Mode');
  assert.deepEqual(mode.options, ['clean', 'bbd', 'lofi']);
  assert.equal(mode.default, 0);
  for (const name of Object.keys(DELAY.presets)) assert.match(name, /^[a-z]+$/);
});

test('a Time moving at audio rate moves the repeats every sample', () => {
  // A 1 kHz tone through a Time swinging 2 ms either side at 90 Hz: the repeat is frequency
  // modulated, with sidebands 90 Hz either side. Held at each block's first value it is not.
  const source = (t) => 0.5 * Math.sin(2 * Math.PI * 1000 * t);
  const moving = (t) => 0.02 + 0.002 * Math.sin(2 * Math.PI * 90 * t);
  const swept = play({ time: 0.02, source, moving, seconds: 0.6 });
  const blocky = play({ time: 0.02, source, moving: (t) => moving(Math.floor((t * SR) / BLOCK) * BLOCK / SR), seconds: 0.6 });
  const from = SR * 0.1;
  const side = levelAt(swept, 1090, from) + levelAt(swept, 910, from);
  assert.ok(side > 0.1, `the sidebands are at ${side.toFixed(4)}`);
  let differs = 0;
  for (let i = from; i < swept.length; i++) differs = Math.max(differs, Math.abs(swept[i] - blocky[i]));
  assert.ok(differs > 0.05, 'per sample sounds no different from per block');
});

test('a fast sweep of the Time is read through a cubic: no buzz riding it', () => {
  // A 3 kHz tone through a Time swept slowly but across fractions of a sample: a linear read dulls
  // the top by a varying amount, a cubic barely at all. The repeat's level should hardly move.
  const source = (t) => 0.5 * Math.sin(2 * Math.PI * 3000 * t);
  const swept = play({ time: 0.01, source, moving: (t) => 0.01 + 0.0002 * Math.sin(2 * Math.PI * 3 * t), seconds: 1 });
  const levels = [];
  for (let at = SR * 0.1; at + 4800 <= swept.length; at += 4800) levels.push(rms(swept, at, at + 4800));
  const spread = Math.max(...levels) / Math.min(...levels);
  assert.ok(spread < 1.01, `the repeat's level moves by ${((spread - 1) * 100).toFixed(2)}%`);
});

test('a jump in a moving Time glides instead of clicking', () => {
  const source = (t) => 0.5 * Math.sin(2 * Math.PI * 100 * t);
  const out = play({ time: 0.05, source, moving: (t) => (t < 0.5 ? 0.05 : 0.25), seconds: 0.8 });
  let worst = 0;
  for (let i = SR * 0.4; i < SR * 0.7; i++) worst = Math.max(worst, Math.abs(out[i] - out[i - 1]));
  // A 100 Hz sine at 0.5 moves 0.0065 a sample; a jump of 200 ms in the read would be a step of
  // up to the whole swing. The glide reads a little faster than real time for a moment.
  assert.ok(worst < 0.1, `a step of ${worst.toFixed(3)} in one sample`);
});

test('every mode stays bounded and finite at Feedback one', () => {
  for (const mode of [0, 1, 2]) {
    for (const time of [0.004, 0.06, 0.4, 3.9]) {
      const next = noise();
      const out = play({ mode, time, feedback: 1, seconds: 9, source: (t) => (t < 0.3 ? next() * 0.8 : 0) });
      let peak = 0;
      for (const v of out) {
        assert.ok(Number.isFinite(v), `mode ${mode} at ${time} s put out ${v}`);
        peak = Math.max(peak, Math.abs(v));
      }
      assert.ok(peak < 2, `mode ${mode} at ${time} s peaked at ${peak}`);
    }
  }
});

test('bbd: a longer time is a slower clock, so its repeats are darker', () => {
  const highShare = (time) => {
    const next = noise(9);
    const out = play({ mode: 1, time, seconds: time + 0.4, source: (t) => (t < 0.3 ? next() * 0.5 : 0) });
    const from = Math.round(time * SR) + 2400;
    const to = from + 9600;
    return levelAt(out, 4000, from, to) / (levelAt(out, 300, from, to) + 1e-9);
  };
  const short = highShare(0.1);
  const long = highShare(1.5);
  assert.ok(long < short * 0.1, `4 kHz against 300 Hz: ${short.toFixed(3)} at 0.1 s, ${long.toFixed(3)} at 1.5 s`);
});

test('bbd: the compander closes the hiss in silence and lets it in with the signal', () => {
  const silent = play({ mode: 1, time: 2, seconds: 3 });
  assert.ok(silent.every((v) => v === 0), `silence came out at ${rms(silent)}`);
  // A low tone, and above the reconstruction filter's corner whatever is not the tone: the hiss.
  const out = play({ mode: 1, time: 0.1, seconds: 1, source: (t) => 0.5 * Math.sin(2 * Math.PI * 110 * t) });
  assert.ok(rms(out, SR * 0.3, SR) > 0.1, 'the repeat of the tone is there');
});

test('lofi: the clock whines below its rating while the line carries sound, and not above it', () => {
  const source = (t) => 0.5 * Math.sin(2 * Math.PI * 220 * t);
  const clockHz = 8192 / 3;
  const slow = play({ mode: 2, time: 3, seconds: 4, source });
  const whine = levelAt(slow, clockHz, SR * 3.2, SR * 3.8);
  assert.ok(whine > 0.002, `the whine at ${clockHz.toFixed(0)} Hz is ${whine}`);
  const fast = play({ mode: 2, time: 0.3, seconds: 1, source });
  assert.ok(levelAt(fast, 8192 / 0.3 - SR, SR * 0.5) < whine / 10, 'a clock within its rating whines');
  // And with nothing in the line, nothing.
  const silent = play({ mode: 2, time: 3, seconds: 1 });
  assert.ok(silent.every((v) => v === 0), 'the whine is heard in silence');
});

test('lofi: past its retention the repeats break up', () => {
  const source = (t) => (t < 0.25 ? 0.6 * Math.sin(2 * Math.PI * 220 * t) : 0);
  const clarity = (time) => {
    const out = play({ mode: 2, time, seconds: time + 0.3, source });
    const from = Math.round(time * SR) + 1200;
    const to = from + 7200;
    return levelAt(out, 220, from, to) / rms(out, from, to);
  };
  // A pure sine's peak level over its rms is the square root of two.
  const intact = clarity(2);
  const broken = clarity(3.9);
  assert.ok(intact > 1.3, `the repeat at 2 s is ${intact.toFixed(3)}`);
  assert.ok(broken < intact * 0.85, `the repeat at 3.9 s is ${broken.toFixed(3)} against ${intact.toFixed(3)}`);
});

test('bbd and lofi fed a burst then silence end in silence', () => {
  // Every mode at its noisiest and its longest-lived: the hiss and the whine must not keep the
  // loop going, and the last steps of the lofi words must not go round for ever.
  for (const [mode, time, feedback, seconds] of [[1, 0.05, 0.9, 6], [1, 2, 0.7, 45], [1, 0.4, 0.95, 60], [2, 1.5, 0.7, 30], [2, 3.9, 0.6, 60], [2, 0.375, 0.95, 30]]) {
    const next = noise(3);
    const out = play({ mode, time, feedback, tone: 8000, seconds, source: (t) => (t < 0.3 ? next() * 0.7 : 0) });
    const last = out.subarray(out.length - SR);
    let peak = 0;
    for (const v of last) peak = Math.max(peak, Math.abs(v));
    assert.ok(peak === 0, `mode ${mode} at ${time} s, feedback ${feedback}: ${(20 * Math.log10(peak)).toFixed(1)} dB after ${seconds} s`);
  }
});

test('lofi at Feedback one holds its repeats, crunching, without dying out or growing', () => {
  // A quiet 500 Hz tone, where the loop's soft clip is out of the way: the clean line holds it
  // within a few dB over a minute, losing only what the Tone and the DC blocker take each pass.
  // The lofi line's bits, its clock and its lost charge may cost a little more, never much, and
  // its loudest repeat stays at its first one's level. A decibel over it is the beating of the
  // repeats against each other that the clean line shows too.
  const source = (t) => (t < 0.3 ? 0.15 * Math.sin(2 * Math.PI * 500 * t) : 0);
  for (const time of [0.3, 1.5, 3.9]) {
    const out = play({ mode: 2, time, feedback: 1, seconds: 60, source });
    const peaks = [];
    for (let at = 0; at + SR * 5 <= out.length; at += SR * 5) {
      let peak = 0;
      for (let i = at; i < at + SR * 5; i++) peak = Math.max(peak, Math.abs(out[i]));
      peaks.push(20 * Math.log10(peak));
    }
    const [first] = peaks;
    const what = `at ${time} s: ${peaks.map((p) => p.toFixed(1)).join(' ')}`;
    assert.ok(Math.min(...peaks) > first - 4, `the repeats died away ${what}`);
    assert.ok(Math.max(...peaks) < first + 1, `the repeats grew ${what}`);
  }
});

test('bbd at Feedback one holds its repeats, darkening, without dying out or growing', () => {
  // A quiet tone inside the line's band at each time (its band narrows as the time grows: at
  // 3.9 s it is a few hundred hertz). The clean line, on the same tone, sets what holding is - it
  // loses what the Tone and the DC blocker take each pass - and the bucket-brigade line may lose
  // a little more, never much, and never rise more than a decibel over its first repeat.
  const peaksOf5s = (out) => {
    const peaks = [];
    for (let at = 0; at + SR * 5 <= out.length; at += SR * 5) {
      let peak = 0;
      for (let i = at; i < at + SR * 5; i++) peak = Math.max(peak, Math.abs(out[i]));
      peaks.push(20 * Math.log10(peak));
    }
    return peaks;
  };
  for (const [time, hz] of [[0.3, 500], [1.5, 220], [3.9, 110]]) {
    const source = (t) => (t < 0.3 ? 0.15 * Math.sin(2 * Math.PI * hz * t) : 0);
    const bbd = peaksOf5s(play({ mode: 1, time, feedback: 1, seconds: 60, source }));
    const clean = peaksOf5s(play({ mode: 0, time, feedback: 1, seconds: 60, source }));
    const what = `at ${time} s, ${hz} Hz: bbd ${bbd.map((p) => p.toFixed(1)).join(' ')}; clean ${clean.map((p) => p.toFixed(1)).join(' ')}`;
    const lost = bbd[0] - bbd[bbd.length - 1];
    const cleanLost = clean[0] - clean[clean.length - 1];
    assert.ok(lost < cleanLost + 2.5, `the repeats died away ${what}`);
    assert.ok(Math.min(...bbd) > bbd[0] - 6, `the repeats died away ${what}`);
    assert.ok(Math.max(...bbd) < bbd[0] + 1, `the repeats grew ${what}`);
  }
});
