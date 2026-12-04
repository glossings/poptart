// A bare name read as audio - audio("low"), .audio("low"), audio("low") patched onto a control -
// means the TRACK labeled low when there is one, and the bus called low only when there is not.
// Both engines resolve it that way, and it is right most of the time. The trap is a buffer where
// low is both: a track labeled low, and a bus something sends to with .bus("low")/.bsend("low").
// The reader hears the track, and whatever was sent to the bus is lost without a word - a kick
// sent with .bsend() is not heard at all. This says so, once, and says how to choose.
//
// MIDI reads are left out on purpose: a bus carries audio only, so midi("low") can only ever
// mean the track.

const PREFIXED = /^(bus|track|dev):/;

/**
 * The bare names a Scheduler's last pattern reads as audio, as `{ name, call }` - `call` 'audio'
 * for the head input, '.audio' for a sidechain, 'control' for a source patched onto a control.
 * Prefixed names (`bus:`, `track:`, `dev:`) and hardware inputs chose already and are left out.
 */
export function audioReadsOf(sig, exprs = null) {
  const out = [];
  const bare = (name) => typeof name === 'string' && name !== '' && !PREFIXED.test(name);
  const src = sig?.inputSource;
  if (src?.io === 'audio' && !src.hw && bare(src.name)) out.push({ name: src.name, call: 'audio' });
  for (const inj of sig?.audioInjects ?? []) if (!inj.hw && bare(inj.name)) out.push({ name: inj.name, call: '.audio' });
  const walk = (node) => {
    if (node?.k === 'in' && bare(node.source)) out.push({ name: node.source, call: 'control' });
    if (Array.isArray(node?.a)) node.a.forEach(walk);
  };
  for (const e of exprs?.values?.() ?? []) walk(e.tree);
  return out;
}

/**
 * The bus names each block sends to, as name -> [labels], from `.bus()`/`.bsend()` written in the
 * code. A send whose name is a pattern is left out: it has no one name to collide with. `groups`
 * are the group labels, whose own buses (the ones their members send into) are the group itself.
 */
export function busSendersOf(blocks, groups = new Set()) {
  const out = new Map();
  for (const b of blocks) {
    for (const send of b.sig?.busSends ?? []) {
      const name = sendName(send.name);
      if (name == null || groups.has(name)) continue;
      if (!out.has(name)) out.set(name, []);
      if (!out.get(name).includes(b.label)) out.get(name).push(b.label);
    }
  }
  return out;
}

// A send's one name: a plain string, or the editor's wrapping of a quoted literal in mini() - one
// word of it, nothing mini would read as a pattern. Anything else is a pattern of names.
function sendName(name) {
  if (typeof name === 'string') return name;
  const text = typeof name?.miniText === 'string' ? name.miniText.trim() : null;
  return text && /^[^\s<>[\]{}(),*/!?@~|:'"%^_.]+$/.test(text) ? text : null;
}

/**
 * Every read that hears a track where a bus of the same name is being sent to. `readers` is
 * `[{ label, reads }]` (reads from audioReadsOf), `labels` the track labels in the code now,
 * `senders` from busSendersOf. Returns `[{ key, text, detail }]`: `text` for the status line,
 * `detail` for the console.
 */
export function busShadows({ readers, labels, senders }) {
  const out = [];
  for (const { label: reader, reads } of readers) {
    for (const { name, call } of reads ?? []) {
      if (!labels.has(name) || !senders.has(name)) continue;
      // Into the chain or a sidechain, a track naming itself reads the bus: nothing to warn about.
      if (call !== 'control' && name === reader) continue;
      const q = JSON.stringify(name);
      const written = call === '.audio' ? `.audio(${q})` : `audio(${q})`;
      const via = call === 'control' ? ' on a control' : '';
      const who = senders.get(name);
      const sends = `${who.join(', ')} ${who.length === 1 ? 'sends' : 'send'} to the bus ${name}`;
      const fn = call === '.audio' ? '.audio' : 'audio';
      out.push({
        key: `${reader}|${call}|${name}`,
        text: `[${reader}] ${written}${via} reads the track ${name}, not the bus ${name}`,
        detail: `${name} is both a track label and a bus: ${sends}. A bare name means the track when `
          + `there is one, so what is sent to the bus ${name} is not heard through ${reader}. `
          + `${fn}(${JSON.stringify(`bus:${name}`)}) reads the bus, and ${fn}(${JSON.stringify(`track:${name}`)}) the track.`,
      });
    }
  }
  return out;
}

/**
 * busShadows said once: each warning is returned the first time it holds, and again only after
 * it has stopped holding for an evaluation (the label renamed, the send removed, the prefix
 * written) and come back. One per deck, since each deck's evaluation sees only its own code.
 */
export function busShadowWarner() {
  let said = new Set();
  return (args) => {
    const now = busShadows(args);
    const fresh = now.filter((w) => !said.has(w.key));
    said = new Set(now.map((w) => w.key));
    return fresh;
  };
}

/**
 * One evaluation's check, the same on both hosts: `blocks` are the evaluation's blocks (labels.mjs
 * fields plus `sig`), `readsOf(block)` what its scheduler reads (a block not playing reads
 * nothing), `groups` the group labels routeGroups found. Returns what `warn` - a busShadowWarner -
 * has not said yet.
 */
export function evalBusShadows(warn, { blocks, readsOf, groups = new Set() }) {
  const labels = new Set(blocks.filter((b) => b.kind === 'labeled' && !groups.has(b.label)).map((b) => b.label));
  const readers = blocks.map((b) => ({ label: b.label, reads: readsOf(b) ?? [] }));
  return warn({ readers, labels, senders: busSendersOf(blocks, groups) });
}
