// Grid controllers that only take lights from another program in a mode of their own: a mode in
// which every pad sends - and lights by - a fixed note, whatever layout the controller was showing.
// While the code has a control bound to notes, or learn is on, such a controller is switched into
// that mode, so a trace and its bindings use those numbers and the lights land; when nothing wants
// it any more, and when the app goes away, it is switched back, since in that mode its own settings
// cannot be reached from the controller.
//
// One profile per controller, matched by the name of its output port. Adding a controller is adding
// a row here.

import { SCROLL_COLUMNS_PER_SEC, scrollAscii } from './scroll-text.mjs';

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
 * Capture and performance mode's. `scrollText(text, rgb)`: the message that makes its firmware scroll a
 * name across the pads once (`scrollStop` ends it), or null for a model with no such message: the
 * lights draw it then.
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
    // Capture and performance mode take the last two of the top row (CC 98, 97), free in programmer mode.
    // The firmware has no text of its own to scroll a track's name (see scroll-text.mjs for ours).
    buttons: Object.freeze({ tracks: RIGHT_COLUMN, up: 80, down: 70, back: 91, on: 92, capture: 98, performance: 97 }),
    scrollText: null,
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
    // Capture and performance mode take the last two of the top row (CC 98, 97).
    buttons: Object.freeze({ tracks: RIGHT_COLUMN, up: 91, down: 92, back: 93, on: 94, capture: 98, performance: 97 }),
    // Its firmware scrolls text across the pads (command 07h of the programmer's reference): one
    // message, no loop, `SCROLL_COLUMNS_PER_SEC` pads a second, in an RGB color; an empty one stops it.
    scrollText: (text, [r, g, b]) => [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0d, 0x07, 0x00, SCROLL_COLUMNS_PER_SEC, 0x01, r & 0x7f, g & 0x7f, b & 0x7f, ...[...scrollAscii(text)].map((c) => c.charCodeAt(0)), 0xf7],
    scrollStop: sysex(0x00, 0x20, 0x29, 0x02, 0x0d, 0x07),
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
