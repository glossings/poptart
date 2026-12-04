// The pitch tracker VocalShift and GrainEcho share: YIN on a decimated mono ring.
//
// The latest 2L samples of the ring against delayed copies of themselves - the squared difference
// at each lag up to L, normalized by its running mean - and the first dip under YIN_THRESHOLD,
// followed down to its bottom. With none under it, the deepest dip still counts while it is under
// `voiced` (YIN_VOICED for VocalShift); past that, or with nothing in the window, there is no pitch. The lag is placed
// between samples by the parabola through the dip and its neighbors.
//
// Translated into osc-engine/native/devices/own/dsp/yin.h, the same arithmetic in the same order.

/** A normalized dip under this is a pitch. */
export const YIN_THRESHOLD = 0.15;
/** With no dip under the threshold, the best one still counts as pitched under this. */
export const YIN_VOICED = 0.35;

/**
 * The period of the latest 2L samples of `ds` (a ring under `mask`, `m` samples written), in its
 * own samples and between them, from lag `lo` up to `L` - or -1 where there is none: no dip under
 * `voiced`. `cm` (L + 1 long) and `win` (2L long) are scratch: the window is copied out of the
 * ring into `win` first, so the lag loop reads straight through it.
 */
export function yinLag(ds, mask, m, L, lo, cm, win, voiced = YIN_VOICED) {
  const W = L;
  const base = m - 2 * L;
  let energy = 0;
  for (let j = 0; j < 2 * L; j++) {
    const v = ds[(base + j) & mask];
    win[j] = v;
    energy += v * v;
  }
  if (energy < 1e-8 * 2 * L) return -1;
  cm[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= L; tau++) {
    let d = 0;
    for (let j = 0; j < W; j++) {
      const diff = win[j] - win[j + tau];
      d += diff * diff;
    }
    running += d;
    cm[tau] = running > 0 ? (d * tau) / running : 1;
  }
  let tau = -1;
  for (let t = lo; t <= L; t++) {
    if (cm[t] < YIN_THRESHOLD) {
      while (t + 1 <= L && cm[t + 1] < cm[t]) t += 1;
      tau = t;
      break;
    }
  }
  if (tau < 0) {
    let best = lo;
    for (let t = lo + 1; t <= L; t++) if (cm[t] < cm[best]) best = t;
    if (!(cm[best] < voiced)) return -1;
    tau = best;
  }
  // Between lags: the bottom of the parabola through the dip and its neighbors.
  let exact = tau;
  if (tau > 1 && tau < L) {
    const a = cm[tau - 1];
    const b = cm[tau];
    const c = cm[tau + 1];
    const den = a - 2 * b + c;
    if (den > 0) exact = tau + Math.max(-1, Math.min(1, (0.5 * (a - c)) / den));
  }
  return exact;
}
