// Source-location transpile for playback highlighting.
//
// A step emitted by a Sig carries the `loc` (source span) of the mini-notation atom it came from
// - but that span is relative to the bare mini string, and the string sits somewhere inside the
// editor buffer. To highlight the right characters we need spans relative to the DOCUMENT. The
// robust way is to hand each mini string its own source
// offset at eval time: we rewrite every pattern-position string literal `"…"` in a block into
// `mini("…", START)`, where START is the offset of the string's first content character within the
// block. `mini(str, offset)` adds that offset to every atom span (see parseMini), so the emitted
// steps' locs are block-relative; the browser adds the block's document position (one anchor) to
// place them. Block-relative offsets (not document-absolute) match splitLabeledBlocks' convention,
// where positions inside a block's `code` equal positions in the source minus the block `start`.
//
// This is behavior-preserving: the pattern builders (n/note/s/mini and the chain methods that
// take mini) already accept a Sig, and `mini("…")` of a genuine mini string is exactly what they
// build internally - we've just tagged it with a location. A literal we MISS simply isn't
// highlighted (graceful); the predicate is deliberately conservative so a non-mini string
// (.synth("Serum 2"), .scale("F minor"), a .param() name) is never wrapped and its value is
// untouched. Kept dependency-free: pattern-core takes no parser dependency, and the scan mirrors
// labels.mjs's string/comment/template-aware style.
//
// Two escape hatches keep a literal plain: a SINGLE-quoted string is never wrapped
// (`.join(',')`, `.split(' ')` in a helper), and neither is anything between a `// mini-off` and a
// `// mini-on` comment (or `/* mini-off */` … `/* mini-on */`; an unclosed mini-off runs to the end
// of the buffer). A builder still reads a plain string as mini notation when it is handed one -
// `note('c e g')` plays - it just isn't highlighted.
//
// Caveat: a bare-numeric sample name - s("3") - becomes mini("3", …) whose numeric coercion yields
// the number 3 rather than the string "3". Sample packs aren't bare numbers in practice, so this is
// noted rather than special-cased.

import { looksLikeNoteString } from './pianoroll.mjs';
import { DIVISION_LABEL } from './mini.mjs';
import { looksLikeShapeData } from './shape.mjs';
import { grooveNameLike } from './groove.mjs';
import { widgetCallEdits, recordCallEdits, sourceCallEdits, RAW_TEXT_WIDGETS } from './widget-calls.mjs';

// Rewrites `code` so each pattern-position string/template literal is wrapped in mini(str, START),
// where START = `base` + the literal's first-content-char offset within `code`. Pass the block's
// document `start` as `base` to get document-absolute spans; the caller can then keep only spans
// that fall inside the block's own range (filtering out locations that leaked in from prebake or
// dynamic strings). Positions are computed from the ORIGINAL code (captured before any rewriting),
// so inserting the wrappers can't disturb the offsets we hand to mini().
//
// `miniOff` is the buffer's mini-off ranges (see miniOffRanges), in the same coordinates as `base`:
// the caller computes them once over the whole buffer, since a range opened in one block runs on
// through the blocks below it.
export function injectLocations(code, base = 0, opts = {}) { // opts: { miniOff, doc }
  return injectLocationsMapped(code, base, opts).code;
}

// injectLocations, plus the edits it made - `[from, to, replacement]` over `code`, in order - so
// a position in the rewritten text can be traced back to the one somebody typed (see
// eval-errors.mjs: an error's line and column are only worth showing in the buffer's terms).
export function injectLocationsMapped(code, base = 0, { miniOff = [], doc = null } = {}) {
  const { lits, masked } = scanLiterals(code);
  // [from, to, replacement] over the ORIGINAL code, applied in one pass below.
  const edits = [];
  for (const lit of lits) {
    if (lit.quote === "'" || inRanges(miniOff, base + lit.fullStart)) continue;
    // Position is judged on the MASKED code: what is inside other literals and comments is not
    // syntax, and a path like "Kick & Bass (Amin).wav" in the previous argument would otherwise
    // hand the paren scan a `)` to stop on, leaving this literal looking like a pattern.
    const before = masked.slice(0, lit.fullStart);
    const after = masked.slice(lit.fullEnd);
    const position = lit.hasInterp ? false : isPatternPosition(before, after, code.slice(lit.contentStart, lit.fullEnd - 1));
    if (!position) continue;
    edits.push([lit.fullStart, lit.fullEnd, `mini(${code.slice(lit.fullStart, lit.fullEnd)}, ${base + lit.contentStart}${typeof position === 'string' ? `, '${position}'` : ''})`]);
  }
  // The editor's inline widgets (slider(), .scope(), ...) are tagged with where they are, which is
  // what keys a widget's live value and display to the control drawn there (see widget-calls.mjs).
  // Their edits replace a call's name and paren, never a literal, so the two lists don't overlap.
  edits.push(...widgetCallEdits(code, base, { masked, lits }));
  // `.record(` too, so a take a control records can find its call again (see motion.mjs).
  edits.push(...recordCallEdits(code, base, { masked, lits }));
  // ...and every live source - `cc(12)`, `osc("/x")`, `macro1` - so the header's capture can find
  // where one is written (see motion.mjs's captureMotion). Zero-width, at a source's two ends.
  edits.push(...sourceCallEdits(code, base, { masked, lits }, { doc }));
  edits.sort((x, y) => x[0] - y[0]);
  let out = '';
  let prev = 0;
  for (const [from, to, text] of edits) {
    out += code.slice(prev, from) + text;
    prev = to;
  }
  out += code.slice(prev);
  return { code: out, edits };
}

// The stretches of `source` where mini notation is switched off: from each `mini-off` comment to
// the end of its matching `mini-on` comment, as [start, end) offsets. The comment's text only has
// to START with the word, so `// mini-off: helpers` works. Pairs nest like brackets; a mini-off
// left open runs to the end of the source. Comments are found the way the literal scan finds them,
// so `"// mini-off"` inside a string switches nothing.
export function miniOffRanges(source) {
  const ranges = [];
  const open = [];
  for (const c of scanLiterals(String(source)).comments) {
    const text = c.text.trim();
    if (text.startsWith('mini-off')) open.push(c.start);
    else if (text.startsWith('mini-on') && open.length) ranges.push([open.pop(), c.end]);
  }
  while (open.length) ranges.push([open.pop(), source.length]);
  return ranges;
}

function inRanges(ranges, at) {
  return ranges.some(([from, to]) => at >= from && at < to);
}

// Calls whose string arguments NAME something outside the pattern language - a plugin, a MIDI or
// audio device, a bus, a scale, a channel-strip field spec - rather than carrying mini notation.
// This is the closed set: it's fixed by what the API talks to in the outside world, whereas
// pattern positions grow with every new combinator. So the predicate below denies from this list
// and treats everything else as a pattern - a new builder (choose(), and whatever comes next)
// highlights its arguments with no entry here. Add a call only when its string is a lookup key.
const NAME_ARG_CALLS = new Set([
  // say()'s METHOD form: .say("hi there") is one phrase, said on every note. The builder form is
  // speech-mode mini (see isPatternPosition). The voice (the second argument) stays a pattern.
  'say',
  'synth', 'fx', 'setscale', 'setgroove', 'character', 'as', 'midi', 'audio', 'env', 'input', 'copy', 'pcopy', 'lfo', 'midicc', 'midikeys', 'osc', 'pianoroll',
  // `.scale("<F2:minor F2:major>")` is deliberately NOT here: it takes a pattern of scale names, and
  // reads a plain "F minor" back off the literal as one name (see Sig#scale).
  // `.bus("<reverb delay>")` / `.bsend(...)` are deliberately NOT here: a send's destination is a
  // pattern of names like `.preset()`'s, so its literal wants wrapping (and highlighting) too.
  // The painter's clips, then its options - drawn data, never mini (see arrange.mjs).
  '_arrange',
  // The editor's own definition calls: an id to look one up by, then the drawn data the matching
  // builder takes. Underscored because nobody types them (see server.js's INTERNAL_BUILDERS); the
  // bare spellings stay listed so a buffer written before the rename still transpiles correctly.
  '_roll', 'roll',
  '_shape', 'shape',
  // ...and the automation lane: auto("intro") reads one by name (never a pattern of names - a
  // lane is absolute song time, so alternating lanes per cycle would mean nothing), and _auto's
  // later argument is drawn breakpoint data.
  '_auto', 'auto',
  // ...and the preset definition: an id, the plugin the state came from, then the state blob.
  // `.preset("<a b>")` itself is deliberately NOT here - its argument is always a pattern of
  // names, so it wants highlighting exactly as pianoroll("<a b>") does.
  '_preset',
  // ...and the named sample pack: an id, then the list of files it is made of. `sp("<kit kit2>")`
  // itself is a pattern of names and stays a pattern, like s().
  '_pack',
  // ...and the slice editor's markers: an id, then the positions they were drawn at.
  // `.slices("<tight loose>")` is a pattern of names like `.preset()`, so it is deliberately not
  // listed - its argument wants highlighting exactly as pianoroll("<a b>") does.
  '_slices',
  // ...and the groove definition: an id, then the drawn table. `.swing()` itself is NOT here - its
  // shape argument is a name OR a patterned subdivision, so it is judged by what it says (below).
  // setgroove() IS here (above, beside setscale): the session feel takes the same shapes .swing()
  // does - including a pattern of names - but reads them itself, so its argument stays the plain
  // string it was written as, and its second (the depth) is a number rather than a pattern.
  '_groove',
  'param', // the NAME: the first argument, and the second in the device form (see the later-argument rule below); only the final argument patterns the value
  // A place to read sample packs from - "user/repo", a URL - which a "/" would make a division.
  'samples',
  // The inline widgets whose first argument is the control's own data - steps("x . x ."),
  // sliders("0.2 0.8") - written as plain text the editor rewrites cell by cell (widget-calls.mjs).
  ...RAW_TEXT_WIDGETS,
]);
// Of those, the ones whose LATER arguments are also never patterns - a captured plugin-state blob
// (.synth("Serum 2", "<state>")), an lfo() options object, pianoroll()'s grid, roll()'s drawn
// notes, input()'s channel numbers (a hardware channel is wiring, not something that can vary per
// step). param() is excluded: its second argument is the value pattern.
const NAME_ONLY_CALLS = new Set(['samples', 'synth', 'fx', 'lfo', 'pianoroll', '_arrange', '_roll', 'roll', '_shape', 'shape', '_auto', 'auto', '_preset', '_pack', '_slices', '_groove', 'setgroove', 'character', 'midicc', 'midikeys', 'osc', 'input', 'copy', 'pcopy']);

// Callee names whose METHOD form takes a literal name while the same-named builder takes mini:
// .se("hits/stab.wav") is a plain path (a "/" would be a mini operator) and .sr("stab") a plain
// recording name, but se("'hits/stab.wav'")/sr("stab*2") are patterns. The dot before the callee
// is what tells the two apart. .s() is NOT here: a pack name is a valid one-atom mini pattern,
// so the method form takes patterns too (note("c e g").s("<bd sd>")) and Sig#_asSampler samples
// the wrapped argument per onset.
const METHOD_NAME_ARG_CALLS = new Set(['se', 'sr']);

// Is a string literal here used as a mini-notation pattern (vs a plugin/scale/param-name lookup)?
// Truthy for a pattern: `true`, or the mini mode it parses in - `'speech'` for say()'s text,
// `'divisions'` for .slices(), where "1/4" is a division label rather than 1 slowed by 4.
// `before` is the code up to the opening quote, `after` the code from just past the closing quote.
// In argument position the default is "pattern" (mini notation is what a string in a pattern
// expression means) and NAME_ARG_CALLS is what pulls a literal back out:
//   - a first argument, to a builder or a chain method - n("0 1"), .speed("2 1"), choose("1", "-1"),
//     including the option in a [option, weight] pair
//   - a later argument - .param("Filter Freq", "0.2 0.8") - unless the call is name-only
//   - a string that immediately chains a method (`"0 0.5 1".gte(0.5)`)
// OUTSIDE argument position the default flips to conservative: a bare literal (`const p = "…"`)
// is left alone, since there's no callee to check and it may well be a name held in a variable.
// The three `before` patterns below are all anchored to its END, but a regex search still tries
// every start position - so testing them against the whole prefix costs a scan of the entire
// buffer PER LITERAL, which on a patch carrying captured plugin state is tens of milliseconds an
// eval, taken out of the scheduler's 150ms lookahead. This returns the shortest suffix of
// `before` that can still contain any of their matches, which makes the cost proportional to the
// code around the literal instead of to the buffer.
//
// It's a superset of every match, not a guess: each pattern's match either contains an unmatched
// `(` - which, since nothing but whitespace, `[`, `,` or non-paren filler may follow it, is
// necessarily the LAST paren in `before` - or contains no paren at all and sits at the very end.
// So cutting at the last paren keeps them all. The cut then extends left over whitespace and an
// identifier, since the callee name is part of two of the matches, and stopping on a non-word
// character leaves the window starting on a real word boundary, so `\b` still means what it did.
function tailWindow(before) {
  let i = before.length;
  while (i > 0 && before[i - 1] !== '(' && before[i - 1] !== ')') i--;
  if (i === 0) {
    // No paren at all, so the two patterns that need one can't match either way; only the
    // later-argument comma test survives, and it's made of nothing but `,`, `[` and whitespace.
    let j = before.length;
    while (j > 0 && /[\s[,]/.test(before[j - 1])) j--;
    return before.slice(j);
  }
  i--; // include the paren itself
  while (i > 0 && /\s/.test(before[i - 1])) i--;
  while (i > 0 && /[\w$]/.test(before[i - 1])) i--;
  return before.slice(i);
}

export function isPatternPosition(before, after, text = '') {
  // Guard: the literal must be a COMPLETE argument/expression - immediately closed by ) , ; ] }
  // or end of input, or chaining a method (`"0 1".fast(2)`). If an operator follows (`n("0 1" + x)`)
  // the literal is only part of a larger expression, and wrapping it in mini() would change what
  // the code computes - so leave it plain (no highlight, but sound preserved). This gate makes the
  // transpile stricter than the client's old highlight-only predicate, because a false positive now
  // affects evaluation, not just highlighting.
  const method = /^\s*\.\s*[A-Za-z_$]/.test(after);
  const complete = method || /^\s*[).,;\]}]/.test(after) || /^\s*$/.test(after);
  if (!complete) return false;
  const near = tailWindow(before); // same matches as `before`, without rescanning the buffer
  // First argument: the callee sits immediately before the open paren (an optional `[` allows the
  // option in choose(["0", 3], …)). Its name decides.
  const first = near.match(/([A-Za-z_$][\w$]*)\s*\(\s*\[?\s*$/);
  if (first) {
    // pianoroll() and lfo() each take either DRAWN DATA or a pattern of names, in the same
    // argument position, and only the names are mini notation worth tagging - as does
    // .grainshape(), which takes what lfo() takes. These are the calls whose argument is judged
    // by what it SAYS rather than by which call it is - see looksLikeNoteString /
    // looksLikeShapeData.
    if (first[1] === 'pianoroll') return !!text.trim() && !looksLikeNoteString(text);
    if (first[1] === 'lfo' || first[1] === 'grainshape') return !!text.trim() && !looksLikeShapeData(text);
    // say()'s text is mini notation read as speech (see tokenizeSpeech in mini.mjs), so it is
    // wrapped as mini(text, offset, 'speech'): parsed the way say() parses it, and highlighted.
    // Its method form, .say("hi there"), is one phrase said on every note - plain text.
    if (first[1] === 'say') {
      let j = before.length - near.length + first.index;
      while (j > 0 && /\s/.test(before[j - 1])) j--;
      return j > 0 && before[j - 1] === '.' ? false : 'speech';
    }
    if (first[1] === 'slices') return 'divisions';
    if (NAME_ARG_CALLS.has(first[1])) return false;
    // seq() with one string and nothing after it but its options is the step sequencer, whose row is
    // the control's own data as steps()'s is; seq("a", "b") is the join, its strings patterns (see
    // widget-calls' isSeqWidgetCall).
    if (first[1] === 'seq' && /^\s*(?:\)|,\s*\{)/.test(after)) return false;
    // .wet(target, value) names a device first - the comma after the literal is what says this is
    // the two-argument form. A lone .wet("<1 0>") stays the value pattern it is.
    if (first[1] === 'wet' && /^\s*,/.test(after)) return false;
    if (METHOD_NAME_ARG_CALLS.has(first[1])) {
      // Method form only: scan left from the callee (a suffix of `before` starting inside `near`)
      // over whitespace for the chaining dot; the bare builder of the same name stays a pattern.
      let j = before.length - near.length + first.index;
      while (j > 0 && /\s/.test(before[j - 1])) j--;
      if (j > 0 && before[j - 1] === '.') return false;
    }
    return true;
  }
  // Later argument: a name-only call's arguments are never patterns. Matching requires no
  // parenthesis between that callee's `(` and here, so we only reject while still inside ITS
  // argument list - a nested call (fx("Reverb").speed("1 2")) has its own first-argument rule.
  if (/,\s*\[?\s*$/.test(near)) {
    const enclosing = near.match(/\b([A-Za-z_$][\w$]*)\s*\(\s*[^()]*$/);
    if (enclosing && NAME_ONLY_CALLS.has(enclosing[1])) return false;
    // .swing(amount, shape): the shape is either a GROOVE NAME to look up or the patterned
    // subdivision it has always been, in one argument position - so it is judged by what it says,
    // the way pianoroll()'s and lfo()'s first argument is. A name has letters in it and a
    // subdivision never can (see grooveNameLike), which settles it.
    if (enclosing && enclosing[1] === 'swing') return !grooveNameLike(text);
    // param()'s device-named form puts the NAME second - .param("Serum 2", "A Warp 2 Var", 0.5) -
    // and only the final argument is ever the value pattern, so a later literal with another
    // argument after it is a name. Wrapped, it reached the engine as a Sig where a parameter
    // name belongs, which poisoned every later evaluation (found 2026-10-03).
    if (enclosing?.[1] === 'param' && /^\s*,/.test(after)) return false;
    // A tempo division as the value - .param("Sync", "1/8.") - is an option's label: as mini it is
    // 1 slowed by 8, and "1/16T" does not parse at all. Signal#_paramAt keeps it whole.
    if (enclosing?.[1] === 'param' && DIVISION_LABEL.test(text)) return false;
    return true;
  }
  if (method) return true;
  // An option a modulator patterns, written in its options object - `lfo("swell", { rate:
  // "<0.3 2>" })` - is as much a pattern as the same thing given to .rate().
  if (/[{,]\s*rate\s*:\s*$/.test(near)) return true;
  return false;
}

// Left-to-right scan collecting every string/template literal span, skipping comments so a quote
// inside `// …` or `/* … */` is never mistaken for a literal. Returns { lits, masked }: per literal
//   fullStart    index of the opening quote
//   contentStart index of the first content char (fullStart + 1) - the offset handed to mini()
//   fullEnd      index just past the closing quote
//   hasInterp    a template literal containing ${…} (its content isn't a static string - skip it)
//   quote        the opening quote character
// `comments`, every comment as { start, end, text } (text without its // or /* */ markers),
// and `masked`, the same code with every literal's CONTENT and every comment's body blanked to
// spaces (newlines kept, so every offset still lines up) - the code as syntax alone, for the
// position tests, which must not read a paren or an operator that sits inside a string.
function scanLiterals(code) {
  const out = [];
  const comments = [];
  const mask = code.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (mask[k] !== '\n') mask[k] = ' ';
  };
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i];
    const d = code[i + 1];
    if (c === '/' && d === '/') {
      const from = i;
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      comments.push({ start: from, end: i, text: code.slice(from + 2, i) });
      blank(from, i);
      continue;
    }
    if (c === '/' && d === '*') {
      const from = i;
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      comments.push({ start: from, end: Math.min(i + 2, n), text: code.slice(from + 2, i) });
      i += 2;
      blank(from, Math.min(i, n));
      continue;
    }
    if (c === '"' || c === "'") {
      const fullStart = i;
      i++;
      while (i < n && code[i] !== c && code[i] !== '\n') {
        if (code[i] === '\\') i++;
        i++;
      }
      // Only a properly closed quote is a literal; an unterminated one (newline/EOF) is left alone.
      if (code[i] === c) {
        out.push({ fullStart, contentStart: fullStart + 1, fullEnd: i + 1, hasInterp: false, quote: c });
        blank(fullStart + 1, i);
        i++;
      }
      continue;
    }
    if (c === '`') {
      const fullStart = i;
      i++;
      let hasInterp = false;
      while (i < n && code[i] !== '`') {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === '$' && code[i + 1] === '{') hasInterp = true;
        i++;
      }
      if (code[i] === '`') {
        out.push({ fullStart, contentStart: fullStart + 1, fullEnd: i + 1, hasInterp, quote: '`' });
        blank(fullStart + 1, i);
        i++;
      }
      continue;
    }
    i++;
  }
  return { lits: out, comments, masked: mask.join('') };
}
