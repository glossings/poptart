// Groups (groups.mjs): the track tree. A block headed by group({...}) is a mixdown, the blocks
// written inside its braces are under it (the splitter's `parent` fields - see labels.test.mjs
// for the splitting itself), and the routing is read off that structure - the group reads the bus
// named after itself, its members send there and stop playing directly. Nothing is written into a
// member's code for it, so these pin the rule itself: who reads what, who sends where, what an
// explicit .dry() and an existing send do, how nesting and the opt-in `main` root behave, and
// that a track whose group has gone is freed rather than silenced.

import test from 'node:test';
import assert from 'node:assert/strict';

// A send as a group writes it: its name and amount (`at` is where in the chain it is written).
const sends = (sig) => sig.busSends.map(({ name, amount }) => ({ name, amount }));

import { s, group, audio } from './src/signal.mjs';
import {
  isGroupSig, routeGroups, treeOfBlocks, normalizeGroupTree, parentsOf, ancestorsOf, descendantsOf, markerResolver,
  groupOrder, GROUP_ROOT,
} from './src/groups.mjs';

const blocksOf = (sigs) => Object.entries(sigs).map(([label, sig]) => ({ label, sig }));
const byLabel = (blocks) => Object.fromEntries(blocks.map((b) => [b.label, b.sig]));

test('group(): an audio head marked as a group, with no name of its own', () => {
  const g = group();
  assert.equal(isGroupSig(g), true);
  assert.equal(g.inputSource.io, 'audio');
  assert.equal(isGroupSig(audio('bus:kick')), false);
  assert.equal(isGroupSig(s('bd')), false);
});

// --- the tree itself ---

test('normalizeGroupTree: a plain object in, a Map of parent -> ordered children out', () => {
  const t = normalizeGroupTree({ drums: ['kick', 'snare'], kick: ['kickMain', 'kickFill'] });
  assert.deepEqual([...t.keys()], ['drums', 'kick']);
  assert.deepEqual(t.get('drums'), ['kick', 'snare']);
  assert.deepEqual(parentsOf(t).get('kickFill'), 'kick');
});

test('normalizeGroupTree: one track, one group - the first parent named keeps it', () => {
  const t = normalizeGroupTree({ drums: ['kick'], perc: ['kick', 'shaker'] });
  assert.deepEqual(t.get('drums'), ['kick']);
  assert.deepEqual(t.get('perc'), ['shaker'], 'the second claim is dropped, not the whole entry');
});

test('normalizeGroupTree: drops self-membership, a repeated child, and `main` as a child', () => {
  const t = normalizeGroupTree({ drums: ['drums', 'kick', 'kick', GROUP_ROOT, 'snare'] });
  assert.deepEqual(t.get('drums'), ['kick', 'snare']);
});

test('normalizeGroupTree: the edge that closes a cycle goes, the rest of the tree stands', () => {
  const t = normalizeGroupTree({ a: ['b'], b: ['c'], c: ['a', 'd'] });
  assert.deepEqual(t.get('a'), ['b']);
  assert.deepEqual(t.get('b'), ['c']);
  assert.deepEqual(t.get('c'), ['d'], 'c -> a would close the loop');
});

test('normalizeGroupTree: junk in, empty out - never a throw', () => {
  assert.equal(normalizeGroupTree(null).size, 0);
  assert.equal(normalizeGroupTree({ drums: 'kick' }).size, 0, 'a non-array value is not an entry');
  assert.equal(normalizeGroupTree({ drums: [1, '', null] }).size, 0);
});

test('ancestorsOf / descendantsOf: up the tree nearest first, down it in order', () => {
  const t = normalizeGroupTree({ drums: ['kick', 'snare'], kick: ['kickMain', 'kickFill'] });
  assert.deepEqual(ancestorsOf('kickFill', parentsOf(t)), ['kick', 'drums']);
  assert.deepEqual(ancestorsOf('drums', parentsOf(t)), []);
  assert.deepEqual(descendantsOf('drums', t), ['kick', 'kickMain', 'kickFill', 'snare']);
  assert.deepEqual(descendantsOf('kickMain', t), []);
});

test('markerResolver: a muted block does not silence an unmarked block of the same name', () => {
  const muted = { label: 'test', muted: true, soloed: false };
  const live = { label: 'test', muted: false, soloed: false };
  const r = markerResolver([muted, live], new Map(), new Map());
  assert.equal(r.isMuted(muted), true);
  assert.equal(r.isMuted(live), false);
  const soloed = { label: 'lead', muted: false, soloed: true };
  const twin = { label: 'lead', muted: false, soloed: false };
  const s = markerResolver([soloed, twin], new Map(), new Map());
  assert.equal(s.isSoloed(soloed), true);
  assert.equal(s.isSoloed(twin), false);
});

test('markerResolver: markers travel the tree, mute down, solo down and up, mute wins', () => {
  const t = normalizeGroupTree({ drums: ['kick', 'snare'], kick: ['kickMain', 'kickFill'] });
  const b = (label, muted = false, soloed = false) => ({ label, muted, soloed });
  const m = markerResolver([b('drums', true), b('kick'), b('kickFill')], t, parentsOf(t));
  assert.equal(m.isMuted(b('kickFill')), true, 'a group mute reaches the grandchildren');
  assert.equal(m.isMuted(b('bass')), false);
  const s = markerResolver([b('kick', false, true), b('drums'), b('snare')], t, parentsOf(t));
  assert.equal(s.isSoloed(b('kickMain')), true, 'solo reaches down');
  assert.equal(s.isSoloed(b('drums')), true, 'solo climbs to the group it mixes into');
  assert.equal(s.isSoloed(b('snare')), false, 'siblings are not soloed');
  const both = b('kick', true, true);
  const w = markerResolver([both], t, parentsOf(t));
  assert.equal(w.isSoloed(both), false, 'mute wins over solo');
  assert.equal(w.isSoloed(b('drums')), false);
  assert.equal(w.isMuted(b('kickMain')), true);
});

test('groupOrder: a group, then everything under it, indented by depth', () => {
  const t = normalizeGroupTree({ drums: ['kick', 'snare'], kick: ['kickMain', 'kickFill'] });
  const rows = groupOrder(['kickMain', 'drums', 'kick', 'snare', 'kickFill', 'bass'], t);
  assert.deepEqual(rows.map((r) => [r.label, r.depth]), [
    ['drums', 0], ['kick', 1], ['kickMain', 2], ['kickFill', 2], ['snare', 1], ['bass', 0],
  ]);
  assert.equal(rows.find((r) => r.label === 'kickFill').parent, 'kick');
});

test('groupOrder: a member whose group is not in the buffer stays, at the top level', () => {
  const t = normalizeGroupTree({ drums: ['kick'] });
  assert.deepEqual(groupOrder(['kick', 'bass'], t).map((r) => [r.label, r.depth]), [['kick', 0], ['bass', 0]]);
});

test("treeOfBlocks: the splitter's parent fields become the tree, in document order", () => {
  const t = treeOfBlocks([
    { label: 'drums', parent: null },
    { label: 'kick', parent: 'drums' },
    { label: 'kickMain', parent: 'kick' },
    { label: 'snare', parent: 'drums' },
    { label: 'bass', parent: null },
  ]);
  assert.deepEqual([...t.keys()], ['drums', 'kick']);
  assert.deepEqual(t.get('drums'), ['kick', 'snare']);
  assert.deepEqual(t.get('kick'), ['kickMain']);
});

test('treeOfBlocks: normalized on the way out - a duplicated label keeps its first parent', () => {
  const t = treeOfBlocks([
    { label: 'kick', parent: 'drums' },
    { label: 'kick', parent: 'perc' },
    { label: GROUP_ROOT, parent: 'drums' },
  ]);
  assert.deepEqual(t.get('drums'), ['kick'], 'main never becomes a child, and one track has one group');
  assert.equal(t.has('perc'), false);
});

// --- the routing ---

test('routeGroups: the group reads its own bus, its members send into it and go dry', () => {
  const blocks = blocksOf({ kick: group(), kickMain: s('bd*4'), kickFill: s('bd*8'), hat: s('hh*8') });
  const { groups, members } = routeGroups(blocks, undefined, { kick: ['kickMain', 'kickFill'] });
  assert.deepEqual([...groups], ['kick']);
  assert.deepEqual([...members], ['kickMain', 'kickFill']);
  const by = byLabel(blocks);
  assert.deepEqual(by.kick.inputSource, { io: 'audio', name: 'bus:kick' });
  assert.equal(isGroupSig(by.kick), false, 'resolved: the marker has done its job');
  assert.deepEqual(sends(by.kickMain), [{ name: 'kick', amount: 1 }]);
  assert.deepEqual(sends(by.kickFill), [{ name: 'kick', amount: 1 }]);
  assert.equal(by.kickMain.channel.dry.sample(0), 0);
  assert.deepEqual(sends(by.hat), [], 'a track in no group is untouched');
  assert.equal(by.hat.channel.dry, undefined);
});

test("routeGroups: the bus is named by busOf, so two decks' groups do not share one", () => {
  const blocks = blocksOf({ kick: group(), kickMain: s('bd*4') });
  routeGroups(blocks, (label) => `b:${label}`, { kick: ['kickMain'] });
  assert.equal(blocks[0].sig.inputSource.name, 'bus:b:kick');
  assert.deepEqual(sends(blocks[1].sig), [{ name: 'b:kick', amount: 1 }]);
});

test('routeGroups: a member of a track that is NOT a group plays as it always did', () => {
  const blocks = blocksOf({ kick: s('bd*4'), kickFill: s('bd*8') });
  const { groups, members } = routeGroups(blocks, undefined, { kick: ['kickFill'] });
  assert.equal(groups.size, 0);
  assert.equal(members.size, 0);
  assert.deepEqual(sends(blocks[1].sig), [], 'losing a group frees its members, never silences them');
  assert.equal(blocks[1].sig.channel.dry, undefined);
});

test("routeGroups: a member's own .dry() and an existing send to the bus are respected", () => {
  const blocks = blocksOf({ kick: group(), kickMain: s('bd*4').dry(1), kickWet: s('bd*8').bus('kick', 0.5) });
  routeGroups(blocks, undefined, { kick: ['kickMain', 'kickWet'] });
  assert.equal(blocks[1].sig.channel.dry.sample(0), 1, 'an explicit dry stands');
  assert.deepEqual(sends(blocks[2].sig), [{ name: 'kick', amount: 0.5 }], 'not sent twice');
  assert.equal(blocks[2].sig.channel.dry.sample(0), 0);
});

test('routeGroups: a SUBGROUP reads its own bus and sends into its parent', () => {
  const blocks = blocksOf({ drums: group(), kick: group(), kickMain: s('bd*4'), snare: s('sd*2') });
  const { members } = routeGroups(blocks, undefined, { drums: ['kick', 'snare'], kick: ['kickMain'] });
  const by = byLabel(blocks);
  assert.deepEqual(by.kick.inputSource, { io: 'audio', name: 'bus:kick' }, 'still reads its own');
  assert.deepEqual(sends(by.kick), [{ name: 'drums', amount: 1 }], '...and sends into its parent');
  assert.equal(by.kick.channel.dry.sample(0), 0);
  assert.deepEqual(sends(by.kickMain), [{ name: 'kick', amount: 1 }], 'two levels down, one hop up');
  assert.deepEqual(sends(by.snare), [{ name: 'drums', amount: 1 }]);
  assert.deepEqual(sends(by.drums), [], 'the top of the tree plays out');
  assert.equal(members.has('kick'), true);
  assert.equal(members.has('drums'), false);
});

test('routeGroups: with a `main:` group, everything ungrouped reaches it', () => {
  const blocks = blocksOf({ main: group(), drums: group(), kick: s('bd*4'), bass: s('bass') });
  const { routedParents } = routeGroups(blocks, undefined, { drums: ['kick'] });
  const by = byLabel(blocks);
  assert.deepEqual(sends(by.bass), [{ name: 'main', amount: 1 }], 'a loose track goes to the root');
  assert.deepEqual(sends(by.drums), [{ name: 'main', amount: 1 }], '...and so does a top-level group');
  assert.deepEqual(sends(by.kick), [{ name: 'drums', amount: 1 }], 'a grouped track keeps its own group');
  assert.deepEqual(sends(by.main), [], 'the root itself plays out');
  assert.deepEqual(by.main.inputSource, { io: 'audio', name: 'bus:main' });
  assert.equal(routedParents.get('bass'), GROUP_ROOT);
  assert.equal(routedParents.get('kick'), 'drums');
  assert.equal(routedParents.has('main'), false);
});

test('routeGroups: no `main:` block, no root routing - tracks play straight out', () => {
  const blocks = blocksOf({ kick: s('bd*4'), bass: s('bass') });
  const { members } = routeGroups(blocks, undefined, {});
  assert.equal(members.size, 0);
  assert.deepEqual(sends(blocks[0].sig), []);
  assert.equal(blocks[0].sig.channel.dry, undefined, 'a mastering chain costs nothing until it is asked for');
});

test("routeGroups: with no tree given, the blocks' own parent fields route", () => {
  const blocks = [
    { label: 'kick', sig: group(), parent: null },
    { label: 'kickMain', sig: s('bd*4'), parent: 'kick' },
    { label: 'hat', sig: s('hh*8'), parent: null },
  ];
  const { members } = routeGroups(blocks);
  assert.deepEqual([...members], ['kickMain']);
  assert.deepEqual(sends(blocks[1].sig), [{ name: 'kick', amount: 1 }]);
  assert.deepEqual(sends(blocks[2].sig), []);
});

// ---------------------------------------------------------------------------------------------
// Event transforms on a group: kept on the group and replayed on every member pattern.
// ---------------------------------------------------------------------------------------------

import { n, clips, Signal } from './src/signal.mjs';
import { applyGroupTransforms } from './src/groups.mjs';

const onsets = (sig, cycle = 0) => sig.stepsForCycle(cycle).filter((st) => st.value != null);
const valuesOf = (sig, cycle = 0) => onsets(sig, cycle).map((st) => st.value);
const tree = (entries) => entries.map(([label, sig, parent = null]) => ({ label, sig, parent }));

test('a transform on a group no longer throws: .ply() is kept, not run on the group', () => {
  const g = group({}).when(n('1'), (x) => x.ply(2));
  assert.equal(isGroupSig(g), true);
  assert.deepEqual(g.groupOps.map((op) => op.path), [['when']]);
});

test('applyGroupTransforms: every member pattern gets the group\'s fill', () => {
  const blocks = tree([
    ['drums', group({}).when(n('1'), (x) => x.ply(2))],
    ['kick', s('bd*4'), 'drums'],
    ['hats', s('hh*8'), 'drums'],
    ['bass', s('bass*2')],
  ]);
  applyGroupTransforms(blocks);
  const by = byLabel(blocks);
  assert.equal(onsets(by.kick).length, 8);
  assert.equal(onsets(by.hats).length, 16);
  assert.equal(onsets(by.bass).length, 2, 'a track outside the group is untouched');
});

test('applyGroupTransforms: a falsy .when() condition leaves members as written', () => {
  const blocks = tree([['drums', group({}).when(n('0'), (x) => x.ply(2))], ['kick', s('bd*4'), 'drums']]);
  applyGroupTransforms(blocks);
  assert.equal(onsets(byLabel(blocks).kick).length, 4);
});

test('applyGroupTransforms: nested groups apply nearest first, out to the top', () => {
  const blocks = tree([
    ['drums', group({}).mul(10)],
    ['perc', group({}).add(1), 'drums'],
    ['a', n('1'), 'perc'],
    ['b', n('2'), 'drums'],
  ]);
  applyGroupTransforms(blocks);
  const by = byLabel(blocks);
  assert.deepEqual(valuesOf(by.a), [20], '(1 + 1) * 10: the member, then its group, then the one above');
  assert.deepEqual(valuesOf(by.b), [20]);
});

test('applyGroupTransforms: a main root reaches every track that reaches it', () => {
  const blocks = tree([['main', group().fast(2)], ['kick', s('bd')], ['drums', group({})], ['hat', s('hh'), 'drums']]);
  applyGroupTransforms(blocks);
  const by = byLabel(blocks);
  assert.equal(onsets(by.kick).length, 2);
  assert.equal(onsets(by.hat).length, 2);
});

test('methods with a group meaning stay on the group\'s own track', () => {
  const g = group({}).fx('Reverb').param('Mix', 0.2).gain(0.5).postgain(0.8).pan(-0.3).bus('verb', 0.5).color('red');
  assert.deepEqual(g.groupOps, []);
  assert.equal(g.fxChain.length, 1);
  assert.equal(g.channel.gain.constVal, 0.5);
  assert.equal(g.channel.postgain.constVal, 0.8);
  assert.equal(g.channel.pan.constVal, -0.3);
  assert.deepEqual(sends(g), [{ name: 'verb', amount: 0.5 }]);
  const blocks = tree([['drums', g], ['kick', s('bd*4'), 'drums']]);
  applyGroupTransforms(blocks);
  const kick = byLabel(blocks).kick;
  assert.equal(kick.fxChain.length, 0);
  assert.equal(kick.channel.gain, undefined);
});

test('a group\'s own methods and its transforms chain in any order', () => {
  const g = group({}).ply(2).fx('Reverb').fast(2).postgain(0.5);
  assert.deepEqual(g.groupOps.map((op) => op.path), [['ply'], ['fast']]);
  assert.equal(g.fxChain.length, 1);
  assert.equal(isGroupSig(g), true);
});

test('members that are not patterns (audio(), clips()) are left alone', () => {
  const input = audio('mic');
  const roll = clips();
  const blocks = tree([['drums', group({}).ply(2)], ['mic', input, 'drums'], ['row', roll, 'drums'], ['kick', s('bd'), 'drums']]);
  applyGroupTransforms(blocks);
  const by = byLabel(blocks);
  assert.equal(by.mic, input);
  assert.equal(by.row, roll);
  assert.equal(onsets(by.kick).length, 2);
});

test('randomness decides per member unless a seed is given', () => {
  const pattern = () => s('hh*16');
  const differ = (a, b) => [0, 1, 2, 3].some((c) => valuesOf(a, c).length !== valuesOf(b, c).length
    || onsets(a, c).some((st, i) => st.start !== onsets(b, c)[i].start));
  const free = tree([['drums', group({}).degrade(0.5)], ['a', pattern(), 'drums'], ['b', pattern(), 'drums']]);
  applyGroupTransforms(free);
  assert.equal(differ(byLabel(free).a, byLabel(free).b), true, 'each member draws its own seed');
  const pinned = tree([['drums', group({}).degrade(0.5, 7)], ['a', pattern(), 'drums'], ['b', pattern(), 'drums']]);
  applyGroupTransforms(pinned);
  assert.equal(differ(byLabel(pinned).a, byLabel(pinned).b), false, 'a given seed is shared');
  const some = tree([['drums', group({}).sometimes(0.5, (x) => x.ply(2), { seed: 3 })], ['a', pattern(), 'drums'], ['b', pattern(), 'drums']]);
  applyGroupTransforms(some);
  assert.equal(differ(byLabel(some).a, byLabel(some).b), false);
});

test('binop modifiers and userland methods are replayed too', () => {
  Signal.prototype.twice = function twice() { return this.ply(2); };
  try {
    const blocks = tree([['g', group({}).add.squeeze(n('1')).twice()], ['a', n('1'), 'g']]);
    applyGroupTransforms(blocks);
    assert.deepEqual(valuesOf(byLabel(blocks).a), [2, 2]);
  } finally {
    delete Signal.prototype.twice;
  }
});

test('applyGroupTransforms: the group block gets its plain Sig back, and still routes', () => {
  const blocks = tree([['drums', group({}).ply(2)], ['kick', s('bd'), 'drums']]);
  applyGroupTransforms(blocks);
  assert.equal(blocks[0].sig._groupTarget, undefined);
  assert.throws(() => blocks[0].sig.ply(2), /needs a step pattern/, 'outside the build, the group is an ordinary Sig');
  const routed = routeGroups(blocks);
  assert.deepEqual([...routed.groups], ['drums']);
  assert.deepEqual(sends(byLabel(blocks).kick), [{ name: 'drums', amount: 1 }]);
});

test('applyGroupTransforms: a replay that throws is reported against the group', () => {
  const blocks = tree([['drums', group({}).when(n('1'), () => 5)], ['kick', s('bd'), 'drums']]);
  assert.throws(
    () => applyGroupTransforms(blocks, { fail: (err, b) => new Error(`${b.label}: ${err.message}`) }),
    /^Error: drums: .*\.when\(\) callback must return a pattern/,
  );
});
