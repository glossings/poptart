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

// The grid's LED message: its header, then one spec a pad - type 3 (RGB), the pad's number, red,
// green, blue (0..127) - and as many specs as one message takes (the whole surface is 106).
const LED_HEADER = [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0e, 0x03];
const LED_SPECS_MAX = 106;
function ledMessages(specs) {
  const out = [];
  for (let i = 0; i < specs.length; i += LED_SPECS_MAX) {
    const body = specs.slice(i, i + LED_SPECS_MAX).flatMap(([num, r, g, b]) => [0x03, num & 0x7f, r & 0x7f, g & 0x7f, b & 0x7f]);
    out.push([...LED_HEADER, ...body, 0xf7]);
  }
  return out;
}

/**
 * `port`: the output it is switched through, by name; `skip`: names that look like it but are not
 * it (a second or third interface on a system that numbers them); `on` and `off`: the messages that
 * switch the mode in and back out; `lights`: how it takes colors - 'rgb' exact, by `rgbMessages(specs)`
 * (`specs` is `[[num, r, g, b], ...]`, a redraw in as few messages as it takes), or 'palette', a
 * note-on's velocity picking from the common palette. A controller with no profile is lit plainly:
 * a velocity for on, 0 for off.
 */
export const CONTROLLER_PROFILES = Object.freeze([
  Object.freeze({
    id: 'LPProMK3',
    port: /LPProMK3 MIDI/i,
    skip: /^MIDI(IN|OUT)\d+\s*\(/i,
    on: sysex(0x00, 0x20, 0x29, 0x02, 0x0e, 0x0e, 0x01),
    off: sysex(0x00, 0x20, 0x29, 0x02, 0x0e, 0x0e, 0x00),
    lights: 'rgb',
    rgbMessages: ledMessages,
  }),
]);

/** How a controller with a port of this name takes colors: 'rgb', 'palette', or 'plain'. */
export function lightingOf(name) {
  return profileOf(name)?.lights ?? 'plain';
}

/** The profile an output port of this name belongs to, or null. */
export function profileOf(name) {
  const n = String(name ?? '');
  return CONTROLLER_PROFILES.find((p) => p.port.test(n) && !p.skip?.test(n)) ?? null;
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
        if (!p) continue;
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
