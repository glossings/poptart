// The colors a controller's pads are lit in: a track's own color, as poptart draws the track, turned
// into what a controller takes - exact RGB (0..127 a channel) where it takes RGB, else the nearest
// entry of the common 128-color pad palette, which is what a note-on's velocity picks on a grid.
// Pure, so the lights (widget-lights.mjs) and the tests share it.

/** "#rrggbb" (or "#rgb") as RGB, each 0..127; null for anything else. */
export function hexToRgb127(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
  return [0, 2, 4].map((i) => Math.round((parseInt(h.slice(i, i + 2), 16) * 127) / 255));
}

/** A color at a share of its brightness: how an off cell shows the row it belongs to. */
export const DIM = 0.15;
export function dim(rgb, f = DIM) {
  return rgb.map((v) => Math.round(v * f));
}

export const WHITE = Object.freeze([127, 127, 127]);
export const BLACK = Object.freeze([0, 0, 0]);

function rgbToHsl([r, g, b]) {
  const [R, G, B] = [r / 127, g / 127, b / 127];
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb([h, s, l]) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 127));
}

/**
 * `n` shades of one color, one for each row of a matrix: the same hue, lightness spread from deep
 * to pale with the color itself in the middle of the run, so rows next to each other tell apart.
 */
export function shades(rgb, n) {
  if (n <= 1) return [rgb];
  const [h, s] = rgbToHsl(rgb);
  const lo = 0.3;
  const hi = 0.72;
  return Array.from({ length: n }, (_, i) => hslToRgb([h, Math.max(s, 0.35), lo + ((hi - lo) * i) / (n - 1)]));
}

/**
 * The common grid palette, as far as the lights need it: each hue's bright and dim entries, and
 * black and white. Velocity -> RGB 0..127. What a controller that takes no RGB is lit from, by the
 * nearest entry to the color wanted.
 */
export const PALETTE = Object.freeze({
  0: [0, 0, 0], 1: [36, 36, 36], 2: [80, 80, 80], 3: [127, 127, 127],
  4: [127, 70, 70], 5: [127, 0, 0], 6: [44, 0, 0], 7: [12, 0, 0],
  8: [127, 94, 54], 9: [127, 42, 0], 10: [44, 14, 0], 11: [20, 10, 0],
  12: [127, 127, 36], 13: [127, 127, 0], 14: [44, 44, 0], 15: [12, 12, 0],
  16: [70, 127, 36], 17: [42, 127, 0], 18: [14, 44, 0], 19: [10, 20, 0],
  20: [36, 127, 36], 21: [0, 127, 0], 22: [0, 44, 0], 23: [0, 12, 0],
  28: [36, 127, 94], 29: [0, 127, 62], 30: [0, 44, 22], 31: [0, 12, 6],
  36: [36, 100, 127], 37: [0, 84, 127], 38: [0, 28, 44], 39: [0, 8, 12],
  44: [70, 70, 127], 45: [0, 0, 127], 46: [0, 0, 44], 47: [0, 0, 12],
  48: [100, 70, 127], 49: [56, 0, 127], 50: [20, 0, 44], 51: [8, 0, 20],
  52: [127, 70, 127], 53: [127, 0, 127], 54: [44, 0, 44], 55: [12, 0, 12],
  56: [127, 70, 94], 57: [127, 0, 42], 58: [44, 0, 18], 59: [20, 0, 10],
});

/** The palette entry nearest `rgb`: its velocity. */
export function nearestVelocity(rgb) {
  let best = 0;
  let bestD = Infinity;
  for (const [vel, c] of Object.entries(PALETTE)) {
    const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2;
    if (d < bestD) {
      bestD = d;
      best = Number(vel);
    }
  }
  return best;
}
