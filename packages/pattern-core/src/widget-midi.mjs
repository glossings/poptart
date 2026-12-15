// The host's side of the controls a MIDI controller moves (see widget-hardware.mjs): which of the
// messages arriving reach the editor, which moves the control as a drag does.
//
// A message goes on when a control the last evaluation of either deck drew is bound to it, or -
// while the editor is learning - every one, for it to learn from. Nothing else: a platter sending
// eighty messages a second to no control costs the editor nothing. A control the DJ desk owns never
// gets here (the hosts give the desk first refusal, and it keeps what it has learned).

import { onSourceFed } from './sources.mjs';
import { onMidiNote, registerMidiDevice, setPerformanceClaim } from './midi.mjs';
import { hardwareMatches } from './widget-hardware.mjs';
import { padHit } from './pads.mjs';
import { anyFocusable, keysOnGrid, performanceOn } from './grid-focus.mjs';
import { profileOf } from './controller-modes.mjs';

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
const names = { a: new Map(), b: new Map() }; // deck -> at -> { name, track }: what the controller map calls the control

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
      if (notes) out.push({ deck: d, at, bind, device: devices.get(sig(bind)) ?? null, tracing: tracing.has(`${d}:${at}`), color: colors[d].get(at) ?? null, name: names[d].get(at)?.name || bind.kind });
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
 * notes, a widget focus follows is in the code, or a midikeys() track plays from a grid controller
 * (see controller-modes.mjs and grid-focus.mjs).
 */
export function programmerModeWanted() {
  if (learning || anyFocusable() || keysOnGrid()) return true;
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

/**
 * What the controller map calls each bound control, by where its call is: `{ [at]: { name, track } }` -
 * the editor's, which knows the call's place in the code - replacing what `deck` had.
 */
export function setWidgetNames(deck, map) {
  const d = deck === 'b' ? 'b' : 'a';
  names[d] = new Map(Object.entries(map ?? {}).map(([at, v]) => [Number(at), { name: String(v?.name ?? ''), track: v?.track == null ? null : String(v.track) }]));
}

/**
 * Every control bound to a controller, notes or CCs, for the controller map: `[{ deck, at, bind, device,
 * name, track, color }]` - `device` the one it was last moved from (null until it has been), `name` and
 * `track` as the editor told them (setWidgetNames). A track's mute, solo and fader come too, with `at` null.
 */
export function allBindings() {
  const out = [];
  for (const d of DECKS) {
    for (const [at, bind] of binds[d]) {
      const n = names[d].get(at);
      out.push({ deck: d, at, bind, device: devices.get(sig(bind)) ?? null, name: n?.name || bind.kind, track: n?.track ?? null, color: colors[d].get(at) ?? null });
    }
  }
  for (const t of trackBinds) {
    out.push({ deck: t.deck, at: null, bind: t.bind, device: devices.get(sig(t.bind)) ?? null, name: t.ctl, track: t.label, color: trackColors[t.deck].get(t.label) ?? null });
  }
  return out;
}

/** The row at `at` on `deck` is being traced by learn (`on`), or no longer is. */
export function traceWidget(deck, at, on) {
  const key = `${deck === 'b' ? 'b' : 'a'}:${Number(at)}`;
  if (on) tracing.add(key);
  else tracing.delete(key);
  generation++;
}

/** Whether the editor is learning. */
export const widgetLearning = () => learning;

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
  // A grid controller's Learn button turns learn on and off, its Map button the controller map, and its
  // Quantize button steps the capture's quantize; none is ever itself learned: caught before anything else, because while learn is on every other message
  // goes to the learner.
  if (msg.type === 'cc' && msg.device != null) {
    const b = profileOf(String(msg.device))?.buttons;
    for (const type of ['learn', 'map', 'quantize']) {
      if (b?.[type] != null && msg.num === b[type]) {
        if (msg.value > 0) toEditors({ type });
        return;
      }
    }
  }
  // A pad hit is played here, as it arrives: the editor only lights the pad (see pads.mjs).
  let bound = false;
  for (const d of DECKS) {
    for (const [at, b] of binds[d]) {
      if (!hardwareMatches(b, msg)) continue;
      // A performance binding follows only in performance mode: otherwise the knob is the code's other bindings' alone.
      if (b.performance && !performanceOn()) continue;
      // ...and in performance mode, a knob it claims is its alone.
      if (msg.performance && !b.performance) continue;
      // A knob controller's other channels (a Twister's presses) are not its knobs' performance bindings'.
      if (b.performance && msg.offKnobChannel && b.channel == null) continue;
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
  if (!learning && !msg.performance) {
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
  if (!bound && !learning && gridHook && !msg.performance) gridHook(msg);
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

// A CC from a controller of knobs on a channel other than its knobs' (a Twister's presses, on 2).
const offKnobChannel = (device, channel) => {
  const knobs = device != null ? profileOf(String(device))?.knobs : null;
  return !!knobs && Number(channel) !== (knobs.channel ?? 1);
};

onSourceFed((src) => {
  if (src.kind !== 'cc') return;
  const msg = { type: 'cc', device: src.device, channel: src.channel, num: src.cc, value: src.value };
  if (src.performance) msg.performance = true;
  if (offKnobChannel(src.device, src.channel)) msg.offKnobChannel = true;
  forward(msg);
});

// Performance mode makes the knob controller a page of the open track's: every knob of a controller of
// knobs (its profile's `knobs`, on their channel), and any CC a performance binding takes, is theirs alone - the code's
// cc() and ordinary bindings do not hear it until performance mode is off. Each track's bindings are
// its own page: the editor follows only the open track's (see inline-widgets.mjs).
setPerformanceClaim((device, channel, num) => {
  if (!performanceOn()) return false;
  // The knobs' own channel only: a Twister's presses (channel 2) stay the song's.
  const knobs = device != null ? profileOf(String(device))?.knobs : null;
  if (knobs && Number(channel) === (knobs.channel ?? 1)) return true;
  const off = offKnobChannel(device, channel);
  const msg = { type: 'cc', device, channel, num, value: 0 };
  return DECKS.some((d) => [...binds[d].values()].some((b) => b.performance && hardwareMatches(b, msg) && !(off && b.channel == null)));
});
onMidiNote((n) => forward({ type: 'note', device: n.device, channel: n.channel, num: n.note, value: n.value }));
