// An option with a space in its name, written bare (`.param("Osc 2 Warp Mode", "fm osc")`,
// `.param("Length", "4 bars")`, `.param("Mode", "lowpass 24")`), on both engines.
//
// Which value a string stands for is decided in pattern-core, against the device catalog the host
// registered: the desktop's own (native-devices.js) or the browser's (web-engine's DEVICES). Each
// engine then resolves the label against its own descriptor. So for every option with a space in
// it, on every device: with either catalog registered, the value sent is that option whole, and
// both engines' resolvers land it on the same index. A plain-words value that is no option reaches
// both whole, and both refuse it - which is what makes each say it cannot take it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import * as core from '../pattern-core/src/index.mjs';
import { DEVICES } from '../web-engine/src/index.mjs';
import { argToValue, findParam } from '../web-engine/src/descriptor.mjs';

const require = createRequire(import.meta.url);
const { nativeDevices, nativeDevice, paramPosition, deviceParam } = require('./native-devices.js');

function evalLine(code) {
  const names = Object.keys(core);
  return new Function(...names, `return ${core.injectLocations(code, 0)}`)(...names.map((n) => core[n]));
}

// What the scheduler sends `param` on `device` for `.param(param, text)`, written bare.
function sentFor(device, param, text) {
  const calls = [];
  const engine = new Proxy({ getTime: () => 0 }, {
    get: (t, p) => (p in t ? t[p] : (...args) => { calls.push({ method: p, args }); }),
  });
  const sched = new core.Scheduler(engine, { trackId: 't', cps: 1 });
  sched.setPattern(evalLine(`note("c").fx(${JSON.stringify(device)}).param(${JSON.stringify(param)}, ${JSON.stringify(text)})`));
  sched._pollGenericParams(0);
  return calls.filter((c) => c.method === 'setParam' && c.args[2] === param).map((c) => c.args[3]);
}

const webDevice = (id) => DEVICES.find((d) => d.id === id);

// Every option with a space in it, on a device both engines have.
function spacedOptions() {
  const out = [];
  for (const d of DEVICES) {
    if (!nativeDevice(d.id)) continue;
    for (const p of d.params) {
      if (!p.options || p.takes) continue;
      for (const o of p.options) if (/\s/.test(o)) out.push([d.id, p.name, o]);
    }
  }
  return out;
}

for (const [label, catalog] of [['desktop catalog', () => nativeDevices()], ['browser catalog', () => DEVICES]]) {
  test(`an option named whole reaches both engines as that option (${label})`, () => {
    core.registerDeviceParams(catalog());
    try {
      const cases = spacedOptions();
      assert.ok(cases.length > 10, `options with spaces to check: ${cases.length}`);
      for (const [device, param, option] of cases) {
        const sent = sentFor(device, param, option);
        assert.deepEqual([...new Set(sent)], [option], `${device} "${param}" = "${option}"`);
        const web = argToValue(findParam(webDevice(device), param), option);
        const desktop = paramPosition(nativeDevice(device), param, option);
        const index = findParam(webDevice(device), param).options.indexOf(option);
        assert.equal(web, index, `the browser takes ${device} "${option}"`);
        assert.notEqual(desktop, null, `the desktop takes ${device} "${option}"`);
        assert.equal(desktop, paramPosition(nativeDevice(device), param, index), `the desktop lands ${device} "${option}" on option ${index}`);
      }
    } finally {
      core.registerDeviceParams([]);
    }
  });

  test(`plain words that are no option reach both engines whole, and both refuse them (${label})`, () => {
    core.registerDeviceParams(catalog());
    try {
      const sent = sentFor('Filter', 'Mode', 'lowpas 24');
      assert.deepEqual([...new Set(sent)], ['lowpas 24']);
      assert.equal(argToValue(findParam(webDevice('Filter'), 'Mode'), 'lowpas 24'), null);
      assert.equal(paramPosition(nativeDevice('Filter'), 'Mode', 'lowpas 24'), null);
      assert.ok(deviceParam(nativeDevice('Filter'), 'Mode'), 'a control the desktop has, so its line is "cannot take"');
    } finally {
      core.registerDeviceParams([]);
    }
  });
}
