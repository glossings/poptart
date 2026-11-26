// character(), end to end in the browser build: a buffer's character('analog') line, evaluated by
// the real evaluator, reaches every synth's voices (a `character` message to the synth worklet,
// seeded by its track and slot) and the finish on the main output (the Character device, set to
// the preset) - and deleting the line takes both away at the next evaluation.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as patternCore from '@poptart/pattern-core';
import { FakeAudioContext, fakeWorkletFor } from '../web-engine/fake-context.mjs';
import { catalog } from '../web-engine/src/catalog.mjs';
import { WebAudioEngine } from '../web-engine/src/engine/web-audio-engine.mjs';
import { CHARACTER_DEVICE } from '../web-engine/src/devices/character.mjs';
import { characterSeed } from '../web-engine/src/dsp/character.mjs';
import { denormalize } from '../web-engine/src/descriptor.mjs';
import { createEvaluator } from './public/web/evaluate.mjs';

const BUFFER = "character('analog')\n\nkeys: n(\"0 2 4\").scale(\"C minor\").synth(\"Analog\")\n";

test('character(\'analog\') reaches the synths\' voices and the finish, and deleting it turns both off', async () => {
  const ctx = new FakeAudioContext();
  const engine = new WebAudioEngine(ctx, { registry: catalog, warn: () => {}, AudioWorkletNode: fakeWorkletFor(catalog) });
  const transport = new patternCore.Transport(() => engine.getTime(), { cps: 0.5, paused: true });
  const evaluator = createEvaluator({ patternCore, engine, transport });
  try {
    evaluator.evaluate(BUFFER);
    await new Promise((r) => setTimeout(r, 50));
    const analog = patternCore.CHARACTER_PRESETS.analog;

    // The voices: the Analog synth was told its seed and the analog amounts.
    const [trackId, track] = [...engine.tracks].find(([, t]) => t.slots.get(0)?.descriptor?.id === 'Analog');
    const said = () => track.slots.get(0).built.node.messages.filter((m) => m.kind === 'character');
    assert.deepEqual(said().at(-1), { kind: 'character', seed: characterSeed(trackId, 0), drift: 1, spread: 1, tracking: 1 });

    // The finish: on the main output, every control at the preset.
    const finish = ctx.created.find((n) => n.processorName === CHARACTER_DEVICE.processor);
    assert.ok(finish, 'no finish was built');
    assert.deepEqual(engine.master.outputs, [finish]);
    for (const p of CHARACTER_DEVICE.params) {
      const v = denormalize(p, finish.parameters.get(p.id).value);
      assert.ok(Math.abs(v - analog[p.id]) <= 1e-6 * Math.max(1, Math.abs(v)), `${p.id} is ${v}, not ${analog[p.id]}`);
    }

    // Deleted: both off at the next evaluation.
    evaluator.evaluate(BUFFER.replace("character('analog')\n", ''));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(said().at(-1), { kind: 'character', seed: characterSeed(trackId, 0), drift: 0, spread: 0, tracking: 0 });
    assert.deepEqual(engine.master.outputs, [engine.finished]);
  } finally {
    for (const sch of evaluator.schedulers.values()) sch.stop();
  }
});
