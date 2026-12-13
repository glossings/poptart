// Where the drawn rows of a track (seq(), acid(), kit(), steps()) are, cell by cell, as the track
// plays them - for the ruler playhead the editor draws over each (see row-probe.mjs). The editor's
// highlight grid lights the cells that SOUND; this one also crosses the rests, since the track is
// read once more with each row's rests filled in as hits, and each event carrying a cell's span is
// that cell at that event's time. Under .rib(), .fast(), .rev() ... the playhead then goes where the
// track goes, not where the transport does.

import { songSteps } from './arrange.mjs';
import { stepLocs } from './mini.mjs';
import { timeShift } from './signal.mjs';
import { withRowProbe } from './row-probe.mjs';
import { rowsInBlock } from './widgets.mjs';

/**
 * The cells playing in transport cycle `c` of a track whose block is `[start, end]` in the document
 * of `deck`: `[{ start, end, locs }]`, `start` and `end` in transport cycles, `locs` the cells' spans
 * relative to the block (as the highlight grid's). Only steps that carry a probed row's span are
 * listed; `null` when the block holds no row to follow. `clock` is the deck's song clock, as
 * songSteps reads it.
 */
export function probedCellSteps(sig, deck, start, end, c, clock = null) {
  if (!sig?.stepsForCycle) return null;
  const rows = rowsInBlock(deck, start, end);
  if (!rows.length) return null;
  const wanted = new Set();
  for (const r of rows) for (const [a, b] of r.spans) wanted.add(`${a}|${b}`);
  let steps;
  try {
    steps = withRowProbe(new Set(rows.map((r) => r.key)), () => [...songSteps(sig.stepsForCycle, c, c + 1, clock)]);
  } catch {
    return null;
  }
  const out = [];
  for (const { step: s, cycle, delta } of steps) {
    if (s.value == null || s.cont) continue;
    const locs = stepLocs(s)
      .filter((l) => wanted.has(`${l[0]}|${l[1]}`))
      .map((l) => [l[0] - start, l[1] - start]);
    if (!locs.length) continue;
    const at = cycle + s.start;
    const offset = cycle - delta - c;
    const shift = timeShift(s, sig.noteChannels, at, 1, at, sig.groove);
    out.push({ start: offset + s.start + shift, end: offset + s.end + shift, locs });
  }
  return out;
}
