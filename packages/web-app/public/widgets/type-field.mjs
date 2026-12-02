// Typing a value into a control: double-click a knob, a fader or a number and a field opens right
// over its readout, holding what it reads, selected. Enter or clicking away sets what was typed;
// Esc leaves the control as it was. Text the control cannot take shakes the field and keeps it
// open on Enter (a click away from text like that leaves the control as it was).
//
// The field floats over the page rather than going into it, so nothing around the control moves,
// and it wears the readout's own font. What the text MEANS is the caller's: `parse` turns it into
// a value or null (see pattern-core's units.mjs typedValue), `commit` sets it.
//
// Also here: alt-click (option-click) as a control's reset, the gesture double-click used to be.

/** The field open now, if any: one at a time. */
let open = null;

/** How wide the field is at least, in characters, so "-12st" fits over a knob with no readout. */
const MIN_CHARS = 7;

/**
 * Opens the field over `anchor` - an element, or a `{ left, top, width, height }` box in the
 * viewport - holding `text`, selected.
 *
 *   parse(text)     the value the text means, or null where the control cannot take it
 *   commit(value)   sets it
 *   font            an element whose font the field wears (the anchor's, by default)
 *   keydown(e)      a key the page should still get (play/stop): return true to let it through
 *   onClose(away)   after it closes, either way; `away` when it closed on a click elsewhere,
 *                   which has the keyboard (where it goes back to otherwise is the caller's)
 *
 * Returns a handle with `close()`, or null when there is no document to draw in.
 */
export function openTypeField(anchor, { text = '', parse, commit, font = null, keydown = null, onClose = null, doc = globalThis.document, win = globalThis.window } = {}) {
  if (!doc || !anchor) return null;
  open?.finish(true);
  const box = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : anchor;
  const input = doc.createElement('input');
  input.type = 'text';
  input.className = 'type-field';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.value = String(text ?? '').trim();
  const css = win?.getComputedStyle?.(font ?? (anchor.nodeType === 1 ? anchor : doc.body));
  if (css) {
    input.style.font = css.font;
    // A shorthand that comes back empty (some engines) still has its parts.
    if (!css.font) {
      input.style.fontFamily = css.fontFamily;
      input.style.fontSize = css.fontSize;
      input.style.fontWeight = css.fontWeight;
    }
    input.style.letterSpacing = css.letterSpacing;
  }
  input.style.position = 'fixed';
  input.style.textAlign = 'center';
  doc.body.appendChild(input);
  // At least wide enough for a value with its unit, centered on what it covers.
  const ch = Math.max(6, measureCh(input, doc));
  const width = Math.max(box.width, MIN_CHARS * ch + 6);
  const height = Math.max(box.height, Math.ceil(parseFloat(css?.fontSize) || 11) + 6);
  input.style.left = `${Math.round(box.left + box.width / 2 - width / 2)}px`;
  input.style.top = `${Math.round(box.top + box.height / 2 - height / 2)}px`;
  input.style.width = `${Math.round(width)}px`;
  input.style.height = `${Math.round(height)}px`;

  let done = false;
  let flagTimer = null;
  const flag = () => {
    input.classList.remove('bad');
    void input.offsetWidth; // restart the shake on a second miss
    input.classList.add('bad');
    clearTimeout(flagTimer);
    flagTimer = setTimeout(() => input.classList.remove('bad'), 400);
  };
  const close = (away = false) => {
    if (done) return;
    done = true;
    clearTimeout(flagTimer);
    win?.removeEventListener?.('resize', onAway);
    doc.removeEventListener('scroll', onAway, true);
    if (open === handle) open = null;
    input.remove();
    onClose?.(away);
  };
  /** Sets what was typed and closes - or, for text the control cannot take, says so. */
  const finish = (away = false) => {
    if (done) return true;
    const value = parse(input.value);
    if (value == null) {
      if (away) close(true);
      else flag();
      return away;
    }
    close(away);
    commit(value);
    return true;
  };
  // A scroll anywhere on the page (an editor redrawing its lines scrolls too) only matters when it
  // moved the control out from under the field.
  const at = (r) => `${Math.round(r.left)},${Math.round(r.top)}`;
  const was = at(box);
  function onAway() {
    if (anchor.nodeType === 1 && anchor.isConnected && at(anchor.getBoundingClientRect()) === was) return;
    if (anchor.nodeType !== 1) return;
    finish(true);
  }

  input.addEventListener('keydown', (e) => {
    if (keydown?.(e)) return;
    e.stopPropagation(); // the keys are the field's, not the editor's or the window's
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(false);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'wheel']) input.addEventListener(type, (e) => e.stopPropagation());
  input.addEventListener('blur', () => finish(true));
  // The control can move out from under it; then the field goes, as a click away would.
  win?.addEventListener?.('resize', onAway);
  doc.addEventListener('scroll', onAway, true);

  const handle = { input, close, finish };
  open = handle;
  input.focus();
  input.select();
  return handle;
}

/** The width of one character in the field's font, in pixels. */
function measureCh(input, doc) {
  const probe = doc.createElement('span');
  probe.textContent = '0000000000';
  probe.style.cssText = 'position:fixed;visibility:hidden;white-space:pre;left:-9999px;top:0';
  probe.style.font = input.style.font;
  if (!input.style.font) {
    probe.style.fontFamily = input.style.fontFamily;
    probe.style.fontSize = input.style.fontSize;
  }
  doc.body.appendChild(probe);
  const w = probe.getBoundingClientRect().width / 10;
  probe.remove();
  return w;
}

/** The field open now, or null. */
export function typeFieldOpen() {
  return open;
}

/**
 * Alt-click (option-click) as a control's reset: a press with alt held (and no other modifier)
 * runs `reset` and is taken from the control - call this from a `pointerdown` listener in the
 * capture phase, ahead of the control's own press, so the click neither starts a drag nor moves a
 * slider to where it landed. `when(e)` false leaves the press to the control. Returns whether it
 * took the press.
 */
export function altClick(e, reset, when = null) {
  if (!e.altKey || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return false;
  if (when && !when(e)) return false;
  e.preventDefault();
  e.stopImmediatePropagation();
  reset(e);
  return true;
}

/** Alt-click on `el` runs `reset` (see altClick). */
export function onAltClick(el, reset, when = null) {
  el.addEventListener('pointerdown', (e) => altClick(e, reset, when), true);
}
