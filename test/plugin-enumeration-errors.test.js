import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { scopedMock } from '../test-support/scoped-fs-mock.js';
import {
  assignPluginProfile,
  listPluginAssignments,
  listPluginProfiles,
  listPluginStates,
  savePluginProfile,
} from '../src/core/plugins.js';

for (const [directoryName, list] of [
  ['profiles', listPluginProfiles],
  ['assignments', listPluginAssignments],
  ['state', listPluginStates],
]) {
  test(`plugin ${directoryName} enumeration accepts a missing or disappearing directory and rejects a regular file`, async (t) => {
    const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-plugin-enumeration-'));
    t.after(() => rm(vaultPath, { recursive: true, force: true }));
    assert.deepEqual(await list(vaultPath), []);
    const directory = path.join(vaultPath, 'plugins', directoryName);
    await mkdir(directory, { recursive: true });
    await scopedMock(t, 'readdir', async (readdir, folder, ...args) => {
      if (folder === directory) await rm(directory, { recursive: true });
      return readdir(folder, ...args);
    }, async () => {
      assert.deepEqual(await list(vaultPath), []);
    });
    await writeFile(directory, 'Not a directory\n');

    await assert.rejects(() => list(vaultPath), { code: 'ENOTDIR', path: directory });
  });

  test(`plugin ${directoryName} enumeration reports unreadable existing data`, {
    skip: !process.getuid || process.getuid() === 0,
  }, async (t) => {
    const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-plugin-enumeration-'));
    t.after(() => rm(vaultPath, { recursive: true, force: true }));
    await savePluginProfile({ vaultPath, name: 'shared', plugins: ['github@openai-curated'] });
    await assignPluginProfile({ vaultPath, deviceId: 'worker', profile: 'shared' });
    const directory = path.join(vaultPath, 'plugins', directoryName);
    if (directoryName === 'state') {
      await mkdir(directory);
      await writeFile(path.join(directory, 'worker.json'), JSON.stringify({ device_id: 'worker' }));
    }
    const before = await list(vaultPath);
    assert.equal(before.length, 1);
    await chmod(directory, 0);
    try {
      await assert.rejects(() => list(vaultPath), { code: 'EACCES', path: directory });
    } finally {
      await chmod(directory, 0o700);
    }

    assert.deepEqual(await list(vaultPath), before);
  });
}
