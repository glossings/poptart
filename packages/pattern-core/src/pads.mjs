// pads(): a grid of drum pads drawn in the code. Its value is the index of the pad hit, and a hit
// is also its rhythm - an event carrying that index - so `s("brk").fit(2).slices(16).slice(pads(16))`
// plays slice k when pad k is hit, and nothing between hits.
//
// A hit plays NOW: it does not wait for the next step and the scheduler's lookahead. Every running
// scheduler on the deck reads its track once more at the moment of the hit, with the hit in it, and
// sends what that read adds straight to the engine (Scheduler#playNow) - so whatever the chain does
// to an event (fit, slices, speed, vel, the envelope, the effects) it does to the hit, by the same
// code. With `{ grid }` a hit instead lands on the next step of that grid a scheduler has not sent,
// the way a button's press does for .struct(button(), grid).
//
// A hit's event is one step of its grid long (a sixteenth without one), as a button's trigger is;
// .clip() lengthens it. Its velocity - a MIDI pad's, 1 for the mouse and the keys - scales the
// event's (see the scheduler's _velAt).

import { pressPosition, schedulingWindow, TRIGGER_GRID } from './triggers.mjs';

// Hits kept per pads: enough to cover any lookahead.
const KEEP_HITS = 256;
const KEEP_CYCLES = 32;
// How long a hit can wait for its first scheduler read on a grid, in cycles (a button's rule).
const STALE_CYCLES = 1;

// `${deck}:${at}` -> { deck, count, grid, hits: [{ pos, pad, vel, steps: Map(grid -> step | null) }] }
const logs = new Map();
// The schedulers running now, each asked to play a hit (see Scheduler#playNow).
const players = new Set();
let hitHook = null;
let now = null; // { key, pos, hits } while a scheduler reads a hit to play it now

/** A scheduler started (`on`) or stopped: the hits on its deck are played through it. */
export function playsPads(scheduler, on) {
  if (on) players.add(scheduler);
  else players.delete(scheduler);
}

let playedHook = null;

/**
 * `fn(label, ev)` for every event a pad's hit played on a track: `{ note, index, slice, vel, start,
 * end }`, in the track's transport cycles - what the host files with the notes played by hand on
 * that track, for the roll's record and capture (index and slice null where the chain sets none).
 */
export function onPadPlayed(fn) {
  playedHook = fn;
}

/** A scheduler played an event of a pad's hit (see Scheduler#_scheduleNoteEdges). */
export function padPlayed(scheduler, ev) {
  if (!playedHook || !Number.isFinite(ev.start)) return;
  playedHook(scheduler.label ?? scheduler.trackId, { ...ev, deck: scheduler.deck });
}

/** `fn(key, deck, pos, pad)` on every hit: what a .record() on pads and the header's capture keep. */
export function onPadHit(fn) {
  hitHook = fn;
}

/** An evaluation built the pads at `key`: `count` pads, hits on `grid` steps a cycle or played now (null). */
export function configurePads(key, deck, { count, grid = null }) {
  let log = logs.get(key);
  if (!log) logs.set(key, (log = { deck, hits: [] }));
  log.deck = deck;
  log.count = count;
  if (log.grid !== grid) for (const h of log.hits) h.steps.clear();
  log.grid = grid;
}

/** Forgets the pads of `deck` that are not in `keep` (an evaluation dropped them). */
export function forgetPads(deck, keep) {
  for (const [key, log] of logs) if (log.deck === deck && !keep.has(key)) logs.delete(key);
}

/** Whether `key` is pads. */
export const isPads = (key) => logs.has(key);

/** The grid the pads at `key` play on: its `{ grid }`, sixteenths without one - what a take is written at. */
export const padsGrid = (key) => logs.get(key)?.grid ?? TRIGGER_GRID;

/** When each pad of the pads at `key` was last hit, in Date.now() milliseconds: `Map(pad -> ms)`. */
export const padsStruck = (key) => logs.get(key)?.struck ?? new Map();

/** Whether the pads at `key` play a hit now (they have no `{ grid }`). */
export const padsPlayNow = (key) => logs.has(key) && logs.get(key).grid == null;

/** How many pads the pads at `key` has, or 0. */
export const padCount = (key) => logs.get(key)?.count ?? 0;

/**
 * Pad `pad` of the pads at `key` hit, `agoSec` seconds ago, at velocity `vel` (0..1). Played now,
 * or kept for the next step a scheduler sends. Nothing while its deck is stopped. False for a pad
 * it does not have.
 */
export function padHit(key, pad, vel = 1, agoSec = 0) {
  const log = logs.get(key);
  const p = Number(pad);
  if (!log || !Number.isInteger(p) || p < 0 || p >= log.count) return false;
  const pos = pressPosition(log.deck, agoSec);
  if (pos === null) return true;
  const v = Number(vel);
  const hit = { pos, pad: p, vel: Number.isFinite(v) && v > 0 ? Math.min(1, v) : 1, steps: new Map() };
  log.hits.push(hit);
  (log.struck ??= new Map()).set(p, Date.now()); // for its light (see widget-lights.mjs)
  while (log.hits.length > KEEP_HITS || (log.hits.length > 1 && log.hits[0].pos < pos - KEEP_CYCLES)) log.hits.shift();
  hitHook?.(key, log.deck, pos, p);
  if (log.grid == null) {
    for (const sch of players) {
      if (sch.deck !== log.deck) continue;
      try {
        sch.playNow(key, [hit]);
      } catch {
        // a track whose chain throws here throws on its own tick too, and says so there
      }
    }
  }
  return true;
}

/** Runs `fn` as a scheduler's read of `hits` of the pads at `key`, played at song position `pos`. */
export function withPadsNow(ctx, fn) {
  const was = now;
  now = ctx;
  try {
    return fn();
  } finally {
    now = was;
  }
}

/** The pads at `key`'s events in cycle `cycle`: `[{ start, end, value, hitVel }]`, value the pad's index. */
export function padSteps(key, cycle) {
  const log = logs.get(key);
  if (!log) return [];
  const len = 1 / (log.grid ?? TRIGGER_GRID);
  if (now) {
    if (now.key !== key) return [];
    const c = Math.floor(now.pos + 1e-12);
    if (c !== cycle) return [];
    const start = Math.max(0, now.pos - c);
    return now.hits.map((h) => ({ start, end: Math.min(1, start + len), value: h.pad, hitVel: h.vel }));
  }
  if (log.grid == null) return [];
  const g = log.grid;
  const scheduling = schedulingWindow();
  if (scheduling && scheduling.deck === log.deck) {
    for (const hit of log.hits) {
      if (hit.steps.has(g)) continue;
      if (hit.pos < scheduling.from - STALE_CYCLES) {
        hit.steps.set(g, null);
        continue;
      }
      const pos = scheduling.posAt(Math.max(hit.pos, scheduling.from));
      const step = Math.ceil(pos * g - 1e-9);
      // The same pad twice on one step is one hit.
      const taken = log.hits.some((h) => h !== hit && h.pad === hit.pad && h.steps.get(g) === step);
      hit.steps.set(g, taken ? null : step);
    }
  }
  const out = [];
  for (const hit of log.hits) {
    const step = hit.steps.get(g);
    if (step == null) continue;
    const s = step - cycle * g;
    if (s >= 0 && s < g) out.push({ start: s / g, end: (s + 1) / g, value: hit.pad, hitVel: hit.vel });
  }
  return out.sort((a, b) => a.start - b.start || a.value - b.value);
}

/**
 * The step a hit at `pos` lands on in a take of `cells` steps over `cycles`: the next one, where a
 * hit on a grid sounds, or with `nearest` the closest one, where a hit played now was heard.
 */
export function padCell(pos, { cycles, cells, nearest = false }) {
  const phase = (((pos % cycles) + cycles) % cycles) / cycles;
  const step = nearest ? Math.round(phase * cells) : Math.ceil(phase * cells - 1e-9);
  return ((step % cells) + cells) % cells;
}

/**
 * A track's pads take as the notes of a piano roll (the editor's "to piano roll"): `sig` is the
 * track as evaluated, with the take playing in it, read over one pass of the take - `cycles` long,
 * `grid` cells a cycle - so each of the take's hits is the event the chain makes of it. Answers
 * `{ notes, mode }`: one note per hit, a cell long, `{ midi, index, slice, start, len, vel }`, and
 * the rows a roll shows them on - 'slice' when the hits pick chops, 'index' when they pick files,
 * 'note' when they are pitches.
 */
export function padsRollNotes(sig, { cycles, grid }) {
  const notes = [];
  if (!sig?.stepsForCycle || !(cycles > 0) || !(grid > 0)) return { notes, mode: 'note' };
  const sampler = !!sig.sampler;
  let chops = false;
  let files = false;
  for (let c = 0; c < cycles; c++) {
    let steps;
    try {
      steps = sig.stepsForCycle(c) ?? [];
    } catch {
      continue;
    }
    for (const s of steps) {
      if (s.value == null || s.cont) continue;
      const start = Math.round((c + s.start) * grid);
      if (start < 0 || start >= cycles * grid) continue;
      const cfg = s.cfg ?? {};
      const slice = Number.isFinite(cfg.slice) ? Math.max(0, Math.round(cfg.slice)) : null;
      const index = Number.isFinite(cfg.index) ? Math.max(0, Math.round(cfg.index)) : null;
      if (slice !== null) chops = true;
      if (index !== null) files = true;
      const midi = sampler ? (Number.isFinite(cfg.note) ? cfg.note : 60) : Number(s.value);
      if (!Number.isFinite(midi)) continue;
      notes.push({ midi: Math.min(127, Math.max(0, Math.round(midi))), index: index ?? 0, slice, start, len: 1, vel: 1 });
    }
  }
  const mode = sampler && chops ? 'slice' : sampler && files ? 'index' : 'note';
  return { notes, mode };
}
