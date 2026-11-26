// A MIDI controller moving the controls drawn in the code: `{ cc }` or `{ note }` in a control's
// call makes a knob, fader, key or pad on the desk a second hand on it. Every move goes through the
// same hand as a drag (the editor's inline-widgets.mjs), so the code, the drawn control and a
// .record() on it all follow.
//
// MIDI has no touch or release, so a knob counts as held while it keeps sending and is let go after
// HARDWARE_RELEASE_MS of quiet.
//
// Learn: click a control, move the hardware, and the binding is written into the call. The control
// learned is the LAST one that moved once the hand has been still for MIDI_LEARN_SETTLE_MS - the
// rule a bare cc()'s learn keeps too (midi-learn.mjs), so a modifier held on the way to the knob is
// passed over for the knob itself - and the fine half of a high-resolution pair (cc n + 32, sent
// just behind cc n) is never the control.
//
// Nothing here listens to anything: the host forwards the messages (widget-midi.mjs) and the editor
// hands them in. Shared by both, so it imports nothing.

/** How long the hand has to be still before the last control it moved is learned (the desk's too). */
export const MIDI_LEARN_SETTLE_MS = 450;

/** A fine half arrives this soon after its coarse half (the desk's window for the same pair). */
export const FINE_HALF_MS = 60;

/** How long a knob that stops sending stays held: a .record() on its control ends then. */
export const HARDWARE_RELEASE_MS = 300;

// A pickup knob this close to the control has caught it, as a position from 0 to 1.
const PICKUP_NEAR = 0.02;

// An xy pad sends both of its axes from one gesture, interleaved; two knobs come one after the other.
const XY_TOGETHER_MS = 150;

/** The controls hardware can move. */
export const HARDWARE_KINDS = Object.freeze(['slider', 'knob', 'toggle', 'button', 'xy', 'pads']);

/** The options that say what moves a control - what a learn replaces in the call. */
export const BINDING_KEYS = Object.freeze(['cc', 'note', 'channel']);

/** The hardware options each control reads. */
export const HARDWARE_OPTIONS = Object.freeze({
  slider: ['cc', 'channel', 'pickup'],
  knob: ['cc', 'channel', 'pickup'],
  xy: ['cc', 'channel', 'pickup'],
  toggle: ['note', 'cc', 'channel'],
  button: ['note', 'cc', 'channel'],
  pads: ['note', 'channel'],
});

const isGate = (kind) => kind === 'toggle' || kind === 'button' || kind === 'pads';
const midiNumber = (v) => Number.isInteger(v) && v >= 0 && v <= 127;

/**
 * What a control's hardware options say, checked: `{ cc: [n] | [x, y] | null, note, channel,
 * pickup }`, or null when it names no hardware. `o` is the options object as evaluated, `num(x)` a
 * value as a plain number (NaN when it is none), `warn(text)` says what is wrong with one - it is
 * left out and the rest still bind. Pads take `count` as well: their notes are `note` up, one a pad.
 */
export function hardwareBinding(kind, o, { num = Number, warn = () => {}, count = null } = {}) {
  if (!o || !HARDWARE_OPTIONS[kind] || (o.cc == null && o.note == null)) return null;
  const b = { cc: null, note: null, channel: null, pickup: false };
  if (kind === 'pads') b.count = Math.max(1, Number(count) || 1);
  if (o.cc != null) {
    const list = (Array.isArray(o.cc) ? o.cc : [o.cc]).map((v) => num(v));
    const want = kind === 'xy' ? 2 : 1;
    if (list.length === want && list.every(midiNumber)) b.cc = list;
    else {
      warn(kind === 'xy'
        ? `[widgets] xy({ cc }) is two numbers from 0 to 127, x then y - { cc: [12, 13] }`
        : `[widgets] ${kind}({ cc }) is a number from 0 to 127 - { cc: 74 }`);
    }
  }
  if (o.note != null) {
    const n = num(o.note);
    if (!isGate(kind)) warn(`[widgets] ${kind}({ note }) is for a button, a toggle or pads - a ${kind} takes { cc }`);
    else if (kind === 'pads' && midiNumber(n) && n + b.count - 1 > 127) warn(`[widgets] pads({ note: ${n} }) runs past note 127 with ${b.count} pads - the pads past it have no note`);
    else if (midiNumber(n)) b.note = n;
    else warn(`[widgets] ${kind}({ note }) is a number from 0 to 127 - { note: 36 }`);
  }
  if (o.channel != null) {
    const ch = num(o.channel);
    if (Number.isInteger(ch) && ch >= 1 && ch <= 16) b.channel = ch;
    else warn(`[widgets] ${kind}({ channel }) is from 1 to 16`);
  }
  if (o.pickup != null) {
    if (isGate(kind)) warn(`[widgets] ${kind}({ pickup }) is for a knob, a slider or a pad`);
    else b.pickup = !!o.pickup;
  }
  return b.cc || b.note != null ? b : null;
}

/**
 * Whether a message moves a binding: `msg` is `{ type: 'cc' | 'note', channel (1-16), num, value
 * (0..1) }` - a note's release is a note of value 0.
 */
export function hardwareMatches(bind, msg) {
  if (!bind || !msg) return false;
  if (bind.channel && bind.channel !== msg.channel) return false;
  if (msg.type === 'note') {
    if (bind.note == null) return false;
    return bind.count ? msg.num >= bind.note && msg.num < bind.note + bind.count : bind.note === msg.num;
  }
  if (msg.type === 'cc') return !!bind.cc && bind.cc.includes(msg.num);
  return false;
}

/**
 * The hardware driving the controls an editor draws. `hand` is the editor's, the same one a drag
 * uses:
 *
 *   controls()          every control with a binding: `[{ key, kind, bind }]`
 *   position(key, axis) where the control is now, 0 to 1 along its range (its curve's position)
 *   move(key, axis, p)  set one axis to position p, written and heard as a drag is
 *   flip(key)           a toggle's click
 *   press(key)          a button going down, or a knob taken hold of
 *   release(key)        the hand letting go - a button coming up, a knob gone quiet
 *   light(key, pad, on) one of pads()' pads lit while its key is down (the host plays the hit)
 *
 * `midi(msg)` hands it a message (see hardwareMatches); `destroy()` lets go of everything.
 */
export function driveHardware(hand, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const states = new Map(); // key -> what this binding has been doing

  const stateOf = (key) => {
    let s = states.get(key);
    if (!s) states.set(key, (s = { grabbed: false, timer: null, down: false, caught: [], lastP: [], setP: [] }));
    return s;
  };

  const grab = (key, s) => {
    if (s.grabbed) return;
    s.grabbed = true;
    hand.press(key);
  };
  const release = (key, s) => {
    if (s.timer != null) clearTimer(s.timer);
    s.timer = null;
    if (!s.grabbed) return;
    s.grabbed = false;
    hand.release(key);
  };

  // A knob turned: held now, let go once it stops.
  const turned = (key, s) => {
    grab(key, s);
    if (s.timer != null) clearTimer(s.timer);
    s.timer = setTimer(() => {
      s.timer = null;
      release(key, s);
    }, HARDWARE_RELEASE_MS);
  };

  // Pickup: nothing moves until the knob reaches where the control is. A control moved some other
  // way since (a drag, the code, a take playing) has to be caught again.
  const pickedUp = (key, s, axis, p) => {
    const cur = hand.position(key, axis);
    if (s.setP[axis] == null || Math.abs(cur - s.setP[axis]) > 1e-6) s.caught[axis] = false;
    if (!s.caught[axis]) {
      const last = s.lastP[axis];
      s.lastP[axis] = p;
      const crossed = last != null && (last - cur) * (p - cur) <= 0;
      if (Math.abs(p - cur) > PICKUP_NEAR && !crossed) return false;
      s.caught[axis] = true;
    }
    return true;
  };

  const gate = (key, kind, s, on) => {
    if (on === s.down) return;
    s.down = on;
    if (kind === 'toggle') {
      if (on) hand.flip(key);
    } else if (on) {
      s.grabbed = true;
      hand.press(key);
    } else release(key, s);
  };

  function midi(msg) {
    if (msg?.type !== 'cc' && msg?.type !== 'note') return;
    for (const { key, kind, bind } of hand.controls()) {
      if (!hardwareMatches(bind, msg)) continue;
      const s = stateOf(key);
      // Pads: the host has played the hit already (see widget-midi.mjs); the hand lights the pad.
      if (kind === 'pads') {
        hand.light?.(key, msg.num - bind.note, msg.value > 0);
        continue;
      }
      if (msg.type === 'note') {
        gate(key, kind, s, msg.value > 0);
        continue;
      }
      if (isGate(kind)) {
        gate(key, kind, s, msg.value >= 64 / 127);
        continue;
      }
      const axis = bind.cc.indexOf(msg.num);
      const p = Math.min(1, Math.max(0, msg.value));
      if (bind.pickup && !pickedUp(key, s, axis, p)) continue;
      turned(key, s);
      hand.move(key, axis, p);
      // Where the move left it, snapped to its steps: a pickup knob still has it from there.
      s.setP[axis] = hand.position(key, axis);
    }
  }

  return {
    midi,
    /** After an evaluation: forget the controls that are gone. */
    sync() {
      const keys = new Set([...hand.controls()].map((c) => c.key));
      for (const [key, s] of states) {
        if (keys.has(key)) continue;
        if (s.timer != null) clearTimer(s.timer);
        states.delete(key);
      }
    },
    destroy() {
      for (const [key, s] of states) {
        if (s.timer != null) clearTimer(s.timer);
        if (s.grabbed) hand.release(key);
      }
      states.clear();
    },
  };
}

/**
 * Waits for the hardware a control should follow. `step(text)` says what is wanted next (an xy's
 * second knob); `done(opts, label)` gets the options to write into the call - `{ cc: 12 }`,
 * `{ cc: [12, 13] }`, `{ note: 36 }`, with `channel` when it is not 1 - and a label for what was
 * bound. Pads learn the note of the pad hit, which is their first pad's. `midi(msg)` hands it a message, with `device` on it; `stop()` gives up.
 */
export function learnHardware(kind, { step = () => {}, done, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now() } = {}) {
  const coarseSeen = new Map(); // "device|channel|cc" -> when cc (< 32) last arrived
  let burst = []; // this gesture's controls, in the order each first moved: { msg, at }
  let candidate = null; // the last of them
  let timer = null;
  let first = null; // an xy's x, once learned: { num, channel }
  let finished = false;

  const withChannel = (opts, ch) => (ch === 1 ? opts : { ...opts, channel: ch });

  const finish = (opts, label) => {
    if (finished) return;
    finished = true;
    stop();
    done(opts, label);
  };

  function settled() {
    timer = null;
    const got = candidate;
    const moved = burst;
    candidate = null;
    burst = [];
    if (!got) return;
    if (isGate(kind)) {
      if (got.type === 'note') finish(withChannel({ note: got.num }, got.channel), `note ${got.num}`);
      else finish(withChannel({ cc: got.num }, got.channel), `cc ${got.num}`);
      return;
    }
    if (kind !== 'xy') {
      finish(withChannel({ cc: got.num }, got.channel), `cc ${got.num}`);
      return;
    }
    if (!first) {
      // A pad sends both axes from one gesture, interleaved, so which arrived first says nothing:
      // the lower number is x.
      const [a, b] = moved;
      if (b && b.at - a.at < XY_TOGETHER_MS) {
        const pair = [Math.min(a.msg.num, b.msg.num), Math.max(a.msg.num, b.msg.num)];
        finish(withChannel({ cc: pair }, a.msg.channel), `cc ${pair[0]} and ${pair[1]}`);
        return;
      }
      first = { num: got.num, channel: got.channel };
      step(`xy: x is cc ${got.num} - now move the control for y`);
      return;
    }
    // Two separate knobs come one after the other, in the order asked for.
    const y = [...moved].reverse().find((m) => m.msg.num !== first.num)?.msg;
    if (!y) return;
    finish(withChannel({ cc: [first.num, y.num] }, first.channel), `cc ${first.num} and ${y.num}`);
  }

  function midi(msg) {
    if (finished || !msg) return;
    const t = now();
    if (msg.type === 'cc') {
      const key = (cc) => `${msg.device ?? ''}|${msg.channel}|${cc}`;
      if (msg.num < 32) coarseSeen.set(key(msg.num), t);
      else if (msg.num < 64 && t - (coarseSeen.get(key(msg.num - 32)) ?? -Infinity) <= FINE_HALF_MS) return;
    }
    // What can be learned: a key or pad going down, or any CC, for a button or a toggle (a CC
    // button sends 0 on release - that is the same button); a knob or fader for the rest.
    const wanted = kind === 'pads'
      ? msg.type === 'note' && msg.value > 0
      : isGate(kind)
        ? (msg.type === 'note' && msg.value > 0) || msg.type === 'cc'
        : msg.type === 'cc';
    if (!wanted) return;
    if (msg.type === 'cc' && isGate(kind) && msg.value <= 0 && candidate?.num !== msg.num) return;
    if (!burst.some((m) => m.msg.type === msg.type && m.msg.num === msg.num && m.msg.channel === msg.channel)) burst.push({ msg, at: t });
    candidate = msg;
    if (timer != null) clearTimer(timer);
    timer = setTimer(settled, MIDI_LEARN_SETTLE_MS);
  }

  function stop() {
    if (timer != null) clearTimer(timer);
    timer = null;
  }

  return { midi, stop: () => { finished = true; stop(); } };
}

// An option's value as written: a list, a string, or anything up to , } or space.
const OPTION_VALUE = String.raw`(?:\[[^\]]*\]|'[^']*'|"[^"]*"|[^,}\s]+)`;

/** A learned option's value as code text: `12`, `[12, 13]`. */
const optionText = (v) => (Array.isArray(v) ? `[${v.join(', ')}]` : String(v));

/**
 * The options object `objText` (`{ size: 40, cc: 3 }`) with the binding `opts` written in: every
 * BINDING_KEYS key it had taken out, then `opts`' keys added, the rest as written.
 */
export function withBinding(objText, opts) {
  let text = String(objText ?? '{}').trim();
  for (const k of BINDING_KEYS) {
    text = text.replace(new RegExp(String.raw`([{,])\s*${k}\s*:\s*${OPTION_VALUE}\s*(,?)`), (_m, lead, comma) => (lead === '{' ? '{' : comma ? ',' : ''));
  }
  const inner = text.replace(/^\{/, '').replace(/\}$/, '').trim().replace(/,\s*$/, '').replace(/^,\s*/, '');
  const add = Object.entries(opts).map(([k, v]) => `${k}: ${optionText(v)}`);
  const all = [inner, ...add].filter(Boolean).join(', ');
  return all ? `{ ${all} }` : '{}';
}
