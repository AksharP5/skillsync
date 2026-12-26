import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { syncVault } from '../src/core/sync.js';

for (const lockName of ['index.lock', 'refs/heads/main.lock']) {
  test(`sync clears a ${lockName} left by a crash but waits for one in use`, async (t) => {
    const root = await tempDir(t, 'skillsync-abandoned-lock-');
    const [vault, remote] = ['vault', 'remote.git'].map((name) => path.join(root, name));
    await initGitVault(vault, remote);
    const { options } = await seedAssignedTarget(root, { autoImport: false, skills: { alpha: '# alpha\n' } });
    await publishGitVault(vault, remote, 'seed');
    await syncVault(options);
    await writeFile(path.join(vault, 'skills', 'alpha', 'SKILL.md'), '# alpha edited\n');
    const lock = path.join(vault, '.git', lockName);
    await writeFile(lock, '');

    await assert.rejects(syncVault(options), /main\.lock|index\.lock/);
    assert.equal(await readFile(lock, 'utf8'), '');

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(lock, twoHoursAgo, twoHoursAgo);
    await syncVault(options);
    const { stdout } = await git(['show', 'main:skills/alpha/SKILL.md'], remote);
    assert.equal(stdout, '# alpha edited\n');
  });
}
