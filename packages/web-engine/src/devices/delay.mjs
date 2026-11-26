// The Delay effect: a stereo delay line with feedback, a filter in the loop and tempo sync.
//
// The time is in seconds or in beats, and a sync setting other than `free` wins: the engine
// tells every device the tempo, so a synced delay follows setbpm() and a free one does not. A
// change of length is glided rather than jumped, which pitches the tail for a moment the way a
// tape delay does and never clicks.
//
// A chain can run inside the feedback loop (`.fx("Delay", (x) => x.fx("Filter"))`). The repeats
// then leave through the second output, go through the chain on the track, and come back into the
// key input, where the Tone, the Feedback and the soft clip take them as they take the repeats of
// a plain delay, ping-pong included. The way round takes time - a block of the engine's, and the
// delay of any device in the chain - which the engine says with setLoop. The repeats are read
// that much early, so they stay on the grid; a time shorter than the way round is held at it.
// With no chain the device is the plain delay, sample for sample.
//
// A Time with a signal patched onto it is followed every sample, so an LFO or another track's
// audio moves the read head at audio rate: chorus and flanger smear at small depths, frequency
// modulation of the repeats at large ones. A jump in it still glides, as a set value does.
//
// The Mode is what the line is (dsp/clockeddelay.mjs): clean, a bucket-brigade line whose clock
// slows as the time grows, or a cheap digital delay chip clocked below its rating. Clean at a set
// time is the delay as it always was, sample for sample; a moving time, or either clocked mode,
// reads the line through a cubic.

import { defineDevice } from '../descriptor.mjs';
import { ClockedLine, CLOCKED_MODES } from '../dsp/clockeddelay.mjs';
import { at, isMoving } from '../dsp/control.mjs';
import { DcBlocker, OnePole } from '../dsp/filters.mjs';
import { SYNC_OPTIONS, syncedSeconds, migrateSyncLists } from '../dsp/sync.mjs';

const DELAY_MAX_SEC = 4;

/** Starting points for the preset menu: each the defaults with these controls changed. */
export const DELAY_PRESETS = Object.freeze({
  dub: { sync: 10, feedback: 0.72, tone: 1600, mix: 0.4 },
  slapback: { time: 0.09, feedback: 0.08, tone: 5000, mix: 0.3 },
  pingpong: { sync: 7, feedback: 0.5, pingpong: 1, tone: 6000 },
  dotted: { sync: 9, feedback: 0.55, tone: 10000, spread: 0.25, mix: 0.3 },
  tapeecho: { time: 0.31, feedback: 0.58, tone: 2400, spread: 0.08, mix: 0.38 },
  wash: { sync: 13, feedback: 0.7, tone: 3000, spread: 0.4, mix: 0.4 },
  doubler: { time: 0.022, feedback: 0, tone: 12000, spread: 0.7, mix: 0.4 },
  triplets: { sync: 8, feedback: 0.35, tone: 5000, pingpong: 1, mix: 0.3 },
  bucket: { mode: 1, time: 0.36, feedback: 0.55, tone: 6000, mix: 0.35 },
  murk: { mode: 1, time: 1.3, feedback: 0.75, tone: 4000, spread: 0.15, mix: 0.4 },
  chip: { mode: 2, time: 0.28, feedback: 0.45, tone: 9000, mix: 0.3 },
  crumble: { mode: 2, time: 3.2, feedback: 0.7, tone: 5000, mix: 0.4 },
});

export const DELAY = defineDevice({
  id: 'Delay',
  kind: 'fx',
  version: 2,
  // Version 2 inserted 1/32T and 1/32. into the sync list (see dsp/sync.mjs).
  migrate: migrateSyncLists(['sync']),
  license: 'AGPL-3.0-only',
  processor: 'poptart-delay',
  description: 'A stereo delay with feedback and a lowpass in the loop, in seconds or synced to the tempo, with a ping-pong mode and clean, bucket-brigade and lo-fi lines.',
  // The second output and the key are the feedback loop's way out and back in (see above).
  channels: { in: 2, out: 2, key: 2, outputs: 2 },
  loop: true,
  params: [
    { id: 'mode', name: 'Mode', default: 0, options: [...CLOCKED_MODES], rate: 'k',
      description: 'What the line is. Clean is a plain digital line. Bbd is a bucket-brigade line: a longer time is a slower clock, so long echoes are darker and noisier, with the breathing of its compander and a soft saturation. Lofi is a cheap delay chip clocked below its rating: eight bits, aliasing, the clock whining at long times and, past about three seconds, breaking up into noise.' },
    { id: 'sync', name: 'Sync', default: 0, options: [...SYNC_OPTIONS], rate: 'k',
      description: 'A division of the beat overrides the time control and follows the tempo. Free reads the time control.' },
    { id: 'time', name: 'Time', min: 0.001, max: DELAY_MAX_SEC, default: 0.375, unit: 's', curve: 'exp',
      active: { param: 'sync', is: 'free' },
      description: 'The delay in seconds, when the sync is free. A signal patched onto it moves the repeats every sample.' },
    { id: 'feedback', name: 'Feedback', min: 0, max: 1, default: 0.4,
      description: 'How much of each repeat goes round again. At one the repeats hold their level, and the soft clip in the loop keeps them from running away.' },
    { id: 'tone', name: 'Tone', min: 200, max: 20000, default: 8000, unit: 'Hz', curve: 'exp',
      description: 'A lowpass inside the feedback loop, so each repeat is darker than the last.' },
    { id: 'pingpong', name: 'Ping Pong', min: 0, max: 1, default: 0, ui: 'toggle', rate: 'k',
      description: 'Bounces the repeats between the sides.' },
    { id: 'spread', name: 'Spread', min: 0, max: 1, default: 0, unit: '',
      description: 'Offsets the right channel\'s time from the left\'s, for width without ping-pong.' },
    { id: 'mix', name: 'Mix', min: 0, max: 1, default: 0.35 },
  ],
  figures: [
    {
      id: 'echoes',
      kind: 'echoes',
      title: 'echoes',
      description: 'The repeats one hit makes: when each lands on the beat grid and how loud. Left above the line, right below. Drag up for the feedback.',
      params: { time: 'time', feedback: 'feedback', sync: 'sync', pingpong: 'pingpong', spread: 'spread' },
      drag: { y: 'feedback' },
    },
  ],
  presets: DELAY_PRESETS,
});

/**
 * The soft clip on what is fed back, so a feedback near one saturates instead of running away.
 * A cubic with unity slope at zero that flattens out exactly where it meets the clamp: at 1.5
 * it is at 1 with no slope left, so the curve is continuous and never turns back down.
 */
export const clipTail = (x) => (x >= 1.5 ? 1 : x <= -1.5 ? -1 : x - (4 * x * x * x) / 27);


/**
 * A step in a moving Time larger than this, in seconds within one sample, is a jump rather than a
 * movement, and glides as a set value does. A sweep at audio rate moves a few samples a sample;
 * a knob or a pattern stepping the time moves hundreds at once.
 */
const DELAY_JUMP_SEC = 0.0005;

/** The two lines' noise seeds, so the sides hiss apart. */
const DELAY_SEEDS = [0x9e3779b9, 0x85ebca6b];

export class DelayProcessor {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    const size = Math.ceil(sampleRate * DELAY_MAX_SEC) + 4;
    this.clocked = DELAY_SEEDS.map((seed) => new ClockedLine(sampleRate, size, seed));
    this.lines = this.clocked.map((c) => c.line);
    this.tones = [new OnePole(sampleRate), new OnePole(sampleRate)];
    // And a DC blocker after the Tone and the clip: what goes round the loop is AC-coupled, as a
    // tape or an analog delay's is. Without it an offset - or the sub a chain in the loop adds, or
    // the DC the clip makes of a lopsided repeat - is fed back with everything else, and at a
    // Feedback near one (more so with a chain that adds gain) it builds pass on pass until it is
    // all the headroom there is, and the echoes are lost under it.
    this.dcs = [new DcBlocker(sampleRate), new DcBlocker(sampleRate)];
    this.length = [0, 0];       // the delay each channel is actually at, in samples
    this.target = [0, 0];       // and the one it was last heading for
    this.bpm = 120;
    this.lastTone = -1;
    this.loopSec = -1;          // how late the loop's chain returns, in seconds; below zero, no loop
  }

  setTempo(bpm) { this.bpm = bpm; }

  /** How late a chain in the feedback loop comes back, in seconds, or below zero for none. */
  setLoop(seconds) { this.loopSec = Number.isFinite(seconds) && seconds >= 0 ? seconds : -1; }

  reset() {
    for (const c of this.clocked) c.reset();
    for (const t of this.tones) t.reset();
    for (const d of this.dcs) d.reset();
  }

  /**
   * What a block shares between the plain delay and the looped one: the mode, the Tone, and
   * whether the Time is moving per sample. A synced time never is: the tempo sets it.
   */
  begin(params, count) {
    const mode = Math.min(2, Math.max(0, Math.round(at(params.mode, 0))));
    for (const c of this.clocked) c.setMode(mode);
    const tone = at(params.tone, 0);
    if (tone !== this.lastTone) { for (const t of this.tones) t.glideTo(tone, count); this.lastTone = tone; }
    const sync = Math.round(at(params.sync, 0));
    const moving = isMoving(params.time) && syncedSeconds(sync, this.bpm, -1) < 0;
    return { mode, sync, moving };
  }

  /** A channel's line `length` back: linear for a clean line at a set time, as it always was. */
  tapAt(c, length, mode, cubic, tap) {
    if (mode !== 0) return this.clocked[c].read(length, tap);
    return cubic ? this.lines[c].readHermite(length) : this.lines[c].readLinear(length);
  }

  process(inputs, outputs, count, params, key = null, time = 0, more = null) {
    if (this.loopSec >= 0) { this.processLoop(inputs, outputs, count, params, key, more); return; }
    // No chain in the loop: nothing goes out of the second output.
    if (more?.[0]) for (const ch of more[0]) ch?.fill(0, 0, count);
    const { mode, sync, moving } = this.begin(params, count);
    const seconds = Math.min(DELAY_MAX_SEC, Math.max(0.001, syncedSeconds(sync, this.bpm, at(params.time, 0))));
    const pingpong = at(params.pingpong, 0) >= 0.5;
    const spread = at(params.spread, 0);
    const most = DELAY_MAX_SEC * this.sampleRate - 2;
    const firstL = seconds * this.sampleRate;
    // The right side sits later by the spread, up to half again the time.
    const firstR = Math.min(most, firstL * (1 + 0.5 * spread));
    // The length approaches its target over about twenty milliseconds, which is a glide and not a
    // jump; a set that sweeps the time hears a pitch bend, as it would from a tape. A Time moving
    // per sample is followed per sample, and only what jumps glides.
    const k = 1 - Math.exp(-1 / (0.02 * this.sampleRate));
    const jump = DELAY_JUMP_SEC * this.sampleRate;
    const cubic = moving || mode !== 0;

    const inL = inputs[0];
    const inR = inputs[1] ?? inputs[0];
    const outL = outputs[0];
    const outR = outputs[1] ?? outputs[0];
    const [clockL, clockR] = this.clocked;
    const [toneL, toneR] = this.tones;
    let lenL = this.length[0] || firstL;
    let lenR = this.length[1] || firstR;
    let targetL = moving && this.target[0] ? this.target[0] : firstL;
    let targetR = moving && this.target[1] ? this.target[1] : firstR;

    for (let i = 0; i < count; i++) {
      if (moving) {
        const nextL = Math.min(DELAY_MAX_SEC, Math.max(0.001, at(params.time, i))) * this.sampleRate;
        const nextR = Math.min(most, nextL * (1 + 0.5 * spread));
        if (Math.abs(nextL - targetL) <= jump) lenL += nextL - targetL;
        if (Math.abs(nextR - targetR) <= jump) lenR += nextR - targetR;
        targetL = nextL;
        targetR = nextR;
      }
      lenL += (targetL - lenL) * k;
      lenR += (targetR - lenR) * k;
      const fb = at(params.feedback, i);
      const mix = at(params.mix, i);
      const dryL = inL ? inL[i] : 0;
      const dryR = inR ? inR[i] : 0;
      clockL.clock(lenL);
      clockR.clock(lenR);
      const readL = this.tapAt(0, lenL, mode, cubic, clockL.main);
      const readR = this.tapAt(1, lenR, mode, cubic, clockR.main);
      // Ping-pong feeds each side's repeat into the other line; a plain delay feeds it back
      // into its own. The input enters on the left in ping-pong, so the first repeat is right.
      const fedL = this.dcs[0].next(clipTail(toneL.next(pingpong ? readR : readL) * fb));
      const fedR = this.dcs[1].next(clipTail(toneR.next(pingpong ? readL : readR) * fb));
      if (pingpong) {
        clockL.write((dryL + dryR) * 0.5 + fedL);
        clockR.write(fedR);
      } else {
        clockL.write(dryL + fedL);
        clockR.write(dryR + fedR);
      }
      // A lofi line's lost charge and its clock's whine are heard and not fed back.
      const wetL = mode === 2 ? clockL.main.heard + clockL.whine() : readL;
      const wetR = mode === 2 ? clockR.main.heard + clockR.whine() : readR;
      outL[i] = dryL + (wetL - dryL) * mix;
      if (outR !== outL) outR[i] = dryR + (wetR - dryR) * mix;
    }
    this.length[0] = lenL;
    this.length[1] = lenR;
    this.target[0] = targetL;
    this.target[1] = targetR;
    if (!Number.isFinite(outL[count - 1])) this.reset();
  }

  /**
   * The delay with a chain in its feedback loop. The same lines, glide and Tone as process(), with
   * the repeat taken out through `more[0]` and brought back in through `key`. The output tap reads
   * the time; the tap that goes out to the chain reads it early by the way round (`loopSec`), so
   * what comes back is written at the time and every repeat after the first lands on the grid. A
   * time shorter than the way round is held at it. The tap that goes out has a read side of its
   * own (the line's `second`), so a bbd or lofi line sounds the same round the chain as without.
   */
  processLoop(inputs, outputs, count, params, key, more) {
    const { mode, sync, moving } = this.begin(params, count);
    const seconds = Math.min(DELAY_MAX_SEC, Math.max(0.001, syncedSeconds(sync, this.bpm, at(params.time, 0))));
    const pingpong = at(params.pingpong, 0) >= 0.5;
    const spread = at(params.spread, 0);
    const most = DELAY_MAX_SEC * this.sampleRate - 2;
    const trip = Math.min(most, this.loopSec * this.sampleRate);
    const firstL = Math.max(trip, seconds * this.sampleRate);
    const firstR = Math.max(trip, Math.min(most, seconds * this.sampleRate * (1 + 0.5 * spread)));
    const k = 1 - Math.exp(-1 / (0.02 * this.sampleRate));
    const jump = DELAY_JUMP_SEC * this.sampleRate;
    const cubic = moving || mode !== 0;

    const inL = inputs[0];
    const inR = inputs[1] ?? inputs[0];
    const outL = outputs[0];
    const outR = outputs[1] ?? outputs[0];
    const backL = key?.[0] ?? null;
    const backR = key?.[1] ?? backL;
    const sendL = more?.[0]?.[0] ?? null;
    const sendR = more?.[0]?.[1] ?? null;
    const [clockL, clockR] = this.clocked;
    const [toneL, toneR] = this.tones;
    let lenL = this.length[0] || firstL;
    let lenR = this.length[1] || firstR;
    let targetL = moving && this.target[0] ? this.target[0] : firstL;
    let targetR = moving && this.target[1] ? this.target[1] : firstR;

    for (let i = 0; i < count; i++) {
      if (moving) {
        const s = Math.min(DELAY_MAX_SEC, Math.max(0.001, at(params.time, i))) * this.sampleRate;
        const nextL = Math.max(trip, s);
        const nextR = Math.max(trip, Math.min(most, s * (1 + 0.5 * spread)));
        if (Math.abs(nextL - targetL) <= jump) lenL += nextL - targetL;
        if (Math.abs(nextR - targetR) <= jump) lenR += nextR - targetR;
        targetL = nextL;
        targetR = nextR;
      }
      lenL += (targetL - lenL) * k;
      lenR += (targetR - lenR) * k;
      const fb = at(params.feedback, i);
      const mix = at(params.mix, i);
      const dryL = inL ? inL[i] : 0;
      const dryR = inR ? inR[i] : 0;
      clockL.clock(lenL);
      clockR.clock(lenR);
      const readL = this.tapAt(0, lenL, mode, cubic, clockL.main);
      const readR = this.tapAt(1, lenR, mode, cubic, clockR.main);
      const retL = backL ? backL[i] : 0;
      const retR = backR ? backR[i] : 0;
      const fedL = this.dcs[0].next(clipTail(toneL.next(pingpong ? retR : retL) * fb));
      const fedR = this.dcs[1].next(clipTail(toneR.next(pingpong ? retL : retR) * fb));
      if (pingpong) {
        clockL.write((dryL + dryR) * 0.5 + fedL);
        clockR.write(fedR);
      } else {
        clockL.write(dryL + fedL);
        clockR.write(dryR + fedR);
      }
      // After the write, a tap of one is the sample just written: what goes out now comes back,
      // and is written, `trip` samples later - one length after it was written itself.
      // A length still gliding up to a longer way round reads no nearer than that sample. The tap
      // is read whether or not there is a send to take it, so its read side never skips a sample.
      const goneL = this.tapAt(0, Math.max(1, lenL - trip + 1), mode, cubic, clockL.second);
      if (sendL) sendL[i] = goneL;
      const goneR = this.tapAt(1, Math.max(1, lenR - trip + 1), mode, cubic, clockR.second);
      if (sendR) sendR[i] = goneR;
      const wetL = mode === 2 ? clockL.main.heard + clockL.whine() : readL;
      const wetR = mode === 2 ? clockR.main.heard + clockR.whine() : readR;
      outL[i] = dryL + (wetL - dryL) * mix;
      if (outR !== outL) outR[i] = dryR + (wetR - dryR) * mix;
    }
    this.length[0] = lenL;
    this.length[1] = lenR;
    this.target[0] = targetL;
    this.target[1] = targetR;
    if (!Number.isFinite(outL[count - 1])) this.reset();
  }
}
