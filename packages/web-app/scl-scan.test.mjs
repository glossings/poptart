// The tuning-file scan in server.js runs on every evaluate, over buffers that can hold preset blobs
// a couple of megabytes long on one line: it must find the same names and stay linear.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('./server.js', import.meta.url), 'utf8');
const literal = src.match(/String\(code\)\.match\((\/.+\/gi)\)/)[1];
const re = () => new RegExp(literal.slice(1, -3), 'gi');

test('the tuning scan finds .scl names wherever they are written', () => {
  const found = (code) => code.match(re()) ?? [];
  assert.deepEqual(found('setscale("c3 mytuning.scl")'), ['mytuning.scl']);
  assert.deepEqual(found('.scale("d ~/t/31edo.scl")'), ['~/t/31edo.scl']);
  assert.deepEqual(found('x "a.scl" b:c.scl /abs/p.SCL'), ['a.scl', 'c.scl', '/abs/p.SCL']);
  assert.deepEqual(found('foo.sclx bar.scl.'), ['bar.scl']);
  assert.deepEqual(found('no tunings here'), []);
});

test('the tuning scan stays fast over a two-megabyte token', () => {
  const blob = 'a'.repeat(2_000_000);
  const t = performance.now();
  blob.match(re());
  assert.ok(performance.now() - t < 500, 'a long token must not make the scan quadratic');
});
