'use strict';

// A rhythm's env() on the sclang engine (sc/poptart.scd): poptart_env_hits, whose gate is `hit`
// and whose retrigger is `t_rehit`, and the '/poptart/gateParamEnv' handler that opens and closes
// it in a timestamped bundle. The notes set `gate` and `t_retrig` on every envelope of a track, so
// the hits defs must not have them; and a hit must reach only an envelope its hits gate.
//
// Like the other *-sclang tests, the source under test is lifted out of the shipped poptart.scd
// and run in a real sclang; skipped (not failed) where sclang can't run.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { resolveSclangPath } = require('./index.js');

const SCD = path.join(__dirname, 'sc', 'poptart.scd');

function scdSource() {
  return fs.readFileSync(SCD, 'utf8');
}

// The handler's function, from `OSCdef(\poptartGateParamEnv, ` to its closing `}` at column 0.
function extractHandler() {
  const m = scdSource().match(/^OSCdef\(\\poptartGateParamEnv, (\{[\s\S]*?^\}), '\/poptart\/gateParamEnv'\);$/m);
  assert.ok(m, 'could not find the poptartGateParamEnv OSCdef in sc/poptart.scd');
  return m[1];
}

// One of the hits defs, as an expression: `SynthDef(\name, { ... })` without its `.add`.
function extractDef(name) {
  const m = scdSource().match(new RegExp(`^    (SynthDef\\(\\\\${name}, \\{[\\s\\S]*?^    \\}\\))\\.add;$`, 'm'));
  assert.ok(m, `could not find SynthDef(\\${name}) in sc/poptart.scd`);
  return m[1];
}

function runSclang() {
  const script = `(
var srv = Server(\\poptartProbe, NetAddr("127.0.0.1", 57999));
var tracks = IdentityDictionary.new;
// What the handler hands the server, collected rather than sent (makeBundle with no time returns it).
var bundleNow = { |latency, func| ("BUNDLE<" ++ latency.round(0.001) ++ ">" ++ srv.makeBundle(nil, func).asCompileString).postln };
var handler = ${extractHandler()};
var kr = ${extractDef('poptart_env_hits')};
var ar = ${extractDef('poptart_env_hits_ar')};
("COMPILES<" ++ handler.isKindOf(Function) ++ ">").postln;
("CONTROLS<kr>" ++ kr.allControlNames.collect(_.name).join(",")).postln;
("CONTROLS<ar>" ++ ar.allControlNames.collect(_.name).join(",")).postln;
tracks[\\t] = (envs: IdentityDictionary.new);
tracks[\\t][\\envs][\\slot1_Cutoff] = (synth: Synth.basicNew(\\poptart_env_hits_ar, srv, 1000), hits: 1);
tracks[\\t][\\envs][\\slot1_Mix] = (synth: Synth.basicNew(\\poptart_env, srv, 1001), hits: 0);
handler.([\\x, "t", 1, "Cutoff", 1, 0.15]);
handler.([\\x, "t", 1, "Cutoff", 0, 0.25]);
"AFTER<hits>".postln;
handler.([\\x, "t", 1, "Mix", 1, 0.1]);
handler.([\\x, "gone", 1, "Cutoff", 1, 0.1]);
"END".postln;
0.exit;
)
`;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-rhythm-env-')), 'harness.scd');
  fs.writeFileSync(file, script);
  try {
    return execFileSync(resolveSclangPath(), [file], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
}

test("a rhythm's env() is opened and closed by its hits alone, in a timestamped bundle", (t) => {
  const out = runSclang();
  if (!out.includes('Welcome to SuperCollider')) {
    t.skip(`sclang did not start here: ${out.trim().split('\n').pop() ?? 'no output'}`);
    return;
  }
  assert.match(out, /^COMPILES<true>$/m, `the handler did not compile:\n${out}`);
  for (const at of ['kr', 'ar']) {
    const line = out.match(new RegExp(`^CONTROLS<${at}>(.*)$`, 'm'));
    assert.ok(line, `the ${at} def did not build:\n${out}`);
    const names = line[1].split(',');
    assert.ok(names.includes('hit') && names.includes('t_rehit'), `${at}: ${line[1]}`);
    assert.ok(!names.includes('gate') && !names.includes('t_retrig'), `${at} must take no notice of the notes: ${line[1]}`);
  }
  const bundles = [...out.matchAll(/^BUNDLE<([^>]*)>(.*)$/gm)].map((m) => [Number(m[1]), m[2]]);
  assert.strictEqual(bundles.length, 2, `one bundle a hit edge, none for a note-gated env() or a gone track:\n${out}`);
  assert.strictEqual(bundles[0][0], 0.15);
  assert.match(bundles[0][1], /1000, 'hit', 1, 't_rehit', 1/);
  assert.strictEqual(bundles[1][0], 0.25);
  assert.match(bundles[1][1], /1000, 'hit', 0/);
  assert.match(out, /^END$/m);
});
