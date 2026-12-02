// Groups: the track tree. A block whose head is `group({ ... })` is a mixdown - it makes no sound
// of its own, it reads a bus, and the tracks written INSIDE its braces send into that bus and stop
// playing directly. A group block can sit inside another group's braces, so the tree nests as deep
// as a song needs:
//
//   drums: group({                     // a supergroup: the kit, mixed and compressed
//     kick: group({                    // a group of kick tracks
//       kickMain: s("mbd*4")           // ...its members, ordinary tracks in every other respect
//       kickFill: s("mbd*4").i(3)
//     })
//     snare: s("msn").off(1/2)
//   }).fx("Pro-C 2")
//
// MEMBERSHIP IS WHERE THE CODE IS. The braces are the one source of truth - no side table to fall
// out of step with the buffer, and `kick: foo` next to `snare: bar` with no group() anywhere is
// exactly what it says: ungrouped tracks, routed as they always were. The braces are parsed as
// STRUCTURE by labels.mjs (each body becomes ordinary blocks with `parent` set, and the group's own
// code evaluates as `group({})` plus its chain), so nothing about the nesting is whitespace-
// sensitive and nothing below this comment reads source text: this file is tree math over the
// splitter's `parent` fields.
//
// What a member does NOT inherit is anything about its sound. A group shares a BUS, so the .fx(),
// .postgain() and .pan() written on the group are shared by everything under it, and nothing else
// is: two tracks in one group are two ordinary tracks that happen to mix together. Config a person
// wants shared between them is shared the way any JS is - a `const` above them both.
//
// Kept dependency-free on purpose, like arrange.mjs and pianoroll.mjs: the browser imports this
// file directly (served as ESM by web-app/server.js) to draw the arrangement's rows, the mixer's
// strips and the editor's folds from the same tree the host routes by.

/**
 * The root of the tree: the group everything reaches in the end. `main` is a name, not a mechanism -
 * write a top-level `main: group().fx("Pro-L 2")` (no braces - its members are implicit) and every
 * track that belongs to no other group sends into it, which is what makes it the place a mastering
 * chain goes. Write no `main:` block and there is no root: tracks play straight out, exactly as
 * they did before groups existed. So the master costs nothing until it is asked for, and asking
 * for it is one line.
 */
export const GROUP_ROOT = 'main';

const isName = (s) => typeof s === 'string' && s.length > 0;

/**
 * The tree read straight off the splitter's blocks: each block's `parent` field (set by
 * labels.mjs for everything inside a group's braces) becomes an edge, in document order.
 * Normalized on the way out - the structure itself can't cycle, but a duplicated label or a
 * `main:` written inside somebody's braces still needs the rules below applied.
 */
export function treeOfBlocks(blocks) {
  const tree = new Map();
  for (const b of blocks ?? []) {
    if (!b || b.parent == null || !isName(b.label)) continue;
    if (!tree.has(b.parent)) tree.set(b.parent, []);
    tree.get(b.parent).push(b.label);
  }
  return normalizeGroupTree(tree);
}

/**
 * A parent -> ordered child names Map with everything unusable dropped. Flat rather than nested
 * objects - a child that is itself a key is a subgroup - so every question below is one Map walk.
 *
 * What is dropped, and why each is dropped rather than thrown on (a half-typed buffer should cost
 * a grouping, never the whole eval):
 *   - a child named twice: the FIRST parent keeps it. A track is in one group; the alternative is
 *     an audio path that sums itself, which is a bug wearing a feature's clothes.
 *   - a group that contains itself, directly or through its subgroups: the edge that closes the
 *     cycle is dropped, so the rest of the tree still stands. (The engine survives a cycle - it
 *     drops the edge too, one block late - but a cycle here is always a mistake, never a patch.)
 *   - `main` as a child of anything: the root is the root.
 */
export function normalizeGroupTree(tree) {
  const src = tree instanceof Map ? tree : new Map(Object.entries(tree && typeof tree === 'object' ? tree : {}));
  const out = new Map();
  const parent = new Map(); // child -> parent, as it is built, for the cycle check
  const wouldCycle = (child, of) => {
    // Walking UP from `of` must never arrive back at `child`: that is the edge closing a loop.
    for (let at = of, guard = 0; at != null && guard < 1000; at = parent.get(at), guard++) {
      if (at === child) return true;
    }
    return false;
  };
  for (const [rawParent, rawKids] of src) {
    if (!isName(rawParent) || !Array.isArray(rawKids)) continue;
    const kids = [];
    for (const kid of rawKids) {
      if (!isName(kid) || kid === rawParent || kid === GROUP_ROOT) continue;
      if (parent.has(kid) || kids.includes(kid)) continue;
      if (wouldCycle(kid, rawParent)) continue;
      kids.push(kid);
      parent.set(kid, rawParent);
    }
    if (kids.length) out.set(rawParent, kids);
  }
  return out;
}

/**
 * child -> parent, off a normalized tree. The inverse index every other question here is asked in
 * terms of, computed once per evaluation and passed around.
 */
export function parentsOf(tree) {
  const parents = new Map();
  for (const [parent, kids] of normalizeGroupTree(tree)) {
    for (const kid of kids) if (!parents.has(kid)) parents.set(kid, parent);
  }
  return parents;
}

/**
 * Every group between `label` and the root, nearest first. What a solo needs: a soloed track is
 * heard THROUGH its groups, so each of them has to play too (see the host's solo handling).
 */
export function ancestorsOf(label, parents) {
  const out = [];
  const seen = new Set([label]);
  for (let at = parents.get(label); at != null && !seen.has(at); at = parents.get(at)) {
    out.push(at);
    seen.add(at);
  }
  return out;
}

/**
 * Everything under `label`, at any depth, in display order. What a solo on a GROUP needs: soloing
 * `drums` means the drums, which is every track that mixes into it.
 */
export function descendantsOf(label, tree) {
  const t = tree instanceof Map ? tree : normalizeGroupTree(tree);
  const out = [];
  const seen = new Set([label]);
  const walk = (at) => {
    for (const kid of t.get(at) ?? []) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      out.push(kid);
      walk(kid);
    }
  };
  walk(label);
  return out;
}

/**
 * Who a mute or solo marker silences, with the group tree applied. Mute and solo travel DOWN the
 * tree: `_drums:` silences every track under drums, and `Sdrums:` solos them. Solo also travels UP:
 * a soloed track is heard through its groups, so each of them plays too. Mute wins over solo.
 *
 * A block's OWN marker applies to that block only. Two blocks can strip to the same name, as in
 * `_lead:` beside `lead:`, and the unmarked one keeps playing. Inherited markers go by name, since
 * the tree is keyed by name.
 *
 * Monitor (`M`) travels down the same way, for what the editor and the mixer SHOW: a member of a
 * monitored group is heard in the headphones because the group is. The engine only needs the
 * marked block itself (see monitorSig) - its members already mix into it.
 *
 * Returns `{ isMuted(block), isSoloed(block), isMonitored(block) }`. `parents` is the child-to-group map that solo
 * climbs, which the host takes from its routing and the editor from parentsOf(tree).
 */
export function markerResolver(blocks, tree, parents) {
  const mutedUnder = new Set();
  const soloedUnder = new Set();
  const monitoredUnder = new Set();
  const soloSources = [];
  for (const b of blocks) {
    if (b.monitored) for (const label of descendantsOf(b.label, tree)) monitoredUnder.add(label);
    if (!b.muted && !b.soloed) continue;
    const under = descendantsOf(b.label, tree);
    for (const label of under) (b.muted ? mutedUnder : soloedUnder).add(label);
    if (!b.muted) soloSources.push(b.label, ...under);
  }
  for (const label of soloSources) {
    for (const up of ancestorsOf(label, parents)) soloedUnder.add(up);
  }
  return {
    isMuted: (b) => !!b.muted || mutedUnder.has(b.label),
    isSoloed: (b) => (!!b.soloed && !b.muted) || soloedUnder.has(b.label),
    isMonitored: (b) => !!b.monitored || monitoredUnder.has(b.label),
  };
}

/**
 * The tracks in TREE order with their depth: a group immediately followed by everything under it,
 * groups before loose tracks, and anything the tree doesn't mention in the order it was given
 * (which is the buffer's order - the rows follow the code, as they always have).
 *
 * One list drives the arrangement's rows, the mixer's strips and the editor's folds, so those three
 * can never disagree about what is under what.
 *
 * @param {string[]} labels every track in the buffer, in document order
 * @returns {Array<{ label: string, depth: number, parent: string|null }>}
 */
export function groupOrder(labels, tree) {
  const t = normalizeGroupTree(tree);
  const parents = parentsOf(t);
  const known = new Set(labels);
  const out = [];
  const placed = new Set();
  const emit = (label, depth, parent) => {
    if (placed.has(label) || !known.has(label)) return;
    placed.add(label);
    out.push({ label, depth, parent });
    // Children in the tree's order, not the buffer's: the group's own list is what the person
    // arranged, and it is the one place order is theirs to choose.
    for (const kid of t.get(label) ?? []) emit(kid, depth + 1, label);
  };
  // A member whose group is not in the buffer is NOT hidden - it is a track like any other, at the
  // top level, which is also how it is routed (see routeGroups). Losing a group must never lose
  // what was in it.
  const rooted = (label) => {
    const parent = parents.get(label);
    return parent == null || !known.has(parent);
  };
  for (const label of labels) if (rooted(label)) emit(label, 0, null);
  // Anything left is inside a cycle the normalizer couldn't reach from a root; place it flat rather
  // than dropping it.
  for (const label of labels) emit(label, 0, null);
  return out;
}

/** Whether a Sig was headed by group(). Duck-typed so this file needs no import. */
export function isGroupSig(sig) {
  return !!(sig && typeof sig === 'object' && sig.inputSource && sig.inputSource.group);
}

/**
 * Whether a member is a pattern a group's event transforms can reach. A member headed by a live
 * input (audio("x"), midi("dev"), midikeys()) or by clips() has no step pattern written in the
 * code to transform, so it is left as it is - the group's .ply() fills the members that have
 * events and the rest keep playing.
 */
function isPatternMember(sig) {
  return !!(sig && typeof sig === 'object' && typeof sig.stepsForCycle === 'function'
    && !sig.inputSource && !sig.clipsHead && !sig.midiNotes && !sig.isDef);
}

// Replays one recorded call ({ path, args }, see signal.mjs's group()) on a member's Sig.
function replayGroupOp(sig, { path, args }) {
  let holder = sig;
  let fn = sig[path[0]];
  for (const prop of path.slice(1)) {
    holder = fn;
    fn = fn?.[prop];
  }
  const name = `.${path.join('.')}()`;
  if (typeof fn !== 'function') throw new Error(`[group] ${name} on a group is not a method its members have`);
  const out = fn.apply(holder, args);
  if (!out || typeof out !== 'object' || typeof out._clone !== 'function') {
    throw new Error(`[group] ${name} on a group must return a pattern for each member`);
  }
  return out;
}

/**
 * The event transforms written on a group - `.when(button(), x => x.ply(2))`, `.fast(2)`,
 * `.degrade(0.3)`, anything not in signal.mjs's GROUP_OWN_METHODS - applied to every member
 * pattern under it, at any depth, exactly as if each had been written at the end of that member's
 * own chain: the member's own code first, then its group's, then the group above that, out to the
 * `main` root. Randomness decides per member, since each replay draws its own seed the way a call
 * written on each member would; a seed given explicitly is shared, so members decide together.
 *
 * Run once per evaluation, after every block is built and before anything reads a Sig: it also
 * takes each group's plain Sig back out of the handle group() wrapped it in. `blocks` are
 * `{ label, parent, sig }`; their `sig`s are replaced in place. `asBlock(member, run)` runs a
 * replay as the member's block (the host's clips owner); `fail(err, groupBlock)` turns a replay
 * that throws into the error to throw, so it points at the group that wrote the call.
 */
export function applyGroupTransforms(blocks, { asBlock = (_b, run) => run(), fail = (err) => err } = {}) {
  const groupBlocks = new Map();
  for (const b of blocks ?? []) {
    if (!isGroupSig(b?.sig)) continue;
    if (b.sig._groupTarget) b.sig = b.sig._groupTarget;
    if (!groupBlocks.has(b.label)) groupBlocks.set(b.label, b);
  }
  if (!groupBlocks.size) return;
  const parents = parentsOf(treeOfBlocks(blocks));
  const hasRoot = groupBlocks.has(GROUP_ROOT);
  // The same rule routeGroups sends audio by, so a transform reaches exactly the tracks that mix
  // into the group that wrote it.
  const parentOf = (label) => {
    const parent = parents.get(label);
    if (parent != null && groupBlocks.has(parent)) return parent;
    if (hasRoot && label !== GROUP_ROOT) return GROUP_ROOT;
    return null;
  };
  for (const b of blocks) {
    if (isGroupSig(b?.sig) || !isPatternMember(b?.sig)) continue;
    const seen = new Set([b.label]);
    for (let at = parentOf(b.label); at != null && !seen.has(at); at = parentOf(at)) {
      seen.add(at);
      const group = groupBlocks.get(at);
      const ops = group.sig.groupOps;
      if (!ops?.length) continue;
      try {
        b.sig = asBlock(b, () => ops.reduce(replayGroupOp, b.sig));
      } catch (err) {
        throw fail(err, group);
      }
    }
  }
}

/**
 * Apply the tree's routing to the blocks of one evaluation. Each block is `{ label, sig }`
 * (labels.mjs's fields plus the evaluated Sig); `busOf(label)` names the bus a group reads - the
 * engine's key for the block, so two decks' `kick` groups don't share a bus. The tree defaults to
 * the blocks' own structure (treeOfBlocks); pass one only to route by something else. The blocks'
 * `sig`s are replaced in place; returns which labels are groups and which are members of one.
 *
 * Two rules, and every part of the hierarchy falls out of them:
 *   - a group block reads the bus named after itself;
 *   - a block whose parent is a group sends into that group's bus and plays nothing directly
 *     (an explicit `.dry()` of its own is respected).
 * A SUBGROUP is both at once - it reads its own bus and sends into its parent's - which is the
 * whole of what nesting is. A block whose parent isn't a group in this buffer is left alone and
 * plays directly, so deleting a group frees its members rather than silencing them.
 *
 * Node order engine-side needs nothing from us: scsynth's track ordering is computed from who
 * writes the buses each track reads (see reorderTracks in sc/poptart.scd), so a subgroup lands
 * between its members and its parent on its own.
 */
export function routeGroups(blocks, busOf = (label) => label, tree = null) {
  const t = tree == null ? treeOfBlocks(blocks) : normalizeGroupTree(tree);
  const parents = parentsOf(t);
  const groups = new Set();
  const members = new Set();
  for (const b of blocks) {
    if (!isGroupSig(b.sig)) continue;
    groups.add(b.label);
    b.sig = b.sig._clone({ inputSource: { io: 'audio', name: `bus:${busOf(b.label)}` } });
  }
  // The root takes everything that belongs to nobody else - but only if a `main:` group is actually
  // in the buffer. No root block, no root routing.
  const hasRoot = groups.has(GROUP_ROOT);
  const parentOf = (label) => {
    const parent = parents.get(label);
    if (parent != null && groups.has(parent)) return parent;
    if (hasRoot && label !== GROUP_ROOT && (parent == null || !groups.has(parent))) return GROUP_ROOT;
    return null;
  };
  // Who each track actually ended up under, the implicit root included - which is not the same as
  // the tree's `parents` and is what the desk asks: a track under a real group is not its own
  // channel (its group is), but one that merely reaches the root still is.
  const routedParents = new Map();
  for (const b of blocks) {
    if (!b.sig || typeof b.sig.bus !== 'function') continue;
    const parent = parentOf(b.label);
    if (parent == null) continue;
    members.add(b.label);
    routedParents.set(b.label, parent);
    const bus = busOf(parent);
    let sig = b.sig;
    if (!sig.busSends.some((s) => s.name === bus)) sig = sig.bus(bus);
    if (sig.channel.dry == null) sig = sig.dry(0);
    b.sig = sig;
  }
  return { groups, members, tree: t, parents, routedParents };
}


// The engine name a monitored block plays under, beside an unmarked block of the same name: the
// suffix is not something a label can spell, so it never collides with a real track.
export const MONITOR_SUFFIX = '~M';

/**
 * Which blocks play, and under which track name. Two blocks can strip to one name - `bass:` and
 * `bassM:` - and the monitored one is a track of its own (`bass~M`), so a replacement part can be
 * cued in the headphones while the original plays to the room. Among unmarked blocks of one name
 * only one plays, and the rest are `shadowed`: the last one written, unless `prefer` names another
 * (label -> its position among that name's unmuted blocks, in source order). The host remembers
 * that position when a monitored block loses its `M` (see `monitorAt`), so the part that was
 * cued is the one that takes over, wherever it was written. The same rule picks among two
 * monitored blocks of one name. Muted blocks are never picked or shadowed: they play nothing,
 * which is what has always let `_lead:` sit beside `lead:`.
 *
 * Returns `{ nameOf(block), shadowed: Set<block>, monitorAt: Map<label, position> }`.
 */
export function trackNames(blocks, prefer = new Map()) {
  const byLabel = new Map();
  for (const b of blocks) {
    if (b.muted) continue;
    if (!byLabel.has(b.label)) byLabel.set(b.label, []);
    byLabel.get(b.label).push(b);
  }
  const shadowed = new Set();
  const monitorAt = new Map();
  for (const [label, all] of byLabel) {
    for (const monitored of [false, true]) {
      const same = all.filter((b) => !!b.monitored === monitored);
      if (!same.length) continue;
      const want = monitored ? null : prefer.get(label);
      const pick = want != null && same.includes(all[want]) ? all[want] : same[same.length - 1];
      for (const b of same) if (b !== pick) shadowed.add(b);
      if (monitored) monitorAt.set(label, all.indexOf(pick));
    }
  }
  return {
    nameOf: (b) => (b.monitored ? `${b.label}${MONITOR_SUFFIX}` : b.label),
    shadowed,
    monitorAt,
  };
}

/**
 * trackNames with the memory a takeover needs, for one buffer across its evaluations. `wasCued`
 * says whether a name had a monitored track playing until now (the host's schedulers know; by
 * default, whether the last call saw one). A name that had one and now has only unmarked blocks
 * is `handed` over: the host moves the cued track onto the plain name, and the block that was
 * cued is the one picked to play from then on - for as long as the original is still written
 * beside it.
 */
export function monitorPicker() {
  let at = new Map();
  const prefer = new Map();
  return {
    prefer,
    names(blocks, wasCued = (label) => at.has(label)) {
      const unmuted = blocks.filter((b) => !b.muted);
      const cued = new Set(unmuted.filter((b) => b.monitored).map((b) => b.label));
      const handed = [];
      for (const label of new Set(unmuted.filter((b) => !b.monitored).map((b) => b.label))) {
        if (cued.has(label) || !wasCued(label)) continue;
        handed.push(label);
        if (at.has(label)) prefer.set(label, at.get(label));
      }
      const names = trackNames(blocks, prefer);
      at = names.monitorAt;
      for (const label of [...prefer.keys()]) {
        if (unmuted.filter((b) => b.label === label && !b.monitored).length < 2) prefer.delete(label);
      }
      return { ...names, handed };
    },
  };
}
