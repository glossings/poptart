// A scale picker: a root and a mode side by side, and a cell for each degree of the scale in force.
//
// Drawn by a device window's control that takes a scale (client.js's deviceScaleWidget, the
// Resonator's Scale and its Degrees) and by seq()'s head (inline-widgets.mjs). The picker only
// draws and reports: each caller says what the scale in force is, and does the writing - into a
// `.param()` for a device, into the `.scale()` after the call for seq().
//
// `notes` is pattern-core's notes.mjs (or anything with its modeNames, scaleParts and noteToMidi).

/** The roots the picker offers, one for each of the twelve notes. */
export const SCALE_ROOTS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Mini notation's own syntax: a scale written with any of it is a pattern, not a name to pick over. */
export const SCALE_PATTERNED = /[<>[\]{}*!@?~,|]/;

const modeKey = (name) => String(name).toLowerCase().replace(/[\s\-_:'"`]/g, '');

/** The modes the picker lists, by name. */
export const scaleModes = (notes) => (notes?.modeNames?.() ?? []).map((m) => m.name);

/**
 * What a scale written as a plain string is to the picker: `{ kind: 'mode', text, pc, mode,
 * octave }` for a root and a mode it lists, else `{ kind: 'text', text }` - a chord, notes, a
 * tuning, shown as written.
 */
export function scaleOfText(text, notes) {
  const t = String(text ?? '').trim();
  const modes = scaleModes(notes);
  let parts = null;
  try {
    parts = notes?.scaleParts?.(t) ?? null;
  } catch {
    parts = null;
  }
  const mode = parts ? modes.find((m) => modeKey(m) === modeKey(parts.mode)) : null;
  const midi = parts ? notes?.noteToMidi?.(`${parts.root}3`) : null;
  const pc = midi == null ? null : ((midi % 12) + 12) % 12;
  if (mode && pc != null && /\S\s+\S/.test(t)) return { kind: 'mode', text: t, pc, mode, octave: parts.octave };
  return { kind: 'text', text: t };
}

/** The mode of a scale by its name (`label`), as the picker lists it - major where it lists none. */
export function modeOfLabel(label, notes) {
  const scale = label ? scaleOfText(label, notes) : null;
  return scale?.kind === 'mode' ? scale.mode : 'major';
}

/**
 * The picker's elements and how it is drawn. `none` is the mode list's first choice, which takes
 * the caller's scale off and leaves the one around it in force ("track", "song"). What a hand does
 * is the caller's: `onRoot(pc, scale)` a root picked, `onMode(value, scale)` a mode (`none` for
 * that choice), `onDegree(i)` a degree's cell clicked - `scale` being what `paint` was last told.
 *
 * `paint({ scale, inForce, degreesDriven })`: `scale` is the caller's own, `{ kind: 'none' }`,
 * `{ kind: 'driven', text }` (set some way the picker cannot rewrite) or scaleOfText's;
 * `inForce` is the scale in force, `{ list: [root, period, interval...], label, degrees }`
 * (`degrees` the ones picked, null for all), or null while unknown.
 */
export function createScalePicker({ doc = globalThis.document, notes, none, onRoot, onMode, onDegree }) {
  const make = (tag, cls, text) => {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const modes = scaleModes(notes);
  const pick = make('div', 'scale-pick');
  const rootSel = make('select', 'small scale-root');
  SCALE_ROOTS.forEach((r, i) => rootSel.appendChild(Object.assign(make('option', null, r), { value: String(i) })));
  const modeSel = make('select', 'small scale-mode');
  pick.append(rootSel, modeSel);
  const row = make('div', 'scale-degrees');
  let told = { scale: { kind: 'none' }, inForce: null, degreesDriven: false };

  const fillModes = (scale) => {
    modeSel.innerHTML = '';
    modeSel.appendChild(Object.assign(make('option', null, none), { value: none }));
    // A scale the picker has no name for is listed as written, so the menu says what is in force.
    if (scale.kind === 'text' || scale.kind === 'driven') {
      modeSel.appendChild(Object.assign(make('option', null, scale.text), { value: '', disabled: true }));
    }
    for (const m of modes) modeSel.appendChild(Object.assign(make('option', null, m), { value: m }));
    modeSel.value = scale.kind === 'mode' ? scale.mode : scale.kind === 'none' ? none : '';
    if (scale.kind === 'text' || scale.kind === 'driven') modeSel.selectedIndex = 1;
  };
  const paintPicker = () => {
    const { scale, inForce } = told;
    fillModes(scale);
    rootSel.disabled = modeSel.disabled = scale.kind === 'driven';
    // The root of the scale in force where the caller's names none of its own.
    const root = inForce?.list ? ((Math.round(inForce.list[0]) % 12) + 12) % 12 : 0;
    rootSel.value = String(scale.kind === 'mode' ? scale.pc : root);
  };
  const paintDegrees = () => {
    const { inForce, degreesDriven } = told;
    const size = inForce?.list ? inForce.list.length - 2 : 0;
    row.classList.toggle('driven', !!degreesDriven);
    if (row.childElementCount !== size) {
      row.replaceChildren(...Array.from({ length: size }, (_, i) => {
        // Numbered while there is room for the numbers; a scale of more steps than that (31edo)
        // keeps its cells and says each one's number on hover.
        const b = make('button', 'small scale-degree', size <= 16 ? String(i) : '');
        b.type = 'button';
        b.title = String(i);
        b.tabIndex = -1;
        b.onclick = () => onDegree?.(i);
        return b;
      }));
    }
    const on = inForce?.degrees ? new Set(inForce.degrees) : null;
    [...row.children].forEach((b, i) => {
      b.classList.toggle('on', !on || on.has(i));
      b.disabled = !!degreesDriven;
    });
  };
  modeSel.onchange = () => {
    if (told.scale.kind !== 'driven' && modeSel.value) onMode?.(modeSel.value, told.scale);
  };
  rootSel.onchange = () => {
    if (told.scale.kind !== 'driven') onRoot?.(Number(rootSel.value), told.scale);
  };
  return {
    pick,
    rootSel,
    modeSel,
    row,
    paint(next) {
      told = { ...told, ...next };
      paintPicker();
      paintDegrees();
    },
  };
}

/**
 * The degrees left on after cell `i` is clicked, from `inForce` (see createScalePicker): a list of
 * them, null for all of them, or undefined when nothing changes - none at all would be no notes,
 * so the last one stays.
 */
export function toggledDegrees(inForce, i) {
  if (!inForce?.list) return undefined;
  const size = inForce.list.length - 2;
  const on = new Set(inForce.degrees ?? Array.from({ length: size }, (_, k) => k));
  if (on.has(i)) on.delete(i);
  else on.add(i);
  if (!on.size) return undefined;
  if (on.size === size) return null;
  return [...on].sort((a, b) => a - b);
}
