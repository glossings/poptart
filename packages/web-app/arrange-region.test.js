'use strict';

// The arrangement painter's time region (public/client.js): the span of song the copy / cut /
// paste / duplicate / delete ops act on, and how a clip that only partly overlaps it is treated.
//
// The two edge rules are the whole substance of the feature and neither is visible in the UI until
// it is wrong: copying bars 8..16 of a 32-bar clip has to yield eight bars, and clearing the middle
// of a clip has to leave the two ends still sounding. Both are pure list arithmetic, lifted out of
// the shipped client.js rather than copied.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, 'public', 'client.js'), 'utf8');

function grab(name) {
  const at = SRC.indexOf(`function ${name}(`);
  assert.ok(at > 0, `${name} not found in client.js - this test needs updating`);
  let depth = 0;
  let end = SRC.indexOf('{', at);
  for (let i = end; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  return SRC.slice(at, end);
}

const LIFTED = ['arTimeRegion', 'arRegionRows', 'arRowInRegion', 'arClipsIn', 'arClearTime', 'arClipPiece', 'arSpanClips']
  .map(grab).join('\n\n');

// A row is a base label here, exactly as it is in the painter: `kick#fill` paints onto `kick`'s
// row, so the row helpers the lifted code calls are that one rule and nothing else.
const baseOf = (l) => String(l).split('#')[0];
const rowEnv = { arRowOfLabel: (l) => baseOf(l), arRowLabel: (r) => r };

/** The lifted region functions over a fake painter. */
function painter({ clips = [], sel = [], regionSpan = null, regionRows = null, selRegion = null } = {}) {
  const arState = { clips, sel: new Set(sel), regionSpan, regionRows, selRegion };
  const env = { arState, ...rowEnv };
  const keys = Object.keys(env);
  // eslint-disable-next-line no-new-func
  const build = new Function(...keys, `${LIFTED}\nreturn { arTimeRegion, arRegionRows, arClipsIn, arClearTime, arSpanClips };`);
  return { fns: build(...keys.map((k) => env[k])), arState };
}

const clip = (label, start, len) => ({ label, start, len });
const shape = (cs) => cs.map((c) => [c.label, c.start, c.len]);

// ---------------------------------------------------------------------------------------------
// What marks a region
// ---------------------------------------------------------------------------------------------

test('nothing marked is no region at all', () => {
  assert.equal(painter().fns.arTimeRegion(), null);
});

test('selected clips mark the span they cover', () => {
  const a = clip('drums', 4, 4);
  const b = clip('bass', 12, 2);
  assert.deepEqual(painter({ clips: [a, b], sel: [a, b] }).fns.arTimeRegion(), [4, 14]);
});

test('a dragged span marks one, and unions with any selected clips', () => {
  const a = clip('drums', 4, 4);
  assert.deepEqual(painter({ regionSpan: [16, 24] }).fns.arTimeRegion(), [16, 24]);
  assert.deepEqual(painter({ clips: [a], sel: [a], regionSpan: [16, 24] }).fns.arTimeRegion(), [4, 24]);
});

test('a picked loop region marks one too - that is the point of picking it', () => {
  const chorus = { name: 'chorus', start: 8, end: 16 };
  assert.deepEqual(painter({ selRegion: chorus }).fns.arTimeRegion(), [8, 16]);
  // and it unions like the rest, so a loop plus a clip past it covers both
  const tail = clip('outro', 20, 4);
  assert.deepEqual(painter({ clips: [tail], sel: [tail], selRegion: chorus }).fns.arTimeRegion(), [8, 24]);
});

test('a zero-width mark is not a region', () => {
  assert.equal(painter({ regionSpan: [8, 8] }).fns.arTimeRegion(), null);
  assert.equal(painter({ selRegion: { name: 'x', start: 4, end: 4 } }).fns.arTimeRegion(), null);
});

// ---------------------------------------------------------------------------------------------
// Copying: what comes out of a span
// ---------------------------------------------------------------------------------------------

test('clips are trimmed to the span and their starts measured from it', () => {
  const { fns } = painter({
    clips: [
      clip('long', 0, 32), // straddles the whole span
      clip('inside', 10, 2), // wholly within
      clip('head', 6, 4), // overlaps the front edge
      clip('tail', 14, 4), // overlaps the back edge
      clip('before', 0, 4), // clear of it
      clip('after', 20, 4),
    ],
  });
  assert.deepEqual(shape(fns.arClipsIn(8, 16)), [
    ['long', 0, 8], // eight bars, not thirty-two
    ['inside', 2, 2],
    ['head', 0, 2], // only the part inside, at the span's start
    ['tail', 6, 2],
  ]);
});

test('a clip merely touching an edge is not in the span', () => {
  const { fns } = painter({ clips: [clip('a', 4, 4), clip('b', 16, 4)] });
  assert.deepEqual(fns.arClipsIn(8, 16), [], 'ending exactly at 8 and starting exactly at 16');
});

test('a copied section keeps each clip on its own variation', () => {
  const { fns } = painter({ clips: [clip('kick', 8, 4), clip('hat#fill', 8, 4)] });
  const copied = fns.arClipsIn(8, 12);
  assert.deepEqual(copied.map((c) => c.label), ['kick', 'hat#fill'], 'the label is the block, variation and all');
});

// ---------------------------------------------------------------------------------------------
// Clearing: what a cut leaves behind
// ---------------------------------------------------------------------------------------------

test('clearing empties the span without moving anything else', () => {
  const { fns, arState } = painter({
    clips: [clip('before', 0, 4), clip('inside', 10, 2), clip('after', 20, 4)],
  });
  fns.arClearTime(8, 16);
  assert.deepEqual(shape(arState.clips), [['before', 0, 4], ['after', 20, 4]],
    'the clips outside stay exactly where they were - this is not a ripple delete');
});

test('a clip lying across the whole span is split in two', () => {
  const { fns, arState } = painter({ clips: [clip('long', 0, 32)] });
  fns.arClearTime(8, 16);
  assert.deepEqual(shape(arState.clips), [['long', 0, 8], ['long', 16, 16]],
    'it was sounding either side of what was taken, so both ends have to remain');
});

test('a clip overlapping one edge is trimmed to what survives', () => {
  const head = painter({ clips: [clip('head', 4, 8)] }); // 4..12, region 8..16
  head.fns.arClearTime(8, 16);
  assert.deepEqual(shape(head.arState.clips), [['head', 4, 4]]);

  const tail = painter({ clips: [clip('tail', 12, 8)] }); // 12..20
  tail.fns.arClearTime(8, 16);
  assert.deepEqual(shape(tail.arState.clips), [['tail', 16, 4]]);
});

test('clearing drops the selection, since what was selected may no longer exist', () => {
  const c = clip('gone', 10, 2);
  const { fns, arState } = painter({ clips: [c], sel: [c] });
  fns.arClearTime(8, 16);
  assert.equal(arState.clips.length, 0);
  assert.equal(arState.sel.size, 0);
});

// ---------------------------------------------------------------------------------------------
// The wiring
// ---------------------------------------------------------------------------------------------

test('the loops strip drags a span with the arrow and a loop with the pencil', () => {
  assert.match(SRC, /arState\.drag = \{ kind: 'region', a, b: a \+ arCell\(\) \}/, 'pencil still draws a loop');
  assert.match(SRC, /arState\.drag = \{ kind: 'timeSel', a: Math\.max\(0, arBarsOf\(x\)\), x0: x \}/, 'arrow drags a span');
});

test('the clipboard ops are bound, and the ripple ops keep their own keys', () => {
  assert.match(SRC, /arCopyTime\(\{ cut: e\.key\.toLowerCase\(\) === 'x' \}\)/);
  assert.match(SRC, /e\.key\.toLowerCase\(\) === 'v'\) \{ arPasteTime\(\)/);
  // ...and they do not read shift: the rest of the family is shifted (cmd+shift+D, cmd+shift+
  // backspace), and the clipboard has only the one meaning here, so a hand that stays on shift for
  // the whole group still copies, cuts and pastes the span.
  assert.ok(!/mod && !e\.shiftKey && \(e\.key\.toLowerCase\(\) === 'c'/.test(SRC), 'cmd+shift+C copies too');
  assert.ok(!/mod && !e\.shiftKey && e\.key\.toLowerCase\(\) === 'v'/.test(SRC), 'cmd+shift+V pastes too');
  assert.match(SRC, /\(e\.key === 'Delete' \|\| e\.key === 'Backspace'\)\) \{ arTimeDelete\(\)/);
  assert.match(SRC, /e\.key\.toLowerCase\(\) === 'd'\) \{ arTimeDuplicate\(\)/);
});

test('the ops that consume a span let go of the loop region that marked it', () => {
  // Otherwise the insert stretches that loop over both copies and the next press acts on double
  // the span - the gesture would grow instead of walking.
  const dup = grab('arTimeDuplicate');
  assert.match(dup, /arState\.selRegion = null;/);
  const del = grab('arTimeDelete');
  assert.match(del, /arState\.selRegion = null;/);
  // ...and escape can dismiss it, or the band it lights would be stuck on screen
  assert.match(SRC, /if \(arState\.regionSpan \|\| arState\.sel\.size \|\| arState\.selRegion \|\| arState\.autoSel\) \{\s*arDropSelection\(\{ keepInsert: true \}\);/);
});

test('the insert marker outlives the painter, per deck', () => {
  // closing keeps it, opening puts it back, and both decks' plays read it painter open or shut
  assert.match(grab('closeArrangeEditor'), /if \(arState\) arKeptInsert\[arDeck\] = arState\.insert;/);
  assert.match(grab('openArrangeEditor'), /const kept = arKeptInsert\[arDeck\];/);
  assert.match(grab('arMarkerFor'), /arState && arDeck === deck \? arState\.insert : arKeptInsert\[deck\]/);
  assert.match(SRC, /const arrangeFrom = start && arMarkerFor\('a'\) != null/);
  assert.match(grab('arDropSelection'), /if \(!opts\?\.keepInsert\) arState\.insert = null;/);
});

// ---------------------------------------------------------------------------------------------
// Split and join
//
// The two edits a painted arrangement is mostly made of, and the two whose arithmetic is easy to
// get subtly wrong: a split has to leave the same music sounding (two clips back to back, same
// variation), and a join has to swallow the gaps between what it joins without moving anything.
// ---------------------------------------------------------------------------------------------

/** The split/join/duplicate ops over a fake painter. Writes and redraws are counted, not performed. */
function ops({ clips = [], sel = [], insert = null, regionSpan = null, regionRows = null, track = null } = {}) {
  const arState = {
    clips, sel: new Set(sel), insert, regionSpan, regionRows, selRegion: null, focus: 0, loops: [],
    track: track ?? baseOf(clips[0]?.label ?? '') ?? null,
  };
  const logged = [];
  const env = {
    arState,
    logLine: (line) => logged.push(line),
    chordLabel: (combo) => combo, // chords.js's, as the browser has it - the log lines name a key
    writeArrangeCall: () => {},
    drawArrange: () => {},
    arSyncControls: () => {},
    arTimeHint: () => {},
    ...rowEnv, // rows are bases; a variation's clips sit on its base's row
  };
  const LIFT = ['arSplitPoints', 'arOpTargets', 'arSplitClips', 'arJoinClips',
    'arRegionRows', 'arRowInRegion', 'arClipsIn', 'arClipOverlaps', 'arDuplicate', 'arClipPiece',
    'arTimeRegion', 'arInsertTime', 'arTimeDuplicate', 'arReserveStands', 'arSettleReserve', 'arResolveOverlaps'].map(grab).join('\n\n');
  const keys = Object.keys(env);
  // eslint-disable-next-line no-new-func
  const build = new Function(...keys, `const arHeldClips = () => new Set([...arState.sel, ...(arState.drag?.targets ?? [])]);\n${LIFT}\nreturn { arResolveOverlaps, arSettleReserve, arSplitClips, arJoinClips, arSplitPoints, arOpTargets, arClipOverlaps, arDuplicate, arInsertTime, arTimeDuplicate };`);
  return { fns: build(...keys.map((k) => env[k])), arState, logged };
}

const clips = (st) => [...st.clips]
  .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0) || a.start - b.start)
  .map((c) => [c.label, c.start, c.len]);

test('a split at the marker makes two clips of one, same block, same music', () => {
  const a = { label: 'kick', start: 0, len: 8 };
  const { fns, arState } = ops({ clips: [a], sel: [a], insert: 3 });
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [['kick', 0, 3], ['kick', 3, 5]]);
  assert.equal(arState.sel.size, 0, 'and a cut at a marker hands back nothing to hold');
});

test('a variation splits into two clips of the same variation - making one unique is a separate choice', () => {
  const a = { label: 'kick#fill', start: 4, len: 8 };
  const { fns, arState } = ops({ clips: [a], sel: [a], insert: 8, track: 'kick' });
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [['kick#fill', 4, 4], ['kick#fill', 8, 4]]);
  assert.ok(!/arMakeUnique\(pieces/.test(grab('arSplitClips')), 'a split never forks a block on its own');
});

test('splitting a clips() clip leaves both halves on ONE roll, the second one entered part way', () => {
  // The same rule as above, drawn out: a cut divides where you can grab the part, never what it
  // plays. Both pieces name the roll the whole clip named, and the second says how far into it it
  // starts, so bar 8 goes on sounding exactly as it did (see clips() in pattern-core).
  const a = { label: 'kick', start: 4, len: 8, roll: 'kick2' };
  const { fns, arState } = ops({ clips: [a], sel: [a], insert: 8, track: 'kick' });
  fns.arSplitClips();
  assert.deepEqual([...arState.clips].sort((x, y) => x.start - y.start), [
    { label: 'kick', start: 4, len: 4, roll: 'kick2' },
    { label: 'kick', start: 8, len: 4, roll: 'kick2', off: 4 },
  ]);
  // ...and splitting one that was ALREADY part way in adds to the offset it had.
  const b = { label: 'kick', start: 0, len: 8, roll: 'kick2', off: 2 };
  const two = ops({ clips: [b], sel: [b], insert: 4, track: 'kick' });
  two.fns.arSplitClips();
  assert.deepEqual([...two.arState.clips].sort((x, y) => x.start - y.start), [
    { label: 'kick', start: 0, len: 4, roll: 'kick2', off: 2 },
    { label: 'kick', start: 4, len: 4, roll: 'kick2', off: 6 },
  ]);
});

test('a marker split takes the clip on the selected ROW, whichever variation it is', () => {
  const k = { label: 'kick#fill', start: 0, len: 8 };
  const b = { label: 'bass', start: 0, len: 8 };
  const { fns, arState } = ops({ clips: [k, b], insert: 4, track: 'kick' });
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [['bass', 0, 8], ['kick#fill', 0, 4], ['kick#fill', 4, 4]]);
});

test('a marked span splits at BOTH its edges, on every track it crosses', () => {
  const k = { label: 'kick', start: 0, len: 16 };
  const b = { label: 'bass', start: 0, len: 16 };
  const { fns, arState } = ops({ clips: [k, b], regionSpan: [4, 8] });
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [
    ['bass', 0, 4], ['bass', 4, 4], ['bass', 8, 8],
    ['kick', 0, 4], ['kick', 4, 4], ['kick', 8, 8],
  ]);
});

test('with only a marker down, the split is the track you are on - not every track at once', () => {
  const k = { label: 'kick', start: 0, len: 8 };
  const b = { label: 'bass', start: 0, len: 8 };
  const { fns, arState } = ops({ clips: [k, b], insert: 4, track: 'kick' });
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [['bass', 0, 8], ['kick', 0, 4], ['kick', 4, 4]]);
});

test('a marker that no clip crosses cuts nothing, and says so rather than erroring', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const { fns, arState, logged } = ops({ clips: [a], sel: [a], insert: 4 }); // exactly its end
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [['kick', 0, 4]], 'an edge is not inside');
  assert.match(logged.join('\n'), /no clip crosses the marker/);
});

test('join makes one clip from the first onset to the last end, gaps swallowed', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const b = { label: 'kick', start: 12, len: 4 };
  const { fns, arState } = ops({ clips: [a, b], sel: [a, b] });
  fns.arJoinClips();
  assert.deepEqual(clips(arState), [['kick', 0, 16]]);
});

test('join is per track: two rows joined at once stay two clips', () => {
  const k1 = { label: 'kick', start: 0, len: 4 };
  const k2 = { label: 'kick', start: 8, len: 4 };
  const b1 = { label: 'bass', start: 0, len: 2 };
  const b2 = { label: 'bass', start: 6, len: 2 };
  const { fns, arState } = ops({ clips: [k1, k2, b1, b2], sel: [k1, k2, b1, b2] });
  fns.arJoinClips();
  assert.deepEqual(clips(arState), [['bass', 0, 8], ['kick', 0, 12]]);
});

test('join keeps the FIRST variation and says which it swallowed', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const b = { label: 'kick#fill', start: 4, len: 4 };
  const { fns, arState, logged } = ops({ clips: [a, b], sel: [a, b] });
  fns.arJoinClips();
  assert.deepEqual(clips(arState), [['kick', 0, 8]], 'one row, one clip, the first one\'s block');
  assert.match(logged.join('\n'), /kick#fill is no longer heard here/);
});

test('a span joins what it overlaps without being told which clips', () => {
  const a = { label: 'kick', start: 0, len: 2 };
  const b = { label: 'kick', start: 4, len: 2 };
  const c = { label: 'kick', start: 20, len: 2 };
  const { fns, arState } = ops({ clips: [a, b, c], regionSpan: [0, 8] });
  fns.arJoinClips();
  assert.deepEqual(clips(arState), [['kick', 0, 6], ['kick', 20, 2]], 'the one outside is left alone');
});

test('one clip is already joined, and says so rather than doing nothing', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const { fns, logged } = ops({ clips: [a], sel: [a] });
  fns.arJoinClips();
  assert.match(logged.join('\n'), /already joined/);
});

test('the title picks the clip up, the body marks the time under it', () => {
  // The title/body split, and the reason it works: a clip is an object at the top and a stretch of song
  // below. Without the second half there is nowhere to put a marker, and nothing to split at.
  assert.match(SRC, /part: y < top \+ AR_CLIP_TITLE_H \? 'title' : 'body'/);
  assert.match(SRC, /if \(hit && \(picked \|\| hit\.edge \|\| hit\.part === 'title'\)\) \{/, 'the title drags the clip');
  assert.match(SRC, /arState\.insert = Math\.max\(0, arSnapTo\(arBarsOf\(x\)\)\);\n\s+arState\.drag = \{ kind: 'timeSel'/,
    'the body sets the marker and drags a span');
  assert.match(SRC, /if \(mod && e\.key\.toLowerCase\(\) === 'e'\) \{ arSplitClips\(\); e\.preventDefault\(\); return; \}/);
  assert.match(SRC, /if \(mod && e\.key\.toLowerCase\(\) === 'j'\) \{ arJoinClips\(\); e\.preventDefault\(\); return; \}/);
});

test('a clip is a block: double-clicking it opens that block to edit, and the title says which', () => {
  // A clip names a block, and on an ordinary track that is the whole of what it says: there is no
  // variation of that track to choose between and no brush to choose one with. What it plays is
  // one track's code, and the code is a double-click away.
  assert.ok(!/arBrushFor|arSetBrush|arCreateVariation/.test(SRC), 'the brush that chose between variations is gone');
  assert.ok(!/#fill|variant|baseLabel/.test(grab('arSplitClips')), 'and a clip carries no variation of its own');
  assert.match(SRC, /if \(arIsClipsRow\(clip\.label\) && arOpenClipRoll\(clip\)\) \{ drawArrange\(\); return; \}\n\s+arEditBlock\(clip\.label\);/);
  assert.match(SRC, /ctx\.fillText\(entry == null \? arClipTitle\(c\.label, c\) :/, 'the title, plus the bar it enters at when that is not bar 1');
});

test('a clips() row is the one place a clip carries its own notes - and it says so in its title', () => {
  // The opted-in shape: `kick: clips()` has no pattern of its own, so its clips supply the notes
  // and the double-click opens THOSE rather than the code. Nothing about any other row changes,
  // which is what keeps "a clip names a block" true everywhere it was true before.
  assert.match(grab('arClipTitle'), /clip\?\.roll && arIsClipsRow\(label\) \? clip\.roll : label/);
  assert.match(grab('arClipsLabels'), /\\bclips\\s\*\\\(/, 'a clips() row is one whose block calls it');
  // Painting is how a part comes into being there, and every paint is a NEW part: dipping the
  // brush in an existing clip would be a mode you could not see. Copying one is the linked case.
  assert.equal((SRC.match(/if \(arIsClipsRow\(label\)\) clip\.roll = arMintRoll\(label\);/g) ?? []).length, 2,
    'both paint gestures - the pencil and the arrow\'s double-click - mint one');
  assert.match(grab('arUnlinkClips'), /arClipsOfRoll\(c\.roll\)\.length > 1/, 'only a shared roll can be made unique');
});

test('the pencil paints the row it is put on - groups included; only an orphan takes none', () => {
  // Rows and tracks are 1:1, so painting needs no aim: the row IS the answer. A group's row paints
  // too - its clips gate the whole submix, and unpainted it passes its members through (drawn as a
  // ghost union). The one row that can't take paint is an orphan's, whose block is gone.
  assert.match(SRC, /const label = arPaintLabel\(row\);\n\s+if \(!label\) \{ drawArrange\(\); return; \}/);
  assert.match(grab('arPaintLabel'), /r && r\.own \? r\.label : null/);
  assert.match(SRC, /if \(arRowLabel\(lane\) == null \|\| arPaintLabel\(lane\) != null\) continue;/,
    'and those rows dim while the pencil is in hand');
  assert.match(grab('drawArrange'), /drawn as a GHOST/, "an unpainted group's row shows the union of its members");
  // Dragging is the one gesture that does NOT retarget onto a group: a drop there would silently
  // turn a part into a submix gate, so the clip keeps its own label instead.
  assert.match(grab('arDropLabel'), /r && r\.own && !r\.group \? r\.label : null/);
  assert.match(SRC, /c\.label = rowShift !== 0 \? arDropLabel\(o\.row \+ rowShift\) \?\? o\.label : o\.label;/);
  // ...and the first clip painted onto a group's row says what it means, once.
  assert.match(grab('arNoteGroupClip'), /gate the whole/);
  assert.equal((SRC.match(/arNoteGroupClip\(label\);/g) ?? []).length, 2, 'both paint paths say it');
});

test("a FOLDED group's row draws its members squished into thin sub-lanes", () => {
  // The zoomed-out picture a folded group track shows in any DAW: one thin colored band per
  // member, in tree order, instead of full-height clips stacked opaque on one rectangle. The
  // group's OWN clips (the submix gate) still draw full-height with a title.
  const draw = grab('drawArrange');
  assert.match(draw, /const squishLanes = new Map\(\);/);
  assert.match(draw, /arCollapsed\(\)\.has\(r\.label\)/);
  assert.match(draw, /if \(squish\?\.has\(c\.label\)\) \{[\s\S]{0,400}continue;/,
    'a squished member clip skips the border/title drawing entirely');
});

test('leaving the arrangement with a clip selected lands on its block', () => {
  assert.match(grab('closeArrangeEditor'), /const picked = arState \? \[\.\.\.arState\.sel\]\[0\]\?\.label \?\? null : null;/);
  assert.match(grab('closeArrangeEditor'), /if \(picked\) arGotoBlock\(picked\);/);
});

test('the editing verbs take the edit modifier, never both - the app chords are their own family', () => {
  // app+A opens the arrangement, mod+A selects every clip in it. A panel that took either key for
  // its editing verbs made those two the same keystroke, which is what this asks about: every
  // keydown that offers copy / paste / duplicate / select-all reads one family, not both.
  //
  // The two families themselves live in public/chords.js, shared with the guide so a chord is
  // bound and written by the same rule - see the note at the head of that file.
  const CHORDS = fs.readFileSync(path.join(__dirname, 'public', 'chords.js'), 'utf8');
  assert.match(CHORDS, /function editMod\(e\) \{\n\s+return IS_MAC \? e\.metaKey && !e\.ctrlKey : e\.ctrlKey && !e\.metaKey;/);
  assert.match(CHORDS, /function appMod\(e\) \{\n\s+return IS_MAC \? e\.ctrlKey && !e\.metaKey && !e\.altKey : e\.altKey && !e\.ctrlKey && !e\.metaKey;/);
  const keys = grab('initArrangeCanvas');
  assert.match(keys, /const mod = editMod\(e\);/);
  assert.ok(!/const mod = e\.metaKey \|\| e\.ctrlKey;/.test(keys), 'no key handler takes either modifier');
  // No handler anywhere reads either family - that is the rule, and the count below is only the
  // census that keeps a new one from slipping in unexamined.
  assert.equal((SRC.match(/const (mod|meta) = e\.metaKey \|\| e\.ctrlKey;/g) ?? []).length, 0,
    'a key handler somewhere takes either modifier');
  // ...and the roll, the sample lists, the library browser, the groove lanes and the shape editor
  // answer the same way. Six: the browser keys ONE table now where it used to key three separate lists.
  assert.equal((SRC.match(/const (mod|meta) = editMod\(e\);/g) ?? []).length, 6);
});

test('a marked span is shaded over the tracks, not only on the ruler', () => {
  // The ruler band was enough while a span was something you dragged out up there. A drag across a
  // clip's body marks one now, so it has to be visible where the drag happened - over the music.
  const draw = grab('drawArrange');
  assert.match(draw, /for \(const \[top, bot\] of bands\) ctx\.fillRect\(sx0, top, sx1 - sx0, bot - top\);/,
    'the span is filled over the rows it covers');
  // ...and the full height is still what a region covering every row draws (see arRegionRows)
  assert.match(draw, /if \(!timeRows\) bands\.push\(\[gridTop, gridBottom\]\);/);
  assert.match(draw, /ctx\.fillRect\(rx0, AR_RULER_TOP, rx1 - rx0, AR_RULER\)/, '...and still banded on the ruler');
  // The insert marker stays quieter than the playhead: an arrow in the ruler and a glow, not a
  // second hard rule down the song competing with the thing that is actually moving.
  assert.match(draw, /ctx\.shadowBlur = 5;/);
  assert.match(draw, /ctx\.lineTo\(ix, AR_LANES_TOP - 1\);/, 'the arrow points down at the place');
});

test('backspace over a marked section clears its clips and leaves the time standing', () => {
  // The marked span across rows is a selection like any other, so backspace empties it - cut
  // minus the clipboard. The span stays marked (it is still where you are working), and closing
  // the time up remains cmd+shift+backspace.
  const keys = grab('initArrangeCanvas');
  assert.match(keys, /else if \(arState\.regionSpan\) \{[\s\S]{0,700}arClearTime\(a, b, rows\);/);
  assert.match(keys, /arClearTime\(a, b, rows\);[\s\S]{0,300}writeArrangeCall\(\);/);
});

test('a split inside a span leaves you holding the middle, not the whole clip', () => {
  // The marked region is the union of the span and the selected clips (arTimeRegion), so selecting
  // every piece would widen the band back over the clip that was just divided - which reads as the
  // selection jumping to the thing you cut rather than staying where you were working.
  const a = { label: 'kick', start: 0, len: 12 };
  const { fns, arState } = ops({ clips: [a], regionSpan: [4, 8] });
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 4], ['kick', 8, 4]]);
  assert.deepEqual([...arState.sel].map((c) => [c.start, c.len]), [[4, 4]], 'the middle third alone');
  assert.deepEqual(arState.regionSpan, [4, 8], 'and the span it was marked with stands');
});

test('a split at a bare marker selects nothing - the marker is a place, not a choice of clips', () => {
  // Clicking into the middle of a clip to put the marker there and cutting should leave the cursor
  // exactly where it was put. Handing back the two halves reads as the selection jumping onto the
  // clip you just divided - and, via arTimeRegion, silently widens what the next key acts on.
  const a = { label: 'kick', start: 0, len: 8 };
  const { fns, arState } = ops({ clips: [a], sel: [a], insert: 4 });
  fns.arSplitClips();
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 4]], 'it still cuts');
  assert.equal(arState.sel.size, 0, 'and holds nothing afterwards');
  assert.equal(arState.insert, 4, 'the marker stays where it was put');
});

test('the whole _arrange call folds to a named chip, like a definitions run', () => {
  // `_arrange(⋯)` left the one part of the call that says nothing on screen. Nobody types any of
  // it, so the chip stands in for the lot and names what it is instead.
  const fold = grab('foldConfigBlobs');
  assert.match(fold, /foldSpan\(ed, m\.index, close \+ 1, '⋯ arrangement'/);
  assert.ok(!/foldSpan\(ed, open \+ 1, close, '⋯',/.test(fold), 'no argument-only fold left behind');
  assert.match(fold, /const key = `arrange:\$\{arrangeN\+\+\}`;/, 'keyed like a run\'s, by which one it is');
});

// ---------------------------------------------------------------------------------------------
// Variations: a clip may name `base#name`, a block of its own on the base's row.
// ---------------------------------------------------------------------------------------------

/** arMakeUnique over a fake painter: which blocks get made, and which clips move onto them. */
test('a member is colored a step off its group, so a kit reads as a family', () => {
  // The painter draws every track in its one color (see trackColor), which is where the rules live.
  assert.match(grab('arHsl'), /return hexToHsl\(trackColor\(arDeck, label\)\);/);
  const src = grab('computeTrackColor');
  assert.match(src, /\(h \+ \(at \+ 1\) \* AR_MEMBER_HUE_STEP\) % 360/);
  assert.match(src, /const parent = info\.parents\?\.get\(label\);/);
  assert.match(grab('deckColorSources'), /if \(open\) return \{ colors: arState\.colors \?\? \{\}, parents: arGroupParents\(\), tree: arGroupTree\(\) \};/,
    'off the tree, not the row - a folded member has no row and still needs its color');
  assert.match(src, /const coded = cssColorHex\(codeTrackColors\[deck\]\.get\(label\)\);\n\s+if \(coded\) return coded;\n\s+const pickedHex = info\.colors\?\.\[label\];\n\s+if \(pickedHex\) return pickedHex\.toLowerCase\(\);/,
    'the code\'s .color() wins, then a color picked in the painter');
  assert.match(SRC, /if \(state\.colors && Object\.keys\(state\.colors\)\.length\) opts\.colors = \{ \.\.\.state\.colors \};/,
    'and only chosen colors are written into the call');
});

test('renaming from a clip or the mixer goes through one path, and the painter follows', () => {
  // mixctl's renameEdits rewrites the code, the clips AND the group tree in the buffer; the
  // painter's own copy of the clips has to follow either way in.
  const apply = grab('arApplyRename');
  assert.match(apply, /for \(const c of arState\.clips\) if \(map\.has\(c\.label\)\) c\.label = map\.get\(c\.label\);/);
  assert.match(apply, /arState\.tracks = arState\.tracks\.map\(\(t\) => map\.get\(t\) \?\? t\);/);
  // arCM, not cm: the painter rewrites the deck it is on (see openArrangePainter)
  assert.match(grab('arRenameBlock'), /const res = mixctlMod\.renameEdits\(arCM\.getValue\(\), from, to\);[\s\S]{0,900}arApplyRename\(new Map\(\[\[from, to\]\]\)\);/);
  // the mixer renames in the deck it shows (deck B's code in DJ mode), and the painter follows when it is on that deck
  assert.match(grab('applyMixerRename'), /mixctlMod\.renameEdits\(ed\.getValue\(\), from, to\);[\s\S]*arApplyRename\(new Map\(\[\[from, to\]\]\)\);/);
  // the gesture: the clip menu and cmd+R put the name box over the clip's title
  assert.match(SRC, /items\.push\(\['rename…', \(\) => arRenameClip\(targets\[0\]\)/);
  assert.match(SRC, /if \(mod && e\.key\.toLowerCase\(\) === 'r'\) \{/);
  assert.match(grab('arCommitLaneName'), /if \(edit\.kind === 'clip'\) \{\n\s+if \(save && name && name !== edit\.from\) arRenameBlock\(edit\.from, name\);/);
});

test('a group gets a caret in the gutter and does NOT fold itself', () => {
  // It used to fold on every evaluation, which hid the member you were in the middle of writing.
  // Open is the default now; what is remembered is which groups you folded.
  const fold = grab('foldGroups');
  assert.match(fold, /const groups = blocks\.filter\(\(b\) => b\.group && b\.bodyStart != null\);/,
    'what folds is the braces body the splitter measured - no side tree to read');
  assert.match(fold, /ed\.setGutterMarker\(ed\.posFromIndex\(group\.start\)\.line, GROUP_GUTTER, groupCaret\(ed, /);
  assert.match(fold, /if \(!folded\) continue;/, 'nothing folds unless the caret was pressed');
  // the fold is the body span, so the group's own line and its chain stay on screen
  assert.match(fold, /foldSpan\(ed, group\.bodyStart, group\.bodyEnd,/);
  // a group inside a folded group is already hidden - marking it would lay a chip inside a chip
  assert.match(fold, /if \(hiddenByAncestor\(group\.label\)\) continue;/);
  // ...and a group that leaves the buffer forgets it was folded, so a new one of that name opens
  assert.match(fold, /for \(const label of \[\.\.\.collapsedGroups\]\) if \(!live\.has\(label\)\) collapsedGroups\.delete\(label\);/);
  assert.match(SRC, /for \(const reg of DEF_REGISTRIES\) foldDefRuns\(ed, code, reg\);\n\s+foldGroups\(ed, code\);/);
  // which groups are folded is that editor's own memory (see foldsOf)
  assert.match(fold, /const collapsedGroups = foldsOf\(ed\)\.collapsed;/);
  // the gutter has to be declared at construction - on both decks' editors - and cleared at the
  // top of every pass
  assert.equal((SRC.match(/gutters: \['CodeMirror-linenumbers', GROUP_GUTTER\],/g) ?? []).length, 2);
  assert.match(fold, /ed\.clearGutter\(GROUP_GUTTER\);/);
  // a jump onto a member of a FOLDED group opens every group above it, or the cursor lands on a chip
  assert.match(grab('arGotoBlock'), /groupsMod\.ancestorsOf\(label, parents\)\.filter\(\(a\) => arCollapsed\(\)\.has\(a\)\)/);
  assert.match(grab('arCreateGroup'), /foldsOf\(ed\)\.collapsed\.delete\(res\.name\);/, 'a group just made is shown');
  // and a fresh buffer starts with nothing folded
  assert.match(grab('forgetExpandedFolds'), /folds\.collapsed\.clear\(\);/);
});

test('mod+G groups the selection, and the gesture asks for a name in place', () => {
  // The editing modifier, taking the sublime keymap's find-next. It is the same chord on both
  // platforms now that the mixer is app+G; shift+ctrl+G stays bound because off macOS that was
  // this gesture back when plain ctrl+G was the mixer.
  assert.match(SRC, /group: \(ed\) => groupSelection\(ed\),/);
  const CHORDS = fs.readFileSync(path.join(__dirname, 'public', 'chords.js'), 'utf8');
  assert.match(CHORDS, /label: 'group tracks', combos: \['mod\+g', 'shift\+ctrl\+g'\]/, 'the old off-macOS chord still works');
  const sel = grab('groupSelection');
  // The membership rule lives in pattern-core (mixctl's selectionMembers, tested there): the
  // outermost blocks the selection touches, never a group whose body holds the whole selection.
  assert.match(sel, /const covered = mixctlMod \? mixctlMod\.selectionMembers\(blocks, from, to\) : \[\];/,
    'the tracks the selection covers are the members');
  assert.match(sel, /askGroupName\(ed, covered\[0\], name, \(chosen\) => arCreateGroup\(covered, chosen, ed\)\)/);
  assert.match(SRC, /items\.push\(\['group these tracks…', \(\) => groupSelection\(ed\)/, 'and it is on the editor menu too');
});

test('the caret says which way it will go, and toggles the group', () => {
  const caret = grab('groupCaret');
  assert.match(caret, /el\.textContent = folded \? '▸' : '▾';/);
  assert.match(caret, /const \{ collapsed \} = foldsOf\(ed\);\n\s+if \(collapsed\.has\(label\)\) collapsed\.delete\(label\);\n\s+else collapsed\.add\(label\);/);
  assert.match(caret, /refoldAll\(ed\);/, 'the marks are re-derived rather than patched, in the deck the caret is on');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.cm-s-poptart \.poptart-group-fold \{\n\s+width: 14px;\n\}/, 'a fixed gutter width, so the code does not shift');
});

test('double-clicking a clip flips to the code on its block - there is no second editor', () => {
  assert.ok(!/blockEdit/.test(SRC), 'the block window is gone');
  assert.match(grab('arEditBlock'), /closeArrangeEditor\(\);[\s\S]{0,200}arGotoBlock\(label\);/);
});

// ---------------------------------------------------------------------------------------------
// The region is a RECTANGLE - rows as well as bars
//
// A selection used to be a vertical slice: clicking one clip lit every track over its bars, and
// copy / cut / split / join all acted on the lot. It is a rectangle now (arRegionRows) - the rows
// you pointed at and no others - with the two RIPPLE ops (cmd+shift+D, cmd+shift+backspace) still
// taking the full height, because bars cannot move on one track and stand still on the next.
// ---------------------------------------------------------------------------------------------

test('a selected clip marks its own row, not a slice through the song', () => {
  const a = clip('kick', 4, 4);
  const { fns } = painter({ clips: [a, clip('bass', 4, 4)], sel: [a] });
  assert.deepEqual([...fns.arRegionRows()], ['kick']);
});

test('a variation marks its BASE\'s row - they share one', () => {
  const fill = clip('kick#fill', 8, 2);
  assert.deepEqual([...painter({ clips: [fill], sel: [fill] }).fns.arRegionRows()], ['kick']);
});

test('several selected clips mark every row they are on', () => {
  const a = clip('kick', 0, 4);
  const b = clip('bass', 8, 4);
  const { fns } = painter({ clips: [a, b], sel: [a, b] });
  assert.deepEqual([...fns.arRegionRows()].sort(), ['bass', 'kick']);
});

test('a dragged span carries the rows it was dragged across', () => {
  const { fns } = painter({ regionSpan: [0, 8], regionRows: new Set(['kick']) });
  assert.deepEqual([...fns.arRegionRows()], ['kick']);
});

test('letting the span go lets its rows go with it', () => {
  // regionRows is only read while a span is marked, so every place that drops the span drops the
  // rows too without having to remember to - there is one field to clear, not two.
  const { fns } = painter({ regionSpan: null, regionRows: new Set(['kick']) });
  assert.equal(fns.arRegionRows(), null);
});

test('nothing marked is every row - which is what the ripple ops want', () => {
  assert.equal(painter().fns.arRegionRows(), null);
});

test('a picked loop region is every row: it is a named span of the whole song', () => {
  const a = clip('kick', 0, 4);
  const { fns } = painter({ clips: [a], sel: [a], selRegion: { name: 'chorus', start: 8, end: 16 } });
  assert.equal(fns.arRegionRows(), null, 'even with a clip held, the loop widens it to the song');
});

test('copying a span takes only the marked rows', () => {
  const { fns } = painter({
    clips: [clip('kick', 0, 8), clip('bass', 0, 8)],
    regionSpan: [2, 6],
    regionRows: new Set(['kick']),
  });
  assert.deepEqual(shape(fns.arClipsIn(2, 6, fns.arRegionRows())), [['kick', 0, 4]]);
  // ...and with no rows marked it is still the whole slice
  assert.deepEqual(shape(fns.arClipsIn(2, 6, null)), [['kick', 0, 4], ['bass', 0, 4]]);
});

test('clearing a span leaves the rows it does not cover alone', () => {
  const { fns, arState } = painter({ clips: [clip('kick', 0, 8), clip('bass', 0, 8)] });
  fns.arClearTime(2, 6, new Set(['kick']));
  assert.deepEqual(shape(arState.clips), [['kick', 0, 2], ['kick', 6, 2], ['bass', 0, 8]]);
});

test('a span marked on one row splits and joins that row only', () => {
  const spl = ops({
    clips: [{ label: 'kick', start: 0, len: 12 }, { label: 'bass', start: 0, len: 12 }],
    regionSpan: [4, 8],
    regionRows: new Set(['kick']),
  });
  spl.fns.arSplitClips();
  assert.deepEqual(clips(spl.arState), [['bass', 0, 12], ['kick', 0, 4], ['kick', 4, 4], ['kick', 8, 4]]);

  const jn = ops({
    clips: [{ label: 'kick', start: 0, len: 2 }, { label: 'kick', start: 6, len: 2 },
      { label: 'bass', start: 0, len: 2 }, { label: 'bass', start: 6, len: 2 }],
    regionSpan: [0, 8],
    regionRows: new Set(['kick']),
  });
  jn.fns.arJoinClips();
  assert.deepEqual(clips(jn.arState), [['bass', 0, 2], ['bass', 6, 2], ['kick', 0, 8]]);
});

// ---------------------------------------------------------------------------------------------
// Duplicating overwrites what it lands on
//
// Two clips of one track sounding across the same bars is not a difference you can hear, so a
// copy that stacked was only ever a mess waiting to be noticed. The roll has always clipped its
// overlaps (prResolveOverlaps); this is the same rule on the song's own timeline.
// ---------------------------------------------------------------------------------------------

test('a clip laid down cuts back whatever was under it on that row', () => {
  const under = { label: 'kick', start: 0, len: 16 };
  const over = { label: 'kick', start: 4, len: 4 };
  const { fns, arState } = ops({ clips: [under, over] });
  fns.arClipOverlaps([over]);
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 4], ['kick', 8, 8]],
    'the long clip becomes the part before it and the part after');
});

test('it clips per LABEL: a track never overlaps itself, and other tracks layer', () => {
  const loop = { label: 'kick', start: 0, len: 8 };
  const late = { label: 'kick', start: 6, len: 2 };
  const fill = { label: 'kickFill', start: 4, len: 2 };
  const { fns, arState } = ops({ clips: [loop, fill, late] });
  fns.arClipOverlaps([late]);
  assert.deepEqual(clips(arState), [['kick', 0, 6], ['kick', 6, 2], ['kickFill', 4, 2]],
    'its own earlier clip is trimmed; the sibling under it layers on');
});

test('...and never touches another row', () => {
  const over = { label: 'kick', start: 4, len: 4 };
  const { fns, arState } = ops({ clips: [{ label: 'bass', start: 0, len: 16 }, over] });
  fns.arClipOverlaps([over]);
  assert.deepEqual(clips(arState), [['bass', 0, 16], ['kick', 4, 4]]);
});

test('a clip only partly under the new one keeps the end that survives', () => {
  const over = { label: 'kick', start: 4, len: 8 };
  const { fns, arState } = ops({ clips: [{ label: 'kick', start: 0, len: 6 }, over] });
  fns.arClipOverlaps([over]);
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 8]]);
});

// --- moved or resized onto another clip: the held clip wins, and what gave way waits in reserve ---

test('an edge dragged through the next clip pushes it back, buries it, and lets it out again', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const { fns, arState } = ops({ clips: [a, { label: 'kick', start: 4, len: 4 }, { label: 'bass', start: 4, len: 4 }], sel: [a] });
  a.len = 6;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['bass', 4, 4], ['kick', 0, 6], ['kick', 6, 2]], 'and another track is never touched');
  a.len = 9;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['bass', 4, 4], ['kick', 0, 9]], 'right over it: nothing of it is left showing');
  a.len = 5;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['bass', 4, 4], ['kick', 0, 5], ['kick', 5, 3]]);
  a.len = 4;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['bass', 4, 4], ['kick', 0, 4], ['kick', 4, 4]], 'dragged back, it is all there again');
  assert.deepEqual(arState.reserve, [], 'and nothing is left in reserve once nothing is covered');
});

test('a clip dropped in the middle of a long one leaves its two ends, and moving on gives it back', () => {
  const a = { label: 'kick', start: 20, len: 2 };
  const { fns, arState } = ops({ clips: [{ label: 'kick', start: 0, len: 16 }, a], sel: [a] });
  a.start = 6;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['kick', 0, 6], ['kick', 6, 2], ['kick', 8, 8]]);
  a.start = 10;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['kick', 0, 10], ['kick', 10, 2], ['kick', 12, 4]], 'carved where it is NOW, not where it has been');
  a.start = 20;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['kick', 0, 16], ['kick', 20, 2]]);
});

test('deselecting settles it: what gave way is gone for good', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const { fns, arState } = ops({ clips: [a, { label: 'kick', start: 4, len: 4 }], sel: [a] });
  a.len = 6;
  fns.arResolveOverlaps();
  arState.sel.clear();
  fns.arSettleReserve(); // what drawArrange does on the way past
  assert.deepEqual(arState.reserve, []);
  arState.sel.add(a); // picked up again later: there is nothing to give back
  a.len = 4;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 6, 2]]);
});

test('a reserved clip something else has edited is let go rather than put back over the edit', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const { fns, arState } = ops({ clips: [a, { label: 'kick', start: 4, len: 4 }], sel: [a] });
  a.len = 6;
  fns.arResolveOverlaps();
  arState.clips.find((c) => c.start === 6).len = 1; // trimmed by some other op while A is still held
  a.len = 4;
  fns.arResolveOverlaps();
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 6, 1]]);
});

test('on a clips() row what is pushed back enters its roll later, and comes back exactly as it was', () => {
  const a = { label: 'lead', start: 0, len: 4 };
  const b = { label: 'lead', start: 4, len: 4, roll: 'verse', off: 1 };
  const { fns, arState } = ops({ clips: [a, b], sel: [a] });
  a.len = 6;
  fns.arResolveOverlaps();
  assert.deepEqual(arState.clips.filter((c) => c.roll).map((c) => [c.start, c.len, c.off]), [[6, 2, 3]]);
  a.len = 4;
  fns.arResolveOverlaps();
  assert.deepEqual(arState.clips.filter((c) => c.roll), [b]);
  assert.deepEqual([b.start, b.len, b.off], [4, 4, 1]);
});

test('the wiring: every write resolves, the drags resolve live, and a draw settles a dropped selection', () => {
  assert.match(SRC, /arResolveOverlaps\(\);[^\n]*\n\s+if \(record\) arPushHistory\(\);/, 'before the history entry, so undo never restores an overlap');
  assert.match(SRC, /arResolveOverlaps\(\); \/\/ clips it passes over give way/);
  assert.match(SRC, /arResolveOverlaps\(\); \/\/ an edge dragged through the next clip/);
  assert.match(grab('drawArrange'), /arSettleReserve\(\);/);
});

test('cmd+D on selected clips repeats them after themselves, overwriting', () => {
  const a = { label: 'kick', start: 0, len: 4 };
  const { fns, arState } = ops({ clips: [a, { label: 'kick', start: 4, len: 12 }], sel: [a] });
  fns.arDuplicate();
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 4], ['kick', 8, 8]]);
  assert.deepEqual([...arState.sel].map((c) => [c.start, c.len]), [[4, 4]], 'the copy is what you hold');
});

test('cmd+D on a span lifts a section out of the middle of a long clip', () => {
  // The note's own example: mark bars 4..8 of a clip running 0..16 and the copy lands at 8..12,
  // cutting what was there into the part before it and the part after.
  const { fns, arState } = ops({
    clips: [{ label: 'kick', start: 0, len: 16 }],
    regionSpan: [4, 8],
    regionRows: new Set(['kick']),
  });
  fns.arDuplicate();
  assert.deepEqual(clips(arState), [['kick', 0, 8], ['kick', 8, 4], ['kick', 12, 4]]);
  assert.deepEqual(arState.regionSpan, [8, 12], 'the span walks with the copy, so pressing again repeats');
});

test('a span duplicate stays on its own rows', () => {
  const { fns, arState } = ops({
    clips: [{ label: 'kick', start: 0, len: 16 }, { label: 'bass', start: 0, len: 16 }],
    regionSpan: [4, 8],
    regionRows: new Set(['kick']),
  });
  fns.arDuplicate();
  assert.deepEqual(clips(arState).filter((c) => c[0] === 'bass'), [['bass', 0, 16]]);
});

test('cmd+shift+D inside a long clip copies the marked bars only, and cuts the clip where time opens', () => {
  // Mark the first 4 bars of an 8-bar clip: the song grows by 4, the copy is 4 bars at 4..8, and
  // the clip's second half rides right to 8..12. It used to copy the whole 8 bars to 4..12, on top
  // of a clip that had not moved.
  const { fns, arState } = ops({ clips: [{ label: 'kick', start: 0, len: 8 }], regionSpan: [0, 4], regionRows: new Set(['kick']) });
  fns.arTimeDuplicate();
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 4], ['kick', 8, 4]]);
  assert.deepEqual([...arState.sel].map((c) => [c.start, c.len]), [[4, 4]], 'the copy is what you hold');
  assert.deepEqual(arState.regionSpan, [4, 8]);
  fns.arTimeDuplicate(); // and the gesture walks: the next press repeats the copy
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 4], ['kick', 8, 4], ['kick', 12, 4]]);
});

test('cmd+shift+D takes the marked bars of a clip that starts before the span, on every row', () => {
  const { fns, arState } = ops({
    clips: [{ label: 'kick', start: 0, len: 16 }, { label: 'bass', start: 6, len: 1 }, { label: 'hat', start: 12, len: 4 }],
    regionSpan: [4, 8],
    regionRows: new Set(['kick']),
  });
  fns.arTimeDuplicate();
  assert.deepEqual(clips(arState), [
    ['bass', 6, 1], ['bass', 10, 1],
    ['hat', 16, 4],
    ['kick', 0, 8], ['kick', 8, 4], ['kick', 12, 8],
  ]);
  for (const label of ['kick', 'bass', 'hat']) {
    const own = clips(arState).filter((c) => c[0] === label);
    for (let i = 1; i < own.length; i++) assert.ok(own[i][1] >= own[i - 1][1] + own[i - 1][2] - 1e-9, `${label} never overlaps itself`);
  }
});

test('opening time through a clips() clip keeps its tail reading the roll where the cut fell', () => {
  const held = { label: 'lead', start: 2, len: 6, roll: 'verse', off: 1 };
  const { fns, arState } = ops({ clips: [held], sel: [held] });
  arState.loops.push({ name: 'A', start: 0, end: 8 });
  fns.arInsertTime(4, 2);
  assert.deepEqual(arState.clips.map((c) => [c.start, c.len, c.off ?? 0]), [[2, 2, 1], [6, 4, 3]]);
  assert.ok(arState.sel.has(arState.clips[0]), 'the head is still the clip that was held');
  assert.deepEqual([arState.loops[0].start, arState.loops[0].end], [0, 10], 'a loop region across the seam stretches');
});

test('cmd+D with an empty span says so rather than doing nothing', () => {
  const { fns, logged } = ops({ clips: [{ label: 'kick', start: 0, len: 4 }], regionSpan: [8, 12] });
  fns.arDuplicate();
  assert.match(logged.join('\n'), /nothing in the marked span/);
});

test('the menu\'s explicit targets keep the clip shape even with a span marked', () => {
  // "duplicate after" on a right-clicked clip is about that clip, whatever else is marked.
  const a = { label: 'kick', start: 0, len: 4 };
  const { fns, arState } = ops({ clips: [a], regionSpan: [8, 12], regionRows: new Set(['kick']) });
  fns.arDuplicate([a]);
  assert.deepEqual(clips(arState), [['kick', 0, 4], ['kick', 4, 4]]);
});

test('the wiring: cmd+D reads the span, paste clips its overlaps, empty song drops the selection', () => {
  assert.match(SRC, /e\.key\.toLowerCase\(\) === 'd'\) \{ arDuplicate\(\); e\.preventDefault\(\)/,
    'cmd+D hands nothing in, so it can read the marked span itself');
  assert.match(grab('arPasteTime'), /arState\.clips\.push\(\.\.\.made\);\n\s+arClipOverlaps\(made\);/);
  // clicking empty song is the way OUT of a selection - escape was the only one before
  assert.match(SRC, /if \(y >= arGridBottom\(\)\) \{ arDropSelection\(\); drawArrange\(\); return; \}/);
  assert.match(SRC, /if \(row < 0 \|\| arRowLabel\(row\) == null\) \{ arDropSelection\(\); drawArrange\(\); return; \}/);
  assert.match(grab('arDropSelection'), /arState\.regionRows = null;/);
  // ...and the ripple ops stay the whole song's, whatever rows were marked when they were pressed
  assert.match(grab('arTimeDuplicate'), /arState\.regionRows = null;/);
  assert.ok(!/arRegionRows\(\)/.test(grab('arRemoveTime')), 'delete-time never narrows to rows');
});

test('a time drag carries the row it started on', () => {
  assert.match(SRC, /arState\.drag = \{ kind: 'timeSel', a: arState\.insert, x0: x, row0: row \}/);
  assert.match(SRC, /arState\.regionRows = arRowsBetween\(d\.row0, arRowOf\(y\)\);/);
  assert.match(SRC, /arState\.regionRows = arRowsBetween\(arRowOf\(Math\.min\(d\.y0, d\.y1\)\), arRowOf\(Math\.max\(d\.y0, d\.y1\)\)\);/);
});

test('the song has no length control: it ends where its last clip does', () => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /arrangeLen/);
  assert.doesNotMatch(SRC, /arState\.len\b/, 'and the painter keeps no length of its own');
  assert.match(SRC, /const arSongEnd = \(\) => arrangeMod\.arrangementEnd\(arState\.clips\);/);
});

// ---------------------------------------------------------------------------------------------
// Picking clips: cmd+click and shift+click
//
// The two gestures every editor has, on the painter's own shape of selection. cmd adds one clip
// (or takes it back out); shift reaches through from the last clip clicked to this one, and what
// lies between two clips in here is an AREA - the rows between them and the bars they cover -
// because that is what a selection in a timeline is, and what the marquee already marks.
// ---------------------------------------------------------------------------------------------

const ROWS = ['kick', 'bass', 'lead', 'pad'];

function picker({ clips = [], sel = [], anchor = null } = {}) {
  const arState = { clips, sel: new Set(sel), selAnchor: anchor };
  const env = {
    arState,
    arRowOfLabel: (l) => ROWS.indexOf(baseOf(l)), // rows are numbered here: a reach spans a range of them
    editMod: (e) => !!e.metaKey,
  };
  const LIFT = ['arClipsBetween', 'arPickClip'].map(grab).join('\n\n');
  const keys = Object.keys(env);
  // eslint-disable-next-line no-new-func
  const build = new Function(...keys, `${LIFT}\nreturn { arClipsBetween, arPickClip };`);
  return { fns: build(...keys.map((k) => env[k])), arState };
}

const CMD = { metaKey: true, shiftKey: false };
const SHIFT = { metaKey: false, shiftKey: true };
const CMD_SHIFT = { metaKey: true, shiftKey: true };
/** What is held, order-independent - a Set's order is an implementation detail, not the selection. */
const marks = (arState) => shape([...arState.sel]).map((c) => c.join('@')).sort();

test('cmd+click adds a clip to what is held, and takes it back out again', () => {
  const a = clip('kick', 0, 4);
  const b = clip('bass', 8, 4);
  const { fns, arState } = picker({ clips: [a, b] });
  assert.equal(fns.arPickClip(a, CMD), true, 'it went in, so there is something to drag');
  assert.equal(fns.arPickClip(b, CMD), true);
  assert.deepEqual(marks(arState), ['bass@8@4', 'kick@0@4']);
  assert.equal(arState.selAnchor, b, 'cmd+click moves the anchor to what it just picked');
  assert.equal(fns.arPickClip(b, CMD), false, 'it came out, so the press is over - nothing to drag');
  assert.deepEqual(marks(arState), ['kick@0@4']);
  assert.equal(arState.selAnchor, null, 'and the anchor goes with it');
});

test('shift+click reaches through from the anchor: the rectangle of rows and bars between the two', () => {
  const a = clip('kick', 0, 4);
  const mid = clip('bass', 4, 4);
  const to = clip('lead', 8, 4);
  const lateRow = clip('pad', 4, 4); // in the bars, past the rows
  const lateBar = clip('bass', 40, 4); // on the rows, past the bars
  const { fns, arState } = picker({ clips: [a, mid, to, lateRow, lateBar], sel: [a], anchor: a });
  fns.arPickClip(to, SHIFT);
  assert.deepEqual(marks(arState), ['bass@4@4', 'kick@0@4', 'lead@8@4']);
  assert.equal(arState.selAnchor, a, 'a reach never moves the anchor - that is what makes it a reach');
  // ...so reaching somewhere nearer NARROWS it, rather than adding a second range
  fns.arPickClip(mid, SHIFT);
  assert.deepEqual(marks(arState), ['bass@4@4', 'kick@0@4']);
});

test('a clip only touching the rectangle\'s edge is not in it', () => {
  const a = clip('kick', 0, 4);
  const to = clip('bass', 8, 4);
  const abut = clip('bass', 4, 4); // ends exactly where the reach's far clip starts... which is inside
  const before = clip('bass', -4, 4); // ends exactly where the reach begins
  const { fns, arState } = picker({ clips: [a, to, abut, before], sel: [a], anchor: a });
  fns.arPickClip(to, SHIFT);
  assert.deepEqual(marks(arState), ['bass@4@4', 'bass@8@4', 'kick@0@4'], 'the abutting one is inside 0..12');
  assert.ok(!marks(arState).includes('bass@-4@4'), 'the one that merely touches bar 0 is not');
});

test('cmd+shift adds the reach to what is already held; shift alone replaces it', () => {
  const a = clip('kick', 0, 4);
  const b = clip('kick', 20, 4);
  const to = clip('bass', 24, 4);
  const { fns, arState } = picker({ clips: [a, b, to], sel: [a, b], anchor: b });
  fns.arPickClip(to, CMD_SHIFT);
  assert.deepEqual(marks(arState), ['bass@24@4', 'kick@0@4', 'kick@20@4'], 'the far clip stayed held');
  fns.arPickClip(to, SHIFT);
  assert.deepEqual(marks(arState), ['bass@24@4', 'kick@20@4'], 'plain shift is the reach and nothing else');
});

test('an anchor the arrangement no longer has reaches from nothing', () => {
  // Every evaluation rebuilds the clips, so an anchor can outlive the object it points at. Reaching
  // from one would select a rectangle drawn to a clip that is not on screen.
  const gone = clip('kick', 0, 4);
  const b = clip('bass', 8, 4);
  const { fns, arState } = picker({ clips: [b], anchor: gone });
  fns.arPickClip(b, SHIFT);
  assert.deepEqual(marks(arState), ['bass@8@4'], 'it picks the clip clicked, and only that');
  assert.equal(arState.selAnchor, b, '...and becomes the anchor to reach from next time');
});

test('the wiring: a modified click is about the clip, wherever on it it lands', () => {
  // Body included - with cmd or shift down a clip is a clip, not the time under it. A plain press
  // in the body still marks a span, which is the branch below this one.
  assert.match(SRC, /const picked = hit && \(editMod\(e\) \|\| e\.shiftKey\) \? arPickClip\(hit\.clip, e\) : null;/);
  assert.match(SRC, /if \(picked === false\) \{ arSelectTrack\(hit\.clip\.label\); return; \}/,
    'a cmd+click that let the clip go starts no drag');
  assert.match(SRC, /arState\.selAnchor = hit\.clip;/, 'a plain click is what a later reach comes from');
  // The marquee is the same gesture with the pointer moving, so it too starts from what is held -
  // and from a snapshot of it, not from the live selection it is rewriting.
  assert.match(SRC, /kind: 'marquee', x0: x, y0: y, x1: x, y1: y, base: new Set\(arState\.sel\)/);
  assert.match(SRC, /arState\.sel = new Set\(d\.base\);/);
  assert.match(grab('arDropSelection'), /arState\.selAnchor = null;/, 'letting go lets the anchor go');
});

// ---------------------------------------------------------------------------------------------
// Picking a span up: what a drag from inside it carries
// ---------------------------------------------------------------------------------------------

test('a span picked up is the clips inside it, cut at its edges', () => {
  const { fns, arState } = painter({
    clips: [clip('long', 0, 32), clip('inside', 10, 2), clip('head', 6, 4), clip('tail', 14, 4), clip('before', 0, 4), clip('after', 20, 4)],
  });
  const held = fns.arSpanClips(8, 16);
  assert.deepEqual(shape(held).sort(), shape([clip('long', 8, 8), clip('inside', 10, 2), clip('head', 8, 2), clip('tail', 14, 2)]).sort());
  // the rest of each cut clip stays in the song, still sounding either side of the span
  assert.deepEqual(shape(arState.clips).sort(), shape([
    clip('long', 0, 8), clip('long', 8, 8), clip('long', 16, 16),
    clip('inside', 10, 2),
    clip('head', 6, 2), clip('head', 8, 2),
    clip('tail', 14, 2), clip('tail', 16, 2),
    clip('before', 0, 4), clip('after', 20, 4),
  ]).sort());
});

test('a whole clip inside the span is held as itself, not a copy', () => {
  const inside = clip('inside', 10, 2);
  const { fns, arState } = painter({ clips: [inside] });
  assert.equal(fns.arSpanClips(8, 16)[0], inside);
  assert.equal(arState.clips[0], inside);
});

test('a span picked up on some rows leaves the other rows be', () => {
  const { fns, arState } = painter({ clips: [clip('drums', 0, 16), clip('bass', 0, 16)] });
  const held = fns.arSpanClips(4, 8, new Set(['drums']));
  assert.deepEqual(shape(held), shape([clip('drums', 4, 4)]));
  assert.deepEqual(shape(arState.clips.filter((c) => c.label === 'bass')), shape([clip('bass', 0, 16)]));
});

test('a cut piece on a clips() row enters its roll where the cut falls', () => {
  const { fns, arState } = painter({ clips: [{ label: 'fill', roll: 'fill_1', start: 0, len: 8 }] });
  const [held] = fns.arSpanClips(2, 6);
  assert.equal(held.off, 2);
  assert.equal(arState.clips.find((c) => c.start === 6).off, 6);
  assert.equal(arState.clips.find((c) => c.start === 0).off, undefined);
});

// ---------------------------------------------------------------------------------------------
// A clip's entry point is never invisible: an offset changes what the clip plays, so the clip
// wears it and its menu can take it off.
// ---------------------------------------------------------------------------------------------

test('a clip says which bar of its pattern it enters at, and an ordinary clip says nothing', () => {
  // eslint-disable-next-line no-new-func
  const arClipEntryBar = new Function(`${grab('arClipEntryBar')}\nreturn arClipEntryBar;`)();
  assert.equal(arClipEntryBar({ label: 'kick', start: 8, len: 4 }), null);
  assert.equal(arClipEntryBar({ label: 'kick', start: 8, len: 4, off: 0 }), null);
  assert.equal(arClipEntryBar({ label: 'kick', start: 7, len: 1, off: 7 }), 8, '1-based, like the ruler');
  assert.equal(arClipEntryBar({ label: 'kick', start: 2, len: 1, off: 2.5 }), 3.5);
  assert.equal(arClipEntryBar({ label: 'kick', start: 0, len: 4, off: -1 }), 0, 'a front edge dragged out past the pattern\'s start');
});

test('the wiring: the title and a corner mark show it, and the menu resets it', () => {
  assert.match(SRC, /\$\{arClipTitle\(c\.label, c\)\}  \\u25b8\$\{entry\}/);
  assert.match(SRC, /if \(arClipEntryBar\(c\) != null && x1 >= AR_GUTTER\) \{/, 'the corner mark, for a clip too narrow to read');
  assert.match(SRC, /items\.push\(\['enter at bar 1', \(\) => arResetEntry\(targets\),/);
  assert.match(grab('arResetEntry'), /for \(const c of targets\) delete c\.off;\s+writeArrangeCall\(\);/);
});

test('the editor menu opens the painter on the deck that was clicked', () => {
  // The chord was the only way in for a song with no arrangement yet, and a chord can fail to
  // arrive (a keyboard layout, a browser that keeps the key). The menu names the deck from the
  // editor under the pointer rather than the armed one, and a deck holding a song file - which
  // has no blocks to arrange - is not offered a painter that would refuse it.
  const menu = grab('openEditorMenu');
  assert.match(menu, /const deck = deckOfCM\(ed\);/);
  assert.match(menu, /if \(arrangeMod && labelsMod && !songPanes\[deck\]\?\.song\) \{/);
  assert.match(menu, /\['view arrangement', \(\) => openArrangePainter\(deck\), hotkeyLabel\('arrange'\)\]/);
  assert.match(menu, /arState && arDeck === deck\s+\? \['close arrangement', \(\) => closeArrangeEditor\(\)/,
    'on the deck it is already open on, the item puts it away');
});

test('the editor menu finds its editor by the path the right-click took, not by where its target ended up', () => {
  // Reported 2026-10-10: the browser's menu came up in place of this one, seemingly at random.
  // CodeMirror handles the right-click first and, on any line but the cursor's, moves the cursor
  // there and redraws the line - so the event reaches the document with a target that has been
  // taken out of the page. composedPath() is fixed when the event is dispatched.
  const SRC2 = fs.readFileSync(path.join(__dirname, 'public', 'client.js'), 'utf8');
  const at = SRC2.indexOf('function editorOfEvent(');
  assert.ok(at > 0);
  const fn = SRC2.slice(at, SRC2.indexOf('\n}\n', at) + 3);
  // Run it for real: a target detached from the document, with the editor still on its path.
  const cm = { name: 'main' };
  const deckBCM = { name: 'b' };
  const editorAt = () => null; // what asking the detached target answers
  // eslint-disable-next-line no-new-func
  const editorOfEvent = new Function('cm', 'deckBCM', 'editorAt', `${fn}; return editorOfEvent;`)(cm, deckBCM, editorAt);
  const el = (cls, extra = {}) => ({ classList: { contains: (c) => cls.split(' ').includes(c) }, ...extra });
  const path2 = [el('CodeMirror-line'), el('CodeMirror-code'), el('CodeMirror-scroll'), el('CodeMirror cm-s-poptart', { CodeMirror: cm }), el('pane'), {}];
  assert.equal(editorOfEvent({ composedPath: () => path2, target: {} }), cm);
  assert.equal(editorOfEvent({ composedPath: () => [el('CodeMirror', { CodeMirror: deckBCM })], target: {} }), deckBCM);
  assert.equal(editorOfEvent({ composedPath: () => [el('CodeMirror', { CodeMirror: { name: 'a guide example' } })], target: {} }), null, 'only the two the player writes in');
  assert.equal(editorOfEvent({ composedPath: () => [el('console')], target: {} }), null);
  assert.match(SRC2, /const ed = editorOfEvent\(e\);\s+if \(!ed\) return;\s+\/\/ Shift\+right-click/, 'and the right-click handler asks it');
  assert.match(SRC2, /if \(e\.target\.closest\?\.\('\.ctx-menu'\) && !e\.shiftKey\) \{ e\.preventDefault\(\); return; \}/,
    'a right-click on an open menu does not bring up the browser\'s');
});
