// The header's capture, for notes played on midikeys() tracks: the pure parts - which tracks they are,
// where their live-keys call is, where a roll goes beside it, which of a track's notes are new, and what
// wins when a control moved too. The editor (web-app's client.js, captureAll) does the writing.

import { splitLabeledBlocks, codeMask } from './labels.mjs';

/** String- and bracket-aware scan from an opening paren to its matching close; -1 if unbalanced. */
export function matchParen(code, openIdx) {
  let depth = 0;
  let inStr = null;
  for (let i = openIdx; i < code.length; i++) {
    const ch = code[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
    else if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The spans `[from, to)` of the live-keys calls played in a block - `midikeys("device")(ch)` directly, or
 * `kb(ch)` through a `const kb = midikeys(...)` - in document order. A bare `midikeys(...)` that is not
 * called is a definition, not a played route. Calls in comments and strings are not calls.
 */
export function keysCallSpans(code, block) {
  const mask = codeMask(code);
  const inBlock = (i) => i >= block.start && i < block.end && mask[i] === 1;
  const spans = [];
  const direct = /\bmidikeys\s*\(/g;
  let m;
  while ((m = direct.exec(code))) {
    if (!inBlock(m.index)) continue;
    const close1 = matchParen(code, m.index + m[0].length - 1);
    if (close1 < 0) continue;
    let j = close1 + 1;
    while (j < code.length && /\s/.test(code[j])) j++;
    if (code[j] !== '(') continue;
    const close2 = matchParen(code, j);
    if (close2 >= 0) spans.push([m.index, close2 + 1]);
  }
  const declRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*midikeys\s*\(/g;
  const names = new Set([...code.matchAll(declRe)].map((d) => d[1]));
  for (const name of names) {
    const call = new RegExp(`(?<![.\\w$])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
    while ((m = call.exec(code))) {
      if (!inBlock(m.index)) continue;
      const close = matchParen(code, m.index + m[0].length - 1);
      if (close >= 0) spans.push([m.index, close + 1]);
    }
  }
  return spans.sort((a, b) => a[0] - b[0]);
}

/**
 * The tracks of `code` that play live from a midikeys(): `[{ label, monitored, block, span }]`, `span` the
 * first live-keys call in the block. A muted block plays nothing and is left out; a label written twice
 * is the last one, the one the engine plays.
 */
export function midikeysTracks(code) {
  const byName = new Map();
  for (const block of splitLabeledBlocks(code)) {
    if (block.kind === 'bare' || block.group || block.muted || block.label == null) continue; // a group's members are tracks of their own
    const span = keysCallSpans(code, block)[0];
    const key = `${block.label}|${block.monitored ? 1 : 0}`;
    if (span) byName.set(key, { label: block.label, monitored: !!block.monitored, block, span });
    else byName.delete(key);
  }
  return [...byName.values()].sort((a, b) => a.block.start - b.block.start);
}

/**
 * The pianoroll(...) calls in a block: `[{ start, open, close, inner }]`, `start` the call's name. An empty
 * one - a roll asked for and not yet named - has no notes to rewrite; `inner` is its text between the parens.
 */
export function rollCallsIn(code, block) {
  const mask = codeMask(code);
  const out = [];
  const re = /\bpianoroll\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    if (m.index < block.start || m.index >= block.end || mask[m.index] !== 1) continue;
    const open = m.index + m[0].length - 1;
    const close = matchParen(code, open);
    if (close >= 0) out.push({ start: m.index, open, close, inner: code.slice(open + 1, close) });
  }
  return out;
}

/** `code` with `.pianoroll(args)` written right after the live-keys call that ends at `at`. */
export function insertRollAfter(code, at, args = '') {
  return `${code.slice(0, at)}.pianoroll(${args})${code.slice(at)}`;
}

/**
 * Which of a track's logged notes the capture takes: those that ended after `mark` (the end of the last
 * thing this track's capture took), so a second press does not write the same notes again. A clock that has
 * gone back (a stop, a restart - the log's cycles start over) leaves every note newer than a mark from
 * before it. Returns `{ events, mark }`, the mark to keep.
 */
export function newNotes(events, mark = -Infinity) {
  const list = events ?? [];
  const latest = Math.max(-Infinity, ...list.map((ev) => ev.end));
  const from = latest < mark ? -Infinity : mark;
  return { events: list.filter((ev) => ev.end > from), mark: from };
}

/**
 * Which captures to write when a control moved and notes were played: `movedAgo` is how long ago the control
 * last moved (seconds; Infinity for none), `moved` the tracks its takes are in (a take with no track of its
 * own is `null`), and `played` each midikeys() track's age of its last new note, `[[track, ago], ...]`.
 * A track's notes are written unless a control in the same track moved after them - there, as ever, the
 * later of the two wins. Tracks that have nothing in common both write: a take in one track and notes in
 * another are both captured by the one press. Returns `{ notes: tracks to write notes into, dropTakes:
 * tracks whose takes give way to their notes }`.
 */
export function resolveCaptures({ movedAgo = Infinity, moved = [], played = [] } = {}) {
  const notes = [];
  const dropTakes = new Set();
  for (const [track, ago] of played) {
    if (!Number.isFinite(ago)) continue;
    const knobHere = moved.includes(track);
    if (knobHere && !(ago < movedAgo)) continue;
    notes.push(track);
    if (knobHere) dropTakes.add(track);
  }
  return { notes, dropTakes };
}

// --- notes and where the roll sits in the chain ------------------------------------------------------
//
// A live key is heard AFTER the route's pitch ops - the transpose, the scale, a per-note map - and the
// note the engine logs for it is the note as it sounded, on every engine. A roll holds notes that play
// through whatever pitch ops come AFTER it in the chain (`.pianoroll()` layers beside the keys, so a later
// `.add(7)` reaches the roll's notes and the live route alike; one written BEFORE it reaches only the
// keys). So a take replays what was heard only if the roll sits after the ops, or holds the notes with the
// ops after it taken back off. Both are here.

/** The methods that change the pitch of a live source's notes in a chain (see Sig#_routeBinop). */
export const ROUTE_PITCH_OPS = Object.freeze(['scale', 'sc', 'add', 'sub', 'mul', 'div', 'mod', 'gte', 'gt', 'lte', 'lt', 'eq', 'neq', 'bit']);

const skipSpace = (code, i) => {
  for (;;) {
    while (i < code.length && /\s/.test(code[i])) i++;
    if (code.startsWith('//', i)) { const nl = code.indexOf('\n', i); i = nl < 0 ? code.length : nl + 1; continue; }
    if (code.startsWith('/*', i)) { const end = code.indexOf('*/', i + 2); i = end < 0 ? code.length : end + 2; continue; }
    return i;
  }
};

/**
 * The calls chained on after index `at` (the end of a call), in order: `[{ name, args, from, to }]`, `args`
 * the text between the parens, `[from, to)` the call from its dot. A binop's modifier (`.add.out(x)`) is
 * part of the call.
 */
export function chainAfter(code, at) {
  const out = [];
  let i = at;
  for (;;) {
    const from = skipSpace(code, i);
    if (code[from] !== '.') return out;
    const m = /^\.\s*([A-Za-z_$][\w$]*)(?:\s*\.\s*(?:in|out|squeeze|mix|reset|restart)\b)?\s*\(/.exec(code.slice(from));
    if (!m) return out;
    const open = from + m[0].length - 1;
    const close = matchParen(code, open);
    if (close < 0) return out;
    out.push({ name: m[1], args: code.slice(open + 1, close), from, to: close + 1 });
    i = close + 1;
  }
}

const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)$/;
/** The semitones a constant operand is - `7`, `note(7)` - or null for any other. */
function constantOperand(text) {
  const t = text.trim();
  if (NUMBER.test(t)) return Number(t);
  const m = /^note\(\s*([-+]?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(t);
  return m ? Number(m[1]) : null;
}

/**
 * Where a new roll goes beside a live-keys call that ends at `at`: after the last pitch op chained on, so no op
 * reaches the roll's notes (they are logged as heard), or right after the call when there is none.
 */
export function rollSlot(code, at) {
  let slot = at;
  for (const c of chainAfter(code, at)) if (ROUTE_PITCH_OPS.includes(c.name)) slot = c.to;
  return slot;
}

/**
 * What the pitch ops chained after a roll (the call ending at `at`) do to a note it holds: `{ shift, exact }`.
 * A constant `.add(7)` / `.sub(12)` is a shift of 7 / -12; a scale is left to quantize notes already in it, as
 * it does to the live ones. Anything else - `.mul()`, a signal for an operand, a step in the scale - cannot be
 * taken back off, and `exact` is false. A note to store for the roll is the one heard minus `shift`.
 */
export function pitchShiftAfter(code, at) {
  let shift = 0;
  let exact = true;
  for (const c of chainAfter(code, at)) {
    if (!ROUTE_PITCH_OPS.includes(c.name) || c.name === 'scale' || c.name === 'sc') continue;
    const k = c.name === 'add' || c.name === 'sub' ? constantOperand(c.args) : null;
    if (k == null) { exact = false; continue; }
    shift += c.name === 'add' ? k : -k;
  }
  return { shift, exact };
}

/** `events` with each note moved by `-shift`: the notes for a roll whose later ops will move them back. */
export function shiftNotes(events, shift) {
  return shift ? events.map((ev) => ({ ...ev, note: ev.note - shift })) : events;
}
