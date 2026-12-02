// A feedback delay network reverb.
//
// The browser ships a convolver, which makes a very good reverb if you have an impulse response
// - and an impulse response is a file, which is somebody else's recording under somebody else's
// license, is hundreds of kilobytes, and is fixed: you cannot lengthen it, and a size control
// that resamples it changes its character with its length. For a livecoding environment where
// the decay is something you would want to pattern, an algorithmic reverb is the right shape.
//
// The design is the standard one and it is standard because it works: a short predelay, a
// diffusing chain of allpasses to smear the transient, then eight delay lines with a lossless
// feedback matrix between them, damped so the tail gets darker as it decays. The matrix is a
// Householder reflection, which is orthogonal - it redistributes energy between the lines
// without adding or removing any - so the decay is set by the damping and the feedback gain
// alone and never by an accident of the matrix.
//
// Delay lengths are coprime-ish primes. Lengths that share factors put their echoes on top of
// each other and the tail rings at that period instead of spreading out.

/** Delay-line lengths in samples at 48 kHz, scaled for other rates. Primes, spread over ~80 ms. */
const LINE_PRIMES = [1289, 1499, 1747, 1999, 2281, 2543, 2801, 3079];

/** Allpass lengths for the diffuser, also prime and much shorter. */
const ALLPASS_PRIMES = [223, 337, 457, 587];

const REFERENCE_RATE = 48000;

/**
 * How much of the input each delay line takes, and how much of each line the output takes.
 *
 * MEASURED, not chosen: with a quarter in and a quarter out the wet signal sat twenty-two
 * decibels under a sustained input at a two-second decay, and a reverb at full mix that is
 * barely there is a reverb that reads as broken. These put a two-second tail about six
 * decibels under the dry signal in steady state - a mix control's middle then means something -
 * and a very long tail just short of it, which is the headroom that matters. The test in
 * reverb.test.mjs holds the number.
 */
const INPUT_GAIN = 0.5;
const OUTPUT_GAIN = 0.75;

/**
 * Added to every value written back into the loop. A tail decays toward zero for ever, and a
 * float that gets close enough to zero is a denormal the processor handles many times slower -
 * on a thread with a deadline every three milliseconds. This is far below anything audible and
 * far above the denormal range, so the loop settles here instead.
 */
const FLOOR = 1e-20;

/**
 * How far Modulation 1 moves each delay line, in samples either way. At the 0.7 Hz it moves at,
 * that bends the tail's pitch by about eight cents either way: a slow chorus at the top of the
 * knob, and still only a drift in the middle of it.
 */
const MOD_DEPTH = 48;

/**
 * How long a freeze takes to close and to open again, in seconds. Held, the network keeps all it
 * has: no feedback loss, no damping and no new input, the Householder matrix being lossless.
 */
const REVERB_FREEZE_SEC = 0.02;

/** A delay line with a movable read point, sized once and never reallocated. */
export class DelayLine {
  constructor(maxSamples) {
    // A power-of-two buffer turns the wrap into a mask, which matters in a loop that runs eight
    // times per sample per channel.
    let size = 16;
    while (size < maxSamples) size *= 2;
    this.buffer = new Float32Array(size);
    this.mask = size - 1;
    this.pos = 0;
  }

  reset() {
    this.buffer.fill(0);
    this.pos = 0;
  }

  write(v) {
    this.buffer[this.pos] = v;
    this.pos = (this.pos + 1) & this.mask;
  }

  read(delay) {
    const i = (this.pos - delay) & this.mask;
    return this.buffer[i];
  }

  /**
   * Reads at a FRACTIONAL delay, interpolating between the two samples either side.
   *
   * The modulation moves the delay lengths slowly to break up the ringing a still network
   * develops, and rounding that movement to whole samples defeats it twice over: the length
   * only ever changes in jumps, so the effect arrives as a series of small clicks rather than as
   * a drift, and at the slow rate this runs at those jumps land far enough apart to be heard
   * individually. One multiply-add per read buys a length that actually moves smoothly.
   */
  readLinear(delay) {
    const whole = Math.floor(delay);
    const frac = delay - whole;
    const a = this.buffer[(this.pos - whole) & this.mask];
    const b = this.buffer[(this.pos - whole - 1) & this.mask];
    return a + (b - a) * frac;
  }

  /**
   * Reads at a fractional delay through a cubic (Hermite) curve over the four samples around it.
   *
   * For a length that moves at audio rate. Linear interpolation dulls the top whenever the
   * length sits between samples, so a length swept fast is dulled and undulled at the rate of
   * the sweep, which is heard as a buzz riding it; the cubic is flat much further up. The newest
   * of the four is never nearer than the sample just written.
   */
  readHermite(delay) {
    const whole = Math.floor(delay);
    const t = delay - whole;
    const xm1 = this.buffer[(this.pos - Math.max(1, whole - 1)) & this.mask];
    const x0 = this.buffer[(this.pos - whole) & this.mask];
    const x1 = this.buffer[(this.pos - whole - 1) & this.mask];
    const x2 = this.buffer[(this.pos - whole - 2) & this.mask];
    const c1 = 0.5 * (x1 - xm1);
    const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
    const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
    return ((c3 * t + c2) * t + c1) * t + x0;
  }
}

/** A Schroeder allpass: passes everything at equal level but smears it in time. */
class Allpass {
  constructor(length) {
    this.line = new DelayLine(length + 4);
    this.length = length;
    this.gain = 0.6;
  }

  reset() { this.line.reset(); }

  next(x) {
    const delayed = this.line.read(this.length);
    const v = x + delayed * -this.gain;
    this.line.write(v);
    return delayed + v * this.gain;
  }
}

export class Reverb {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    const scale = sampleRate / REFERENCE_RATE;
    this.lineLengths = LINE_PRIMES.map((p) => Math.max(8, Math.round(p * scale)));
    this.lines = this.lineLengths.map((n) => new DelayLine(n + 8));
    // One diffuser per side, with the right side's lengths nudged so the two channels decorrelate
    // - a reverb whose channels are identical is a mono reverb played twice.
    this.diffuseL = ALLPASS_PRIMES.map((p) => new Allpass(Math.max(4, Math.round(p * scale))));
    this.diffuseR = ALLPASS_PRIMES.map((p) => new Allpass(Math.max(4, Math.round(p * 1.17 * scale))));

    this.feedback = new Float64Array(8);
    this.damp = new Float64Array(8);       // one-pole state per line
    this.preDelay = new DelayLine(Math.ceil(sampleRate * 0.25) + 8);
    this.preDelaySamples = 0;

    this.size = 1;
    this.decayGain = 0.8;
    this.dampCoef = 0.3;
    this.modPhase = 0;
    this.modDepth = 0;
    this.lowCutState = 0;
    this.lowCutCoef = 0;
    // A freeze: where it is going (0 or 1), how far it is held now, and how far it moves a sample.
    this.freezeTo = 0;
    this.hold = 0;
    this.holdStep = 1 / (REVERB_FREEZE_SEC * sampleRate);
  }

  /** Holds the tail as it is (on), or lets it decay again (off), crossing over in REVERB_FREEZE_SEC. */
  setFreeze(on) { this.freezeTo = on ? 1 : 0; }

  reset() {
    for (const l of this.lines) l.reset();
    for (const a of this.diffuseL) a.reset();
    for (const a of this.diffuseR) a.reset();
    this.feedback.fill(0);
    this.damp.fill(0);
    this.preDelay.reset();
    this.lowCutState = 0;
    this.hold = 0;
  }

  /**
   * `decay` is the RT60 in seconds: how long the tail takes to fall by sixty decibels. Setting
   * the feedback from a real time rather than from a 0..1 knob is what makes the control mean
   * something - and what lets it stay meaningful when the size changes the delay lengths.
   */
  set({ decay, size, damping, preDelay, lowCut, modulation }) {
    if (size !== undefined) this.size = Math.min(1, Math.max(0.05, size));
    if (decay !== undefined) {
      const seconds = Math.max(0.05, decay);
      // The mean loop time of the network, which is what a round trip costs.
      const meanDelay = (this.lineLengths.reduce((a, b) => a + b, 0) / this.lineLengths.length) * this.size / this.sampleRate;
      this.decayGain = Math.min(0.9999, Math.pow(10, (-3 * meanDelay) / seconds));
    }
    if (damping !== undefined) {
      const hz = Math.min(this.sampleRate * 0.49, Math.max(200, damping));
      this.dampCoef = 1 - Math.exp((-2 * Math.PI * hz) / this.sampleRate);
    }
    if (preDelay !== undefined) {
      this.preDelaySamples = Math.min(this.preDelay.mask - 4, Math.max(0, Math.round(preDelay * this.sampleRate)));
    }
    if (lowCut !== undefined) {
      const hz = Math.min(2000, Math.max(10, lowCut));
      this.lowCutCoef = 1 - Math.exp((-2 * Math.PI * hz) / this.sampleRate);
    }
    if (modulation !== undefined) this.modDepth = Math.max(0, modulation) * MOD_DEPTH;
  }

  /**
   * Renders one block into the outputs.
   *
   * The feedback matrix is a Householder reflection: each line gets back the sum of all of them
   * minus twice its own share. Written out as one sum and eight subtractions rather than as a
   * real matrix multiply, which is the same arithmetic and an eighth of the work.
   */
  process(inL, inR, outL, outR, count) {
    const lines = this.lines;
    const lengths = this.lineLengths;
    const fb = this.feedback;
    const damp = this.damp;
    const size = this.size;
    const g = this.decayGain;
    const dampCoef = this.dampCoef;
    const modRate = (2 * Math.PI * 0.7) / this.sampleRate;

    for (let i = 0; i < count; i++) {
      const dry = (inL[i] + inR[i]) * 0.5;
      this.preDelay.write(dry);
      let x = this.preDelaySamples > 0 ? this.preDelay.read(this.preDelaySamples) : dry;

      let l = x;
      let r = x;
      for (const a of this.diffuseL) l = a.next(l);
      for (const a of this.diffuseR) r = a.next(r);

      this.modPhase += modRate;
      if (this.modPhase > Math.PI * 2) this.modPhase -= Math.PI * 2;

      // Held, the loop gain goes to one, the damping opens and the input stops coming in.
      if (this.hold !== this.freezeTo) {
        this.hold = this.freezeTo > this.hold ? Math.min(1, this.hold + this.holdStep) : Math.max(0, this.hold - this.holdStep);
      }
      const hold = this.hold;
      const gain = hold === 0 ? g : g + (1 - g) * hold;
      const dampK = hold === 0 ? dampCoef : dampCoef + (1 - dampCoef) * hold;
      const inGain = hold === 0 ? INPUT_GAIN : INPUT_GAIN * (1 - hold);

      // Read every line, damp it, and sum for the matrix.
      let sum = 0;
      for (let k = 0; k < 8; k++) {
        const wobble = this.modDepth > 0 ? this.modDepth * Math.sin(this.modPhase + k) : 0;
        let want = lengths[k] * size + wobble;
        // Held, each length settles on a whole number of samples, so the lines are copied round
        // rather than interpolated - which would take a little of the top on every pass.
        if (hold > 0) {
          const whole = Math.round(lengths[k] * size);
          want = whole + (want - whole) * (1 - hold);
        }
        const delay = Math.min(lines[k].mask - 2, Math.max(2, want));
        let v = this.modDepth > 0 || hold > 0 ? lines[k].readLinear(delay) : lines[k].read(Math.round(delay));
        // A one-pole in each loop: the tail loses its top as it goes round, which is what stops
        // an algorithmic reverb sounding like a metal pipe.
        damp[k] += dampK * (v - damp[k]);
        v = damp[k];
        fb[k] = v;
        sum += v;
      }
      const share = (2 / 8) * sum;

      for (let k = 0; k < 8; k++) {
        const routed = (fb[k] - share) * gain;
        // The input goes in on alternate lines from each side, so the two channels stay apart.
        lines[k].write(routed + (k % 2 === 0 ? l : r) * inGain + FLOOR);
      }

      // Two different sums for the two outputs, so the result is genuinely stereo.
      let wetL = 0;
      let wetR = 0;
      for (let k = 0; k < 8; k++) {
        if (k % 2 === 0) wetL += fb[k]; else wetR += fb[k];
      }
      wetL *= OUTPUT_GAIN;
      wetR *= OUTPUT_GAIN;

      // A reverb with a DC or sub-bass build-up gets muddy and never stops, so the tail is
      // high-passed on the way out rather than being left to accumulate in the loop.
      const mono = (wetL + wetR) * 0.5;
      this.lowCutState += this.lowCutCoef * (mono - this.lowCutState);
      outL[i] = wetL - this.lowCutState;
      outR[i] = wetR - this.lowCutState;
    }
  }
}
