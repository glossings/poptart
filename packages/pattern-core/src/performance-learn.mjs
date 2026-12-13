// Performance mode's reach over knobs: which track is OPEN, whether a binding written for performance
// is live now, and the rings a knob controller is told to show.
//
// A binding written `{ midi: { cc: 3, performance: true } }` (widget-hardware.mjs) follows its
// controller only while performance mode is on (grid-focus.mjs) and its control's track is the open
// one. The open track is the track in focus (the steps(), seq(), ... the editor is on) - or, when
// that has no such control, the track whose device window is open, told by the editor.

import { focusNow, focusTracks, performanceOn } from './grid-focus.mjs';

let deviceTrack = null; // { deck, label }: the track whose device window is open

/** The track whose device window is open (`label` null: none is). */
export function setDeviceTrack(deck, label) {
  deviceTrack = label == null ? null : { deck: deck === 'b' ? 'b' : 'a', label: String(label) };
}

/**
 * The open track, `{ deck, label }`, or null: the track in focus, unless the open device window is a
 * track with no control focus follows - then that one.
 */
export function openTrack() {
  const f = focusNow();
  const focused = f?.label != null ? { deck: f.deck, label: f.label } : null;
  if (deviceTrack) {
    const has = focusTracks().some((t) => t.kind !== 'keys' && t.deck === deviceTrack.deck && t.label === deviceTrack.label);
    if (!focused || (!has && !(focused.deck === deviceTrack.deck && focused.label === deviceTrack.label))) return { ...deviceTrack };
  }
  return focused;
}

/** Whether `label` on `deck` is the open track, in performance mode. */
export function performanceTrackIs(deck, label) {
  if (!performanceOn()) return false;
  const t = openTrack();
  return !!t && t.deck === (deck === 'b' ? 'b' : 'a') && t.label === label;
}

/** Whether a binding of a control in `label` on `deck` is followed now: a performance one only in its open track. */
export function bindingLive(bind, deck, label) {
  return !bind?.performance || performanceTrackIs(deck, label);
}

// The rings a knob controller shows, told by each deck's editor: `[{ channel (1-16 or null), cc, position (0..1) }]`
// - on every knob controller connected (see knob-lights.mjs, which finds them by their output ports).
const rings = { a: [], b: [] };

/** `deck`'s editor's rings, replacing what it said before. */
export function setKnobRings(deck, list) {
  rings[deck === 'b' ? 'b' : 'a'] = (list ?? [])
    .filter((r) => r && Number.isInteger(Number(r.cc)) && Number.isFinite(Number(r.position)))
    .map((r) => ({ channel: r.channel == null ? null : Number(r.channel), cc: Number(r.cc), position: Math.min(1, Math.max(0, Number(r.position))) }));
}

/** Every ring wanted on each of `devices` (port names): `[{ device, channel, cc, position }]`. */
export function knobRings(devices = []) {
  const out = [];
  for (const device of devices) for (const r of [...rings.a, ...rings.b]) out.push({ device, ...r });
  return out;
}

/** The state editors follow: `{ on, deck, label }` - performance mode, and the open track. */
export function performanceState() {
  const t = openTrack();
  return { on: performanceOn(), deck: t?.deck ?? null, label: t?.label ?? null };
}

/** `fn(state)` whenever performanceState() changes (checked every `ms`); returns stop. */
export function watchPerformance(fn, ms = 100, { setTimer = setInterval, clearTimer = clearInterval } = {}) {
  let last = '';
  const check = () => {
    const s = performanceState();
    const text = JSON.stringify(s);
    if (text === last) return;
    last = text;
    fn(s);
  };
  const t = setTimer(check, ms);
  t?.unref?.();
  return () => clearTimer(t);
}
