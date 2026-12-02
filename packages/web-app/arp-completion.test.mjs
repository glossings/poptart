// Inside .arp(" the editor offers .arp()'s named orders (public/client.js's arpOrderHints), the
// word under the cursor only, since the string is mini notation ("<up walk>").

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as notesMod from '../pattern-core/src/notes.mjs';
import { note } from '../pattern-core/src/signal.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(here, 'public', 'client.js'), 'utf8');

function grab(name) {
  const at = SRC.search(new RegExp(`^function ${name}\\(`, 'm'));
  assert.ok(at >= 0, `${name} not found in client.js - this test needs updating`);
  let depth = 0;
  let end = SRC.indexOf('{', SRC.indexOf(')', at));
  for (let i = end; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  return SRC.slice(at, end);
}

const CodeMirror = { Pos: (line, ch) => ({ line, ch }) };
const names = ['rankedMatches', 'hintResult', 'arpOrderHints'];
const lib = new Function('notesMod', 'CodeMirror', `${names.map(grab).join('\n\n')}\nreturn { ${names.join(', ')} };`)(notesMod, CodeMirror);

// The context test poptartHint runs, read out of the source so the two cannot drift apart.
const contextLine = SRC.split('\n').find((l) => l.includes('.match(') && l.includes('arp'));
const context = eval(contextLine.match(/before\.match\((\/.*\/)\);/)[1]);

test('the .arp(" context is recognized, and the typed word is what gets completed', () => {
  assert.equal('note("[c3,e3]").arp("cl'.match(context)[1], 'cl');
  assert.equal("x.arp('<up wa".match(context)[1], '<up wa');
  assert.equal('note("[c3,e3]").arp(irand(3)'.match(context), null);
  assert.equal('note("[c3,e3]").scale("c'.match(context), null);
});

test('every order is offered, each one a name .arp() takes', () => {
  const cur = { line: 0, ch: 20 };
  const all = lib.arpOrderHints(cur, '').list.map((c) => c.text);
  assert.deepEqual(all, [...notesMod.ARP_ORDERS]);
  for (const name of all) assert.doesNotThrow(() => note('[c3,e3,g3]').arp(name));
});

test('only the word under the cursor is completed', () => {
  const cur = { line: 0, ch: 30 };
  const res = lib.arpOrderHints(cur, '<up cl');
  assert.deepEqual(res.list.map((c) => c.text), ['climb', 'climbupdown']);
  assert.deepEqual(res.from, { line: 0, ch: 28 });
  assert.match(res.list[0].displayText, /^climb · /);
});
