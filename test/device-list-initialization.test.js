import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { listDevices } from '../src/core/device.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';

for (const names of [[], ['first'], ['second', 'first', 'third', 'fourth']]) {
  test(`listing ${names.length} reported-only devices initializes an incomplete vault at most once`, async (t) => {
    const vault = await mkdtemp(path.join(tmpdir(), 'skillsync-list-init-'));
    t.after(() => rm(vault, { recursive: true, force: true }));
    if (names.length) {
      await mkdir(path.join(vault, 'state'));
      for (const deviceId of names) {
        await writeFile(path.join(vault, 'state', `${deviceId}.json`), JSON.stringify({
          version: 1, device_id: deviceId, display_name: deviceId, detected: {},
        }));
      }
    }

    let initializations = 0;
    const devices = await scopedMock(t, 'mkdir', (mkdir, directory, ...args) => {
      if (directory === path.join(vault, 'skills')) initializations++;
      return mkdir(directory, ...args);
    }, () => listDevices(vault));

    assert.deepEqual(devices.map((device) => device.device_id), [...names].sort());
    const initializationLimit = names.length ? 1 : 0;
    assert.ok(initializations <= initializationLimit, `Attempted to create the skills directory ${initializations} times`);
    assert.deepEqual((await readdir(vault)).sort(), names.length
      ? ['devices', 'globals', 'registry.json', 'skills', 'state', 'vault.json']
      : ['devices', 'globals', 'state']);
    if (names.length) {
      assert.deepEqual(JSON.parse(await readFile(path.join(vault, 'registry.json'), 'utf8')), { version: 1, skills: {} });
    }
  });
}
