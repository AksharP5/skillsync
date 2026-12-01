import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { configureGlobalInstructions, saveDevice, setGlobalInstructionsProfile } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { sweepUnusedGlobalInstructionProfiles } from '../src/core/instructions.js';

test('instruction pruning skips referenced contents and observes changed references', async (t) => {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-instruction-sweep-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  await git(['init', '--quiet', vaultPath]);
  const deviceId = 'remote';
  await saveDevice(vaultPath, { device_id: deviceId });
  await configureGlobalInstructions({ vaultPath, deviceId, appliedProfile: 'applied' });
  await setGlobalInstructionsProfile({ vaultPath, deviceId, profile: 'selected' });
  const profiles = path.join(vaultPath, 'globals', 'agents');
  await mkdir(profiles, { recursive: true });
  for (const name of ['applied', 'selected', 'unused']) {
    await writeFile(path.join(profiles, name + '.md'), '# ' + name + '\n');
  }

  const reads = [];
  const readFile = fs.readFile;
  const observer = t.mock.method(fs, 'readFile', (file, ...options) => {
    if (typeof file === 'string' && path.dirname(file) === profiles) reads.push(path.basename(file));
    return readFile(file, ...options);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await sweepUnusedGlobalInstructionProfiles(vaultPath), ['unused']);
    assert.deepEqual(reads.filter((name) => name !== 'unused.md'), []);
    await assert.rejects(lstat(path.join(profiles, 'unused.md')), { code: 'ENOENT' });
    assert.ok((await lstat(path.join(profiles, 'selected.md'))).isFile());
    reads.length = 0;

    await setGlobalInstructionsProfile({ vaultPath, deviceId, profile: null });
    assert.deepEqual(await sweepUnusedGlobalInstructionProfiles(vaultPath), ['selected']);
    assert.deepEqual(reads.filter((name) => name !== 'selected.md'), []);
    await assert.rejects(lstat(path.join(profiles, 'selected.md')), { code: 'ENOENT' });
  } finally {
    observer.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(path.join(profiles, 'applied.md'), 'utf8'), '# applied\n');
});
