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

const DECKS = ['a', 'b'];

const binds = { a: new Map(), b: new Map() }; // deck -> at -> binding
let learning = false;
const listeners = new Set();

/**
 * The controls `deck`'s evaluation drew with a binding: `[{ at, bind }]`, replacing the last
 * evaluation's. Asks for MIDI input, as a midicc() does, once one is bound.
 */
export function setWidgetBindings(deck, list) {
  const d = deck === 'b' ? 'b' : 'a';
  binds[d] = new Map(list.filter((x) => x.bind).map((x) => [Number(x.at), x.bind]));
  // Any device: a control follows the knob on whichever controller it is turned on.
  if (binds[d].size) registerMidiDevice('');
}

/** A binding just learned, live at once: the next evaluation reads it from the call. */
export function bindWidget(deck, at, bind) {
  const d = deck === 'b' ? 'b' : 'a';
  if (bind && (bind.cc || bind.note != null)) {
    binds[d].set(Number(at), bind);
    registerMidiDevice('');
  } else binds[d].delete(Number(at));
}

/** The editor is learning (every message goes to it) or has stopped. */
export function setWidgetLearn(on) {
  learning = !!on;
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
      bound = true;
      if (b.count && msg.type === 'note' && msg.value > 0) padHit(`${d}:${at}`, msg.num - b.note, msg.value);
    }
  }
  if (!listeners.size || (!learning && !bound)) return;
  for (const fn of listeners) fn(msg);
}

onSourceFed((src) => {
  if (src.kind === 'cc') forward({ type: 'cc', device: src.device, channel: src.channel, num: src.cc, value: src.value });
});
onMidiNote((n) => forward({ type: 'note', device: n.device, channel: n.channel, num: n.note, value: n.value }));
