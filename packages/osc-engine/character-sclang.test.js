'use strict';

// character('analog'), end to end on the sclang engine: pattern-core resolves it, OscEngine sends
// one '/poptart/character', and poptart.scd's own handler - lifted out of the shipped file and run
// in a real sclang - tells the open synth its voices' character and puts the finish on the main
// pair, opened and set. What sclang sends is then rendered by scsynth offline, which is what says
// the voices and the finish are HEARD: the synth told its character plays differently from one
// that was not, and the finish over silence puts out its hiss at the level asked for.
//
// Nothing is installed: the class file is read from the checkout and the UGen from its bin, as
// device-preset-sclang.test.js does. Skipped where sclang or scsynth cannot run.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { OscEngine, resolveSclangPath } = require('./index.js');
const { readWavRaw } = require('./wav.js');
const { userExtensionsDir, DEVICE_BINARY } = require('./extensions.js');
const { characterSeed } = require('./engine/character');

const SR = 48000;
const NATIVE_DIR = path.join(__dirname, 'native', 'devices');
const SCD = path.join(__dirname, 'sc', 'poptart.scd');
const LANG_PORT = 57374;

function sclangConf(dir) {
  const file = path.join(dir, 'sclang_conf.yaml');
  fs.writeFileSync(file, `includePaths:\n  - ${NATIVE_DIR}\nexcludePaths:\n  - ${path.join(userExtensionsDir(), 'PoptartDevice.sc')}\n`);
  return file;
}

/** The shipped finish def and the shipped '/poptart/character' section. */
function lifted() {
  const src = fs.readFileSync(SCD, 'utf8');
  const def = src.match(/^ {4}\\PoptartDevice\.asClass !\? \{\n {8}SynthDef\(\\poptart_finish, \{[\s\S]*?^ {4}\};$/m);
  const section = src.match(/^character\[\\seed\] = \{[\s\S]*?^\}, '\/poptart\/character'\);$/m);
  assert.ok(def, 'could not find the \\poptart_finish def in sc/poptart.scd');
  assert.ok(section, 'could not find the \'/poptart/character\' section in sc/poptart.scd');
  return { def: def[0], section: section[0] };
}

/** What OscEngine sends for character(...args), resolved by pattern-core. */
async function characterMessage(...args) {
  const { resolveCharacter } = await import('../pattern-core/src/character.mjs');
  const e = new OscEngine({ sclangPath: '/usr/bin/false' });
  const sent = [];
  e._send = (addr, a) => sent.push({ addr, args: a });
  e._warnOnce = () => {};
  e.setCharacter(resolveCharacter(...args));
  assert.deepStrictEqual(sent.map((m) => m.addr), ['/poptart/character'], 'one message carries both halves');
  return sent[0].args;
}

const scArg = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));

function run(dir, args) {
  const sclang = resolveSclangPath();
  const scsynth = path.join(path.dirname(sclang), 'scsynth');
  const out = path.join(dir, 'character.wav');
  const q = (s) => JSON.stringify(s);
  const { def, section } = lifted();
  const script = `(
var srv, tracks, recGroup, character = (open: false, voice: (drift: 0, spread: 0, tracking: 0));
var synthDef, voiceNode, voiceCtl, captured = List[];
${fs.existsSync(scsynth) ? `Score.program = ${q(scsynth)}.quote;` : ''}
srv = Server(\\pdCharacterTest, NetAddr("127.0.0.1", ${LANG_PORT}));
OSCFunc({ |msg| captured.add(msg.asArray) }, '/u_cmd');
PoptartDeviceController.openTimeout = 5;
${def}
synthDef = SynthDef(\\pd_character_synth, { |out = 0|
    Out.ar(out, PoptartDevice.ar([], 2, 0, nil, \\nslot0));
}).add;
voiceNode = Synth.basicNew(\\pd_character_synth, srv, 1100);
voiceCtl = PoptartDeviceController(voiceNode, \\nslot0, synthDef);
tracks = IdentityDictionary[('#1'.asSymbol) -> (loaded: IdentityDictionary[0 -> "Analog"], controllers: IdentityDictionary[0 -> voiceCtl])];
recGroup = Group.basicNew(srv, 5);
${section}
OSCdef(\\poptartCharacter).func.value(['/poptart/character', ${args.map(scArg).join(', ')}]);
fork {
    var finish, index, score, options, voiceIndex = synthDef.metadata[\\poptartDevices][\\nslot0][\\index];
    0.3.wait;
    finish = character[\\synth];
    index = SynthDescLib.global.at(\\poptart_finish).def.metadata[\\poptartDevices][\\nslot][\\index];
    // Answer the finish's open as its UGen does, so the handler sets it.
    NetAddr("127.0.0.1", ${LANG_PORT}).sendMsg('/poptart/deviceOpened', finish.nodeID, index, 1);
    0.3.wait;
    captured.do { |m| ("MSG<" ++ m.collect { |v| if (v.isKindOf(Symbol) or: { v.isKindOf(String) }) { v.asString } { v } }.join("|") ++ ">").postln };
    ("FINISH<" ++ finish.nodeID ++ "|" ++ index ++ "|" ++ character[\\open] ++ ">").postln;
    // The render: the synth told its character on 0-1, the same synth not told on 2-3, and the
    // finish (as sclang made, opened and set it) over silence on 4-5.
    score = Score([
        [0.0, ['/d_recv', synthDef.asBytes]],
        [0.0, ['/d_recv', SynthDescLib.global.at(\\poptart_finish).def.asBytes]],
        [0.0, ['/s_new', 'pd_character_synth', 1100, 0, 0, 'out', 0]],
        [0.0, ['/s_new', 'pd_character_synth', 1101, 0, 0, 'out', 2]],
        [0.0, ['/s_new', 'poptart_finish', finish.nodeID, 1, 0, 'out', 4]],
        [0.0, ['/u_cmd', 1100, voiceIndex, '/open', 'Analog']],
        [0.0, ['/u_cmd', 1101, voiceIndex, '/open', 'Analog']],
    ] ++ captured.select { |m| (m[0] == '/u_cmd') and: { m[3] != '/open' } }.collect { |m| [0.01, m] }
      ++ captured.select { |m| (m[0] == '/u_cmd') and: { m[1] == finish.nodeID } and: { m[3] == '/open' } }.collect { |m| [0.0, m] }
      ++ [48, 52, 55].collect { |n| [0.02, ['/u_cmd', 1100, voiceIndex, '/noteOn', n.asFloat, 0.8]] }
      ++ [48, 52, 55].collect { |n| [0.02, ['/u_cmd', 1101, voiceIndex, '/noteOn', n.asFloat, 0.8]] }
      ++ [[3.0, ['/c_set', 0, 0]]]);
    options = ServerOptions.new.numOutputBusChannels_(6);
    options.sampleRate = ${SR};
    options.ugenPluginsPath = [Platform.resourceDir +/+ "plugins", ${q(path.dirname(DEVICE_BINARY))}];
    score.recordNRT(${q(path.join(dir, 'character.osc'))}, ${q(out)}, nil,
        sampleRate: ${SR}, headerFormat: "WAV", sampleFormat: "float",
        options: options, duration: 3.0, action: { "RENDER-DONE".postln; 0.exit });
};
SystemClock.sched(60, { "RENDER-TIMEOUT".postln; 0.exit });
)
`;
  const file = path.join(dir, 'harness.scd');
  fs.writeFileSync(file, script);
  try {
    return { out, text: execFileSync(sclang, ['-l', sclangConf(dir), '-u', String(LANG_PORT), file], {
      encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'],
    }) };
  } catch (err) {
    return { out, text: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

test('character(\'analog\') reaches an open synth\'s voices and the finish, through the shipped sclang handler', async (t) => {
  if (!fs.existsSync(DEVICE_BINARY)) {
    t.skip('no PoptartDevices.scx in this checkout - run build/devices/native.mjs');
    return;
  }
  const args = await characterMessage('analog');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-character-'));
  try {
    const { out, text } = run(dir, args);
    if (!text.includes('Welcome to SuperCollider')) {
      t.skip(`sclang did not start here: ${text.trim().split('\n').pop() ?? 'no output'}`);
      return;
    }
    const msgs = [...text.matchAll(/^MSG<(.*)>$/gm)].map((m) => m[1].split('|'));
    const [, finishNode, finishIndex, open] = /^FINISH<(\d+)\|(\d+)\|(\w+)>$/m.exec(text) ?? [];
    assert.ok(finishNode, `the handler made no finish:\n${text.split('\n').slice(-20).join('\n')}`);
    assert.strictEqual(open, 'true', 'the finish never opened');

    // The voices: the open synth told its seed (the browser's, for its track and slot) and the
    // analog amounts.
    const told = msgs.find((m) => m[0] === '/u_cmd' && m[1] === '1100' && m[3] === '/character');
    assert.ok(told, 'the open synth was never told its character');
    assert.strictEqual(Number(told[4]) >>> 0, characterSeed('#1', 0));
    assert.deepStrictEqual(told.slice(5).map(Number), [1, 1, 1]);

    // The finish: made, opened as the Character device, and set to the positions sent.
    assert.ok(msgs.some((m) => m[1] === finishNode && m[2] === finishIndex && m[3] === '/open' && m[4] === 'Character'));
    const set = msgs.find((m) => m[1] === finishNode && m[3] === '/set');
    assert.ok(set, 'the finish was never set');
    const n = args[4];
    const positions = args.slice(5, 5 + n);
    for (let i = 0; i < n; i++) {
      assert.strictEqual(Number(set[4 + 2 * i]), i);
      assert.ok(Math.abs(Number(set[5 + 2 * i]) - positions[i]) < 1e-6, `control ${i} set to ${set[5 + 2 * i]}, not ${positions[i]}`);
    }

    if (!text.includes('RENDER-DONE') || !fs.existsSync(out)) {
      t.skip(`scsynth could not render here:\n${text.trim().split('\n').slice(-6).join('\n')}`);
      return;
    }
    const wav = readWavRaw(out);
    const ch = wav.channels;
    let differs = 0;
    let energy = 0;
    let hiss = 0;
    const from = Math.floor(0.5 * SR);
    const to = Math.floor(2.9 * SR);
    for (let i = from; i < to; i++) {
      for (let c = 0; c < 2; c++) {
        const a = wav.data[i * ch + c];
        energy += a * a;
        differs = Math.max(differs, Math.abs(a - wav.data[i * ch + 2 + c]));
        hiss += wav.data[i * ch + 4 + c] ** 2;
      }
    }
    assert.ok(energy > 1e-3, 'the synth made no sound');
    assert.ok(differs > 1e-3, 'the synth told its character sounds exactly like the one that was not');
    const hissDb = 10 * Math.log10(hiss / ((to - from) * 2));
    assert.ok(Math.abs(hissDb + 88) < 0.5, `the finish's hiss is at ${hissDb.toFixed(2)} dBFS, not -88`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
