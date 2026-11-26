// A sample that is not a number - an Inf or a NaN, from a feedback loop that ran away - read as a
// safe value instead, and every finite sample as it is. The desktop does the same in its SynthDefs
// (sc/poptart.scd's track strip and exprSynthDef).

/** `v`, or `safe` when `v` is an Inf or a NaN. */
export const finiteOr = (v, safe) => (Number.isFinite(v) ? v : safe);

/** Copies each channel of `input` into `output`, a non-finite sample as 0. A missing input is silence. */
export function finiteBlock(input, output) {
  for (let c = 0; c < output.length; c++) {
    const from = input?.[c] ?? input?.[0];
    const to = output[c];
    if (!from) { to.fill(0); continue; }
    for (let n = 0; n < to.length; n++) to[n] = Number.isFinite(from[n]) ? from[n] : 0;
  }
}
