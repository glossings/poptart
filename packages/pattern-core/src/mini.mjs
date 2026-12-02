// A small, self-contained mini-notation parser/interpreter, with no outside pattern library and
// no outside event object model (see ARCHITECTURE.md). It supports the common, high-value subset
// of mini-notation:
//
//   "0 2 3"        sequence (each token gets an equal slice of the cycle)
//   "~"            rest (no event for that slice)
//   "[a b]"        bracketed sub-sequence, occupying one slice of its parent
//   "[a,b]"        stack: layers play simultaneously, each spanning the full bracket
//   "<a b c>"      alternation: one item per cycle (cycles through on each absolute cycle)
//   "a*3"          fast: repeat 3 times within this slice. The rate may itself be a pattern:
//                  "a*<2 3>" alternates it per cycle, and "a*[1 2]" changes it WITHIN the cycle -
//                  each rate step becomes a window playing the sped-up pattern's own slice of the
//                  cycle (only onsets landing inside the window sound).
//   "a/2"          slow: stretch over 2 cycles (only 1/2 of it shows up per cycle). Patterned
//                  rates work here too ("a/<1 2>", "a/[1 2]").
//   "a!3"          replicate: 3 separate onsets, each getting a normal-width slice
//   "a@3"          weight: one onset, 3x the width of a normal slice
//   "a _ _"        elongate: "_" extends the previous step (one onset over 3 slices - a tie,
//                  not a retrigger). Inside "<...>" it holds the previous item across cycles.
//   "1.e(3,8)"     euclidean rhythm: 3 pulses over 8 steps, laid out by the Bjorklund algorithm
//                  (see euclidHits), optionally "1.e(3,8,2)": turned 2 steps later round the cycle.
//                  Written as a "value.method(...)" postfix (euclid on sample "bd" is "bd.e(3,8)"),
//                  which keeps plain "name(...)" free for function calls and leaves room for more
//                  methods later. LEGATO: each hit sustains until the next onset (so "1.e(3,8)" is
//                  dotted-8th, dotted-8th, 8th - not three clipped gates). The value can be any
//                  node - "i(0,5).e(5,8)" (a random note that re-rolls per hit), "[a b].e(3,8)",
//                  "<0.5 [1 2]>.e(7,16)" - and the euclid contributes the RHYTHM while the value
//                  pattern keeps its own timeline over the whole cycle and MIXES its triggers in
//                  (every overlap of a hit with an item step is one event). It is never squeezed
//                  into each hit. So "<0.5 [1 2]>.e(7,16)" plays 0.5 across a cycle, then 1 until
//                  the item turns over halfway through the next, which retriggers as 2: eight
//                  events for seven hits. A rest overlaps as silence; a "," stack overlaps as
//                  every layer at once (a chord).
//                  The ARGUMENTS are patterns too, resolved to one number per cycle, so
//                  "1.e(7,16,<0 1>)" rotates every other cycle and "1.e(<3 5>,8)" alternates the
//                  pulse count. A rest as an argument ("1.e(<3 ~>,8)") is a silent cycle.
//   "<a b>:x"      field suffix on a group: distributes onto every atom inside, so
//                  "<18 16>:3" is exactly "<18:3 16:3>" (pairs with .as("n:clip") etc.). It chains
//                  with the other postfix operators in either order: "<a b>*4:x" is "<a b>:x*4".
//   "x:<a b>"      ...and the mirror of it, a patterned FIELD on a name: "breaks:<27 24>" is
//                  exactly "<breaks:27 breaks:24>", so s("breaks:<27 24>") alternates the file
//                  the way s("breaks").i("<27 24>") does. The group's structure is the step's -
//                  "bd:[0 1]" is two events - and the name rides onto each of its atoms.
//   "a?"  "a?0.3"  degrade: drop this event with 50% (bare) or the given probability. The coin
//                  flip is deterministic per cycle+onset (see rng), so the scheduler and the
//                  editor's highlighter agree and a bar replays identically.
//   "a | b | c"    random choice: pick one of the `|`-separated alternatives each cycle (uniform,
//                  deterministic per cycle). Works at top level and inside "[...]", so
//                  "<0 1 [2 | 3]>" alternates 0, 1, then a coin-flip between 2 and 3.
//   "( ... )"      expression: a value computed per cycle from `+ - * /`, parentheses, and the
//                  functions below. `*`/`/` are arithmetic *only* inside "(...)"; everywhere else
//                  they still mean fast/slow. Put a space before a "-" ("3 - 1", not "3-1"), since
//                  "-" is also an atom character (negative literals, hyphenated names). Example:
//                  "<1 2 (3 + i(4,5))>". A NOTE NAME counts as its MIDI number here, so
//                  "(c2 + 12)" transposes to c3; anything that is neither a number nor a note name
//                  passes through untouched ("(bd + 1)" is "bd").
//   "r r(a) r(a,b)"  random float in [0,1] / [0,a] / [a,b]. Bare "r" works as a step of its own.
//   "i(a) i(a,b)"    random integer, inclusive of both ends: i(0,12) can return 0..12.
//   "p p(a) p(a,b)"  perlin-ish drift: smoothstep value-noise that changes gradually across cycles
//                  (default wavelength 4 cycles), unlike the white-noise "r". Bare "p" is p(0,1).
//   "round/floor/ceil(x)"  rounding, e.g. "(floor(r*12))". Notes are already rounded for MIDI by
//                  the scheduler; these matter for sample indices and explicit floor-vs-round.
//                  r/i/p/round/floor/ceil are reserved names - they can't be used as atoms.
//   "'a b/c.wav'"  quoted atom: one literal value, whatever it contains. Quoting suspends the
//                  tokenizer's operator reading, which is what lets a name hold a "/" (otherwise
//                  slow), a space (otherwise the sequence separator), a leading "-", or a ".wav"
//                  that would otherwise read as a value method. Exists for se()/sr()'s exact file
//                  paths, but works in any mini string. Postfix operators still apply OUTSIDE the
//                  quotes: "'a.wav'*2", "['a.wav' 'b.wav']", "'a.wav'.e(3,8)".
//
// All randomness is DETERMINISTIC per (cycle, source-character-offset): the scheduler and the
// editor's highlighter query getStepsForCycle independently and must agree, and a bar replays
// identically each time it comes round. So "random" means random-per-cycle-but-reproducible, and
// two `r`s in one pattern decorrelate because they sit at different character offsets.
//
// NOT supported yet (will throw a clear parse error rather than silently doing the wrong
// thing): polymeter `{a b, c d}` and dot-groups `a . b c`.
//
// The whole interpreter works in terms of one function: getStepsForCycle(ast, cycleNumber),
// which returns this cycle's flat step list as plain objects.
//
// The dependencies are two of our own dependency-free files: frac.mjs for exact rational time (so a
// fractional onset draws the same coin however its float was computed - see rngAtPos below), and
// notes.mjs for reading a note name as a number, which is what lets "(c2 + 12)" transpose.
import { Frac } from './frac.mjs';
import { noteToMidi } from './notes.mjs';

/**
 * A sync option's label (`1/8.`, `1/16T`, `1/4`, `1 bar`, `4 bars`). As mini notation "1/8." is 1
 * slowed by 8 and "1/16T" does not parse, so .param() and the location transpile keep one whole.
 */
export const DIVISION_LABEL = /^\s*(\d+\/\d+[.Tt]?|\d+\s+bars?)\s*$/;

// `offset` shifts every source span (`loc`/`subLocs`, derived from token positions) by a fixed
// amount, so the atom spans a step reports resolve against the ORIGINAL document rather than the
// bare mini string - this is how playback highlighting places an atom inside a `n("…")` literal
// sitting anywhere in the editor buffer (see web-app's location transpile). Only the highlight
// spans move; decorrelating seeds (`?`/`|`, r/i/p) stay string-relative and untouched, so a
// pattern degrades/chooses identically no matter where in the buffer it lives.
//
// A string that does not parse throws with `poptartSpan` on the error - the buffer span to point
// at (the token it stopped on where that is known, the whole string where not) - whenever it has
// an offset to place it by, which every string the location transpile wrapped does.
export function parseMini(str, offset = 0, { speech = false, divisions = false } = {}) {
  try {
    const tokens = speech ? tokenizeSpeech(str) : tokenize(str, { divisions });
    const { node, rest } = parseLayers(tokens, /* stopType */ null);
    if (rest.length > 0) {
      throw miniError(`[mini] unexpected token "${rest[0].text}" while parsing "${str}"`, rest[0]);
    }
    if (offset) offsetLocs(node, offset);
    return node;
  } catch (err) {
    if (offset > 0 && err && typeof err === 'object' && !err.poptartSpan) {
      err.poptartSpan = Number.isInteger(err.miniAt)
        ? [offset + err.miniAt, offset + err.miniAt + Math.max(1, err.miniLen ?? 1)]
        : [offset, offset + String(str).length];
    }
    throw err;
  }
}

// A parse error that knows the token it stopped on, so the editor can mark that token.
function miniError(message, tok) {
  const err = new Error(message);
  if (tok && Number.isInteger(tok.start)) {
    err.miniAt = tok.start;
    err.miniLen = (tok.end ?? tok.start + 1) - tok.start;
  }
  return err;
}

// Shifts every `loc` in the AST by `offset`, in place. Walks the same child shapes as spanOf.
// Leaves seed fields alone - only `.loc` (the highlight span) moves.
function offsetLocs(node, offset) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.loc)) node.loc = [node.loc[0] + offset, node.loc[1] + offset];
  if (node.items) for (const it of node.items) offsetLocs(it.node, offset);
  if (node.item) offsetLocs(node.item, offset);
  if (node.a) offsetLocs(node.a, offset);
  if (node.b) offsetLocs(node.b, offset);
  if (node.args) for (const a of node.args) offsetLocs(a, offset);
  // Pattern-valued fast/slow rates and euclid counts carry their own sub-AST (loc spans to
  // highlight the rate/count); a literal one is a plain number, with no spans to move.
  if (node.amount && typeof node.amount === 'object') offsetLocs(node.amount, offset);
  for (const key of ['pulses', 'steps', 'rotation']) {
    if (node[key] && typeof node[key] === 'object') offsetLocs(node[key], offset);
  }
}

// The source spans to highlight for one emitted step, newest convention first: an explicit
// accumulated `locs` set (unioned across pattern merges - see signal.mjs _binop), else an arith
// step's live `subLocs`, else the single atom `loc`. Empty when the step has no source span (a
// computed/continuous value). Shared by the server's highlight-grid builder and any step consumer.
export function stepLocs(step) {
  if (step.locs && step.locs.length) return step.locs;
  if (step.subLocs && step.subLocs.length) return step.subLocs;
  return step.loc ? [step.loc] : [];
}

// Highlighting has one rule: an event carries the source spans of everything that made it - its own
// atoms, then those of every pattern read to make it (an operand, an argument, the pick of a
// selector). A function reads a pattern argument where an event lands with readEvent (signal.mjs),
// which hands back the spans along with the value, and joins them onto the event it shapes here.
// joinLocs and withLocs are the only places spans are combined. Each source is a step, an event
// ({ value, locs }), a list of spans, or nothing.
export function joinLocs(...sources) {
  const out = [];
  for (const src of sources) {
    if (!src) continue;
    for (const loc of Array.isArray(src) ? src : stepLocs(src)) out.push(loc);
  }
  return out;
}

// `step` with the spans of `sources` joined after its own - the same step when they add none.
export function withLocs(step, ...sources) {
  const extra = joinLocs(...sources);
  if (!extra.length) return step;
  return { ...step, locs: [...stepLocs(step), ...extra] };
}

/**
 * Returns this cycle's steps as `[{ start, end, value, loc, cont? }]`, fractions of a cycle.
 * `value` is `null` for rests. `loc` is the `[startChar, endChar)` range of the atom this step
 * came from, within the original pattern string - the editor uses it to highlight the atom
 * that's currently playing.
 *
 * Two extensions for held events (from "_" / "@" inside "<...>", and from "/"): a step's `end`
 * may exceed 1 (the event rings into following cycles), and those following cycles report the
 * still-sounding part as a step with `cont: true` - same value/loc, but NOT a new onset. The
 * scheduler must skip `cont` steps when triggering; samplers/highlighters treat them normally.
 *
 * Arithmetic steps (from "(...)" expressions) may also carry `subLocs`: the `[start, end)` spans of
 * the sub-pattern(s) currently selecting inside the expression (an "<...>" pick, a sequence
 * element). When present, a highlighter should light those instead of `loc` - so "(4 + <3 0>)"
 * lights just the live "3"/"0" rather than the whole expression. Absent when no operand selects.
 */
export function getStepsForCycle(ast, cycleNumber) {
  return astToSteps(ast, cycleNumber);
}

/**
 * How many steps a cycle of mini-notation has, the way a stepwise function (Sig#pace) counts them:
 * a sequence is the sum of its steps' weights ("a b c" is 3, "a@3 b" and "a!3 b" are 4), a stack
 * the least common multiple of its layers ("a b, c d e" is 6), and anything else at the top -
 * one value, a "<...>" alternation, a "[...]" group - one step. A random choice between sequences
 * ("a | b c") has no one count, and is null.
 */
export function miniStepCount(node) {
  if (!node) return null;
  if (node.type === 'seq') {
    const total = node.items.reduce((sum, it) => sum + (it.weight ?? 1), 0);
    return total > 0 ? total : null;
  }
  if (node.type === 'stack') {
    const counts = node.items.map((it) => miniStepCount(it.node));
    if (counts.some((c) => c == null)) return null;
    return counts.reduce((a, b) => lcmOf(a, b));
  }
  if (node.type === 'choice') return null;
  return 1;
}

// The least common multiple of two step counts; for a count that isn't whole, the larger of the two.
function lcmOf(a, b) {
  if (!Number.isInteger(a) || !Number.isInteger(b)) return Math.max(a, b);
  const gcd = (x, y) => (y ? gcd(y, x % y) : x);
  return (a / gcd(a, b)) * b;
}

// Time-warps a step grid by factor `f` (the result at cycle-position P reads the source at P*f) -
// the engine of Sig .fast()/.slow(), and reused by the client's playback highlighter so its
// timing matches the scheduler's. Each result cycle scans the source cycles it covers and maps
// every source onset back into result time. A NEGATIVE f flips each mapped interval (the source
// onset lands at the result interval's end), so result time walks the source backwards - reverse
// playback, cycles included. An onset whose mapped start falls in an earlier result cycle is
// reported as a `cont` tail, like a tie or an echo tail; scanning one source cycle beyond the
// covered span catches tails up to a source cycle long (echo's bounded-lookback convention).
const WARP_EPS = 1e-9;
export function warpSteps(baseStepsForCycle, f) {
  if (!baseStepsForCycle) return null;
  return (cycle) => {
    const lo = Math.min(cycle * f, (cycle + 1) * f);
    const hi = Math.max(cycle * f, (cycle + 1) * f);
    const out = [];
    for (let src = Math.floor(lo) - 1; src < Math.ceil(hi) + 1; src++) {
      for (const s of baseStepsForCycle(src)) {
        if (s.value == null || s.cont) continue;
        const a = (src + s.start) / f;
        const b = (src + s.end) / f;
        const start = Math.min(a, b) - cycle;
        const end = Math.max(a, b) - cycle;
        // The cycle's edges take the same tolerance every other grid here does. A source onset is
        // a sum of float step widths - the seventh of twelve steps starts at 0.49999999999999994,
        // not 0.5 - so slowed by 2 it maps a hair BEFORE cycle 1 rather than onto it. Read
        // exactly, that made it a last-instant onset of cycle 0 and a `cont` tail in cycle 1:
        // no onset at the downbeat, and a rate window (which ends before its edge) lost the note
        // outright. Within the tolerance it is the next cycle's onset at 0 - and a note that ENDS
        // a hair past the boundary leaves no sliver of a tail in the cycle after.
        if (end <= WARP_EPS || start >= 1 - WARP_EPS) continue;
        if (start < -WARP_EPS) out.push({ ...s, start: 0, end, cont: true });
        else out.push({ ...s, start: Math.max(0, start), end });
      }
    }
    return out.sort((a, b) => a.start - b.start);
  };
}

// ---------------------------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------------------------

const SINGLE_CHAR_TOKENS = new Set(['[', ']', '<', '>', '(', ')', ',', '*', '/', '!', '@', '~', '|', '?', '+']);

// Function names usable in "(...)" expressions and as bare/`name(...)` steps. Reserved: these
// never parse as plain atoms. NULLARY ones (r, p) may also appear bare, with no argument list.
const FUNCTIONS = new Set(['r', 'i', 'p', 'round', 'floor', 'ceil']);
const NULLARY = new Set(['r', 'p']);
// atoms: note names, numbers, words, sample names - anything not whitespace/punctuation above
const ATOM_RE = /^[A-Za-z0-9#.\-_:]+/;
// The operators whose amount follows them glued ("*4", "!2", "@3", "?0.5").
const POSTFIX_OPS = new Set(['*', '/', '!', '@', '?']);

// A quoted atom - 'kick 01.wav' - is one literal value whatever it contains. Quoting is about
// LEXING, not typing: it suspends every operator the tokenizer would otherwise find inside the
// text, which is the only way to name a file whose path has a "/" (the slow operator), a space
// (the sequence separator), or a leading "-". Nothing else changes - a quoted atom is an ordinary
// atom to the rest of the parser, so "'a.wav'*2" and "['a.wav' 'b.wav']" work as they read.
// Single quotes only: mini strings are written inside JS double quotes or backticks.
function readQuoted(str, i) {
  const close = str.indexOf("'", i + 1);
  if (close < 0) throw miniError(`[mini] unterminated '...' quoted name in "${str}"`, { start: i, end: i + 1 });
  return { text: str.slice(i + 1, close), end: close + 1 };
}

// `divisions`: a division label ("1/4", "1/8.", "1/16t", "2 bars") is one atom, as if quoted -
// what `.slices("<1/4 1/8>")` means, where "1/4" read as mini would be 1 slowed by 4.
const DIVISION_ATOM_RE = /^(\d+\/\d+[.Tt]?|\d+\s+bars?)(?![\w./])/;

function tokenize(str, { divisions = false } = {}) {
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const div = divisions ? DIVISION_ATOM_RE.exec(str.slice(i)) : null;
    if (div) {
      tokens.push({ type: 'quoted', text: div[0], start: i, end: i + div[0].length });
      i += div[0].length;
      continue;
    }
    if (ch === "'") {
      const q = readQuoted(str, i);
      tokens.push({ type: 'quoted', text: q.text, start: i, end: q.end });
      i = q.end;
      continue;
    }
    if (SINGLE_CHAR_TOKENS.has(ch)) {
      tokens.push({ type: ch, text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === '{' || ch === '}') {
      throw miniError(`[mini] "${ch}" (polymeter) is not supported yet, in "${str}"`, { start: i, end: i + 1 });
    }
    const m = ATOM_RE.exec(str.slice(i));
    if (!m) {
      throw miniError(`[mini] unexpected character "${ch}" in "${str}"`, { start: i, end: i + 1 });
    }
    // ":x" is a postfix operator like "*" and "!", chaining with them in any order: on a bare word
    // it is simply part of the word ("bd:3"), and after anything else it is a field suffix the
    // parser distributes onto every atom of what it follows - a group ("<18 16>:3") or an operator
    // and its amount ("<F1 F2>*4:minor", where the amount itself can hold no ":").
    const prev = tokens[tokens.length - 1];
    const glued = prev && prev.end === i;
    const isSuffix = m[0][0] === ':' && glued && (prev.type === '>' || prev.type === ']' || prev.type === ')');
    const colon = m[0].indexOf(':');
    if (!isSuffix && colon > 0 && glued && POSTFIX_OPS.has(prev.type)) {
      tokens.push({ type: 'atom', text: m[0].slice(0, colon), start: i, end: i + colon });
      tokens.push({ type: 'suffix', text: m[0].slice(colon), start: i + colon, end: i + m[0].length });
    } else {
      tokens.push({ type: isSuffix ? 'suffix' : 'atom', text: m[0], start: i, end: i + m[0].length });
    }
    i += m[0].length;
  }
  return tokens;
}

// Speech mode (say()'s text): the same structure, read out of prose. Every word is a literal (a
// quoted atom, so "i", "r" and "p" are words rather than functions and a "." is never a method),
// and the characters prose uses for punctuation stay part of the word they touch:
//   - "'" is an apostrophe ("i'm"), not a quote.
//   - "," inside or at the end of a word is a comma ("hey, you"); only one starting a token - after
//     a space or a bracket, "[hi , bye]" - stacks.
//   - "* / ! ? @" are operators only with their operand glued on - "hi@3", "hey*2", "go*<2 3>",
//     "ok?0.3", "yeah!3" - so "ok?" is a question and "and/or" one word. (Bare "a?" is therefore
//     never the 50% drop it is in mini: write "a?0.5".)
//   - "( )" belong to the word too ("(laughs)"), except in a glued function call - "i(1,10)" says a
//     random number - and a euclid, "hi.e(3,8)" / "[a b].e(3,8)", whose parentheses read as mini.
//   - "+", ":", "#", "&", accents and anything else that is not whitespace are word characters.
// Kept as structure: "~" rests, "[ ]", "< >", "|", and "_" standing alone as a tie.
const SPEECH_STRUCTURE = new Set(['[', ']', '<', '>', '~', '|']);
const SPEECH_OPS = new Set(['*', '/', '!', '?', '@']);
const SPEECH_CALL_RE = /^(r|i|p|round|floor|ceil)\(/;

function tokenizeSpeech(str) {
  const tokens = [];
  const n = str.length;
  const opAt = (k) => SPEECH_OPS.has(str[k]) && /^(\d|\.\d|[<[])/.test(str.slice(k + 1));
  // The mini tokens of a parenthesized span starting at `open`, at their offsets in `str`.
  const parens = (open) => {
    let depth = 0;
    for (let k = open; k < n; k++) {
      if (str[k] === '(') depth++;
      else if (str[k] === ')' && --depth === 0) {
        for (const t of tokenize(str.slice(open, k + 1))) tokens.push({ ...t, start: t.start + open, end: t.end + open });
        return k + 1;
      }
    }
    throw new Error(`[mini] unclosed "(" in "${str}"`);
  };
  let i = 0;
  while (i < n) {
    const ch = str[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (SPEECH_STRUCTURE.has(ch) || ch === ',') {
      tokens.push({ type: ch, text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (opAt(i)) {
      tokens.push({ type: ch, text: ch, start: i, end: i + 1 });
      i++;
      const num = /^(\d+(\.\d+)?|\.\d+)/.exec(str.slice(i));
      if (num) {
        tokens.push({ type: 'atom', text: num[0], start: i, end: i + num[0].length });
        i += num[0].length;
      }
      continue;
    }
    if (str.startsWith('.e(', i)) {
      tokens.push({ type: 'atom', text: '.e', start: i, end: i + 2 });
      i = parens(i + 2);
      continue;
    }
    const call = SPEECH_CALL_RE.exec(str.slice(i));
    if (call) {
      tokens.push({ type: 'atom', text: call[1], start: i, end: i + call[1].length });
      i = parens(i + call[1].length);
      continue;
    }
    const start = i;
    while (i < n && !/\s/.test(str[i]) && !SPEECH_STRUCTURE.has(str[i]) && !opAt(i) && !str.startsWith('.e(', i)) i++;
    const word = str.slice(start, i);
    tokens.push(word === '_'
      ? { type: 'atom', text: '_', start, end: i }
      : { type: 'quoted', text: word, start, end: i });
  }
  return tokens;
}

// ---------------------------------------------------------------------------------------------
// Parser (recursive descent) - produces our own tiny AST:
//   { type: 'seq'|'stack'|'alt'|'choice', items: [{ weight, reps, node }] }
//   { type: 'atom', value: string }
//   { type: 'fast'|'slow', item, amount }
//   { type: 'euclid', item, pulses, steps, rotation }   pulses/steps/rotation are each a number
//                                          (a literal) or a node resolved to one per cycle
//   { type: 'degrade', item, prob, seed }
//   { type: 'func', name, args:[node], seed, loc, suffix? }   a function call (r/i/p/round/...),
//                                          evaluated to one value per cycle; args are themselves nodes
//   { type: 'arith', op, a, b }            binary +/-/*// combining two sub-patterns (structure from
//                                          the left operand, right sampled at each left step)
// ---------------------------------------------------------------------------------------------

// "_" (elongate/tie) never becomes an element of its own: it folds into the previous item's
// weight at parse time, so "a _ _" is exactly "a@3" - one onset, three slices wide. Inside
// "<...>" the widened weight instead holds the item across extra cycles (see the alt case).
function isTie(element) {
  // A quoted "'_'" is a value named "_", not a tie - quoting suspends the operator reading.
  return element.node.type === 'atom' && !element.node.quoted && element.node.value === '_';
}

function pushElement(items, element) {
  if (isTie(element)) {
    const prev = items[items.length - 1];
    if (!prev) throw new Error('[mini] "_" must follow a step to elongate');
    prev.weight += element.weight;
    return;
  }
  items.push(element);
}

// `parseEl` is the element parser: parseElement for plain mini (the default, used by "[...]",
// "<...>", and the whole pattern), or parseArithElement inside "(...)", where a sequence step may
// be an arithmetic expression like "<12 13>*4 + 5 * i(0,5)".
function parseSequence(tokens, stopTypes, parseEl = parseElement) {
  const items = [];
  while (tokens.length > 0 && !stopTypes.has(tokens[0].type) && tokens[0].type !== ',' && tokens[0].type !== '|') {
    const { element, rest } = parseEl(tokens);
    pushElement(items, element);
    tokens = rest;
  }
  return { node: { type: 'seq', items }, rest: tokens };
}

// Reads one or more sequences separated by `,` (stack: play simultaneously) and/or `|` (random
// choice: pick one per cycle), up to `stopType` (']' inside a group, or null at top level). This
// is the shared entry for "[...]" and the whole pattern, so both get stacks and choices. When the
// two mix, `,` binds tighter: "[a, b | c]" is a coin-flip between the stack "[a, b]" and "c".
function parseLayers(tokens, stopType, parseEl = parseElement) {
  const stop = stopType ? new Set([stopType]) : new Set();
  const seqs = [];
  const seps = []; // separator token before each seq after the first
  let firstBarPos = 0; // char offset of the first `|`, the choice node's decorrelating seed
  let r = parseSequence(tokens, stop, parseEl);
  seqs.push(r.node);
  tokens = r.rest;
  while (tokens[0]?.type === ',' || tokens[0]?.type === '|') {
    if (tokens[0].type === '|' && !firstBarPos) firstBarPos = tokens[0].start + 1;
    seps.push(tokens[0].type);
    tokens = tokens.slice(1);
    r = parseSequence(tokens, stop, parseEl);
    seqs.push(r.node);
    tokens = r.rest;
  }
  return { node: buildLayers(seqs, seps, firstBarPos), rest: tokens };
}

// Folds `,`/`|`-separated sequences into a node: split the run at each `|` into choice chunks,
// each chunk's `,`-joined members become a stack (or pass through if solitary), then a multi-chunk
// run wraps in a 'choice'. A single sequence returns unwrapped, so plain "a b" is unchanged.
function buildLayers(seqs, seps, seed) {
  const toStack = (layers) =>
    layers.length === 1 ? layers[0] : { type: 'stack', items: layers.map((n) => ({ weight: 1, reps: 1, node: n })) };
  const chunks = [[seqs[0]]];
  for (let i = 0; i < seps.length; i++) {
    if (seps[i] === '|') chunks.push([seqs[i + 1]]);
    else chunks[chunks.length - 1].push(seqs[i + 1]);
  }
  if (chunks.length === 1) return toStack(chunks[0]);
  return { type: 'choice', seed, items: chunks.map((c) => ({ weight: 1, reps: 1, node: toStack(c) })) };
}

function parseGroup(tokens) {
  // tokens[0] is '['
  const { node, rest } = parseLayers(tokens.slice(1), ']');
  if (rest[0]?.type !== ']') throw miniError('[mini] expected closing "]"', tokens[0]);
  return { node, rest: rest.slice(1), end: rest[0].end };
}

// "(...)" is a grouped sub-pattern, like "[...]", but its steps may be arithmetic expressions -
// "full mini notation" plus "+ - * /". It occupies one slot in its parent. `*`/`/` glued onto a
// value stay fast/slow (parseElement handles that); spaced, they are multiply/divide.
function parseParenGroup(tokens) {
  // tokens[0] is '('
  const { node, rest } = parseLayers(tokens.slice(1), ')', parseArithElement);
  if (rest[0]?.type !== ')') throw miniError('[mini] expected ")" to close "(...)"', tokens[0]);
  return { node, rest: rest.slice(1), end: rest[0].end };
}

function parseAngle(tokens) {
  // tokens[0] is '<'
  const open = tokens[0];
  tokens = tokens.slice(1);
  const items = [];
  while (tokens.length > 0 && tokens[0].type !== '>') {
    const { element, rest } = parseElement(tokens);
    pushElement(items, element);
    tokens = rest;
  }
  if (tokens[0]?.type !== '>') throw miniError('[mini] expected closing ">"', open);
  const end = tokens[0].end;
  tokens = tokens.slice(1);
  return { node: { type: 'alt', items, loc: [open.start, end] }, rest: tokens, end };
}

// Parses one element - a base value plus its glued postfix operators. `arith` is true inside
// "(...)", where a spaced "*"/"/" is an arithmetic operator (handled by parseMulDiv) rather than
// fast/slow, so here we only consume "*"/"/" as fast/slow when they are glued to the value.
function parseElement(tokens, arith = false) {
  let node;
  let rest = tokens;
  let lastEnd = -1; // source offset just past the last consumed token - for glued-vs-spaced checks

  const t = rest[0];
  if (!t) throw new Error('[mini] unexpected end of pattern');

  if (t.type === '~') {
    node = { type: 'atom', value: null, loc: [t.start, t.end] };
    rest = rest.slice(1);
    lastEnd = t.end;
  } else if (t.type === '[') {
    const g = parseGroup(rest);
    node = g.node;
    rest = g.rest;
    lastEnd = g.end;
  } else if (t.type === '<') {
    const g = parseAngle(rest);
    node = g.node;
    rest = g.rest;
    lastEnd = g.end;
  } else if (t.type === '(') {
    // A "(" in value position opens a grouped (arithmetic) sub-pattern, e.g. "(3 + i(4,5))".
    const g = parseParenGroup(rest);
    node = g.node;
    rest = g.rest;
    lastEnd = g.end;
  } else if (t.type === 'atom' && FUNCTIONS.has(t.text)) {
    const next = rest[1];
    if (next?.type === '(' && next.start === t.end) {
      // "r(a,b)", "i(0,7)", "floor(...)": a function call standing on its own as a step.
      const c = parseCall(t.text, t.start, rest.slice(1));
      node = { type: 'func', name: t.text, args: c.args, seed: t.start, loc: [t.start, c.end] };
      rest = c.rest;
      lastEnd = c.end;
    } else if (NULLARY.has(t.text)) {
      // bare "r" / "p"
      node = { type: 'func', name: t.text, args: [], seed: t.start, loc: [t.start, t.end] };
      rest = rest.slice(1);
      lastEnd = t.end;
    } else {
      throw miniError(`[mini] "${t.text}" needs arguments, e.g. ${t.text}(0,7)`, t);
    }
  } else if (t.type === 'quoted') {
    // `quoted` marks it as a literal for the two places that read INTO an atom's text: the "_"
    // tie and the `value.method(...)` split. 'kick.wav' must stay a filename, not `kick` with a
    // ".wav" method on it.
    node = { type: 'atom', value: t.text, quoted: true, loc: [t.start, t.end] };
    rest = rest.slice(1);
    lastEnd = t.end;
  } else if (t.type === 'atom' && t.text.length > 1 && t.text.endsWith(':')
      && (rest[1]?.type === '<' || rest[1]?.type === '[') && rest[1].start === t.end) {
    // "breaks:<27 24>" - a name with a PATTERNED field, the mirror of "<27 24>:3". The atom runs
    // up to and including the colon and the group is glued to it, so the group's own structure is
    // this step's and the name is distributed onto every atom inside it.
    const g = rest[1].type === '<' ? parseAngle(rest.slice(1)) : parseGroup(rest.slice(1));
    node = prependFieldPrefix(g.node, t.text);
    rest = g.rest;
    lastEnd = g.end;
  } else if (t.type === 'atom') {
    node = { type: 'atom', value: t.text, loc: [t.start, t.end] };
    rest = rest.slice(1);
    lastEnd = t.end;
  } else {
    throw miniError(`[mini] unexpected token "${t.text}"`, t);
  }

  let weight = 1;
  let reps = 1;

  // postfix operators, chainable (e.g. "a*2!3")
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const op = rest[0];
    if (!op) break;

    if (op.type === '*' || op.type === '/') {
      // Glued "*"/"/" is fast/slow. Inside an arithmetic context ("(...)"), a spaced "*"/"/" is
      // instead multiply/divide - leave it for parseMulDiv by breaking out here.
      if (arith && op.start !== lastEnd) break;
      const amountTok = rest[1];
      let amount;
      if (amountTok?.type === 'atom' && !Number.isNaN(Number(amountTok.text))) {
        amount = Number(amountTok.text);
        rest = rest.slice(2);
        lastEnd = amountTok.end;
      } else if (amountTok?.type === '<' || amountTok?.type === '[') {
        // Pattern-valued rate: "a*<2 3>" alternates the rate per cycle; "a*[1 2]" changes it
        // within the cycle, each rate step becoming a window of the sped/slowed pattern (see
        // rateWindows).
        const parsed = amountTok.type === '<' ? parseAngle(rest.slice(1)) : parseGroup(rest.slice(1));
        amount = parsed.node;
        rest = parsed.rest;
        lastEnd = parsed.end;
      } else {
        throw miniError(`[mini] "${op.type}" must be followed by a number or a pattern like <2 3> or [1 2]`, op);
      }
      node = { type: op.type === '*' ? 'fast' : 'slow', item: node, amount };
      continue;
    }

    if (op.type === 'suffix') {
      node = appendFieldSuffix(node, op.text);
      rest = rest.slice(1);
      lastEnd = op.end;
      continue;
    }

    if (op.type === '!') {
      const amountTok = rest[1];
      const amount = amountTok && amountTok.type === 'atom' && !Number.isNaN(Number(amountTok.text)) ? Number(amountTok.text) : 2;
      reps *= amount;
      weight *= amount;
      const consumed = amountTok && !Number.isNaN(Number(amountTok?.text));
      rest = rest.slice(consumed ? 2 : 1);
      lastEnd = consumed ? amountTok.end : op.end;
      continue;
    }

    if (op.type === '@') {
      const amountTok = rest[1];
      if (!amountTok || Number.isNaN(Number(amountTok.text))) {
        throw miniError('[mini] "@" must be followed by a number', op);
      }
      weight *= Number(amountTok.text);
      rest = rest.slice(2);
      lastEnd = amountTok.end;
      continue;
    }

    if (op.type === '?') {
      // "a?" is a 50% drop; "a?0.3" a 30% drop. The probability must sit right up against the
      // "?" (no space) to count - "a? 3" is a degrade followed by a separate step "3". The "?"'s
      // own char offset seeds the coin flip so sibling "?"s in one pattern don't flip in lockstep.
      const probTok = rest[1];
      const adjacent = probTok && probTok.type === 'atom' && probTok.start === op.end && !Number.isNaN(Number(probTok.text));
      const prob = adjacent ? Number(probTok.text) : 0.5;
      node = { type: 'degrade', item: node, prob, seed: op.start };
      rest = rest.slice(adjacent ? 2 : 1);
      lastEnd = adjacent ? probTok.end : op.end;
      continue;
    }

    // Euclid method: "value.e(pulses,steps[,rot])". The item can be ANY node - a bare atom, an
    // expression, or a group - so "i(0,5).e(5,8)" and "[a b].e(3,8)" both work. Two glued spellings
    // reach here depending on where the "." lands relative to ATOM_RE:
    //  - the ".e" swallowed into the value's own atom token ("1.e(...)", "bd.e(...)") - seen below
    //    as an atom whose text ends in ".e", immediately followed by "(";
    //  - a standalone ".e" token after a ")"/"]"/">" ("i(0,5).e(...)") - seen here as an atom token.
    // The "." keeps the marker unambiguous against a sample whose name ends in the method letters
    // (euclid on "snare" is "snare.e(3,8)", never the ambiguous "snaree(3,8)"), and leaves room for
    // ".rev"/".fast"/... later. A NON-glued "(" or ".e" is a separate element, so we break.
    if (op.type === 'atom' && /^\.[a-z]+$/.test(op.text)) {
      if (op.start !== lastEnd) break; // spaced ".e" -> not a method on this node
      const paren = rest[1];
      if (!(paren?.type === '(' && paren.start === op.end)) break; // ".e" with no "(args)" after it
      if (op.text !== '.e') throw new Error(`[mini] unknown method "${op.text}(...)" - only ".e" (euclid) exists so far`);
      const { pulses, steps, rotation, rest: r2, end } = parseEuclidArgs(rest.slice(1));
      node = { type: 'euclid', item: node, pulses, steps, rotation };
      rest = r2;
      lastEnd = end;
      continue;
    }

    if (op.type === '(') {
      if (op.start !== lastEnd) break; // spaced "(" -> a separate expression element
      // A quoted name is never split on its dots - 'kick.wav' is a filename, not `kick` with a
      // ".wav" method. Write the euclid outside the quotes instead: 'kick.wav'.e(3,8).
      const m = node.type === 'atom' && !node.quoted && typeof node.value === 'string' ? /^(.+)\.([a-z]+)$/.exec(node.value) : null;
      if (!m) {
        throw new Error(`[mini] "(...)" after "${node.value ?? '...'}" - a value method is written value.method(...), e.g. 1.e(3,8) for euclid`);
      }
      const [, base, name] = m;
      if (name !== 'e') {
        throw new Error(`[mini] unknown method ".${name}(...)" on "${base}" - only ".e" (euclid) exists so far`);
      }
      const { pulses, steps, rotation, rest: r2, end } = parseEuclidArgs(rest);
      // The ".e" was swallowed into the atom's token, so its `loc` covers it too ("1.e"). Trim the
      // span back to the value itself: what plays - and so what lights up while it plays - is the
      // "1", not the method spelling that placed it.
      const item = { ...node, value: base, loc: node.loc ? [node.loc[0], node.loc[0] + base.length] : node.loc };
      node = { type: 'euclid', item, pulses, steps, rotation };
      rest = r2;
      lastEnd = end;
      continue;
    }

    break;
  }

  return { element: { weight, reps, node }, rest, end: lastEnd };
}

// Parses a euclid argument list "(pulses,steps[,rotation])". tokens[0] is "(". Each argument is a
// full arithmetic expression, exactly like a function call's (parseCall) - so "<3 5>", "i(2,5)" or
// "(2 + <0 1>)" are all legal rhythm arguments, resolved to one number per cycle at eval time
// (euclidArg). A literal number folds to a number here, which is what the AST used to carry
// everywhere and what bjorklund wants in the common case.
function parseEuclidArgs(tokens) {
  let rest = tokens.slice(1);
  const args = [];
  if (rest[0]?.type !== ')') {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const r = parseArithExpr(rest);
      args.push(foldNumericNode(r.node));
      rest = r.rest;
      if (rest[0]?.type === ',') {
        rest = rest.slice(1);
        continue;
      }
      break;
    }
  }
  if (rest[0]?.type !== ')') {
    throw new Error(`[mini] expected "," or ")" in euclid "(...)", got "${rest[0]?.text ?? 'end of pattern'}" - arguments are comma-separated, e.g. 1.e(3,8)`);
  }
  const end = rest[0].end;
  rest = rest.slice(1); // consume ')'
  const [pulses, steps, rotation = 0] = args;
  if (pulses === undefined || steps === undefined) {
    throw new Error('[mini] euclid "(...)" needs at least (pulses,steps)');
  }
  return { pulses, steps, rotation, rest, end };
}

// A node that is just a literal number, as that number; otherwise the node untouched.
function foldNumericNode(node) {
  if (node.type !== 'atom' || node.quoted || node.value == null) return node;
  const n = Number(node.value);
  return Number.isNaN(n) ? node : n;
}

// The two directions a field can be distributed over a group. A SUFFIX comes from "<18 16>:3",
// which parses as "<18:3 16:3>"; a PREFIX from "breaks:<27 24>", which parses as
// "<breaks:27 breaks:24>". Rests pass through untouched either way (a rest with a field on it is
// still a rest); ties ("_") never survive parsing as atoms, so every atom here is a real value.
function appendFieldSuffix(node, suffix) {
  if (node.type === 'atom') {
    return node.value == null ? node : { ...node, value: node.value + suffix };
  }
  if (node.type === 'func') {
    return { ...node, suffix: (node.suffix ?? '') + suffix };
  }
  if (node.type === 'arith') {
    return { ...node, a: appendFieldSuffix(node.a, suffix), b: appendFieldSuffix(node.b, suffix) };
  }
  if (node.items) {
    return { ...node, items: node.items.map((it) => ({ ...it, node: appendFieldSuffix(it.node, suffix) })) };
  }
  if (node.item) {
    return { ...node, item: appendFieldSuffix(node.item, suffix) };
  }
  return node;
}

function prependFieldPrefix(node, prefix) {
  if (node.type === 'atom') {
    return node.value == null ? node : { ...node, value: prefix + node.value };
  }
  if (node.type === 'func') {
    return { ...node, prefix: prefix + (node.prefix ?? '') };
  }
  if (node.type === 'arith') {
    return { ...node, a: prependFieldPrefix(node.a, prefix), b: prependFieldPrefix(node.b, prefix) };
  }
  if (node.items) {
    return { ...node, items: node.items.map((it) => ({ ...it, node: prependFieldPrefix(it.node, prefix) })) };
  }
  if (node.item) {
    return { ...node, item: prependFieldPrefix(node.item, prefix) };
  }
  return node;
}

// ---------------------------------------------------------------------------------------------
// Arithmetic inside "(...)": full mini-notation whose steps can be combined with "+ - * /".
// Precedence is standard (*// over +/-), and juxtaposition (a plain space) still forms a sequence,
// binding looser than the operators - so "(1 2 + 10)" is the sequence [1, (2+10)] = [1, 12], while
// "([1 2] + 10)" is one arithmetic step [11, 12]. Operators combine *patterns*: the result takes
// the LEFT operand's step structure and samples the right operand at each left step (see the
// 'arith' case in astToSteps). "*"/"/" are arithmetic only when spaced; glued to a value they are
// fast/slow, which parseElement(arith=true) has already consumed by the time we get here.
// ---------------------------------------------------------------------------------------------

// One step of a "(...)" sequence: a mini term, or an arithmetic expression over terms. A plain term
// keeps any @/! weight it parsed; an arithmetic expression takes a normal equal-weight slot.
function parseArithElement(tokens) {
  const first = parseElement(tokens, true);
  if (!isArithOpNext(first.rest)) return first;
  const left = { node: first.element.node, start: tokens[0].start, end: first.end };
  const built = foldAdd(left, first.rest);
  return { element: { weight: 1, reps: 1, node: built.node }, rest: built.rest };
}

// Is the next token an arithmetic operator? Inside "(...)" any "*"/"/" still here is spaced (glued
// ones were eaten as fast/slow); "+" is always a token; "-" is a spaced bare token or a glued
// negative-number atom in operator position ("a -1" -> subtract 1).
function isArithOpNext(rest) {
  const t = rest[0];
  if (!t) return false;
  if (t.type === '+' || t.type === '*' || t.type === '/') return true;
  return t.type === 'atom' && (t.text === '-' || (/^-/.test(t.text) && !Number.isNaN(Number(t.text))));
}

// A single mini term as a bare node with its source span (weight/reps dropped - arithmetic
// operands are values). `start`/`end` feed the arith node's `loc` so the whole expression is what
// lights up during playback highlighting, not just its left operand.
function parseTermNode(tokens) {
  const { element, rest, end } = parseElement(tokens, true);
  return { node: element.node, rest, start: tokens[0].start, end };
}

// multiplicative := term (("*" | "/") term)*   (operators here are spaced = arithmetic)
function foldMul(left, tokens) {
  let { node, start, end } = left;
  let rest = tokens;
  while (rest[0]?.type === '*' || rest[0]?.type === '/') {
    const op = rest[0].type;
    const r = parseTermNode(rest.slice(1));
    node = { type: 'arith', op, a: node, b: r.node, loc: [start, r.end] };
    end = r.end;
    rest = r.rest;
  }
  return { node, rest, start, end };
}
function parseMulNode(tokens) {
  const t = parseTermNode(tokens);
  return foldMul({ node: t.node, start: t.start, end: t.end }, t.rest);
}

// additive := mul (("+" | "-") mul)*, seeded with an already-parsed left term (with its span).
function foldAdd(left, tokens) {
  let { node, rest, start, end } = foldMul(left, tokens);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const t = rest[0];
    if (t?.type === '+') {
      const r = parseMulNode(rest.slice(1));
      node = { type: 'arith', op: '+', a: node, b: r.node, loc: [start, r.end] };
      end = r.end;
      rest = r.rest;
    } else if (t?.type === 'atom' && t.text === '-') {
      const r = parseMulNode(rest.slice(1));
      node = { type: 'arith', op: '-', a: node, b: r.node, loc: [start, r.end] };
      end = r.end;
      rest = r.rest;
    } else if (t?.type === 'atom' && /^-/.test(t.text) && !Number.isNaN(Number(t.text))) {
      // "a -1": the "-1" glued into one atom, in operator position -> subtract its magnitude.
      const lit = { type: 'atom', value: String(-Number(t.text)), loc: [t.start, t.end] };
      node = { type: 'arith', op: '-', a: node, b: lit, loc: [start, t.end] };
      end = t.end;
      rest = rest.slice(1);
    } else {
      break;
    }
  }
  return { node, rest, start, end };
}

// Parses a full arithmetic expression from the start (used for function arguments).
function parseArithExpr(tokens) {
  const first = parseTermNode(tokens);
  return foldAdd({ node: first.node, start: first.start, end: first.end }, first.rest);
}

// Parses "(arg, arg, ...)". tokens[0] must be "(". Args are themselves arithmetic expressions.
function parseCall(name, seed, tokens) {
  let rest = tokens.slice(1);
  const args = [];
  if (rest[0]?.type !== ')') {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const r = parseArithExpr(rest);
      args.push(r.node);
      rest = r.rest;
      if (rest[0]?.type === ',') {
        rest = rest.slice(1);
        continue;
      }
      break;
    }
  }
  const close = rest[0];
  if (close?.type !== ')') throw new Error(`[mini] expected ")" after ${name}(...)`);
  return { args, rest: rest.slice(1), end: close.end };
}

// Reduces a node to a single number for the given cycle - the first non-rest step's value. Used
// for function arguments (i(a,b) etc.), where a scalar is expected even if the arg is a pattern.
function scalarOf(node, cycle, salt) {
  const steps = astToSteps(node, cycle, salt).filter((s) => s.value != null);
  return Number(steps[0]?.value);
}

// One euclid argument, resolved to this cycle's whole number, as `{ n, locs }`. A literal is
// already a number and has no `locs` - there is no pattern to follow, so nothing to light. A
// pattern ("<0 1>", "i(2,5)") gives its first sounding step's value, like a function argument does,
// plus that value's own source spans: an argument that shapes the rhythm is a value derived from a
// pattern, so it highlights with every hit it places (see the euclid case). `n` is null when the
// pattern rested this cycle - the caller falls silent rather than inventing a grid. Counts of pulses
// and steps are integers by nature, so a fractional draw (a bare "r*8") rounds instead of quietly
// landing between grids.
function euclidArg(arg, cycle, salt) {
  if (typeof arg === 'number') return { n: Math.round(arg), locs: [] };
  const steps = astToSteps(arg, cycle, salt).filter((s) => s.value != null);
  if (steps.length === 0) return { n: null, locs: [] };
  const n = Number(steps[0].value);
  if (Number.isNaN(n)) {
    throw new Error(`[mini] euclid "(...)" arguments must be numeric - got "${steps[0].value}"`);
  }
  return { n: Math.round(n), locs: stepLocs(steps[0]) };
}


// A [lo, hi] range from evaluated args: [] -> [0,1], [a] -> [0,a], [a,b] -> [a,b].
function rangeOf(vals) {
  if (vals.length === 0) return [0, 1];
  if (vals.length === 1) return [0, vals[0]];
  return [vals[0], vals[1]];
}

// Evaluates a function node to a number. `salt` decorrelates repeated draws (e.g. per euclid hit).
function evalFunc(node, cycle, salt) {
  const args = node.args.map((a) => scalarOf(a, cycle, salt));
  const seed = node.seed + salt;
  switch (node.name) {
    case 'r': {
      const [lo, hi] = rangeOf(args);
      return lo + (hi - lo) * rng(cycle, seed);
    }
    case 'i': {
      if (node.args.length === 0) throw new Error('[mini] "i" needs at least one argument, e.g. i(0,7)');
      const [lo, hi] = rangeOf(args);
      // inclusive of both ends: (hi - lo + 1) buckets, clamped so a rng of exactly 1 can't overflow.
      return Math.min(hi, lo + Math.floor(rng(cycle, seed) * (hi - lo + 1)));
    }
    case 'p': {
      const [lo, hi] = rangeOf(args);
      return lo + (hi - lo) * perlin1(cycle, seed);
    }
    case 'round':
    case 'floor':
    case 'ceil': {
      if (node.args.length !== 1) throw new Error(`[mini] "${node.name}" takes exactly one argument, e.g. ${node.name}(x)`);
      const x = args[0];
      return node.name === 'round' ? Math.round(x) : node.name === 'floor' ? Math.floor(x) : Math.ceil(x);
    }
    default:
      throw new Error(`[mini] unknown function "${node.name}"`);
  }
}

// Numeric value of a step list at a phase in [0,1) - the last step covering it (matches
// signal.mjs sampleViaSteps). Used to sample an arithmetic operator's right operand.
// The step of `steps` sounding at `phase` (fraction of a cycle), or undefined. The last match
// wins so a later, narrower step overrides an earlier one covering the same phase.
function sampleStepAt(steps, phase) {
  let found;
  for (const s of steps) {
    if (s.value != null && phase >= s.start && phase < s.end) found = s;
  }
  return found;
}

// Every step sounding at `phase` - one for a sequence, several for a `,`-stack. An arithmetic
// operator reads its right operand this way so a stacked operand fans each event out per layer
// ("0 1 + [0,7]" sounds both the note and its fifth), matching Sig#_binop's `.add(note("0,7"))`.
function stepsAt(steps, phase) {
  return steps.filter((s) => s.value != null && phase >= s.start && phase < s.end);
}

// The source span [start, end) a node covers. Only atom/func/alt/arith carry their own `loc`;
// structural nodes (seq, fast, euclid, ...) don't, so derive theirs from their children. Used to
// tell whether an active leaf is a proper *sub-selection* of an operand (a narrower span) or is
// the operand in full. Walks the same child shapes as offsetLocs, operator arguments included: a
// patterned rate or euclid count is part of what its operator covers, so the value it placed reads
// as a sub-selection of the pair rather than as the whole operand.
function spanOf(node) {
  if (!node) return null;
  if (node.loc) return node.loc;
  const spans = [];
  const add = (n) => {
    if (!n || typeof n !== 'object') return;
    const s = spanOf(n);
    if (s) spans.push(s);
  };
  if (node.items) for (const it of node.items) add(it.node);
  if (node.item) add(node.item);
  if (node.a) add(node.a);
  if (node.b) add(node.b);
  add(node.amount);
  add(node.pulses);
  add(node.steps);
  add(node.rotation);
  if (spans.length === 0) return null;
  return [Math.min(...spans.map((s) => s[0])), Math.max(...spans.map((s) => s[1]))];
}

// Collect, into `out`, the source spans of the sub-pattern(s) actually *selecting* a value inside
// `operand` at this step - an alternation pick, a sequence element: any active leaf whose span is
// narrower than the operand's own. A plain atom/func operand has no such leaf (its leaf IS the
// whole operand), so it contributes nothing. This is what lets arith highlighting light just the
// live "<3 0>" pick rather than the entire "(... + <3 0>)" expression. Reads the step through
// stepLocs, so spans an operator argument accumulated (a euclid count, a fast/slow rate - see
// withArgLocs) come along as sub-selections too.
function collectSubLocs(operand, step, out) {
  const span = spanOf(operand);
  for (const l of stepLocs(step)) {
    if (!span || l[0] > span[0] || l[1] < span[1]) out.push(l);
  }
}

// Smoothstep-interpolated 1D value noise in [0,1], the "poor man's perlin" already used by the
// LFO 'rand' shape. Sampled at cycle / WAVELENGTH so the value drifts gradually (a new random
// target every WAVELENGTH cycles) instead of jumping like `r`. `seed` shifts the noise field so
// separate p()s decorrelate.
const PERLIN_WAVELENGTH = 4;
function perlin1(cycle, seed) {
  const x = cycle / PERLIN_WAVELENGTH;
  const i = Math.floor(x);
  const u = x - i;
  const su = u * u * (3 - 2 * u);
  return rng(i, seed) * (1 - su) + rng(i + 1, seed) * su;
}

// ---------------------------------------------------------------------------------------------
// AST -> flat per-cycle steps
// ---------------------------------------------------------------------------------------------

// `salt` decorrelates repeated random draws of the same node - it is 0 everywhere except under a
// euclid, which passes a distinct salt per hit so "i(0,5).e(5,8)" re-rolls each hit. It only
// affects `func` seeds; structural cycle math (alternation, fast/slow) is untouched, so an
// alternation stays one-value-per-cycle even inside a euclid.
function astToSteps(node, cycle, salt = 0) {
  switch (node.type) {
    case 'atom':
      return node.value == null ? [] : [{ start: 0, end: 1, value: node.value, loc: node.loc }];

    case 'func': {
      // One computed value spanning the whole element, like an atom but evaluated per cycle.
      const value = (node.prefix ?? '') + String(evalFunc(node, cycle, salt)) + (node.suffix ?? '');
      return [{ start: 0, end: 1, value, loc: node.loc }];
    }

    case 'arith': {
      // Combine two sub-patterns numerically: structure from the LEFT operand, the right sampled at
      // each left step's onset. Rests and non-numeric values pass the left value through unchanged.
      // A step's `loc` is the whole expression's source span (its computed value is what actually
      // sounds), but when an operand is *selecting* - an "<...>" pick, a sequence element - we also
      // record that live sub-span in `subLocs`, so the highlighter can light just the part that's
      // playing (the "3" then the "0" of "<3 0>") rather than the entire "(... + <3 0>)". With no
      // such operand, `subLocs` is absent and the whole expression lights, as before.
      const A = astToSteps(node.a, cycle, salt);
      const B = astToSteps(node.b, cycle, salt);
      const out = [];
      for (const s of A) {
        if (s.value == null) {
          out.push(s);
          continue;
        }
        const av = numericValue(s.value);
        const loc = node.loc ?? s.loc;
        // A `,`-stacked right operand is several values at once, so the step fans out into one
        // event per layer; anything else resolves to the single step sounding there (last wins).
        const layers = stepsAt(B, s.start);
        // A non-numeric left value passes through unchanged, so there is nothing for the layers to
        // differ in - keep it one event rather than N copies of the same pass-through.
        const bSteps = layers.length > 1 && !Number.isNaN(av) ? layers : [sampleStepAt(B, s.start)];
        for (const bStep of bSteps) {
          const bv = bStep ? numericValue(bStep.value) : NaN;
          const subLocs = [];
          collectSubLocs(node.a, s, subLocs);
          if (bStep) collectSubLocs(node.b, bStep, subLocs);
          // `locs: undefined` clears any set an operand accumulated (a euclid count, a rate): those
          // spans have just been folded into `subLocs` by collectSubLocs, and a leftover `locs`
          // would shadow them - stepLocs prefers it. The expression's own `loc` still backs it up.
          const extra = { locs: undefined, ...(subLocs.length ? { subLocs } : null) };
          if (Number.isNaN(av) || Number.isNaN(bv)) {
            out.push({ ...s, loc, ...extra });
            continue;
          }
          out.push({ ...s, value: String(applyArith(node.op, av, bv)), loc, ...extra });
        }
      }
      return out;
    }

    case 'seq':
      return seqToSteps(node.items, cycle, salt);

    case 'stack':
      return node.items.flatMap((item) => astToSteps(item.node, cycle, salt));

    case 'alt': {
      if (node.items.length === 0) return [];
      // "!" replicates into separate picks (retriggers each cycle); "@"/"_" weights make one
      // pick span several consecutive cycles - stretched over its span, with one onset and
      // `cont` steps for the cycles after it (so "<73 _>" holds 73 for 2 cycles, no retrigger).
      const picks = node.items.flatMap((item) => {
        const reps = item.reps || 1;
        const w = Math.max(1, Math.round((item.weight ?? 1) / reps));
        return Array.from({ length: reps }, () => ({ w, node: item.node }));
      });
      const total = picks.reduce((sum, p) => sum + p.w, 0);
      const pos = ((cycle % total) + total) % total;
      let acc = 0;
      let idx = 0;
      while (pos >= acc + picks[idx].w) {
        acc += picks[idx].w;
        idx++;
      }
      const pick = picks[idx];
      const offset = pos - acc; // which cycle of the pick's span we're in
      // The chosen item sees its own cycle count ("how many times have I been picked"), not the
      // outer cycle - the usual alternation semantics. This is what makes a nested alternation like
      // "<0 2 3 <5 7>>" step 5,7,5,7 on successive picks: the inner alt is picked at outer
      // cycles 3,7,11,... which all have the same parity, so passing `cycle` through unchanged
      // would pin it to one value forever.
      const innerCycle = Math.floor(cycle / total);
      const out = [];
      for (const s of astToSteps(pick.node, innerCycle, salt)) {
        const start = s.start * pick.w - offset;
        const end = s.end * pick.w - offset;
        // Tolerant edges, as in warpSteps: a float hair either side of the boundary is the
        // boundary, so the onset belongs to the cycle it lands on and leaves no sliver behind.
        if (end <= RATE_EPS || start >= 1 - RATE_EPS) continue;
        if (start >= -RATE_EPS) out.push({ ...s, start: Math.max(0, start), end });
        else out.push({ ...s, start: 0, end, cont: true });
      }
      return out;
    }

    case 'fast': {
      const out = [];
      for (const w of rateWindows(node.amount, cycle)) {
        if (!(w.rate > 0)) continue; // "a*0" plays nothing, as fast(0) does
        const n = Math.round(w.rate);
        if (Math.abs(w.rate - n) > RATE_EPS) {
          // A fractional rate: "a*1.5" is three onsets over two cycles, not "a*2". The whole
          // number case below is the same arithmetic without the float, so it stays exact.
          for (const s of warpedSteps(node.item, cycle, w.rate, salt)) {
            if (s.start < w.start - RATE_EPS || s.start >= w.end - RATE_EPS) continue;
            out.push(withLocs(s, w.locs));
          }
          continue;
        }
        for (let i = 0; i < n; i++) {
          const innerCycle = cycle * n + i;
          for (const s of astToSteps(node.item, innerCycle, salt)) {
            const start = (i + s.start) / n;
            if (start < w.start - RATE_EPS || start >= w.end - RATE_EPS) continue;
            out.push(withLocs({ ...s, start, end: (i + s.end) / n }, w.locs));
          }
        }
      }
      return out;
    }

    case 'slow': {
      const out = [];
      for (const w of rateWindows(node.amount, cycle)) {
        if (!(w.rate > 0)) continue; // "a/0" plays nothing, as slow(0) does
        const n = Math.round(w.rate);
        if (Math.abs(w.rate - n) > RATE_EPS) {
          // "a/1.5" is fast by two thirds - the same warp, inverted.
          for (const s of warpedSteps(node.item, cycle, 1 / w.rate, salt)) {
            if (s.start < w.start - RATE_EPS || s.start >= w.end - RATE_EPS) continue;
            out.push(withLocs(s, w.locs));
          }
          continue;
        }
        const innerCycle = Math.floor(cycle / n);
        const phase = ((cycle % n) + n) % n;
        for (const s of clipAndRescale(astToSteps(node.item, innerCycle, salt), phase / n, (phase + 1) / n)) {
          if (s.start < w.start - RATE_EPS || s.start >= w.end - RATE_EPS) continue;
          out.push(withLocs(s, w.locs));
        }
      }
      return out;
    }

    case 'euclid': {
      // The rhythm arguments are patterns in their own right ("1.e(7,16,<0 1>)"), so resolve this
      // cycle's grid first. They are read at the OUTER salt, once per cycle - the per-hit salt
      // below decorrelates the value being placed, not the shape placing it.
      const pulses = euclidArg(node.pulses, cycle, salt);
      const steps = euclidArg(node.steps, cycle, salt);
      const rotation = euclidArg(node.rotation ?? 0, cycle, salt);
      // A rest in an argument pattern means "no rhythm this cycle" - silence, rather than a guess
      // at what grid was meant (same reading as a rest in a "*<2 ~>" rate: nothing plays there).
      if (pulses.n == null || steps.n == null || rotation.n == null || steps.n < 1) return [];
      // Whichever arguments were patterns light up with every hit they place, alongside the value
      // being placed - a rhythm argument is a value derived from a pattern like any other.
      const argLocs = joinLocs(pulses.locs, steps.locs, rotation.locs);
      const hits = euclidHits(pulses.n, steps.n, rotation.n);
      const len = hits.length;
      const onsets = [];
      for (let i = 0; i < len; i++) if (hits[i]) onsets.push(i);
      const out = [];
      for (let k = 0; k < onsets.length; k++) {
        const i = onsets[k];
        // Legato: each hit sustains until the NEXT onset (the last to the cycle end) - so "1.e(3,8)"
        // rings as dotted-8th, dotted-8th, 8th rather than three clipped 1/8 gates.
        const slotStart = i / len;
        const slotEnd = (onsets[k + 1] ?? len) / len;
        // The euclid sets the RHYTHM, and the item MIXES its own triggers into it: every overlap of
        // a hit with an item step is one event. So the item keeps its own timeline across the whole
        // cycle - it is never squeezed into each hit (7 hits x a 2-step item was the old flicker,
        // 14 events) and never held past a change either. "<0.5 [1 2]>.e(7,16)" plays 0.5 across a
        // cycle; the next one plays 1 until the item turns over at the half-way point, which
        // retriggers as 2: eight events for seven hits. A `,`-stack overlaps as several layers at
        // once (a chord), a rest overlaps as nothing, and the per-hit `salt` still re-rolls a random
        // item every hit ("i(0,5).e(5,8)") - an alternation stays per-cycle, salt only touches func
        // seeds.
        const childSalt = salt * 131 + i + 1;
        for (const s of astToSteps(node.item, cycle, childSalt)) {
          if (s.value == null) continue; // a rest overlapping a hit is silence, not an event
          const start = Math.max(s.start, slotStart);
          const end = Math.min(s.end, slotEnd);
          if (end - start <= OVERLAP_EPS) continue; // merely touching at a boundary, not overlapping
          // An overlap always begins where one side or the other begins a fresh step, and a euclid
          // hit is always a fresh attack - so no overlap is ever a tie, not even one carried in on
          // the item's own `cont` from an earlier cycle.
          out.push(withLocs({ ...s, start, end, cont: false }, argLocs));
        }
      }
      return out;
    }

    case 'degrade':
      // Drop each onset with probability `prob`, deterministically per cycle+onset (see rng).
      // A dropped step becomes a rest (value null) so surrounding steps keep their timing.
      return astToSteps(node.item, cycle, salt).map((s) =>
        s.value != null && rngAtPos(cycle, s.start, node.seed + 1) < node.prob ? { ...s, value: null } : s,
      );

    case 'choice': {
      // One alternative per cycle, chosen by the same deterministic hash. The pick sees the outer
      // cycle unchanged (so a "<...>" inside a chosen chunk still steps by absolute cycle).
      if (node.items.length === 0) return [];
      const idx = Math.min(node.items.length - 1, Math.floor(rng(cycle, node.seed) * node.items.length));
      return astToSteps(node.items[idx].node, cycle, salt);
    }

    default:
      throw new Error(`[mini] unknown node type "${node.type}"`);
  }
}

// A value as arithmetic sees it: a number, a numeric string, or a NOTE NAME - "c2" is MIDI 48, so
// "(c2 + 12)" transposes to c3 instead of quietly staying c2. Anything else - a sound like "bd", a
// sample pack - stays NaN, and the operator passes such a value through untouched (see the arith
// case). Mirrors signal.mjs's numericValue so both spellings of "+" agree.
function numericValue(value) {
  if (typeof value === 'number') return value;
  const num = Number(value);
  if (!Number.isNaN(num) && value !== '' && value !== null) return num;
  const midi = noteToMidi(value);
  return midi == null ? NaN : midi;
}

function applyArith(op, a, b) {
  switch (op) {
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '*':
      return a * b;
    case '/':
      return a / b;
    default:
      throw new Error(`[mini] unknown operator "${op}"`);
  }
}

// The `*`/`/` rate, resolved for this cycle into one or more windows [{ start, end, rate }].
// A plain number - or a pattern producing one whole-cycle value, like "<2 3>" - is a single
// full-cycle window, the classic case. A cycle-internal rate pattern ("a*[1 2]") yields one
// window per rate step: within each window the item plays sped/slowed by that window's rate,
// and only events whose ONSET lands inside the window sound (the usual patterned-rate semantics -
// the sped-up pattern is laid over the whole cycle and each window shows its own slice of it).
// A rest in the rate pattern is a window with no rate: nothing plays there. The epsilon keeps
// float error at window boundaries from dropping or double-placing a boundary onset.
const RATE_EPS = 1e-9;

// `item` sped up by a non-integer factor `f`, as this cycle sees it: the source cycles that map
// into it, each step's edges divided by the rate, and the cycle's own edges read with the same
// tolerance warpSteps gives them (see its note on the seventh of twelve steps). An onset that
// falls before the cycle but sounds into it arrives as a `cont` tail from 0, like a tie.
function warpedSteps(item, cycle, f, salt) {
  const lo = cycle * f;
  const hi = (cycle + 1) * f;
  const out = [];
  for (let src = Math.floor(lo) - 1; src < Math.ceil(hi) + 1; src++) {
    for (const s of astToSteps(item, src, salt)) {
      const start = (src + s.start) / f - cycle;
      const end = (src + s.end) / f - cycle;
      if (end <= RATE_EPS || start >= 1 - RATE_EPS) continue;
      if (start < -RATE_EPS) out.push({ ...s, start: 0, end, cont: true });
      else out.push({ ...s, start: Math.max(0, start), end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// Two step edges landing on the same instant must not produce a zero-width event between them (a
// euclid hit boundary meeting an item boundary, say) - see the euclid case.
const OVERLAP_EPS = 1e-9;
function rateWindows(amount, cycle) {
  if (typeof amount === 'number') return [{ start: 0, end: 1, rate: amount, locs: [] }];
  const steps = astToSteps(amount, cycle, 0).filter((s) => s.value != null);
  return steps.map((s) => {
    const rate = Number(s.value);
    if (Number.isNaN(rate)) {
      throw new Error(`[mini] a pattern-valued rate must be numeric - got "${s.value}"`);
    }
    // `locs` carries the live rate value's own span, so the "<2 3>" of "a*<2 3>" lights up with
    // the steps it placed - the same rule euclid's arguments follow (see withArgLocs).
    return { start: s.start, end: s.end, rate, locs: stepLocs(s) };
  });
}

function seqToSteps(items, cycle, salt = 0) {
  // Expand `!n` replicate into n separate equal-width elements (see the "0!3 1" example in
  // ARCHITECTURE.md-adjacent design notes: weight=3,reps=3 means 3 separate 1-unit-wide
  // onsets, NOT one 3-unit-wide onset - that's what plain `@3` weighting means instead).
  const expanded = items.flatMap((item) => {
    const repCount = item.reps || 1;
    const perRepWeight = (item.weight ?? 1) / repCount;
    return Array.from({ length: repCount }, () => ({ weight: perRepWeight, node: item.node }));
  });

  const totalWeight = expanded.reduce((sum, el) => sum + el.weight, 0) || 1;
  let cursor = 0;
  const out = [];
  for (const el of expanded) {
    const span = el.weight / totalWeight;
    for (const s of astToSteps(el.node, cycle, salt)) {
      out.push({ ...s, start: cursor + s.start * span, end: cursor + s.end * span });
    }
    cursor += span;
  }
  return out;
}

function clipAndRescale(steps, a, b) {
  const out = [];
  for (const s of steps) {
    // The window's edges are tolerant, for the reason warpSteps' are: a step that starts a float
    // hair before `a` (0.49999999999999994 for the seventh of twelve) is this window's onset,
    // not the previous window's last instant and a tail here.
    if (s.end <= a || s.start >= b - RATE_EPS) continue;
    const start = Math.max(s.start, a);
    // An event's tail past `b` is kept (its rescaled end lands past 1): it genuinely rings
    // into the next cycle, whose own window then reports it as a `cont` step (onset before
    // the window). This is what makes "a/2" one 2-cycle-long note instead of two onsets.
    out.push({ ...s, start: (start - a) / (b - a), end: (s.end - a) / (b - a), cont: s.cont || start > s.start + RATE_EPS || undefined });
  }
  return out;
}

// The Bjorklund algorithm, as the usual livecoding implementation has it: `ons` hits and the
// rests grouped and regrouped until the remainder is one or none, then read off in order - so
// (3,8) is x . . x . . x . and (5,8) is x . x x . x x . (see euclidHits).
function bjorklundGroups(n, x) {
  const [ons, offs] = n;
  if (Math.min(ons, offs) <= 1) return [n, x];
  const [xs, ys] = x;
  if (ons > offs) {
    const head = xs.slice(0, offs);
    return bjorklundGroups([offs, ons - offs], [head.map((a, i) => a.concat(ys[i])), xs.slice(offs)]);
  }
  const head = ys.slice(0, ons);
  return bjorklundGroups([ons, offs - ons], [xs.map((a, i) => a.concat(head[i])), ys.slice(ons)]);
}

/**
 * A euclidean rhythm as `steps` booleans: `pulses` hits spread as evenly as they go, by the
 * Bjorklund algorithm, the layout the usual livecoding implementation plays; negative pulses are
 * the steps those hits leave out. Pulses past the steps are all of them.
 */
export function bjorklund(pulses, steps) {
  const n = Math.max(0, Math.floor(steps));
  const ons = Math.min(n, Math.abs(Math.round(pulses)));
  const [, [a, b]] = bjorklundGroups([ons, n - ons], [Array.from({ length: ons }, () => [true]), Array.from({ length: n - ons }, () => [false])]);
  const hits = [...a.flat(), ...b.flat()];
  return pulses < 0 ? hits.map((h) => !h) : hits;
}

/**
 * The hits of a euclid - "x.e(pulses,steps,rotation)", and Sig#euclid and its kin - as `steps`
 * booleans: bjorklund's, turned `rotation` steps LATER round the cycle (step i plays what step
 * i - rotation would have).
 */
export function euclidHits(pulses, steps, rotation = 0) {
  const base = bjorklund(pulses, steps);
  const n = base.length;
  if (!n) return base;
  const r = Number.isFinite(rotation) ? Math.round(rotation) : 0;
  return base.map((_, i) => base[(((i - r) % n) + n) % n]);
}

// Deterministic 0..1 hash of two numbers, driving the `?` (degrade) and `|` (choice) operators.
// Same formula as pattern-core's signal.mjs rng2, on purpose: this file also runs in the browser
// for playback highlighting, so client and server must flip every coin identically. Determinism
// per (cycle, seed) is the whole point - stepsForCycle is queried repeatedly and a bar must play
// the same each time it comes round.
function rng(a, b) {
  const s = Math.sin(a * 12.9898 + b * 78.233 + 43.123) * 43758.5453;
  return s - Math.floor(s);
}

// Deterministic draw keyed on an absolute cycle position, snapping the in-cycle phase to its exact
// rational so a moment reached by two float paths draws identically. Mirror of signal.mjs's
// rngAtPos - see frac.mjs. Used by `?` degrade, whose onset positions are fractional.
function rngAtPos(cycle, phase, seed) {
  return rng(cycle + Frac.fromNumber(phase).toNumber(), seed);
}
