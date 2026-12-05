'use strict';

// /poptart/padKeys and the midikeys() handlers it gates (sc/poptart.scd) - a grid controller poptart
// drives has its pads played as the keys of one track.
//
// While a controller is driven, its pad numbers map to the notes of the keys layout on the picked
// track's route alone - before that route's own transpose and scale, so a pad is a key like any
// other of the track - and every other midikeys() on the device hears nothing from it. A release ends
// the note its press began, whatever the layout says by then. Handed back, the routes hear the device
// as they always did.
//
// The handlers under test are LIFTED OUT OF the shipped poptart.scd and run in a real sclang, with the
// tracks, their instruments and the device lookup stubbed; skipped (not failed) where sclang can't run.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { resolveSclangPath } = require('./index.js');

const SCD = path.join(__dirname, 'sc', 'poptart.scd');
const LANG_PORT = '57312'; // its own, like every sclang harness
const DEVICE = 'Launchpad Pro MK3 LPProMK3 MIDI';

function lift(re, what) {
  const m = fs.readFileSync(SCD, 'utf8').match(re);
  assert.ok(m, `could not find ${what} in sc/poptart.scd`);
  return m[0];
}

const table = (map) => Array.from({ length: 128 }, (_, i) => map[i] ?? -1).join(',');

function runSclang() {
  const midiRoute = lift(/^OSCdef\(\\poptartMidiRoute, \{[\s\S]*?^\}, '\/poptart\/midiRoute'\);$/m, 'the midiRoute handler');
  const padKeys = lift(/^OSCdef\(\\poptartPadKeys, \{[\s\S]*?^\}, '\/poptart\/padKeys'\);$/m, 'the padKeys handler');
  const padNote = lift(/^padNote = \{[\s\S]*?^\};$/m, 'padNote');
  const gates = lift(/^padGates = IdentityDictionary\.new;$/m, 'padGates');
  // Each track's instrument prints what it is handed; the device is one source. No server is booted.
  const script = String.raw`(
var tracks = IdentityDictionary.new;
var padGates, padNote;
var midiEnable = {};
var midiWarnMissing = { |context, device| ("MISSING<" ++ device ++ ">").postln };
var midiAnnounce = { |call, device, src| };
var src = (device: "Launchpad Pro MK3", name: "LPProMK3 MIDI", uid: 77);
var midiSourceFor = { |pattern| if ((src.device.asString ++ " " ++ src.name.asString).toLower.contains(pattern.asString.toLower)) { src } };
var awaitTrack = { |key| tracks[key] };
var heldBy = { |track, d| track[\held] = track[\held] + d };
var nodeAddr = (sendMsg: { |self ...msg| if (msg[0].asString == "/poptart/midiNoteIn") { ("NOTEIN<" ++ msg[1] ++ ">" ++ msg[2]).postln } });
var mk = { |name| (
    held: 0, midiRoute: nil, envs: IdentityDictionary.new, lfos: IdentityDictionary.new,
    controllers: [(midi: (
        noteOn: { |self, ch, note, vel| ("ON<" ++ name ++ ">" ++ ch ++ "," ++ note ++ "," ++ vel).postln },
        noteOff: { |self, ch, note, vel| ("OFF<" ++ name ++ ">" ++ ch ++ "," ++ note).postln },
        polyTouch: { |self, ch, note, val| ("POLY<" ++ name ++ ">" ++ ch ++ "," ++ note ++ "," ++ val).postln },
        control: { |self, ch, num, val| ("CC<" ++ name ++ ">" ++ ch ++ "," ++ num).postln },
        bend: { |self, ch, val| ("BEND<" ++ name ++ ">" ++ ch).postln },
        touch: { |self, ch, val| ("TOUCH<" ++ name ++ ">" ++ ch).postln }
    ))]
) };
var route, gate, send, phase;
${gates}
${padNote}
${midiRoute}
${padKeys}
("COMPILES<" ++ padNote.isKindOf(Function) ++ ">").postln;
tracks[\pad] = mk.(\pad);
tracks[\drone] = mk.(\drone);
route = { |key, scale, transpose|
    OSCdef(\poptartMidiRoute).func.value(['/poptart/midiRoute', key, "${DEVICE}", 0, scale, transpose, 0]);
};
gate = { |on, track, tableText|
    OSCdef(\poptartPadKeys).func.value(['/poptart/padKeys', "${DEVICE}", on, track, tableText]);
};
// A message from the device reaches every route's handlers, as each route's MIDIdefs filter by source.
send = { |kind, a, b|
    [\pad, \drone].do { |k|
        var def = { |what| MIDIdef.all[("poptart_mk_" ++ what ++ "_" ++ k).asSymbol].func };
        case
        { kind == \on } { def.("on").value(b, a, 0, 77) }
        { kind == \off } { def.("off").value(b, a, 0, 77) }
        { kind == \poly } { def.("poly").value(b, a, 0, 77) }
        { kind == \cc } { def.("cc").value(b, a, 0, 77) }
        { kind == \bend } { def.("bend").value(b, 0, 77) }
        { kind == \touch } { def.("touch").value(b, 0, 77) };
    };
};
phase = { |n| ("PHASE<" ++ n ++ ">").postln };
fork {
    // pad: transposed up two and onto C major. drone: as played.
    route.(\pad, "0,2,4,5,7,9,11", 2);
    route.(\drone, "", 0);
    0.3.wait;
    phase.(1); // not driven: both routes hear the device as ever (40 + 2 = 42, a ties-downward 41 in C major)
    send.(\on, 40, 100); send.(\off, 40, 0); send.(\cc, 1, 20);
    phase.(2); // driven, pad picked: pad number 11 plays 60, 12 plays 63
    gate.(1, \pad, "${table({ 11: 60, 12: 63 })}");
    send.(\on, 11, 90); send.(\on, 12, 30);
    send.(\poly, 11, 55);
    send.(\cc, 89, 127); send.(\bend, 0, 64); send.(\touch, 0, 40);
    send.(\on, 99, 100); // a pad number with no note
    phase.(3); // an octave up while 11 is held: its release ends 62, a new press plays 74
    gate.(1, \pad, "${table({ 11: 72, 12: 75 })}");
    send.(\off, 11, 0); send.(\off, 12, 0);
    send.(\on, 11, 80); send.(\off, 11, 0);
    phase.(4); // driven with nothing picked: both deaf
    gate.(1, "", "${table({ 11: 60 })}");
    send.(\on, 11, 100); send.(\off, 11, 0); send.(\cc, 89, 127);
    phase.(5); // handed back: as ever
    gate.(0, "", "");
    send.(\on, 40, 100); send.(\off, 40, 0); send.(\cc, 1, 20);
    phase.(6); // the other track picked: it sounds, and the first is deaf
    gate.(1, \drone, "${table({ 11: 60 })}");
    send.(\on, 11, 70); send.(\off, 11, 0);
    phase.(7); // and back
    gate.(1, \pad, "${table({ 11: 60 })}");
    send.(\on, 11, 70); send.(\off, 11, 0);
    "DONE".postln;
    0.exit;
};
)
`;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'poptart-padkeys-')), 'harness.scd');
  fs.writeFileSync(file, script);
  try {
    return execFileSync(resolveSclangPath(), ['-u', LANG_PORT, file], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
}

// The lines of each phase, in order.
function phases(out) {
  const by = {};
  let at = null;
  for (const line of out.split('\n')) {
    const m = line.match(/^PHASE<(\d+)>$/);
    if (m) { at = Number(m[1]); by[at] = []; } else if (at != null && /^(ON|OFF|POLY|CC|BEND|TOUCH)</.test(line)) by[at].push(line);
  }
  return by;
}

test('padKeys maps a driven controller\'s pads onto the picked midikeys route alone, and hands the device back', (t) => {
  const out = runSclang();
  if (!out.includes('Welcome to SuperCollider')) {
    t.skip(`sclang did not start here: ${out.trim().split('\n').pop() ?? 'no output'}`);
    return;
  }
  assert.match(out, /^COMPILES<true>$/m, `the handlers did not compile:\n${out}`);
  assert.match(out, /^DONE$/m, `the harness did not run to its end:\n${out}`);
  assert.doesNotMatch(out, /ERROR/, `sclang reported an error:\n${out}`);
  // The note the engine logs for a key (what a roll is captured from) is the note as it sounded: after the
  // route's transpose and scale - key 40 on pad (+2, C major) is logged as 41, on drone as 40.
  assert.match(out, /^NOTEIN<pad>41$/m, `a key is logged as heard:\n${out}`);
  assert.doesNotMatch(out, /^NOTEIN<pad>40$/m, `not as it was struck:\n${out}`);
  assert.match(out, /^NOTEIN<drone>40$/m);
  const p = phases(out);
  const sorted = (a) => [...a].sort();
  // 1. not driven: both routes play the key as it came, the pad's through its transpose and scale
  assert.deepEqual(sorted(p[1]), sorted(['ON<pad>0,41,100', 'ON<drone>0,40,100', 'OFF<pad>0,41', 'OFF<drone>0,40', 'CC<pad>0,1', 'CC<drone>0,1']), `not driven:\n${out}`);
  // 2. driven, pad picked: the mapped note, through the route's transpose (+2) and scale, with the pad's velocity
  assert.deepEqual(sorted(p[2]), sorted(['ON<pad>0,62,90', 'ON<pad>0,65,30', 'POLY<pad>0,62,55']), `driven, pad picked:\n${out}`);
  // 3. the release ends the note its press began, the new press plays the new layout
  assert.deepEqual(p[3], ['OFF<pad>0,62', 'OFF<pad>0,65', 'ON<pad>0,74,80', 'OFF<pad>0,74'], `octave change while held:\n${out}`);
  // 4. nothing picked: every route is deaf to the device
  assert.deepEqual(p[4], [], `driven, nothing picked:\n${out}`);
  // 5. handed back: as in 1
  assert.deepEqual(sorted(p[5]), sorted(p[1]), `handed back:\n${out}`);
  // 6, 7. each track sounds only while it is the one picked (60 plain on drone; 62 through pad's transpose)
  assert.deepEqual(p[6], ['ON<drone>0,60,70', 'OFF<drone>0,60'], `drone picked:\n${out}`);
  assert.deepEqual(p[7], ['ON<pad>0,62,70', 'OFF<pad>0,62'], `pad picked again:\n${out}`);
});
