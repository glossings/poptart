// Talk-back to a knob controller's rings: each ring shows where the control its knob is mapped to is
// now (the editor says which, see setKnobRings), as a CC on the knob's own channel and number - what a
// ring takes as its position. Only controllers with a `knobs` profile (controller-modes.mjs) are sent
// anything, and only what changed. A knob no longer wanted is left where it was: its controller keeps
// the position it was last given, and the next turn carries on from there.

import { profileOf } from './controller-modes.mjs';
import { knobRings } from './performance-learn.mjs';
import { performanceOn } from './grid-focus.mjs';

export const KNOB_LIGHTS_TICK_MS = 50;

/** How often the output ports are looked at again, for a controller plugged in later. */
export const REFRESH_MS = 1000;

/** `ringMessages(rings, sent)`: the messages for what changed, `[device, [['cc', channel (0-15), cc, value]]]`. */
export function ringMessages(rings, sent) {
  const out = new Map();
  for (const r of rings) {
    const p = profileOf(r.device);
    if (!p?.knobs) continue;
    const channel = r.channel ?? p.knobs.channel;
    const value = Math.round(r.position * 127);
    const key = `${r.device}|${channel}|${r.cc}`;
    if (sent.get(key) === value) continue;
    sent.set(key, value);
    let list = out.get(r.device);
    if (!list) out.set(r.device, (list = []));
    list.push(['cc', channel - 1, r.cc, value]);
  }
  return out;
}

/**
 * The rings kept in step: `send(device, messages)` is the host's (as its widget lights are), `outputs()` answers
 * the names of the output ports connected now (a promise is fine), as createControllerModes asks. The ports
 * matching a knob profile are looked for again every REFRESH_MS, and at once when performance mode turns on, so a
 * controller plugged in later is lit too, with no knob moved first. `setTimer` null for tests, which call
 * `refresh()` and `tick()`.
 */
export function createKnobLights(send, { outputs = () => [], setTimer = setInterval, clearTimer = clearInterval, now = () => Date.now() } = {}) {
  const sent = new Map();
  let devices = [];
  let asked = -Infinity;
  let wasOn = false;
  let busy = null;

  /** Looks for the knob controllers among the output ports; the rings are sent again to one that is new. */
  function refresh() {
    asked = now();
    busy = Promise.resolve()
      .then(() => outputs())
      .then((names) => {
        devices = (names ?? []).filter((n) => profileOf(n)?.knobs);
        tick();
      }, () => {})
      .finally(() => { busy = null; });
    return busy;
  }

  function tick() {
    const on = performanceOn();
    if (!busy && (now() - asked >= REFRESH_MS || (on && !wasOn))) refresh();
    wasOn = on;
    const rings = knobRings(devices);
    // A ring no longer wanted, or a controller gone, is forgotten, so it is sent again if wanted again.
    const wanted = new Set(rings.map((r) => `${r.device}|${r.channel ?? profileOf(r.device)?.knobs?.channel}|${r.cc}`));
    for (const k of [...sent.keys()]) if (!wanted.has(k)) sent.delete(k);
    for (const [device, list] of ringMessages(rings, sent)) {
      try { send(device, list); } catch { /* unplugged between ticks: the next change tries again */ }
    }
  }
  const interval = setTimer ? setTimer(tick, KNOB_LIGHTS_TICK_MS) : null;
  interval?.unref?.();
  return { tick, refresh, stop() { if (interval) clearTimer(interval); } };
}
