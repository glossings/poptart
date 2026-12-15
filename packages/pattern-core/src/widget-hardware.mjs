// A MIDI controller moving the controls drawn in the code: `{ cc }` or `{ note }` in a control's
// call makes a knob, fader, key or pad on the desk a second hand on it. Every move goes through the
// same hand as a drag (the editor's inline-widgets.mjs), so the code, the drawn control and a
// .record() on it all follow.
//
// MIDI has no touch or release, so a knob counts as held while it keeps sending and is let go after
// HARDWARE_RELEASE_MS of quiet.
//
// Learn: click a control, move the hardware, and the binding is written into the call. The control
// learned is the LAST one that moved MIDI_LEARN_FIRST_MS after the first - taken while the hand is
// still turning it, so a modifier held on the way to the knob is passed over for the knob itself (an
// xy waits until the hand is still for MIDI_LEARN_SETTLE_MS, as a bare cc()'s learn does) - and the fine half of a high-resolution pair (cc n + 32, sent
// just behind cc n) is never the control.
//
// Nothing here listens to anything: the host forwards the messages (widget-midi.mjs) and the editor
// hands them in. Shared by both, so it imports nothing.

/** How long the hand has to be still before the last control it moved is learned (the desk's too). */
export const MIDI_LEARN_SETTLE_MS = 450;
/** How long after a control first moves learn takes it: long enough for a 14-bit pair's second half. */
export const MIDI_LEARN_FIRST_MS = 150;

/** A fine half arrives this soon after its coarse half (the desk's window for the same pair). */
export const FINE_HALF_MS = 60;

/** How long a knob that stops sending stays held: a .record() on its control ends then. */
export const HARDWARE_RELEASE_MS = 300;

// A pickup knob this close to the control has caught it, as a position from 0 to 1.
const PICKUP_NEAR = 0.02;

// An xy pad sends both of its axes from one gesture, interleaved; two knobs come one after the other.
const XY_TOGETHER_MS = 150;

/** The controls hardware can move. */
export const HARDWARE_KINDS = Object.freeze(['slider', 'knob', 'toggle', 'button', 'xy', 'pads', 'steps', 'matrix', 'sliders', 'switcher']);

/**
 * The rows of cells a controller's grid moves, item by item: steps() and matrix() cells by notes,
 * sliders() bars by CCs. Item k - a step, a matrix cell in reading order, a bar - is number
 * `first + (k % width) + floor(k / width) * row` (see gridNumber).
 */
export const GRID_KINDS = Object.freeze(['steps', 'matrix', 'sliders']);

/**
 * The option every control's binding is written under - `knob(0.5, { midi: { cc: 74 } })`,
 * `steps("x . x .", { midi: { note: 36, width: 4 } })` - apart from how the control is drawn
 * (`{ size }`, `{ width, height }`). Learn writes this object whole, and the editor folds it.
 */
export const MIDI_OPTION = 'midi';
export const MIDI_KEYED = Object.freeze(new Set(HARDWARE_KINDS));

/** The keys of a `{ midi }` object, by kind. */
export const MIDI_KEYS = Object.freeze({
  slider: ['cc', 'channel', 'pickup', 'performance'],
  knob: ['cc', 'channel', 'pickup', 'performance'],
  xy: ['cc', 'channel', 'pickup', 'performance'],
  toggle: ['note', 'cc', 'channel', 'performance'],
  button: ['note', 'cc', 'channel', 'performance'],
  pads: ['note', 'channel', 'performance'],
  steps: ['note', 'width', 'row', 'channel', 'performance'],
  matrix: ['note', 'width', 'row', 'channel', 'performance'],
  sliders: ['cc', 'width', 'row', 'channel', 'pickup', 'performance'],
  // A pad per pattern, laid out as a row of cells is - or one knob stepping through them.
  switcher: ['note', 'width', 'row', 'cc', 'channel', 'pickup', 'performance'],
});

/** The options a learn replaces in a call: its `{ midi }` object. */
export const BINDING_KEYS = Object.freeze([MIDI_OPTION]);

/**
 * The keys a binding used to be written with, straight in the options object. Said once, pointing
 * at `{ midi }`, rather than read.
 */
export const OLD_BINDING_KEYS = Object.freeze(['cc', 'note', 'channel', 'pickup']);

/**
 * Whether a control in track `label` of `deck` is in the open track of performance mode: `state` is
 * `{ on, deck, label }` as the host tells it (see performance-learn.mjs). A performance binding
 * (`{ midi: { performance: true } }`) is followed, and learn takes a control, only then.
 */
export function inOpenTrack(state, deck, label) {
  return !!state?.on && label != null && state.deck === deck && state.label === label;
}

/** Where a control's binding is written in its options: its `{ midi }` object. */
export function bindingOptions(kind, opts) {
  if (!opts || typeof opts !== 'object') return null;
  return MIDI_KEYED.has(kind) ? opts[MIDI_OPTION] ?? null : opts;
}

/** A binding as the text of a `{ midi }` object: `{ note: 81, width: 8, row: -10 }`. */
export function midiObjectText(opts) {
  return `{ ${Object.entries(opts).map(([k, v]) => `${k}: ${optionText(v)}`).join(', ')} }`;
}

/** The hardware options each control reads: its `{ midi }` object. */
export const HARDWARE_OPTIONS = Object.freeze(Object.fromEntries(HARDWARE_KINDS.map((k) => [k, [MIDI_OPTION]])));

const isGrid = (kind) => GRID_KINDS.includes(kind);

/** The number item `k` of a grid binding answers to (see GRID_KINDS). */
export function gridNumber(bind, k) {
  return bind.first + (k % bind.across) + Math.floor(k / bind.across) * bind.row;
}

/** Which item of a grid binding `num` is, or -1: the first of its `count` items with that number. */
export function gridItem(bind, num, count = bind.count) {
  if (!midiNumber(num)) return -1; // an item numbered past 0 to 127 has no number
  for (let k = 0; k < count; k++) if (gridNumber(bind, k) === num) return k;
  return -1;
}

// A grid binding: `{ grid: true, type, first, across, row, count, channel, pickup }`, with `note` or
// `cc` holding the first number as well, as the other kinds' bindings do.
function gridBinding(kind, o, { num, warn, count }) {
  const type = kind === 'sliders' ? 'cc' : 'note';
  const n = Math.max(1, Number(count) || 1);
  const first = num(o[type]);
  if (!midiNumber(first)) {
    warn(`[widgets] ${kind}({ midi: { ${type} } }) is a number from 0 to 127 - { midi: { ${type}: 36 } }`);
    return null;
  }
  const b = { grid: true, type, first, across: n, row: null, count: n, channel: null, pickup: false, note: null, cc: null };
  if (type === 'cc') b.cc = [first];
  else b.note = first;
  if (o.width != null) {
    const a = num(o.width);
    if (Number.isInteger(a) && a >= 1) b.across = a;
    else warn(`[widgets] ${kind}({ midi: { width } }) is a whole number from 1: how many of its ${type === 'cc' ? 'bars' : 'cells'} one row of the controller holds`);
  }
  b.row = b.across;
  if (o.row != null) {
    const r = num(o.row);
    if (Number.isInteger(r)) b.row = r;
    else warn(`[widgets] ${kind}({ midi: { row } }) is a whole number: how far the numbers move from one row to the next`);
  }
  if (o.channel != null) {
    const ch = num(o.channel);
    if (Number.isInteger(ch) && ch >= 1 && ch <= 16) b.channel = ch;
    else warn(`[widgets] ${kind}({ midi: { channel } }) is from 1 to 16`);
  }
  if (o.pickup != null && type === 'cc') b.pickup = !!o.pickup;
  if (o.performance != null) b.performance = !!o.performance;
  const out = [];
  for (let k = 0; k < n; k++) if (!midiNumber(gridNumber(b, k))) out.push(k);
  if (out.length) warn(`[widgets] ${kind}({ midi: { ${type}: ${first} } }) puts ${out.length === 1 ? `item ${out[0]}` : `${out.length} of its items`} past 0 to 127 - ${out.length === 1 ? 'it has' : 'they have'} no ${type}`);
  return b;
}

const isGate = (kind) => kind === 'toggle' || kind === 'button' || kind === 'pads';
const midiNumber = (v) => Number.isInteger(v) && v >= 0 && v <= 127;

/**
 * What a control's hardware options say, checked: `{ cc: [n] | [x, y] | null, note, channel,
 * pickup }`, or null when it names no hardware. `o` is the options object as evaluated, `num(x)` a
 * value as a plain number (NaN when it is none), `warn(text)` says what is wrong with one - it is
 * left out and the rest still bind. `performance: true` in it makes the binding follow only while its
 * track is open in performance mode (the result has `performance` then). Pads take `count` as well: their notes are `note` up, one a pad.
 * steps(), matrix() and sliders() take it too: how many items the grid has; their `o` is their
 * `{ midi }` object (see bindingOptions and gridBinding).
 */
export function hardwareBinding(kind, o, { num = Number, warn = () => {}, count = null } = {}) {
  if (!MIDI_KEYS[kind] || o == null) return null;
  const example = MIDI_KEYS[kind][0] === 'cc' ? 'cc: 74' : 'note: 36';
  if (typeof o !== 'object' || Array.isArray(o)) {
    warn(`[widgets] ${kind}({ midi }) is an object, like { midi: { ${example} } }`);
    return null;
  }
  for (const k of Object.keys(o)) {
    if (!MIDI_KEYS[kind].includes(k)) warn(`[widgets] ${kind}({ midi }) has no ${JSON.stringify(k)} (it has ${MIDI_KEYS[kind].join(', ')})`);
  }
  if (o.cc == null && o.note == null) {
    if (Object.keys(o).length) warn(`[widgets] ${kind}({ midi }) says nothing to follow - like { midi: { ${example} } }`);
    return null;
  }
  // A switcher on pads is a row of them, one a pattern; on a knob it is one cc, as a knob's is.
  if (isGrid(kind) || (kind === 'switcher' && o.note != null)) {
    const g = gridBinding(kind, o, { num, warn, count });
    return g && { ...g, kind };
  }
  const b = { cc: null, note: null, channel: null, pickup: false };
  if (kind === 'pads') b.count = Math.max(1, Number(count) || 1);
  if (o.cc != null) {
    const list = (Array.isArray(o.cc) ? o.cc : [o.cc]).map((v) => num(v));
    const want = kind === 'xy' ? 2 : 1;
    if (list.length === want && list.every(midiNumber)) b.cc = list;
    else {
      warn(kind === 'xy'
        ? `[widgets] xy({ midi: { cc } }) is two numbers from 0 to 127, x then y - { midi: { cc: [12, 13] } }`
        : `[widgets] ${kind}({ midi: { cc } }) is a number from 0 to 127 - { midi: { cc: 74 } }`);
    }
  }
  if (o.note != null) {
    const n = num(o.note);
    if (!isGate(kind)) warn(`[widgets] ${kind}({ midi: { note } }) is for a button, a toggle, pads or a switcher - a ${kind} takes { cc }`);
    else if (kind === 'pads' && midiNumber(n) && n + b.count - 1 > 127) warn(`[widgets] pads({ midi: { note: ${n} } }) runs past note 127 with ${b.count} pads - the pads past it have no note`);
    else if (midiNumber(n)) b.note = n;
    else warn(`[widgets] ${kind}({ midi: { note } }) is a number from 0 to 127 - { midi: { note: 36 } }`);
  }
  if (o.channel != null) {
    const ch = num(o.channel);
    if (Number.isInteger(ch) && ch >= 1 && ch <= 16) b.channel = ch;
    else warn(`[widgets] ${kind}({ midi: { channel } }) is from 1 to 16`);
  }
  if (o.pickup != null) {
    if (isGate(kind)) warn(`[widgets] ${kind}({ midi: { pickup } }) is for a knob, a slider or a pad`);
    else b.pickup = !!o.pickup;
  }
  // Followed only while the track the control is in is open in performance mode (see performance-learn.mjs).
  if (o.performance != null) b.performance = !!o.performance;
  return b.cc || b.note != null ? { ...b, kind } : null;
}

/**
 * Whether a message moves a binding: `msg` is `{ type: 'cc' | 'note', channel (1-16), num, value
 * (0..1) }` - a note's release is a note of value 0.
 */
export function hardwareMatches(bind, msg) {
  if (!bind || !msg) return false;
  if (bind.channel && bind.channel !== msg.channel) return false;
  if (bind.grid) return msg.type === bind.type && gridItem(bind, msg.num) >= 0;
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
 *   flip(key, item)     a toggle's click; a steps() or matrix() cell's, `item` in reading order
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
    if (!s) states.set(key, (s = { grabbed: false, timer: null, down: false, caught: [], lastP: [], setP: [], held: new Set() }));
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
      // A knob performance mode claims moves the open track's performance bindings only (see widget-midi.mjs).
      if (msg.performance && !bind.performance) continue;
      // ...and a knob controller's other channels (a Twister's presses) are not its knobs' (see widget-midi.mjs).
      if (msg.offKnobChannel && bind.performance && bind.channel == null) continue;
      const s = stateOf(key);
      // A cell: its pad pressed is a click on it. A bar: its knob moves it as a knob moves a knob.
      if (bind.grid) {
        const item = gridItem(bind, msg.num);
        if (bind.type === 'note') {
          // A press is a pad going down: a note-on for one already down (sent again, or on a second
          // port of the same controller) is not another click, and a release clicks nothing.
          if (msg.value > 0 && !s.held.has(item)) hand.flip(key, item);
          if (msg.value > 0) s.held.add(item);
          else s.held.delete(item);
          continue;
        }
        const p = Math.min(1, Math.max(0, msg.value));
        if (bind.pickup && !pickedUp(key, s, item, p)) continue;
        turned(key, s);
        hand.move(key, item, p);
        s.setP[item] = hand.position(key, item);
        continue;
      }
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

  let device = null; // the device the learned control is on: where its lights go back to
  const finish = (opts, label) => {
    if (finished) return;
    finished = true;
    stop();
    done(opts, label, device);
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
    device = msg.device ?? device;
    // A knob turned on and on is learned a moment after it started moving, not once it stops; an
    // xy waits for the gesture to end, its two axes arriving together.
    if (timer != null && kind !== 'xy') return;
    if (timer != null) clearTimer(timer);
    timer = setTimer(settled, kind === 'xy' ? MIDI_LEARN_SETTLE_MS : MIDI_LEARN_FIRST_MS);
  }

  function stop() {
    if (timer != null) clearTimer(timer);
    timer = null;
  }

  return { midi, stop: () => { finished = true; stop(); } };
}

/**
 * Learn by tracing, for a grid of `count` items (see GRID_KINDS): the first pad pressed is item 0,
 * the second the last of the first row, the third the last item of all - the far corner. Each
 * press writes what it has learned so far at once (`write(opts, label)`), and what is not pressed
 * yet keeps its default: one press is a row of consecutive numbers, two are rows that carry
 * straight on (`write(opts, label, device)`, the device the first press came from). `say(text)` asks for the next press or says what did not fit; a press that does
 * not fit keeps what was written, and the press after it starts the trace again. `done()` once
 * every item has its number.
 *
 * A row runs left to right in rising numbers: a second press lower than the first is not a row
 * this reads. Rows may run either way - up the controller or down it (a negative `row`) - but not
 * into each other.
 *
 * Pads are pressed, so they count at once. A knob is a press once the hand has been still for the
 * settle window - the last one turned, the fine half of a high-resolution pair passed over - as
 * every learn reads one (see learnHardware).
 */
export function traceHardware(kind, count, { say = () => {}, write, done = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now() } = {}) {
  const type = kind === 'sliders' ? 'cc' : 'note';
  const n = Math.max(1, Number(count) || 1);
  const what = type === 'cc' ? (n === 1 ? 'bar' : 'bars') : kind === 'switcher' ? (n === 1 ? 'pattern' : 'patterns') : (n === 1 ? 'cell' : 'cells');
  const press = type === 'cc' ? 'turn' : 'press';
  const thing = type === 'cc' ? 'knob' : 'pad';
  const coarseSeen = new Map();
  let candidate = null;
  let timer = null;
  let first = null; // { num, channel, device }
  let second = null;
  let finished = false;
  const down = new Set(); // "channel|num" of the pads down now: a press is one going down

  const optsOf = (across = n, row = across) => {
    const o = { [type]: first.num };
    if (across !== n) o.width = across;
    if (row !== across) o.row = row;
    if (first.channel !== 1) o.channel = first.channel;
    return o;
  };
  const again = (why) => {
    first = null;
    second = null;
    say(`${why} - ${press} the first ${thing} again`);
  };

  function pressed(num, channel, device = null) {
    if (!first) {
      first = { num, channel, device };
      write(optsOf(), `${type} ${num}`, device);
      if (n === 1) return finish();
      say(`${press} the last ${thing} of the first row`);
      return;
    }
    if (!second) {
      // The same pad again is a row of one: a column.
      if (num < first.num) return again(`${type} ${num} is before ${first.num}: a row runs left to right in rising numbers`);
      const across = num - first.num + 1;
      if (across > n) return again(`a row of ${across} is more than the ${n} ${what}`);
      if (n % across) return again(`${n} ${what} do not make whole rows of ${across}`);
      second = num;
      write(optsOf(across), `${type} ${first.num} to ${num}`, first.device);
      if (across === n) return finish();
      say(`${press} the last ${thing} (the far corner)`);
      return;
    }
    const across = second - first.num + 1;
    const rows = n / across;
    const d = num - second;
    if (d % (rows - 1)) return again(`${rows} rows from ${second} do not end on ${num}`);
    const row = d / (rows - 1);
    if (Math.abs(row) < across) return again(`rows ${row} apart would overlap rows of ${across}`);
    write(optsOf(across, row), `${type} ${first.num}, ${across} a row, rows ${row} apart`, first.device);
    finish();
  }

  function finish() {
    finished = true;
    if (timer != null) clearTimer(timer);
    timer = null;
    done();
  }

  function midi(msg) {
    if (finished || !msg || msg.type !== type) return;
    if (type === 'note') {
      // Only a pad going down is a press: a note-on for one already down (sent again while it is
      // held, or on a second port of the same controller) is not, nor is its release.
      const pad = `${msg.channel}|${msg.num}`;
      if (msg.value > 0) {
        if (down.has(pad)) return;
        down.add(pad);
        pressed(msg.num, msg.channel, msg.device ?? null);
      } else down.delete(pad);
      return;
    }
    const t = now();
    const key = (cc) => `${msg.device ?? ''}|${msg.channel}|${cc}`;
    if (msg.num < 32) coarseSeen.set(key(msg.num), t);
    else if (msg.num < 64 && t - (coarseSeen.get(key(msg.num - 32)) ?? -Infinity) <= FINE_HALF_MS) return;
    candidate = msg;
    if (timer != null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      const got = candidate;
      candidate = null;
      if (got && !finished) pressed(got.num, got.channel, got.device ?? null);
    }, MIDI_LEARN_SETTLE_MS);
  }

  return {
    midi,
    stop() {
      finished = true;
      if (timer != null) clearTimer(timer);
      timer = null;
    },
  };
}

// An option's value as written: a list, a string, or anything up to , } or space.
const OPTION_VALUE = String.raw`(?:\{[^}]*\}|\[[^\]]*\]|'[^']*'|"[^"]*"|[^,}\s]+)`;

/** A learned option's value as code text: `12`, `[12, 13]`. */
const optionText = (v) => (Array.isArray(v) ? `[${v.join(', ')}]` : String(v));

/**
 * The options object `objText` (`{ size: 40, cc: 3 }`) with the binding `opts` written in: every
 * BINDING_KEYS key it had taken out, then `opts`' keys added, the rest as written.
 */
export function withBinding(objText, opts, keys = BINDING_KEYS) {
  let text = String(objText ?? '{}').trim();
  for (const k of keys) {
    text = text.replace(new RegExp(String.raw`([{,])\s*${k}\s*:\s*${OPTION_VALUE}\s*(,?)`), (_m, lead, comma) => (lead === '{' ? '{' : comma ? ',' : ''));
  }
  const inner = text.replace(/^\{/, '').replace(/\}$/, '').trim().replace(/,\s*$/, '').replace(/^,\s*/, '');
  const add = Object.entries(opts).map(([k, v]) => `${k}: ${optionText(v)}`);
  const all = [inner, ...add].filter(Boolean).join(', ');
  return all ? `{ ${all} }` : '{}';
}
