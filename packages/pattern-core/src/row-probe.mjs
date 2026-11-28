// Where a drawn row of cells is, step by step, as a track plays it - for the playhead its pads
// light on a controller (widget-lights.mjs).
//
// A row's own time is what the track makes of it: `.slow(2)` stretches it, `.rev()` turns it round,
// `<…>` and `.when()` pick it on some passes and not others. Only the track's own reading knows,
// so each scheduler, as it sends a window, reads its track once more with the probed rows' cells
// ALL filled in - a rest stands in as a hit - and looks for their spans among the events: each event
// carrying a cell's span is that cell, at that event's time. The spans are the ones the on-screen
// highlight lights cells by, so screen and controller agree on every cell that sounds, and the
// controller's playhead also crosses the rests. A row no track plays shows up in no event: no
// playhead.

let probing = null; // the keys of the rows being filled in, while a scheduler probes
let rowsWanted = () => [];
let stepHook = null;

/** Whether the row at `key` is being probed: its rests stand in as hits (see widgets.mjs's cellPattern). */
export const rowProbed = (key) => probing !== null && probing.has(key);

/**
 * A cache a probed read neither reads nor fills - what a pattern remembers by cycle (an
 * .elongate()'s line, a .lead()'s voicings, a trigger count): `make()` builds one, and the
 * function this answers hands back the real one, or, while a probe reads, one kept for probes
 * alone. A probe fills a row's rests in; remembered, those would play.
 */
export function probeSafe(make) {
  const real = make();
  let probed = null;
  return () => (probing !== null ? (probed ??= make()) : real);
}

/** Runs `fn` with the rows `keys` probed. */
export function withRowProbe(keys, fn) {
  const was = probing;
  probing = keys;
  try {
    return fn();
  } finally {
    probing = was;
  }
}

/**
 * `fn()` answers the rows to follow now: `[{ key, deck, spans: [[from, to, item], ...] }]`, each
 * cell's span in the document as the evaluation tagged it and its item in reading order.
 */
export function setProbedRows(fn) {
  rowsWanted = fn;
}

/** The rows to follow now (see setProbedRows). */
export const probedRows = () => rowsWanted();

/** `fn(key, item, startSec, endSec)` for each cell a scheduler found playing, in engine seconds. */
export function onRowStep(fn) {
  stepHook = fn;
}

/** A scheduler found item `item` of the row at `key` playing from `startSec` to `endSec`. */
export function rowStep(key, item, startSec, endSec) {
  stepHook?.(key, item, startSec, endSec);
}
