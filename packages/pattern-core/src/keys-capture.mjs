// The header's capture, for notes played on midikeys() tracks: the pure parts - which tracks they are,
// where their live-keys call is, where a roll goes beside it, which of a track's notes are new, and what
// wins when a control moved too. The editor (web-app's client.js, captureAll) does the writing.

import { splitLabeledBlocks, codeMask } from './labels.mjs';
import { midiToDegree, midiNoteName, scaleSize, DEFAULT_SCALE } from './notes.mjs';
import { findWidgetCalls, callArgs, positionalArgs, rowSource, optionsIndex, optionNumber, optionEdit, optionWrite, optionsMask } from './widget-calls.mjs';
import { SEQ_DEFAULT_STEPS, SEQ_ROOT, seqReach, seqRestRow, seqToken, parseSeqRow, seqHeightOfNote, rowPages, pagesOf } from './seq.mjs';
import { acidLoop } from './acid.mjs';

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

// --- step record ------------------------------------------------------------------------------------
//
// A midikeys() track's keys writing steps, timing ignored (see grid-focus.mjs's stepRecordEdge): each
// step goes into the track's step string, `.note("<c3 e3 [g3,b3] ~ c4 _>*16")` - one step a 16th, so
// the loop grows a 16th with every step - written beside the keys where a roll would go (rollSlot).

// ---------------------------------------------------------------------------- step record

/**
 * The seq() a step-recorded track plays, in `block`: `{ call, parsed, text, row, optsText }` -
 * `text` its row (a count, or no row, as that many steps off), `row` the span its row argument
 * takes (null when it has none). Null when the block has no seq() call.
 */
export function stepSeqIn(code, block) {
  const src = String(code);
  const call = findWidgetCalls(src).find((c) => c.kind === 'seq' && c.at >= block.start && c.at < block.end);
  if (!call) return null;
  const parsed = callArgs(src, call.open);
  if (!parsed) return null;
  const row = positionalArgs('seq', parsed.args)[0] ?? null;
  const form = row ? rowSource(row.text) : { form: 'none' };
  if (form.form === 'code') return null;
  const text = form.form === 'text' ? form.text : seqRestRow(form.form === 'count' ? form.count : SEQ_DEFAULT_STEPS);
  const o = optionsIndex('seq', parsed.args);
  return { call, parsed, text, row, optsText: o >= 0 ? parsed.args[o].text : null };
}

/** `label`'s seq(), as stepSeqIn has it, or null. */
export function stepSeqOf(code, label) {
  const track = midikeysTracks(code).find((t) => t.label === label);
  return track ? stepSeqIn(code, track.block) : null;
}

/**
 * The height a row of `{ root, span }` (seqReach's) plays MIDI note `note` at in `scale`: the
 * scale's nearest step, moved by octaves of it into the row's reach.
 */
export function stepHeightOf(note, scale, reach) {
  const size = scaleSize(scale);
  let k = midiToDegree(note, scale) - reach.degree;
  while (k < 0) k += size;
  while (k > reach.span && k - size >= 0) k -= size;
  return seqHeightOfNote(Math.min(k, reach.span), reach.span);
}

/**
 * The `{ root }` a row needs to hold `notes` (MIDI) in `scale`: the C at or below the lowest note
 * when it is below the default root (C3) or above the default reach, else null (no option).
 */
export function stepRootFor(notes, scale = DEFAULT_SCALE) {
  if (!notes?.length) return null;
  const low = Math.min(...notes);
  const top = seqReach(scale || DEFAULT_SCALE).root + 2 * 12;
  return low < SEQ_ROOT || low > top ? 12 * Math.floor(low / 12) : null;
}

/**
 * Where step `i` of `steps` (parseSeqRow's, played on its grid) is held over from: the index of
 * the hit before it whose length reaches it, or -1.
 */
function heldOver(steps, i) {
  for (let j = i - 1; j >= 0; j--) if (steps[j].kind === 'on') return j + steps[j].length > i ? j : -1;
  return -1;
}

/**
 * The row with `step` written at `i` (seqRow's tokens, played on its grid): a note or the notes of a
 * chord as one hit a step long - a stack - and a rest as a step off, either cutting short a hit
 * held over it; a tie holds the note before it one step longer, over `i`. Null for a tie with no
 * note before it.
 */
function writeStep(tokens, steps, i, step, heights) {
  const out = tokens.slice();
  const held = heldOver(steps, i);
  if (step?.tie) {
    const from = i > 0 ? (steps[i - 1].kind === 'on' ? i - 1 : heldOver(steps, i - 1)) : -1;
    if (from < 0) return null;
    out[from] = seqToken({ ...steps[from], length: i - from + 1, repeat: false });
    out[i] = '.';
    return out;
  }
  if (held >= 0) out[held] = seqToken({ ...steps[held], length: i - held });
  out[i] = step?.rest ? '.' : seqToken({ value: heights[heights.length - 1], values: heights, length: 1 });
  return out;
}

/**
 * The edit that writes `step` (stepRecordEdge's: `{ notes }`, `{ rest }` or `{ tie }`) on the end of
 * the loop of the seq() `label` plays in `code`, the notes as heights of `scale` - the track's, as
 * its pads lay it out (seqReach's, from the call's `{ root }` and `{ span }`) - `{ from, to, text }`,
 * or null when there is nothing to write: no such midikeys() track, or a tie with no note before it.
 *
 * The steps it plays are its loop, played on its grid (`{ mono: false }`), a step a 16th; a row with
 * every step off starts its loop at the first, and a full one grows by a page of steps off. A track
 * with no seq() gets one beside its keys, `.seq("| c | . . .", { mono: false })`: 16 steps,
 * the first the loop, its root the C at or below the lowest note when that is below C3 or above the
 * row's reach.
 */
export function stepRecordEdit(code, label, step, scale = DEFAULT_SCALE) {
  const src = String(code);
  const track = midikeysTracks(src).find((t) => t.label === label);
  if (!track) return null;
  const sc = scale || DEFAULT_SCALE;
  const found = stepSeqIn(src, track.block);
  if (!found) {
    if (step?.tie) return null;
    const notes = step?.notes ?? [];
    const root = stepRootFor(notes, sc);
    const reach = seqReach(sc, { root });
    const heights = notes.map((n) => stepHeightOf(n, sc, reach));
    const first = step?.rest || !heights.length ? '.' : seqToken({ value: Math.max(...heights), values: heights });
    const row = `| ${first} | ${seqRestRow(SEQ_DEFAULT_STEPS - 1)}`;
    const opts = root == null ? '{ mono: false }' : `{ root: ${root}, mono: false }`;
    // On a line of its own under the keys, and the rest of the chain on the next when it went on
    // after them on theirs, indented as the chain goes on or two spaces in.
    const at = rollSlot(src, track.span[1]);
    const lineStart = src.lastIndexOf('\n', at - 1) + 1;
    const nextLine = /^[ \t]*\n([ \t]+)\./.exec(src.slice(at));
    const indent = nextLine ? nextLine[1] : `${/^[ \t]*/.exec(src.slice(lineStart))[0]}  `;
    const restOnLine = /^[ \t]*\./.test(src.slice(at));
    return { from: at, to: at, text: `\n${indent}.seq("${row}", ${opts})${restOnLine ? `\n${indent}` : ''}` };
  }
  const { text, optsText } = found;
  const num = (k) => (optsText ? optionNumber(optsText, k) : null);
  const reach = seqReach(sc, { root: num('root'), span: num('span') });
  const heights = (step?.notes ?? []).map((n) => stepHeightOf(n, sc, reach));
  let steps = parseSeqRow(text);
  let tokens = steps.map((st) => text.slice(st.from, st.to));
  let { from, to } = acidLoop(text);
  const pagesSaid = num('pages');
  let pages = pagesOf(pagesSaid);
  // A fresh row (every step off, no loop marked) starts its loop at the first step.
  if (from === 0 && to === steps.length && steps.every((st) => st.kind !== 'on')) to = 0;
  const i = to;
  if (i >= tokens.length) {
    const per = rowPages(tokens.length, pages).per;
    tokens = tokens.concat(seqRestRow(per).split(' '));
    pages += 1;
  }
  to = i + 1;
  steps = parseSeqRow(tokens.join(' '));
  const written = writeStep(tokens, steps, i, step, heights);
  if (!written) return null;
  const marked = from === 0 && to === written.length
    ? written
    : [...written.slice(0, from), '|', ...written.slice(from, to), '|', ...written.slice(to)];
  return seqCallEdit(src, found, marked.join(' '), pages !== pagesOf(pagesSaid) ? pages : undefined);
}

// The edit that writes `rowText` as the row of `found` (stepSeqIn's), `{ mono: false }` into its
// options, and `{ pages }` as `pages` says - left as written when undefined, taken out for 1.
function seqCallEdit(src, found, rowText, pages) {
  const { call, parsed, row, optsText } = found;
  let cur = src;
  const apply = (e) => { if (e) cur = cur.slice(0, e.from) + e.text + cur.slice(e.to); };
  const quoted = `"${rowText}"`;
  if (row) apply({ from: row.from, to: row.to, text: quoted });
  else apply({ from: call.open + 1, to: call.open + 1, text: parsed.args.length ? `${quoted}, ` : quoted });
  const now = () => callArgs(cur, call.open);
  if (pages !== undefined) apply(optionWrite('seq', now(), 'pages', pages > 1 ? pages : null));
  if (!/(?:^|[{,\s])mono\s*:\s*false\b/.test(optionsMask(optsText ?? ''))) apply(optionEdit('seq', now(), 'mono', false));
  return { from: call.open, to: parsed.close + 1, text: cur.slice(call.open, now().close + 1) };
}

// The edit that clears `found`'s seq() (stepSeqIn's) for a take: 16 steps, all off, on one page -
// its other options as written.
const clearEdit = (src, found) => seqCallEdit(src, found, seqRestRow(SEQ_DEFAULT_STEPS), 1);

/**
 * `code` with a take - `steps`, stepRecordEdge's, in the order played - as the loop of `label`'s
 * seq(), in place of the one it had (see stepRecordEdit): what Record going off writes.
 */
export function stepRecordTake(code, label, steps, scale = DEFAULT_SCALE) {
  let cur = String(code);
  const apply = (e) => { if (e) cur = cur.slice(0, e.from) + e.text + cur.slice(e.to); };
  const found = stepSeqOf(cur, label);
  if (found) apply(clearEdit(cur, found));
  for (const step of steps) apply(stepRecordEdit(cur, label, step, scale));
  return cur;
}

/** A step as the console lists a take: a note's name, a chord's joined by +, `~` a rest, `_` a tie. */
export function stepWord(step) {
  if (step?.rest) return '~';
  if (step?.tie) return '_';
  return (step?.notes ?? []).map((n) => midiNoteName(n).toLowerCase()).join('+');
}
