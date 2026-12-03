// The editor's row of states, Temp, and cycles - the logic, apart from the page.
//
//   the ROW      every editor holds a row of buffers. fork keeps the buffer as a state of its own and
//                goes on in a copy of it, inserted just after; stepping swaps the buffer for the
//                state before or after (client.js re-evaluates it, as a pattern change would).
//                keep drops every state but the one being edited; an undo right after brings them back.
//   TEMP         a snapshot of the buffer taken when Temp starts. Edits go on as usual and are heard;
//                leaving Temp writes the snapshot back. fork from Temp keeps the edits instead.
//   CYCLES       "editing variation N of M": an edit to a literal value - a number, a mini string, a
//                widget's value or cells, a preset name - is written back as an alternation of M
//                slots with the edit in slot N only, so only bar N of the M-bar phrase changes.
//
// Nothing here touches the page. client.js hands the cycles hook the scanners pattern-core already
// has (maskCode, callArgs, optionsIndex, INPUT_WIDGETS from widget-calls.mjs; isPatternPosition from
// locations.mjs), so what counts as a call, an argument or a pattern position is decided by the same
// code the evaluation's transpile uses.

// ---------------------------------------------------------------------------------------------
// The row
// ---------------------------------------------------------------------------------------------

/** A row holding one state: the buffer as it is. */
export function newRow(text) {
  return { states: [String(text)], at: 0 };
}

/**
 * Fork: the state being edited keeps `keep` (the buffer as it was - from Temp, the snapshot), and a
 * new state holding `current` goes in right after it and becomes the one being edited. A fork from
 * an earlier state inserts after that state, not at the end.
 */
export function forkRow(row, current, keep = current) {
  const states = row.states.slice();
  states[row.at] = String(keep);
  states.splice(row.at + 1, 0, String(current));
  return { states, at: row.at + 1 };
}

/**
 * One step along the row (`dir` -1 or +1): the state being left keeps `current`, and the row comes
 * back with its new place - or null at either end, where there is nowhere to go.
 */
export function stepRow(row, current, dir) {
  const at = row.at + Math.sign(dir);
  if (at < 0 || at >= row.states.length) return null;
  const states = row.states.slice();
  states[row.at] = String(current);
  return { states, at };
}

/**
 * Keep this state: the row down to the one state being edited, which is the row there always is -
 * `setRow(null)`. The buffer stays as it is, so there is no edit for undo to take back; instead the
 * editor's next undo, while nothing has been typed and the row has not been forked since, puts the
 * dropped states back (`setRow` with the row as it was, the buffer as the state being edited) and
 * undoes no text. `getRow()` reads the editor's row as it is now. False when there was only one state.
 */
export function keepState(ed, getRow, setRow) {
  const row = getRow();
  if (!row || row.states.length < 2) return false;
  const kept = { states: row.states.slice(), at: row.at, gen: ed.changeGeneration(true), getRow, setRow };
  setRow(null);
  if (!keptRows.has(ed)) {
    const undo = ed.undo;
    ed.undo = function poptartUndo(...args) {
      const k = keptRows.get(ed);
      keptRows.set(ed, null);
      if (k && ed.isClean(k.gen) && k.getRow() == null) {
        const states = k.states.slice();
        states[k.at] = ed.getValue();
        k.setRow({ states, at: k.at });
        return undefined;
      }
      return undo.apply(this, args);
    };
  }
  keptRows.set(ed, kept);
  return true;
}

// The row each editor's last keep dropped, for its next undo (null once that undo has run).
const keptRows = new WeakMap();

/** What the indicator says: "2/5", or '' while the row is the one state there always is. */
export function rowLabel(row) {
  return row && row.states.length > 1 ? `${row.at + 1}/${row.states.length}` : '';
}

/**
 * A row read back from storage, made to agree with the buffer it belongs to: the state being edited
 * IS the buffer (the session file is written more often than the row). Null for anything that is not
 * a row of two or more states.
 */
export function adoptRow(saved, buffer) {
  const states = Array.isArray(saved?.states) ? saved.states.filter((s) => typeof s === 'string') : [];
  if (states.length < 2 || states.length !== saved.states.length) return null;
  const at = Number.isInteger(saved.at) && saved.at >= 0 && saved.at < states.length ? saved.at : states.length - 1;
  states[at] = String(buffer);
  return { states, at };
}

/**
 * The one replacement that turns `a` into `b`: `{ from, to, text }` over `a`, the stretch between
 * what the two share at either end - or null when they are the same. Writing a state back this way
 * leaves every mark, fold and widget outside the edit where it was.
 */
export function minimalEdit(a, b) {
  const x = String(a);
  const y = String(b);
  if (x === y) return null;
  let p = 0;
  const max = Math.min(x.length, y.length);
  while (p < max && x[p] === y[p]) p++;
  let s = 0;
  while (s < max - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  return { from: p, to: x.length - s, text: y.slice(p, y.length - s) };
}

// ---------------------------------------------------------------------------------------------
// Mini notation: items and alternations
// ---------------------------------------------------------------------------------------------

const OPEN = '[<{(';
const CLOSE = ']>})';

/**
 * The top-level items of a mini string: runs of text at bracket depth 0, split at whitespace, with
 * the separators `,` `|` and a lone `.` as items of their own (marked `sep`). Quoted atoms ('a b')
 * are one item.
 */
export function miniItems(s) {
  const src = String(s);
  const out = [];
  let depth = 0;
  let start = -1;
  const end = (i) => {
    if (start < 0) return;
    const text = src.slice(start, i);
    out.push({ from: start, to: i, text, sep: text === '.' });
    start = -1;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'" && depth === 0) {
      if (start < 0) start = i;
      const close = src.indexOf("'", i + 1);
      i = close < 0 ? src.length - 1 : close;
      continue;
    }
    if (OPEN.includes(c)) {
      if (start < 0) start = i;
      depth++;
      continue;
    }
    if (CLOSE.includes(c)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (/\s/.test(c)) {
      end(i);
    } else if (c === ',' || c === '|') {
      end(i);
      out.push({ from: i, to: i + 1, text: c, sep: true });
    } else if (start < 0) start = i;
  }
  end(src.length);
  return out;
}

// Where the bracket opened at `open` closes in `s`, or -1.
function closeOf(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "'") {
      const q = s.indexOf("'", i + 1);
      if (q < 0) return -1;
      i = q;
      continue;
    }
    if (OPEN.includes(s[i])) depth++;
    else if (CLOSE.includes(s[i]) && --depth === 0) return i;
  }
  return -1;
}

/**
 * The slots of an alternation that is the whole of `content` - `"<a a [b c] a>"` -> ['a', 'a',
 * '[b c]', 'a'] - with `x!3` and `x@3` written out as the slots they take. Null when the content is
 * anything else (a sequence, a stack inside the brackets, a bare item).
 */
export function alternationSlots(content) {
  const t = String(content).trim();
  if (t[0] !== '<' || closeOf(t, 0) !== t.length - 1) return null;
  return slotsOfItems(t.slice(1, -1));
}

function slotsOfItems(inner) {
  const slots = [];
  for (const item of miniItems(inner)) {
    if (item.sep || item.text === '_' || item.text === '!') return null;
    const m = /^(.*[^\d!@])([!@])(\d+)$/.exec(item.text);
    if (m && closeOf(m[1], 0) !== 0) {
      for (let k = 0; k < Number(m[3]); k++) slots.push(m[1]);
    } else slots.push(item.text);
  }
  return slots.length ? slots : null;
}

/** A value as one slot of an alternation: an item as it is, anything longer in brackets, nothing as []. */
export function slotText(value) {
  const v = String(value).trim();
  if (!v) return '[]';
  const items = miniItems(v);
  return items.length === 1 && !items[0].sep ? v : `[${v}]`;
}

/**
 * `<old old new old>`: M slots of `oldValue` with slot N (1-based) holding `newValue`. Returns the
 * text and where slot N's value starts in it (inside its brackets, when it has them), for the caret.
 */
export function alternate(oldValue, newValue, n, m) {
  const slots = [];
  let at = 1;
  let pos = 1;
  for (let k = 1; k <= m; k++) {
    const s = slotText(k === n ? newValue : oldValue);
    if (k === n) at = pos + (s.startsWith('[') && !String(newValue).trim().startsWith('[') ? 1 : 0);
    slots.push(s);
    pos += s.length + 1;
  }
  return { text: `<${slots.join(' ')}>`, at };
}

/**
 * An alternation whose slot count is a multiple of M, with every slot that plays on variation N set
 * to `value` (slot j plays on cycles j, j + count, ..., so it is variation j mod M + 1).
 */
export function setSlot(slots, n, m, value) {
  const s = slotText(value);
  return slots.map((x, j) => (j % m === n - 1 ? s : x));
}

// The <...> groups in `s` that contain [from, to), innermost first: { open, close, slots }.
function groupsAround(s, from, to) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '<') continue;
    const c = closeOf(s, i);
    if (c > 0 && i < from && to <= c) out.push({ open: i, close: c, slots: slotsOfItems(s.slice(i + 1, c)) });
  }
  return out.sort((a, b) => b.open - a.open);
}

// Something in a mini string whose meaning depends on which cycle it is: written inside an
// alternation slot, it would count the slot's visits instead of the transport's cycles.
const TIME_DEPENDENT = /[<{?]/;

// ---------------------------------------------------------------------------------------------
// Cycles: the rewrite
// ---------------------------------------------------------------------------------------------

const NUMBER_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;

// The number written at `idx` of the masked code, as [from, to), or null.
function numberAround(masked, from, to) {
  let a = from;
  while (a > 0 && /[\d.eE]/.test(masked[a - 1])) a--;
  if (a > 0 && masked[a - 1] === '-') {
    let k = a - 2;
    while (k >= 0 && /\s/.test(masked[k])) k--;
    if (k < 0 || '([{,:=?'.includes(masked[k])) a--;
  }
  let b = to;
  while (b < masked.length && /[\d.eE]/.test(masked[b])) b++;
  const text = masked.slice(a, b);
  if (!text || !NUMBER_RE.test(text)) return null;
  if (a > 0 && /[\w$.]/.test(masked[a - 1])) return null; // part of a name, or a member (x.5)
  if (/[\w$]/.test(masked[b] ?? '')) return null;
  return { start: a, end: b };
}

// The call whose parentheses enclose `pos` (the innermost), or null: { open, name, nameStart, method }.
function enclosingCall(masked, pos) {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const c = masked[i];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (c !== '(') continue; // an object or array the position is in: the call is further out
      let j = i;
      while (j > 0 && /\s/.test(masked[j - 1])) j--;
      let k = j;
      while (k > 0 && /[\w$]/.test(masked[k - 1])) k--;
      if (k === j) return { open: i, name: '', nameStart: i, method: false };
      let d = k;
      while (d > 0 && /\s/.test(masked[d - 1])) d--;
      return { open: i, name: masked.slice(k, j), nameStart: k, method: d > 0 && masked[d - 1] === '.' };
    }
  }
  return null;
}

// The steps() whose options hold `call` and say `pulses` or `rotate` - a euclid row, whose knobs
// write its cells (see inline-widgets.mjs) - as `{ call, parsed }`, or null.
function euclidRowAround(src, masked, call, deps) {
  for (let pos = call.nameStart, outer; (outer = enclosingCall(masked, pos)); pos = outer.nameStart) {
    if (outer.name !== 'steps' || outer.method) continue;
    const parsed = deps.callArgs(src, outer.open, masked);
    const o = parsed ? deps.optionsIndex('steps', parsed.args) : -1;
    if (o < 0) return null;
    const opts = parsed.args[o];
    if (!(opts.from <= call.nameStart && call.nameStart < opts.to)) return null;
    // Its own keys only: blank everything nested deeper than the object itself.
    let depth = 0;
    let own = '';
    for (const ch of masked.slice(opts.from, opts.to)) {
      if (ch === '}' || ch === ']' || ch === ')') depth--;
      own += depth > 1 ? ' ' : ch;
      if (ch === '{' || ch === '[' || ch === '(') depth++;
    }
    return /(?:^|[{,\s])(?:pulses|rotate)\s*:/.test(own) ? { call: outer, parsed } : null;
  }
  return null;
}

// Whether [start, end) is exactly one argument of a bare cat() whose arguments are M per variation.
function isCatSlot(doc, masked, start, end, m, deps) {
  const call = enclosingCall(masked, start);
  if (!call || call.name !== 'cat' || call.method) return false;
  const parsed = deps.callArgs(doc, call.open, masked);
  if (!parsed || !parsed.args.length || parsed.args.length % m) return false;
  return parsed.args.some((a) => a.from === start && a.to === end);
}

/**
 * What an edit becomes in cycles mode. `doc` is the buffer before the edit, `change` the edit as
 * `{ from, to, text }` over it, `n` and `m` the variation being edited and how many there are.
 *
 * Returns null to let the edit through as it is - it is not a literal value, it is not in a place
 * a pattern is read, it changes nothing, or it is already an edit of one slot of an M-slot
 * alternation - or the edit to make instead, `{ from, to, text, caret }` over `doc`, `caret` being
 * where the caret goes in the document after it. A `+widget` gesture (`gesture`) on a control not
 * yet in a cat() comes back as `{ defer: { start, end } }`: the call, which the caller rewrites once
 * the hand lets go, so the control being dragged is not taken out from under it.
 */
export function cyclesRewrite(doc, change, { n, m, deps, gesture = false }) {
  if (!(m >= 2) || !(n >= 1 && n <= m)) return null;
  const src = String(doc);
  const removed = src.slice(change.from, change.to);
  const inserted = String(change.text);
  if (removed === inserted) return null;
  // The part of the edit that really changes something: a writer that puts back " 0.55" over
  // " 0.4", or a whole call over itself with one number different, is an edit of that number.
  let from = change.from;
  let to = change.to;
  let text = inserted;
  while (from < to && text && src[from] === text[0]) {
    from++;
    text = text.slice(1);
  }
  while (from < to && text && src[to - 1] === text[text.length - 1]) {
    to--;
    text = text.slice(0, -1);
  }
  const caretAfter = change.from + inserted.length; // where a typing caret ends up
  const delta = text.length - (to - from);
  const after = src.slice(0, from) + text + src.slice(to);
  const { masked, lits } = deps.maskCode(src);

  // The literal the edit is in: a string (its quotes included in the span), or a number.
  let lit = null;
  const str = lits.find((l) => l.fullStart <= from && to <= l.fullEnd && (from > l.fullStart || to < l.fullEnd || from < to));
  if (str) lit = { kind: 'string', start: str.fullStart, end: str.fullEnd, quote: str.quote, content: [str.contentStart, str.fullEnd - 1] };
  else {
    const num = numberAround(masked, from, to);
    if (num) lit = { kind: 'number', start: num.start, end: num.end };
  }
  if (!lit) return null;
  const oldLit = src.slice(lit.start, lit.end);
  const newLit = after.slice(lit.start, lit.end + delta);

  // Inside an input widget's call: the whole call alternates, as cat() of M copies of it.
  for (let pos = lit.start, inner; (inner = enclosingCall(masked, pos)); pos = inner.nameStart) {
    if (!deps.inputWidgets.includes(inner.name) || inner.method) continue;
    let call = inner;
    let parsed = deps.callArgs(src, call.open, masked);
    if (!parsed) return null;
    const idx = parsed.args.findIndex((a) => a.from <= lit.start && lit.end <= a.to);
    if (idx >= 0 && idx === deps.optionsIndex(call.name, parsed.args)) return null; // its size, its MIDI: not a value
    // A knob in a euclid row's options writes the row's cells: the row, knobs and all, alternates.
    const row = euclidRowAround(src, masked, call, deps);
    if (row) ({ call, parsed } = row);
    const start = call.nameStart;
    const end = parsed.close + 1;
    if (isCatSlot(src, masked, start, end, m, deps)) return null;
    if (gesture) return { defer: { start, end } };
    const oldCall = src.slice(start, end);
    const newCall = after.slice(start, end + delta);
    return catOf(src, start, end, oldCall, newCall, n, m, caretAfter - start);
  }

  // Anywhere else, only a literal the language reads as a pattern: the place the evaluation's
  // transpile would wrap a string in mini() - so never a plugin's name, an options object of a
  // name-only call, or a number that is part of a sum.
  if (lit.kind === 'string' && lit.quote === "'") return null;
  const contentText = lit.kind === 'string' ? src.slice(lit.content[0], lit.content[1]) : '';
  if (!deps.isPatternPosition(masked.slice(0, lit.start), masked.slice(lit.end), contentText)) return null;
  if (isCatSlot(src, masked, lit.start, lit.end, m, deps)) return null;

  const valueOf = (t) => {
    if (NUMBER_RE.test(t.trim())) return { kind: 'number', value: t.trim() };
    const q = t[0];
    if (t.length >= 2 && (q === '"' || q === '`') && t[t.length - 1] === q && !t.slice(1, -1).includes(q)) return { kind: 'string', value: t.slice(1, -1) };
    return t.trim() === '' ? { kind: 'empty', value: '' } : null;
  };
  const was = lit.kind === 'number' ? { kind: 'number', value: oldLit } : { kind: 'string', value: contentText };
  const now = valueOf(newLit);
  if (!now) return null; // half-typed: a quote deleted, an operator - not a value yet
  const quote = lit.kind === 'string' ? lit.quote : '"';
  const rel = (base) => caretAfter - base; // the caret, from the start of `base` in the new document

  if (was.kind === 'number') {
    if (now.value === was.value) return null;
    const alt = alternate(was.value, now.value, n, m);
    const caretIn = Math.max(0, Math.min(String(now.value).length, rel(lit.start)));
    return { from: lit.start, to: lit.end, text: `${quote}${alt.text}${quote}`, caret: lit.start + 1 + alt.at + caretIn };
  }

  // A mini string.
  if (now.kind === 'empty') return null; // the literal itself taken out: not an edit of its value
  const C = was.value;
  const C2 = now.value;
  if (C === C2) return null;
  const whole = from <= lit.content[0] - 1 || to >= lit.content[1] + 1 || now.kind !== 'string'
    || (from <= lit.content[0] && to >= lit.content[1]);
  const slots = alternationSlots(C);
  // Already M-per-variation, and written whole (a picker, a control, a window): slot N takes it.
  // Typing inside it is an edit of whichever slot the hand is in, and goes through as typed.
  if (whole && slots && slots.length % m === 0) {
    const theirs = alternationSlots(C2);
    if (theirs && theirs.length === slots.length) return null;
    const next = setSlot(slots, n, m, C2);
    const text2 = `${quote}<${next.join(' ')}>${quote}`;
    return { from: lit.start, to: lit.end, text: text2, caret: lit.start + text2.length - 1 };
  }
  const cf = from - lit.content[0];
  const ct = to - lit.content[0];
  if (!whole && groupsAround(C, cf, ct).some((g) => g.slots && g.slots.length % m === 0)) return null;

  // One item changed, everything around it as it was: only that item alternates.
  const a = miniItems(C);
  const b = miniItems(C2);
  let p = 0;
  while (p < a.length && p < b.length && a[p].text === b[p].text) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s].text === b[b.length - 1 - s].text) s++;
  if (p === a.length && p === b.length) return null; // only the spacing changed
  const simple = (it) => it && !it.sep && !TIME_DEPENDENT.test(it.text) && !/[!@]\d*$/.test(it.text) && it.text !== '_';
  if (!whole && a.length - p - s === 1 && b.length - p - s === 1 && simple(a[p]) && simple(b[p])) {
    const alt = alternate(a[p].text, b[p].text, n, m);
    const content = C2.slice(0, b[p].from) + alt.text + C2.slice(b[p].to);
    const caretIn = Math.max(0, Math.min(b[p].text.length, rel(lit.content[0]) - b[p].from));
    return { from: lit.start, to: lit.end, text: `${quote}${content}${quote}`, caret: lit.start + 1 + b[p].from + alt.at + caretIn };
  }
  // The whole string alternates - as mini slots when that means the same thing, else as cat().
  if (TIME_DEPENDENT.test(C) || TIME_DEPENDENT.test(C2)) {
    return catOf(src, lit.start, lit.end, oldLit, `${quote}${C2}${quote}`, n, m, rel(lit.start));
  }
  const alt = alternate(C, C2, n, m);
  const lead = C2.length - C2.trimStart().length;
  const caretIn = Math.max(0, Math.min(C2.trim().length, rel(lit.content[0]) - lead));
  return { from: lit.start, to: lit.end, text: `${quote}${alt.text}${quote}`, caret: lit.start + 1 + alt.at + caretIn };
}

// A cat() is written one slot per line once any slot is longer than this...
const CAT_SLOT_WIDTH = 30;
// ...or once written inline it would take its line past this many columns.
const CAT_LINE_WIDTH = 80;

// `cat(old, old, new, old)` in place of [start, end) of `src`, the caret at `caretIn` into the new
// copy. Long, it goes one slot per line with trailing commas, indented one level from its line:
//
//   kick: cat(
//     steps("x . . . x . . x"),
//     steps("x x x . x . . ."),
//   ).s("mbd")
function catOf(src, start, end, oldText, newText, n, m, caretIn) {
  const texts = Array.from({ length: m }, (_, i) => (i + 1 === n ? newText : oldText));
  const lineStart = src.lastIndexOf('\n', start - 1) + 1;
  const nl = src.indexOf('\n', end);
  const lineEnd = nl < 0 ? src.length : nl;
  const inline = `cat(${texts.join(', ')})`;
  const long = texts.some((t) => t.length > CAT_SLOT_WIDTH || t.includes('\n'))
    || (start - lineStart) + inline.length + (lineEnd - end) > CAT_LINE_WIDTH;
  const indent = /^[ \t]*/.exec(src.slice(lineStart, lineEnd))[0];
  const open = long ? `cat(\n${indent}  ` : 'cat(';
  const sep = long ? `,\n${indent}  ` : ', ';
  const close = long ? `,\n${indent})` : ')';
  const at = open.length + texts.slice(0, n - 1).reduce((sum, t) => sum + t.length + sep.length, 0);
  const text = `${open}${texts.join(sep)}${close}`;
  return { from: start, to: end, text, caret: start + at + Math.max(0, Math.min(newText.length, caretIn)) };
}

/**
 * A widget call the hand changed under cycles mode, rewritten once it lets go: `[start, end)` of
 * `doc` holds the call as it is now, `oldCall` the call as it was before the gesture.
 */
export function catGesture(doc, start, end, oldCall, n, m) {
  const now = String(doc).slice(start, end);
  if (now === oldCall) return null;
  return catOf(String(doc), start, end, oldCall, now, n, m, 0);
}

// ---------------------------------------------------------------------------------------------
// The hook on an editor
// ---------------------------------------------------------------------------------------------

// Writes that are not the hand changing a value: loads, undo, the buffer's own mutations, the
// editor's captures, and this file's own writes.
const PASS_ORIGINS = new Set(['setValue', 'undo', 'redo', 'mutate', '+autopin', '+trackcolor', 'states', 'cycles']);

/**
 * Puts the cycles rewrite on an editor (a CodeMirror, or a CodeMirror Doc). `settings()` says what
 * to do now: null while the mode is off, else `{ n, m, deps }`. `onDefer(ed, { start, end, oldCall })`
 * hears of a widget gesture to rewrite once the hand lets go (see cyclesRewrite).
 */
export function installCycles(ed, settings, onDefer = () => {}) {
  let caret = null;
  ed.on('beforeChange', (_ed, change) => {
    const opts = settings();
    if (!opts || PASS_ORIGINS.has(change.origin) || !change.update) return;
    const doc = ed.getValue();
    const from = ed.indexFromPos(change.from);
    const to = ed.indexFromPos(change.to);
    const text = change.text.join('\n');
    let out;
    try {
      out = cyclesRewrite(doc, { from, to, text }, { ...opts, gesture: change.origin === '+widget' });
    } catch {
      return; // a scan that trips over half-typed code leaves the keystroke alone
    }
    if (!out) return;
    if (out.defer) {
      onDefer(ed, { start: out.defer.start, end: out.defer.end, oldCall: doc.slice(out.defer.start, out.defer.end) });
      return;
    }
    change.update(ed.posFromIndex(out.from), ed.posFromIndex(out.to), out.text.split('\n'));
    // The caret follows a hand that is typing; a write from a control leaves it where it was.
    if (/^(\+input|\+delete|\*compose|paste|complete|drag|cut)/.test(change.origin ?? '')) caret = out.caret;
  });
  ed.on('change', () => {
    if (caret === null) return;
    const at = caret;
    caret = null;
    ed.setCursor(ed.posFromIndex(at));
  });
}
