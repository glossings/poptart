// Lights sent back to the controller a control is bound to: every control bound to NOTES shows its
// state on the pads it listens to, on the same device, the way a grid controller shows a sequencer.
//
//   steps(), matrix()   a cell that is on is lit ON_COLOR, one that is off is dark; the cell playing
//                       is PLAYHEAD_COLOR, rests included, from the moment it is heard; while learn
//                       traces it, every pad of its shape so far is LEARNING_COLOR
//   toggle()            lit while on
//   button(), pads()    lit while held, and a pad for a moment after a hit
//
// A light is a note-on on the binding's channel, its velocity the color: on a grid controller the
// velocity picks from a palette of 128 colors, and channel 1 is a steady one. Only what changed is
// sent - a playhead moving a step is two messages - and a control that goes away (its binding
// removed, an evaluation without it) has its lights turned off. When the bindings change, every
// light is sent once more, so a controller plugged in late, or one that lost its state, catches up.
//
// The playhead follows the row as its track plays it - slowed, reversed, picked by `<…>` or
// `.when()` (see row-probe.mjs): each scheduler says which cell plays when, at the time its notes
// are given, and the light changes at that time plus the host's output latency, when the step is
// HEARD. A row no track plays has no playhead.
//
// Which device: the one the binding was last moved from (widget-midi.mjs keeps it) - a binding
// nothing has moved yet has nowhere to send. The host turns a device's input name into its output
// (see the hosts' `send`); this module only says what to light.

import { noteBindings, bindingsGeneration, padsHeldOn } from './widget-midi.mjs';
import { gridNumber } from './widget-hardware.mjs';
import { widgetValue, rowCellSpans } from './widgets.mjs';
import { pressPosition } from './triggers.mjs';
import { parseCells } from './widget-calls.mjs';
import { padsStruck } from './pads.mjs';
import { setProbedRows, onRowStep } from './row-probe.mjs';
import { profileOf, lightingOf } from './controller-modes.mjs';
import { hexToRgb127, dim, shades, nearestVelocity, PALETTE, WHITE, BLACK } from './light-colors.mjs';

/** A step that is on: green in the common grid palette. */
export const ON_COLOR = 21;
/** The step playing now: white in the common grid palette. */
export const PLAYHEAD_COLOR = 3;
/** Every pad of a row being traced by learn, the shape as it stands: purple, as learn's ring in the editor. */
export const LEARNING_COLOR = 53;
/** How long a pad stays lit after a hit with no release to wait for (a click, a key). */
export const PAD_LIGHT_MS = 120;
/** How often the lights' state is looked at, in milliseconds - for what is not timed (a click). */
export const LIGHTS_TICK_MS = 10;

const isRow = (kind) => kind === 'steps' || kind === 'matrix';

// The rows the schedulers follow: those a controller can show.
setProbedRows(() => noteBindings()
  .filter((b) => b.device && isRow(b.bind.kind))
  .map((b) => ({ key: `${b.deck}:${b.at}`, deck: b.deck, spans: rowCellSpans(b.deck, b.at) }))
  .filter((r) => r.spans.length));

/**
 * What every bound control wants lit now: `Map("device|channel|num" -> { vel, rgb })`, every number
 * it owns in it, so the whole state can be sent. `vel` is what a plain controller is sent (ON_COLOR,
 * PLAYHEAD_COLOR, LEARNING_COLOR or 0); `rgb` (0..127 a channel) what one that takes colors shows:
 * the control's track color full for on, dim for off - its ground showing even where nothing is
 * on - white for the playhead; a control no track plays is white on and dark off. A matrix's rows
 * each take a shade of the color. `playhead(key)` is the item of the row at `key` heard now, or null.
 */
export function desiredLights({ playhead = () => null, nowMs = Date.now() } = {}) {
  const out = new Map();
  const learnRgb = PALETTE[LEARNING_COLOR];
  for (const { deck, at, bind, device, tracing, color } of noteBindings()) {
    if (!device) continue;
    const ch = bind.channel ?? 1;
    const put = (num, vel, rgb) => {
      if (Number.isInteger(num) && num >= 0 && num <= 127) out.set(`${device}|${ch}|${num}`, { vel, rgb });
    };
    const value = widgetValue(deck, at);
    if (value === undefined) continue;
    const key = `${deck}:${at}`;
    const own = hexToRgb127(color); // null: no track plays it
    const on = (rgb) => rgb ?? WHITE;
    const off = (rgb) => (rgb ? dim(rgb) : BLACK);
    if (isRow(bind.kind) && tracing) {
      // Being traced: where its items land under the binding so far, the far corner and all.
      for (let k = 0; k < (bind.count ?? 0); k++) put(gridNumber(bind, k), LEARNING_COLOR, learnRgb);
    } else if (isRow(bind.kind)) {
      // Reading order: a matrix's rows top to bottom, each left to right.
      const rows = bind.kind === 'steps' ? [String(value)] : Object.values(value ?? {}).map(String);
      const tints = own ? shades(own, rows.length) : rows.map(() => null);
      if (bind.kind === 'steps' && own) tints[0] = own; // one row: the color itself
      const playing = playhead(key);
      let k = 0;
      rows.forEach((text, r) => {
        for (const c of parseCells(text)) {
          if (k === playing) put(gridNumber(bind, k), PLAYHEAD_COLOR, WHITE);
          else if (c.on) put(gridNumber(bind, k), ON_COLOR, on(tints[r]));
          else put(gridNumber(bind, k), 0, off(tints[r]));
          k++;
        }
      });
    } else if (bind.kind === 'toggle' || bind.kind === 'button') {
      if (Number(value) >= 0.5) put(bind.note, ON_COLOR, on(own));
      else put(bind.note, 0, off(own));
    } else if (bind.kind === 'pads') {
      const held = padsHeldOn(key);
      const struck = padsStruck(key);
      for (let pad = 0; pad < (bind.count ?? 1); pad++) {
        const lit = held.has(pad) || nowMs - (struck.get(pad) ?? -Infinity) < PAD_LIGHT_MS;
        if (lit) put(bind.note + pad, ON_COLOR, on(own));
        else put(bind.note + pad, 0, off(own));
      }
    }
  }
  return out;
}

/**
 * The lights, kept in step: `send(device, [[channel, num, velocity], ...])` and `sendSysex(device,
 * bytes)` are the host's, given only what changed - as a controller takes it (see controller-modes'
 * profiles): exact colors in its own RGB message, all of a redraw in one; the nearest palette entry
 * for one that takes a palette; a velocity for on and 0 for off for a plain one. `now()` is the engine's clock in seconds - the one the schedulers give notes
 * their times by - and `latency()` the seconds from a note's time to it being heard. A playhead
 * change is made by a timer at its step's time plus that latency; everything else is looked at
 * every LIGHTS_TICK_MS by `setTimer` (null for tests, which call `tick()`). `pos(deck)` is where a
 * deck's clock is, null while it is stopped - a stopped deck has no playhead.
 */
export function createWidgetLights(send, {
  sendSysex = () => {},
  setTimer = setInterval, clearTimer = clearInterval,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  now = () => Date.now() / 1000, latency = () => 0,
  pos = (deck) => pressPosition(deck), nowMs = () => Date.now(),
} = {}) {
  const sent = new Map(); // "device|channel|num" -> velocity last sent
  const playheads = new Map(); // row key -> { item, until }
  let queue = []; // playhead changes to come: { key, item, at, until }, in time order
  let timer = null;
  let seen = -1;

  const deckOf = (key) => key.slice(0, key.indexOf(':'));

  // Playhead changes due by `t`, and playheads past their step's end.
  function advance(t) {
    while (queue.length && queue[0].at <= t + 1e-4) {
      const e = queue.shift();
      playheads.set(e.key, { item: e.item, until: e.until });
    }
    for (const [key, p] of playheads) if (p.until <= t || pos(deckOf(key)) === null) playheads.delete(key);
  }

  function arm() {
    if (timer !== null) clearTimeoutFn(timer);
    timer = null;
    if (!queue.length) return;
    const wait = Math.max(0, (queue[0].at - now()) * 1000);
    timer = setTimeoutFn(() => {
      timer = null;
      tick();
    }, wait);
    timer?.unref?.();
  }

  onRowStep((key, item, startSec, endSec) => {
    const lat = Number(latency()) || 0;
    const e = { key, item, at: startSec + lat, until: endSec + lat };
    // A window sent again over the same steps (a re-evaluation) replaces what it had said.
    queue = queue.filter((q) => !(q.key === key && Math.abs(q.at - e.at) < 1e-6));
    let i = queue.length;
    while (i > 0 && queue[i - 1].at > e.at) i--;
    queue.splice(i, 0, e);
    if (i === 0) arm();
  });

  function tick() {
    const t = now();
    advance(t);
    // A stopped deck's queued changes will never be heard.
    queue = queue.filter((q) => pos(deckOf(q.key)) !== null);
    const want = desiredLights({ playhead: (key) => playheads.get(key)?.item ?? null, nowMs: nowMs() });
    const gen = bindingsGeneration();
    const full = gen !== seen;
    seen = gen;
    const byDevice = new Map();
    const add = (k, light) => {
      const [device, ch, num] = k.split('|');
      let list = byDevice.get(device);
      if (!list) byDevice.set(device, (list = []));
      list.push([Number(ch), Number(num), light]);
    };
    const same = (a, b) => !!a && !!b && a.vel === b.vel && a.rgb.join() === b.rgb.join();
    for (const [k, light] of want) {
      if (!full && same(sent.get(k), light)) continue;
      sent.set(k, light);
      add(k, light);
    }
    // What nothing wants any more: dark, and forgotten.
    for (const [k, light] of sent) {
      if (want.has(k)) continue;
      if (light.vel || light.rgb.some(Boolean)) add(k, { vel: 0, rgb: BLACK });
      sent.delete(k);
    }
    for (const [device, list] of byDevice) {
      try {
        const how = lightingOf(device);
        if (how === 'rgb') {
          for (const bytes of profileOf(device).rgbMessages(list.map(([, num, l]) => [num, ...l.rgb]))) sendSysex(device, bytes);
        } else {
          send(device, list.map(([ch, num, l]) => [ch, num, how === 'palette' ? nearestVelocity(l.rgb) : l.vel]));
        }
      } catch {
        // a device unplugged between ticks: the next change tries again
      }
    }
    arm();
  }
  const interval = setTimer ? setTimer(tick, LIGHTS_TICK_MS) : null;
  interval?.unref?.();
  return {
    tick,
    stop() {
      if (interval) clearTimer(interval);
      if (timer !== null) clearTimeoutFn(timer);
      timer = null;
      onRowStep(null);
    },
  };
}
