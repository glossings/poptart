'use strict';

// character()'s voice half on the desktop: how analog every synth's voices are.
//
// { drift, spread, tracking }, each 0 for off and 1 for the analog preset, up to 4, handed over by
// '/poptart/character' (finish.js), which carries the output half too. Kept on the
// engine and told to every native device now open, and to each one as it opens (loads.js); a
// device whose voices are not analog in any sense ignores it, and so does a plugin, which is
// never told. Each device is seeded from its track and slot with the browser's own hash
// (web-engine/src/dsp/character.mjs's characterSeed), so a song drifts the same way on both
// engines. The UGen says it to its device every block (PoptartDevice.cpp's cmdCharacter), so a
// device swapped into a slot hears it too.

/** FNV-1a over "track:slot", as characterSeed in web-engine/src/dsp/character.mjs. */
function characterSeed(trackId, slot) {
  const text = `${trackId}:${slot}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xffff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const amount = (v) => (Number.isFinite(v) ? Math.min(4, Math.max(0, v)) : 0);

function install(E) {
  E.voiceCharacter = { drift: 0, spread: 0, tracking: 0 };

  /** Tells one device on a track how analog its voices are. */
  E.tellCharacter = (key, slot, ctl) => {
    if (!ctl || typeof ctl.character !== 'function') return;
    const c = E.voiceCharacter;
    ctl.character(characterSeed(key, slot), c.drift, c.spread, c.tracking);
  };

  /**
   * Where character()'s voice keys arrive ({ drift, spread, tracking }, from '/poptart/character' -
   * see finish.js): kept, and told to every native device open now.
   */
  E.setVoiceCharacter = (voice) => {
    E.voiceCharacter = { drift: amount(Number(voice?.drift)), spread: amount(Number(voice?.spread)), tracking: amount(Number(voice?.tracking)) };
    for (const [key, track] of E.tracks) {
      if (!E.isTrack(track)) continue;
      for (const [slot, id] of track.loaded) {
        if (id == null) continue;
        E.tellCharacter(key, slot, track.controllers.get(slot));
      }
    }
  };
}

module.exports = { install, characterSeed };
