// The host's side of the controls a MIDI controller moves (see widget-hardware.mjs): which of the
// messages arriving reach the editor, which moves the control as a drag does.
//
// A message goes on when a control the last evaluation of either deck drew is bound to it, or -
// while the editor is learning - every one, for it to learn from. Nothing else: a platter sending
// eighty messages a second to no control costs the editor nothing. A control the DJ desk owns never
// gets here (the hosts give the desk first refusal, and it keeps what it has learned).

import { onSourceFed } from './sources.mjs';
import { onMidiNote, registerMidiDevice } from './midi.mjs';
import { hardwareMatches } from './widget-hardware.mjs';
import { padHit } from './pads.mjs';
import { anyFocusable, performanceOn } from './grid-focus.mjs';

const DECKS = ['a', 'b'];

const binds = { a: new Map(), b: new Map() }; // deck -> at -> binding
let learning = false;
const listeners = new Set();
// The device each binding was last moved from, by what it binds (see sig), so it outlives the
// evaluations that rebuild the binding: where its lights go back to (see widget-lights.mjs).
const devices = new Map();
// The pads keys held down on the controller now: `${deck}:${at}` -> Set of pads.
const padsHeld = new Map();
let generation = 0; // counts changes to the bindings, so the lights send their whole state again
const tracing = new Set(); // `${deck}:${at}` of the rows being traced by learn: lit in its color
const colors = { a: new Map(), b: new Map() }; // deck -> at -> the "#rrggbb" of the track it is in, or null

// The code view mixer's controls bound to a controller: each track's mute, solo and fader, by its
// label - `[{ deck, label, ctl: 'mute' | 'solo' | 'fader', bind }]`, kept by the host with the
// desk's own mappings (see setTrackBindings). A press is the editor's to act on, as a click on the
// drawer's button is (it rewrites the label): it is sent on, never acted on here.
let trackBinds = [];
const trackDown = new Map(); // `${deck}|${label}|${ctl}` -> whether its pad or button is down
const trackColors = { a: new Map(), b: new Map() }; // deck -> label -> "#rrggbb"
const trackFlags = { a: new Map(), b: new Map() }; // deck -> label -> { muted, soloed }, as its label says

const sig = (b) => `${b.kind}|${b.grid ? b.type : b.note != null ? 'note' : 'cc'}|${b.first ?? b.note ?? b.cc?.[0]}|${b.channel ?? 0}`;

/**
 * The controls `deck`'s evaluation drew with a binding: `[{ at, bind }]`, replacing the last
 * evaluation's. Asks for MIDI input, as a midicc() does, once one is bound.
 */
export function setWidgetBindings(deck, list) {
  const d = deck === 'b' ? 'b' : 'a';
  binds[d] = new Map(list.filter((x) => x.bind).map((x) => [Number(x.at), x.bind]));
  generation++;
  // Any device: a control follows the knob on whichever controller it is turned on.
  if (binds[d].size) registerMidiDevice('');
}

/** A binding just learned, live at once: the next evaluation reads it from the call. */
export function bindWidget(deck, at, bind) {
  const d = deck === 'b' ? 'b' : 'a';
  generation++;
  if (bind && (bind.cc || bind.note != null)) {
    binds[d].set(Number(at), bind);
    if (bind.device) devices.set(sig(bind), String(bind.device));
    registerMidiDevice('');
  } else binds[d].delete(Number(at));
}

/**
 * Every binding to notes now, for the lights: `[{ deck, at, bind, device }]`, `device` the one it
 * was last moved from (null until it has been), and `generation`, which changes with the bindings.
 */
export function noteBindings() {
  const out = [];
  for (const d of DECKS) {
    for (const [at, bind] of binds[d]) {
      const notes = bind.grid ? bind.type === 'note' : bind.note != null;
      if (notes) out.push({ deck: d, at, bind, device: devices.get(sig(bind)) ?? null, tracing: tracing.has(`${d}:${at}`), color: colors[d].get(at) ?? null });
    }
  }
  // A track's mute or solo on a pad: `track` says which (see widget-lights.mjs).
  for (const t of trackBinds) {
    if (t.ctl === 'fader' || t.bind.note == null) continue;
    out.push({ deck: t.deck, at: null, track: { label: t.label, ctl: t.ctl }, bind: t.bind, device: devices.get(sig(t.bind)) ?? null, tracing: false, color: trackColors[t.deck].get(t.label) ?? null });
  }
  return out;
}

export const bindingsGeneration = () => generation;

/**
 * Every track control bound to a controller, replacing what was: `[{ deck, label, ctl, bind,
 * device }]` - `bind` as hardwareBinding gives it, `device` the one it was learned from (where its
 * lights go). Asks for MIDI input, as a bound control in the code does.
 */
export function setTrackBindings(list) {
  trackBinds = (list ?? []).filter((t) => t?.bind && t.label && ['mute', 'solo', 'fader'].includes(t.ctl))
    .map((t) => ({ deck: t.deck === 'b' ? 'b' : 'a', label: String(t.label), ctl: t.ctl, bind: t.bind }));
  for (const t of list ?? []) if (t?.bind && t.device) devices.set(sig(t.bind), String(t.device));
  generation++;
  if (trackBinds.length) registerMidiDevice('');
}

/** The track controls bound now: `[{ deck, label, ctl, bind }]`. */
export const trackBindings = () => trackBinds.map((t) => ({ ...t }));

/**
 * Each track of `deck`'s own markers, `{ [label]: { muted, soloed } }` - as its label says them, the
 * editor's to tell: what its mute and solo pads are lit by.
 */
export function setTrackFlags(deck, map) {
  const d = deck === 'b' ? 'b' : 'a';
  trackFlags[d] = new Map(Object.entries(map ?? {}).map(([l, f]) => [l, { muted: !!f?.muted, soloed: !!f?.soloed }]));
  generation++;
}

/** Whether `label`'s `flag` ('muted' or 'soloed') is on, for its pad's light. */
export const trackFlagOn = (deck, label, flag) => !!trackFlags[deck === 'b' ? 'b' : 'a'].get(label)?.[flag];

/** The color `label`'s track is drawn in on `deck` ("#rrggbb"), or null - told by the editor (see setTrackColors). */
export const trackColorOf = (deck, label) => trackColors[deck === 'b' ? 'b' : 'a'].get(label) ?? null;

/** The color each track of `deck` is drawn in, `{ [label]: "#rrggbb" }`: what its pads are lit in. */
export function setTrackColors(deck, map) {
  const d = deck === 'b' ? 'b' : 'a';
  trackColors[d] = new Map(Object.entries(map ?? {}).filter(([, c]) => typeof c === 'string'));
  generation++;
}

/**
 * Whether a grid controller should be in its programmer mode: learn is on, a control is bound to
 * notes, or a widget focus follows is in the code (see controller-modes.mjs and grid-focus.mjs).
 */
export function programmerModeWanted() {
  if (learning || anyFocusable()) return true;
  if (trackBinds.some((t) => t.ctl !== 'fader' && t.bind.note != null)) return true;
  return DECKS.some((d) => [...binds[d].values()].some((b) => (b.grid ? b.type === 'note' : b.note != null)));
}

/** The pads of the pads at `key` held down on the controller now. */
export const padsHeldOn = (key) => padsHeld.get(key) ?? new Set();

/**
 * The color each bound control's track is drawn in, by where its call is: `{ [at]: "#rrggbb" | null }`
 * - the editor's, which works the colors out for the whole app - replacing what `deck` had.
 */
export function setWidgetColors(deck, map) {
  const d = deck === 'b' ? 'b' : 'a';
  colors[d] = new Map(Object.entries(map ?? {}).map(([at, c]) => [Number(at), typeof c === 'string' ? c : null]));
  generation++;
}

/** The row at `at` on `deck` is being traced by learn (`on`), or no longer is. */
export function traceWidget(deck, at, on) {
  const key = `${deck === 'b' ? 'b' : 'a'}:${Number(at)}`;
  if (on) tracing.add(key);
  else tracing.delete(key);
  generation++;
}

/** The editor is learning (every message goes to it) or has stopped. */
export function setWidgetLearn(on) {
  learning = !!on;
  if (!learning && tracing.size) {
    tracing.clear(); // learn ended mid-trace: the row's own lights again
    generation++;
  }
  if (learning) registerMidiDevice('');
}

/** `fn(msg)` with every message the editor wants: `{ type, device, channel, num, value }`. Returns the unsubscribe. */
export function onWidgetMidi(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function forward(msg) {
  // A pad hit is played here, as it arrives: the editor only lights the pad (see pads.mjs).
  let bound = false;
  for (const d of DECKS) {
    for (const [at, b] of binds[d]) {
      if (!hardwareMatches(b, msg)) continue;
      // A performance binding follows only in performance mode: otherwise the knob is the code's other bindings' alone.
      if (b.performance && !performanceOn()) continue;
      bound = true;
      if (msg.device != null) devices.set(sig(b), String(msg.device));
      if (b.kind === 'pads' && msg.type === 'note') {
        const key = `${d}:${at}`;
        const pad = msg.num - b.note;
        let held = padsHeld.get(key);
        if (!held) padsHeld.set(key, (held = new Set()));
        // A hit is a pad going down: a note-on for one already down is not another hit.
        if (msg.value > 0 && !held.has(pad)) padHit(key, pad, msg.value);
        if (msg.value > 0) held.add(pad);
        else held.delete(pad);
      }
    }
  }
  // A track's mute or solo: a press, a pad or button going down. Its fader: where it is, 0 to 1.
  if (!learning) {
    for (const t of trackBinds) {
      if (!hardwareMatches(t.bind, msg)) continue;
      bound = true;
      if (msg.device != null) devices.set(sig(t.bind), String(msg.device));
      if (t.ctl === 'fader') {
        if (msg.type === 'cc') toEditors({ type: 'trackFader', deck: t.deck, label: t.label, value: msg.value });
        continue;
      }
      const key = `${t.deck}|${t.label}|${t.ctl}`;
      const down = msg.type === 'note' ? msg.value > 0 : msg.value >= 64 / 127;
      if (down && !trackDown.get(key)) toEditors({ type: 'trackPress', deck: t.deck, label: t.label, ctl: t.ctl });
      trackDown.set(key, down);
    }
  }
  // A message no binding takes, from a controller focus uses: its pads and buttons are focus's
  // (see widget-lights.mjs) - not while learn is listening for a binding.
  if (!bound && !learning && gridHook) gridHook(msg);
  if (!listeners.size || (!learning && !bound)) return;
  for (const fn of listeners) fn(msg);
}

let gridHook = null;
/** `fn(msg)` with every message no binding takes, while learn is off (see widget-lights.mjs's focus). */
export function onUnboundMessage(fn) {
  gridHook = fn;
}

/** Something for the editors to act on - a focus press, a track picked - sent as a message is. */
export function toEditors(msg) {
  for (const fn of listeners) fn(msg);
}

onSourceFed((src) => {
  if (src.kind === 'cc') forward({ type: 'cc', device: src.device, channel: src.channel, num: src.cc, value: src.value });
});
onMidiNote((n) => forward({ type: 'note', device: n.device, channel: n.channel, num: n.note, value: n.value }));
