'use strict';

// character(): the output finish and the voice keys - poptart.scd's '/poptart/character'.
//
// [on, drift, spread, tracking, n, the finish's n control positions, then its controls as id, name,
// default triples]. On, a poptart_finish goes in after every track and ahead of the recorder taps
// and the meters, its Character device opened and set; one already there is only set. Off, it is
// freed. The headphones' cue is not finished: only the main mix the headphone knob blends in is.

const { Synth } = require('../server/objects');

function install(E) {
  const S = E.S;
  E.finishSynth = null;
  E.finishCtl = null;
  E.finishOpen = false;
  E.finishPositions = [];

  const setAll = () => {
    const pairs = [];
    E.finishPositions.forEach((v, i) => pairs.push(i, v));
    if (pairs.length) E.finishCtl.set(...pairs);
  };

  E.on('/poptart/character', (msg) => {
    const on = Math.trunc(Number(msg[1])) === 1;
    const n = Math.trunc(Number(msg[5])) || 0;
    const positions = msg.slice(6, 6 + n).map(Number);
    const flat = msg.slice(6 + n);
    const params = [];
    for (let i = 0; i + 2 < flat.length; i += 3) {
      params.push({ id: String(flat[i]), name: String(flat[i + 1]), default: flat[i + 2] != null ? Number(flat[i + 2]) : null });
    }
    // The voice half goes to every synth (character.js).
    E.setVoiceCharacter?.({ drift: Number(msg[2]), spread: Number(msg[3]), tracking: Number(msg[4]) });
    E.finishPositions = positions;
    if (!on) {
      E.finishSynth?.free();
      E.finishSynth = null;
      E.finishCtl = null;
      E.finishOpen = false;
      return;
    }
    if (E.finishSynth) {
      if (E.finishOpen) setAll();
      return;
    }
    if (!E.defs.has('poptart_finish')) return;
    const syn = Synth.new(S, 'poptart_finish', ['out', 0], E.recGroup, 'addBefore');
    const ctl = E.deviceController(syn, 'nslot');
    E.finishSynth = syn;
    E.finishCtl = ctl;
    E.finishOpen = false;
    ctl.open('Character', params, (_self, ok) => {
      if (E.finishCtl !== ctl) return;
      if (ok) {
        E.finishOpen = true;
        setAll();
      } else {
        E.warn('poptart: the Character device would not open, so character() leaves the output as it is');
      }
    });
  });
}

module.exports = { install };
