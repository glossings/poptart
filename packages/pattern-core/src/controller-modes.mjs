// Grid controllers that only take lights from another program in a mode of their own: a mode in
// which every pad sends - and lights by - a fixed note, whatever layout the controller was showing.
// While the code has a control bound to notes, or learn is on, such a controller is switched into
// that mode, so a trace and its bindings use those numbers and the lights land; when nothing wants
// it any more, and when the app goes away, it is switched back, since in that mode its own settings
// cannot be reached from the controller.
//
// One profile per controller, matched by the name of its output port. Adding a controller is adding
// a row here.

const sysex = (...bytes) => Object.freeze([0xf0, ...bytes, 0xf7]);

// A grid's LED message: its header (the model's byte in it), command 03h, then one spec a pad -
// type 3 (RGB), the pad's number, red, green, blue (0..127) - and as many specs as one message takes:
// the whole surface (106 on the larger grid, 81 on the smaller one).
function ledMessages(model, max) {
  return (specs) => {
    const out = [];
    for (let i = 0; i < specs.length; i += max) {
      const body = specs.slice(i, i + max).flatMap(([num, r, g, b]) => [0x03, num & 0x7f, r & 0x7f, g & 0x7f, b & 0x7f]);
      out.push([0xf0, 0x00, 0x20, 0x29, 0x02, model, 0x03, ...body, 0xf7]);
    }
    return out;
  };
}

// Eight rows of eight pads, the top row 81..88 down to 11..18 at the bottom, in programmer mode.
const GRID_8X8 = Object.freeze({ rows: 8, cols: 8, note: (row, col) => 10 * (8 - row) + col + 1 });
// The right-hand column of buttons, top to bottom: the list of tracks focus can go to.
const RIGHT_COLUMN = Object.freeze([89, 79, 69, 59, 49, 39, 29, 19]);

/**
 * `port`: the output it is switched through, by name; `skip`: names that look like it but are not
 * it (a second or third interface on a system that numbers them); `windows`: `{ port, skip }` where
 * that system names its interfaces otherwise (see setControllerPlatform); `on` and `off`: the messages that
 * switch the mode in and back out; `lights`: how it takes colors - 'rgb' exact, by `rgbMessages(specs)`
 * (`specs` is `[[num, r, g, b], ...]`, a redraw in as few messages as it takes), or 'palette', a
 * note-on's velocity picking from the common palette. `knobs`, for a controller of knobs with
 * rings: `{ count, first, channel }`, its knobs' CCs and channel (1-16). A controller with no profile is lit plainly:
 * a velocity for on, 0 for off. `grid` and `buttons`, for a controller focus can use (see
 * grid-focus.mjs): its pads' numbers (`note(row, col)`, row 0 the top) and its buttons' CCs, among them
 * Capture's, Learn's and the controller map's. `frame`, for the controller map (see
 * controller-map.mjs): how the controller is drawn - `{ cols, rows, pad(row, col) -> [x, y], button(cc) -> [x, y] | null }`.
 */
export const CONTROLLER_PROFILES = Object.freeze([
  Object.freeze({
    id: 'LPProMK3',
    port: /LPProMK3 MIDI/i,
    skip: /^MIDI(IN|OUT)\d+\s*\(/i,
    on: sysex(0x00, 0x20, 0x29, 0x02, 0x0e, 0x0e, 0x01),
    off: sysex(0x00, 0x20, 0x29, 0x02, 0x0e, 0x0e, 0x00),
    lights: 'rgb',
    rgbMessages: ledMessages(0x0e, 106),
    grid: GRID_8X8,
    // Its buttons (CCs): the right column lists the tracks; the up and down arrows, at the top of
    // the left column (CC 80, 70), scroll the focused widget; the left and right arrows, first in
    // the top row after Shift's corner (CC 91, 92), page the track list.
    // Capture takes the last of the top row (CC 98), free in programmer mode, Learn CC 97 and the
    // controller map CC 96; a seq() or steps() in focus takes remove page and add page from the two
    // before (CC 94, 95). Overdub, a keyboard on the pads for a seq() in focus, takes CC 93, and
    // Shift the button printed Shift, top left (CC 90). Record, for a kit() or
    // a matrix() played as drums in performance mode, takes the button printed Record, at the bottom
    // of the left column (CC 10). The capture's quantize steps through its settings from the button
    // printed Quantise, in the left column (CC 40). For a midikeys() track, Record turns step record
    // on and off, and the two buttons above it write a rest (CC 30) and a tie (CC 20).
    buttons: Object.freeze({ tracks: RIGHT_COLUMN, up: 80, down: 70, shift: 90, back: 91, on: 92, overdub: 93, removePage: 94, addPage: 95, capture: 98, learn: 97, map: 96, record: 10, quantize: 40, rest: 30, tie: 20 }),
    // Drawn as the hardware is: the pads inside a frame of buttons - the top row (CC 91-98), the right
    // column (89..19), the left column (80..10) and the bottom row (1-8).
    frame: Object.freeze({
      cols: 10,
      rows: 10,
      pad: (row, col) => [col + 1, row + 1],
      button: (cc) => {
        if (cc >= 90 && cc <= 98) return [cc - 90, 0];
        if (cc >= 1 && cc <= 8) return [cc, 9];
        if (cc >= 10 && cc <= 80 && cc % 10 === 0) return [0, 9 - cc / 10];
        if (cc >= 19 && cc <= 89 && cc % 10 === 9) return [9, 9 - (cc - 9) / 10];
        return null;
      },
    }),
  }),
  Object.freeze({
    id: 'LPMiniMK3',
    // Its MIDI interface: the one that takes lights in programmer mode. On Windows it is the SECOND
    // interface, numbered, and the first - plainly named - is the DAW one.
    port: /LPMiniMK3 MIDI/i,
    skip: /^MIDI(IN|OUT)\d+\s*\(/i,
    windows: Object.freeze({ port: /^MIDI(IN|OUT)2\s*\(LPMiniMK3/i, skip: null }),
    on: sysex(0x00, 0x20, 0x29, 0x02, 0x0d, 0x0e, 0x01),
    off: sysex(0x00, 0x20, 0x29, 0x02, 0x0d, 0x0e, 0x00),
    lights: 'rgb',
    rgbMessages: ledMessages(0x0d, 81),
    grid: GRID_8X8,
    // No left column: the top row starts with up, down, left and right arrows (CC 91..94) - up and
    // down scroll the focused widget, left and right page the track list; the right column lists
    // the tracks.
    // Capture takes the last of the top row (CC 98), Learn CC 97 and the controller map CC 96;
    // Shift takes CC 95 (the button printed Session). With no top-row button for them, a seq() or steps() in focus takes remove page and add page from two pads (see grid-focus.mjs's pagePads),
    // and a kit() or a matrix() played as drums takes Record from a pad (see grid-focus.mjs's performancePads).
    buttons: Object.freeze({ tracks: RIGHT_COLUMN, up: 91, down: 92, back: 93, on: 94, shift: 95, capture: 98, learn: 97, map: 96 }),
    // The pads under the top row, and the right column beside them.
    frame: Object.freeze({
      cols: 9,
      rows: 9,
      pad: (row, col) => [col, row + 1],
      button: (cc) => {
        if (cc >= 91 && cc <= 98) return [cc - 91, 0];
        if (cc >= 19 && cc <= 89 && cc % 10 === 9) return [8, 9 - (cc - 9) / 10];
        return null;
      },
    }),
  }),
  // A knob controller: nothing to switch, but its rings take talk-back (see knob-lights.mjs). Its 16
  // encoders send CC 0-15 on MIDI channel 1, and a CC sent back on the same channel and number sets
  // the encoder's ring to that value (0..127) - the factory setup, no switching of modes needed.
  Object.freeze({
    id: 'MFTwister',
    port: /Midi Fighter Twister/i,
    skip: null,
    lights: 'plain',
    knobs: Object.freeze({ count: 16, first: 0, channel: 1 }),
  }),
]);

/** How a controller with a port of this name takes colors: 'rgb', 'palette', or 'plain'. */
export function lightingOf(name) {
  return profileOf(name)?.lights ?? 'plain';
}

let onWindows = false;
/** The system the host runs on (`process.platform`, `navigator.platform`): it names a controller's interfaces. */
export function setControllerPlatform(platform) {
  onWindows = /^win/i.test(String(platform ?? ''));
}

/** The profile an output port of this name belongs to, or null. */
export function profileOf(name) {
  const n = String(name ?? '');
  return CONTROLLER_PROFILES.find((p) => {
    const rule = onWindows && p.windows ? p.windows : p;
    return rule.port.test(n) && !rule.skip?.test(n);
  }) ?? null;
}

/**
 * The switching, for one host: `outputs()` answers the names of the output ports connected now (a
 * promise is fine), `send(name, bytes)` sends a message to one of them (a promise is fine: a browser
 * asks for leave to send these first), `say(text, level)` puts a line where a person reads it. `sync(wanted)` switches every connected profiled controller into its
 * mode while `wanted`, again each time (a controller plugged in since, or switched by hand, comes
 * back into it), and back out of it once not; `release()` switches back whatever is in it - for the
 * app going away.
 */
export function createControllerModes({ outputs, send, say = () => {} }) {
  const inMode = new Map(); // output name -> its profile, switched in by us
  const refused = new Set(); // outputs it could not switch: said once each
  let busy = Promise.resolve();

  async function run(wanted) {
    if (wanted) {
      let names;
      try {
        names = (await outputs()) ?? [];
      } catch {
        return;
      }
      for (const name of names) {
        const p = profileOf(name);
        if (!p?.on) continue; // a knob controller has no mode to switch into
        try {
          await send(name, p.on);
          if (!inMode.has(name)) say(`${name}: switched to its programmer mode while controls are bound to it`, 'ok');
          inMode.set(name, p);
        } catch (err) {
          if (!refused.has(name)) say(`${name}: could not be switched to its programmer mode, so its pads light only in its custom modes - ${err?.message ?? err}`, 'warn');
          refused.add(name);
        }
      }
      return;
    }
    release();
  }

  function release() {
    for (const [name, p] of inMode) {
      try {
        send(name, p.off);
      } catch {
        // unplugged, or the host going away: nothing to switch back
      }
    }
    inMode.clear();
  }

  return {
    /** Switches into the mode (`wanted`) or back out; calls run one after another. */
    sync(wanted) {
      busy = busy.then(() => run(!!wanted));
      return busy;
    },
    release,
    /** The outputs switched in now, for tests. */
    get switched() { return [...inMode.keys()]; },
  };
}
