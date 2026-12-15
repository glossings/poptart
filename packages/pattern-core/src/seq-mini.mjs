// A seq() row and its notes in mini notation, both ways: the editor menu's "to mini notation" and
// "to seq". The pure parts live here - the row's notes (read through seq.mjs, as the music reads
// them), the simple mini that has a row to go back to, and the edits to a call in the code. The
// editor (web-app's client.js) only finds where the pointer is and applies the edit.

import { splitLabeledBlocks } from './labels.mjs';
import { noteToMidi, midiNoteName, degreeToMidi, DEFAULT_SCALE } from './notes.mjs';
import { findWidgetCalls, callArgs, positionalArgs, rowSource, optionsIndex, optionNumber, optionsMask, maskCode } from './widget-calls.mjs';
import { parseSeqRow, seqReach, seqNoteOfHeight, seqToken, seqRestRow, SEQ_DEFAULT_STEPS, pagesOf, rowPages } from './seq.mjs';
import { acidLoop } from './acid.mjs';
import { stepHeightOf, stepRootFor } from './keys-capture.mjs';

// ------------------------------------------------------------------------------ seq -> mini

const noteWord = (midi) => midiNoteName(midi).toLowerCase();

/**
 * A seq() row as mini notation: one word per step of its loop (the whole row when it marks none),
 * off `~`, a note or `[a,b]` stack by name, a hold `:n` as `@n`, a repeat `*n` as `!n`. The notes
 * are the ones seq() plays in `scale` from the call's `{ root, span }` (seq.mjs's seqReach). With
 * `{ pages }` and no loop the pages are the cycles of `<[page] [page]>`. A loop of k steps in a row
 * whose cycle is n steps (a page's, with pages) is `[…]*m`, m = n/k, as that is how often it plays a cycle. A poly row (`mono: false`)
 * plays a long hit over the steps after it, so those that are off are taken into its length.
 */
export function seqToMini(row, { scale = DEFAULT_SCALE, root = null, span = null, pages = 1, mono = true } = {}) {
  const text = String(row ?? '');
  const sc = scale || DEFAULT_SCALE;
  const reach = seqReach(sc, { root, span });
  const steps = parseSeqRow(text);
  const { from, to } = acidLoop(text);
  const marked = from !== 0 || to !== steps.length;
  const words = [];
  const loop = steps.slice(from, to);
  for (let i = 0; i < loop.length; i++) {
    const s = loop[i];
    if (s.kind !== 'on') { words.push('~'); continue; }
    let length = s.length;
    if (!mono && length > 1) {
      // Only as far as the rests after it: the next hit begins where it begins.
      let k = 1;
      while (k < length && i + k < loop.length && loop[i + k].kind !== 'on') k++;
      length = k;
    }
    const names = (s.values ?? [s.value]).map((h) => noteWord(degreeToMidi(reach.degree + seqNoteOfHeight(h, reach.span), sc)));
    const word = [...new Set(names)].length > 1 ? `[${[...new Set(names)].join(',')}]` : names[0];
    words.push(length <= 1 ? word : `${word}${s.repeat ? '!' : '@'}${length}`);
    if (!mono) i += length - 1;
  }
  const p = pagesOf(pages);
  if (marked) {
    // A step is 1/per of a cycle, so the loop's k steps are repeated per/k times a cycle.
    const m = rowPages(steps.length, p).per / loop.length;
    return m === 1 ? words.join(' ') : `[${words.join(' ')}]*${Number(m.toFixed(4))}`;
  }
  if (p === 1) return words.join(' ');
  // The pages are slices of the row's own steps: a hit holds over its page's end, so cut by steps.
  const { per } = rowPages(steps.length, p);
  const out = [];
  const flat = [];
  steps.forEach((s, i) => flat.push({ i, word: words[i] }));
  if (words.length !== steps.length) return words.join(' '); // poly folded some steps away; keep it flat
  for (let k = 0; k < p; k++) {
    const part = flat.slice(k * per, (k + 1) * per).map((x) => x.word);
    while (part.length < per) part.push('~');
    out.push(`[${part.join(' ')}]`);
  }
  return `<${out.join(' ')}>`;
}

// ------------------------------------------------------------------------------ mini -> seq

const WORD = /^(~|_|[A-Za-z][A-Za-z#]*-?\d*|\[[^\[\]]*\])(?:([@!])(\d+))?$/;

/** A note word's MIDI note, or null when it is not a plain note name (a number, a rest, a name with a mark). */
function midiOfWord(w) {
  return /^[A-Za-z][A-Za-z#]*-?\d*$/.test(w) ? noteToMidi(w) : null;
}

/**
 * The steps of simple mini notation: `[{ notes: [midi], length, repeat }]` (`notes` empty for a
 * rest) - note names, `~`, `[a,b]` chords, `@n`, `!n` and `_` - or null for anything else (a
 * sub-sequence, `<>`, `*`, `/`, `:`, `?`, `(`, a number, a pattern word...).
 */
export function simpleMini(mini) {
  const src = String(mini ?? '').trim();
  if (!src) return null;
  // Words: split on whitespace outside a chord's brackets.
  const words = [];
  let depth = 0;
  let cur = '';
  for (const ch of src) {
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (depth < 0 || depth > 1) return null;
    if (/\s/.test(ch) && depth === 0) { if (cur) words.push(cur); cur = ''; } else cur += ch;
  }
  if (depth !== 0) return null;
  if (cur) words.push(cur);
  const out = [];
  for (const w of words) {
    const m = WORD.exec(w.replace(/\[\s*|\s*\]/g, (b) => b.trim()).replace(/\s*,\s*/g, ','));
    if (!m) return null;
    const [, head, mark, nStr] = m;
    const n = nStr === undefined ? 1 : Number(nStr);
    if (nStr !== undefined && n < 1) return null;
    if (head === '_') {
      if (mark) return null;
      const last = out[out.length - 1];
      if (!last || last.repeat) return null;
      last.length += 1;
      continue;
    }
    let notes = [];
    if (head !== '~') {
      const names = head[0] === '[' ? head.slice(1, -1).split(',') : [head];
      if (!names.length) return null;
      for (const name of names) {
        const midi = midiOfWord(name);
        if (midi == null) return null;
        notes.push(midi);
      }
      notes = [...new Set(notes)];
    }
    if (mark === '!') out.push({ notes, length: n, repeat: n > 1 });
    else out.push({ notes, length: n, repeat: false });
  }
  return out;
}

// `[…]*m` as the whole of `mini` with a whole m from 1: `{ inner, m }`, else null. A chord `[a,b]*2` is not one.
function wrapperOf(mini) {
  const m = /^\s*\[([\s\S]*)\]\*(\d+)\s*$/.exec(String(mini ?? ''));
  if (!m) return null;
  let depth = 0;
  for (const ch of m[1]) {
    if (ch === '[') depth++;
    if (ch === ']' && --depth < 0) return null; // the first bracket closed before the last: not one wrapper
  }
  const n = Number(m[2]);
  return depth === 0 && n >= 1 ? { inner: m[1], m: n } : null;
}

/**
 * Simple mini notation as a seq() row: `{ row, root, args }` - one step of the row per step of time, `@n` a hold
 * `:n` and `!n` a repeat `*n` (each then n - 1 steps off after it, the row being poly), a chord a stack, a whole `[…]*m` the loop of a row m times as long, `~` off - the notes as heights of `scale` (a note off it
 * on the nearest scale note), with a `{ root }` when they fall below the default root or above its
 * reach (keys-capture.mjs's stepRootFor). `args` is the call's argument text. Null when `mini` is not
 * simple (see simpleMini).
 */
export function miniToSeq(mini, scale = DEFAULT_SCALE) {
  const wrap = wrapperOf(mini);
  const steps = simpleMini(wrap ? wrap.inner : mini);
  if (!steps) return null;
  const sc = scale || DEFAULT_SCALE;
  const all = steps.flatMap((s) => s.notes);
  const root = stepRootFor(all, sc);
  const reach = seqReach(sc, { root });
  // Written poly (`mono: false`), where a hold does not push the steps after it: every token is one
  // step of time, a hold or repeat of n followed by n - 1 off steps, so the row's steps are the mini's.
  const tokens = [];
  for (const s of steps) {
    if (!s.notes.length) {
      for (let k = 0; k < s.length; k++) tokens.push('.');
      continue;
    }
    const heights = s.notes.map((n) => stepHeightOf(n, sc, reach));
    tokens.push(seqToken({ value: Math.max(...heights), values: heights, length: s.length, repeat: s.repeat }));
    for (let k = 1; k < s.length; k++) tokens.push('.');
  }
  // A `[…]*m` wrapper: the steps are the loop, and rests fill the row out to m times their count.
  const row = wrap && wrap.m > 1
    ? `| ${tokens.join(' ')} | ${Array(tokens.length * (wrap.m - 1)).fill('.').join(' ')}`
    : tokens.join(' ');
  const opts = root == null ? '{ mono: false }' : `{ root: ${root}, mono: false }`;
  return { row, root, args: `"${row}", ${opts}` };
}

// ------------------------------------------------------------------------------ in the code

/**
 * The scale of the track `at` is in: the first `.scale("…")` written in its block, else `fallback`
 * (the song's setscale()), else DEFAULT_SCALE.
 */
export function trackScaleAt(code, at, fallback = null) {
  const src = String(code);
  const block = splitLabeledBlocks(src).filter((b) => at >= b.start && at <= b.end).pop();
  const from = block ? block.start : 0;
  const to = block ? block.end : src.length;
  const { masked, lits } = maskCode(src);
  const re = /\.\s*scale\s*\(\s*(?=["'`])/g;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(masked)) && m.index < to) {
    const lit = lits.find((l) => l.fullStart === m.index + m[0].length);
    if (lit && !(lit.quote === '`' && src.slice(lit.contentStart, lit.fullEnd - 1).includes('${'))) {
      return src.slice(lit.contentStart, lit.fullEnd - 1);
    }
  }
  return fallback || DEFAULT_SCALE;
}

// The `note(` call that has `from..to` (a span of the source) as its only argument: `{ at, open, close, method }`.
function noteCallAround(src, masked, from, to) {
  let o = from - 1;
  while (o >= 0 && /\s/.test(masked[o])) o--;
  if (masked[o] !== '(') return null;
  const m = /(?<![\w$])note\s*$/.exec(masked.slice(0, o));
  if (!m) return null;
  const parsed = callArgs(src, o, masked);
  if (!parsed || parsed.args.length !== 1 || parsed.args[0].from !== from || parsed.args[0].to !== to) return null;
  return { at: m.index, open: o, close: parsed.close };
}

/**
 * The edit - `{ from, to, text }` - that turns the seq() call `at` is in into notes in mini
 * notation, or null when there is none to turn (a seq() whose row or options are code).
 *
 *   .seq("0.4 . 0.5:2", opts)      ->  .note("e3 ~ g3@2")
 *   .note(seq("…", opts))          ->  .note("…")
 *   seq("…")                       ->  note("…")
 *
 * `scale` is the song's, for a track that has no `.scale()` of its own.
 */
export function seqToMiniEdit(code, at, scale = null) {
  const src = String(code);
  const masking = maskCode(src);
  const call = findWidgetCalls(src, masking).filter((c) => c.kind === 'seq').map((c) => ({ c, p: callArgs(src, c.open, masking.masked) }))
    .filter(({ c, p }) => p && at >= c.at && at <= p.close + 1).pop();
  if (!call) return null;
  const { c, p } = call;
  const pos = positionalArgs('seq', p.args);
  const form = pos[0] ? rowSource(pos[0].text) : { form: 'none' };
  if (form.form === 'code') return null;
  const row = form.form === 'text' ? form.text : seqRestRow(form.form === 'count' ? form.count : SEQ_DEFAULT_STEPS);
  const oi = optionsIndex('seq', p.args);
  const opts = oi >= 0 ? p.args[oi].text : '';
  const mask = optionsMask(opts);
  // A root, span or pages the call gives as anything but a number is read by an evaluation only.
  for (const key of ['root', 'span', 'pages']) {
    if (new RegExp(`(?:^|[{,\\s])${key}\\s*:`).test(mask) && optionNumber(opts, key) == null) return null;
  }
  const mono = !/(?:^|[{,\s])mono\s*:\s*false\b/.test(mask);
  const mini = seqToMini(row, {
    scale: trackScaleAt(src, c.at, scale),
    root: optionNumber(opts, 'root'),
    span: optionNumber(opts, 'span'),
    pages: optionNumber(opts, 'pages') ?? 1,
    mono,
  });
  const quoted = `"${mini}"`;
  const end = p.close + 1;
  if (c.method) return { from: c.at, to: end, text: `note(${quoted})` };
  const inNote = noteCallAround(src, masking.masked, c.at, end);
  if (inNote) return { from: c.at, to: end, text: quoted };
  return { from: c.at, to: end, text: `note(${quoted})` };
}

/**
 * The edit that turns the `note("…")` whose string `at` is in into a seq() of the same steps, or
 * null when its mini notation is not simple (see simpleMini):
 *
 *   .note("c3 [e3,g3]@2 ~")  ->  .seq("0 0.29,0.43:2 .")
 */
export function miniToSeqEdit(code, at, scale = null) {
  const src = String(code);
  const { masked, lits } = maskCode(src);
  const lit = lits.find((l) => at >= l.fullStart && at <= l.fullEnd && l.quote !== '`');
  if (!lit) return null;
  const call = noteCallAround(src, masked, lit.fullStart, lit.fullEnd);
  if (!call) return null;
  const made = miniToSeq(src.slice(lit.contentStart, lit.fullEnd - 1), trackScaleAt(src, call.at, scale));
  if (!made) return null;
  return { from: call.at, to: call.close + 1, text: `seq(${made.args})` };
}
