import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { installSkill, loadDevice, managedProjections } from '../src/core/device.js';
import { syncVault } from '../src/core/sync.js';

for (const alreadyApplied of [false, true]) {
  test(`concurrent assignments remain pending after ${alreadyApplied ? 'an unchanged apply' : 'deployment'}`, async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-applied-generation-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const { vaultPath, targetPath, options: device } = await seedAssignedTarget(root, {
      autoImport: false, skills: { first: '# first\n', second: '# second\n' }, assigned: [],
    });
    const options = { ...device, pull: false, pushChanges: false };
    const planned = await installSkill({ ...options, skillName: 'first', targets: ['codex'] });
    if (alreadyApplied) await syncVault(options);
    const readdir = fs.readdir;
    let changed = false;
    const mocked = t.mock.method(fs, 'readdir', async (...args) => {
      const entries = await readdir(...args);
      if (!changed && args[0] === targetPath) {
        changed = true;
        await installSkill({ ...options, skillName: 'second', targets: ['codex'] });
      }
      return entries;
    });
    syncBuiltinESMExports();
    try {
      await syncVault(options);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }

    assert.equal(changed, true);
    const pending = await loadDevice(vaultPath, 'local');
    assert.equal(pending.desired_generation, planned.desired_generation + 1);
    assert.equal(pending.applied_generation, planned.desired_generation);
    assert.equal((await managedProjections(options)).find((skill) => skill.skillName === 'second').status, 'missing');
    await syncVault(options);
    const applied = await loadDevice(vaultPath, 'local');
    assert.equal(applied.applied_generation, applied.desired_generation);
    assert.equal(await fs.readFile(path.join(targetPath, 'second', 'SKILL.md'), 'utf8'), '# second\n');
  });
}
