// The controller map: what each connected controller's pads, buttons and knobs do right now, for the
// editor to draw. The grid's labels and colors are the lights' own (see widget-lights.mjs's
// describeLights): the same computation that decides what is lit says what each pad is.
//
//   a grid controller   its pads and buttons, drawn as the hardware is (a profile's `frame`)
//   a knob controller   its knobs, each the control it is learned to
//   any other           a plain list of what is learned from it

import { profileOf } from './controller-modes.mjs';
import { describeLights } from './widget-lights.mjs';
import { allBindings } from './widget-midi.mjs';
import { performanceTrackIs } from './performance-learn.mjs';
import { gridItem } from './widget-hardware.mjs';
import { midiDeviceMatches } from './midi.mjs';

const hex = (rgb) => (rgb && rgb.some(Boolean) ? `#${rgb.map((c) => Math.round(Math.min(127, c) * 255 / 127).toString(16).padStart(2, '0')).join('')}` : null);

/** Whether `bind` follows a message of this number and channel (1-16), and which item of a grid binding it is (else 0), or -1. */
function itemOf(bind, num, channel) {
  if (bind.channel && bind.channel !== channel) return -1;
  if (bind.grid) return bind.type === 'cc' ? gridItem(bind, num) : -1;
  return bind.cc?.includes(num) ? 0 : -1;
}

/** The binding's own number, as the list says it: "CC 21" or "note 36". */
const numberOf = (bind) => (bind.cc ? `CC ${bind.cc.join('/')}` : `note ${bind.first ?? bind.note}`);

function gridMap(device, p, { lights, labels }) {
  const f = p.frame;
  const cells = [];
  const at = (x, y, num) => {
    const k = `${device}|1|${num}`;
    const light = lights.get(k);
    cells.push({ x, y, label: labels.get(k) ?? '', color: hex(light?.rgb), lit: !!light && light.vel > 0 });
  };
  for (let row = 0; row < p.grid.rows; row++) {
    for (let col = 0; col < p.grid.cols; col++) at(...f.pad(row, col), p.grid.note(row, col));
  }
  for (let cc = 0; cc < 128; cc++) {
    const xy = f.button(cc);
    if (xy) at(...xy, cc);
  }
  return { device, profile: p.id, kind: 'grid', cols: f.cols, rows: f.rows, cells };
}

function knobsMap(device, p, binds) {
  const { count, first, channel } = p.knobs;
  const cells = [];
  for (let i = 0; i < count; i++) {
    const num = first + i;
    // A performance control counts only in performance mode, in its open track; one of those goes before the rest.
    const live = binds
      .filter((b) => itemOf(b.bind, num, channel) >= 0 && (b.device == null || midiDeviceMatches(b.device, device) || midiDeviceMatches(device, b.device)))
      .filter((b) => !b.bind.performance || (b.track != null && performanceTrackIs(b.deck, b.track)))
      .sort((a, b) => !!b.bind.performance === !!a.bind.performance ? 0 : b.bind.performance ? 1 : -1);
    const b = live[0];
    const item = b ? itemOf(b.bind, num, channel) : 0;
    cells.push({
      x: i % 4,
      y: Math.floor(i / 4),
      label: b ? `${b.name}${b.bind.grid ? ` ${item + 1}` : ''}` : '',
      sub: b?.track ?? '',
      color: b ? (b.color ?? '#7f7f7f') : null,
      lit: !!b,
    });
  }
  return { device, profile: p.id, kind: 'knobs', cols: 4, rows: Math.ceil(count / 4), cells };
}

/**
 * The map of every controller in `outputs` (the names of the output ports connected now): an entry each for a
 * grid controller (`kind: 'grid'`, `cells: [{ x, y, label, color, lit }]` on `cols` by `rows`), a knob controller
 * (`kind: 'knobs'`, cells with a `sub` too) and a controller of no profile that something is learned from
 * (`kind: 'list'`, `items`).
 */
export function controllerMap(outputs) {
  const names = [...new Set((outputs ?? []).map(String))];
  const binds = allBindings();
  const described = describeLights(names);
  const out = [];
  for (const device of names) {
    const p = profileOf(device);
    if (p?.grid && p.frame) out.push(gridMap(device, p, described));
    else if (p?.knobs) out.push(knobsMap(device, p, binds));
    else {
      const items = binds
        .filter((b) => b.device != null && (midiDeviceMatches(b.device, device) || midiDeviceMatches(device, b.device)))
        .map((b) => `${numberOf(b.bind)}${b.bind.channel ? ` ch ${b.bind.channel}` : ''} → ${b.name}${b.track ? ` (${b.track})` : ''}`);
      if (items.length) out.push({ device, profile: null, kind: 'list', items });
    }
  }
  return out;
}
