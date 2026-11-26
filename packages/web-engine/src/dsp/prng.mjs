// A counter-based random number generator: the n-th number of a stream is a hash of its seed and
// n, in 32-bit integer arithmetic, so the same stream comes out of every engine sample for sample
// - nothing here reads the clock or Math.random. The hash is a two-round multiply-xorshift
// integer mixer; the counter is spread over the seed by the golden-ratio constant first.
//
// Translated line for line into native/devices/own/dsp/prng.h (uint32_t arithmetic there, Math.imul
// and >>> 0 here, which are the same thing).

/** The mixer: 32 bits in, 32 well-scattered bits out. */
export function hash32(x) {
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x;
}

export class Prng {
  constructor(seed) {
    this.seed = seed >>> 0;
    this.n = 0;
  }

  reset() {
    this.n = 0;
  }

  /** The next 32 bits. */
  nextU32() {
    const v = hash32((this.seed + Math.imul(this.n, 0x9e3779b9)) >>> 0);
    this.n = (this.n + 1) >>> 0;
    return v;
  }

  /** The next number in [0, 1). */
  next() {
    return this.nextU32() / 4294967296;
  }

  /** The next number in [-1, 1). */
  bipolar() {
    return this.next() * 2 - 1;
  }
}
