import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
import { listDevices } from '../src/core/device.js';

for (const populated of [false, true]) {
  test(`listing ${populated ? 'reported-only devices initializes an incomplete vault' : 'an empty vault preserves its minimal layout'}`, async (t) => {
    const vault = await tempDir(t, 'skillsync-list-init-');
    if (populated) {
      await mkdir(path.join(vault, 'state'));
      for (const deviceId of ['second', 'first']) {
        await writeFile(path.join(vault, 'state', `${deviceId}.json`), JSON.stringify({
          version: 1, device_id: deviceId, display_name: deviceId, detected: {},
        }));
      }
    }

    const devices = await listDevices(vault);

    assert.deepEqual(devices.map((device) => device.device_id), populated ? ['first', 'second'] : []);
    assert.deepEqual((await readdir(vault)).sort(), populated
      ? ['devices', 'globals', 'registry.json', 'skills', 'state', 'vault.json']
      : ['devices', 'globals', 'state']);
    if (populated) {
      assert.deepEqual(JSON.parse(await readFile(path.join(vault, 'registry.json'), 'utf8')), { version: 1, skills: {} });
    }
  });
}
