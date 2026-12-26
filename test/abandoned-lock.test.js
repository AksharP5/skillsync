import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { runCli, writeCliConfig } from '../test-support/cli.js';
import { syncVault } from '../src/core/sync.js';

for (const lockName of ['index.lock', 'refs/heads/main.lock', 'HEAD.lock', 'packed-refs.lock', 'refs/remotes/origin/main.lock']) {
  test(`doctor reports ${lockName} and leaves it intact even after two hours`, async (t) => {
    const root = await tempDir(t, 'skillsync-abandoned-lock-');
    const [vault, remote] = ['vault', 'remote.git'].map((name) => path.join(root, name));
    await initGitVault(vault, remote);
    const { options } = await seedAssignedTarget(root, { autoImport: false, skills: { alpha: '# alpha\n' } });
    await publishGitVault(vault, remote, 'seed');
    await syncVault(options);
    await writeFile(path.join(vault, 'skills', 'alpha', 'SKILL.md'), '# alpha edited\n');
    const lock = path.join(vault, '.git', lockName);
    await writeFile(lock, '');

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(lock, twoHoursAgo, twoHoursAgo);
    await writeCliConfig(root, vault, options.deviceId);
    await assert.rejects(runCli(root, ['doctor']), (error) =>
      error.stdout.includes(`Git lock at ${lock}`) && error.stdout.includes('only if its process has stopped'));
    if (lockName === 'index.lock' || lockName === 'refs/heads/main.lock') {
      await assert.rejects(syncVault(options), /main\.lock|index\.lock/);
    }
    assert.equal(await readFile(lock, 'utf8'), '');
  });
}
