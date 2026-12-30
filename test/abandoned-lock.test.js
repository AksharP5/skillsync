import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { cliEnv, runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { exists } from '../src/core/fs.js';
import { git } from '../src/core/git.js';
import { syncVault } from '../src/core/sync.js';

const EDITED = '# alpha edited\n';

async function editedVaultWithLock(t, lockName, ageMinutes) {
  const root = await tempDir(t, 'skillsync-abandoned-lock-');
  const [vault, remote] = ['vault', 'remote.git'].map((name) => path.join(root, name));
  await initGitVault(vault, remote);
  const { options } = await seedAssignedTarget(root, { autoImport: false, skills: { alpha: '# alpha\n' } });
  await publishGitVault(vault, remote, 'seed');
  await syncVault(options);
  await writeCliConfig(root, vault, options.deviceId);
  await writeFile(path.join(vault, 'skills', 'alpha', 'SKILL.md'), EDITED);
  const lock = path.join(vault, '.git', lockName);
  await writeFile(lock, '');
  const created = new Date(Date.now() - ageMinutes * 60_000);
  await utimes(lock, created, created);
  const published = async () => (await git(['show', 'main:skills/alpha/SKILL.md'], remote)).stdout;
  return { root, options, lock, published };
}

for (const lockName of ['index.lock', 'refs/heads/main.lock', 'HEAD.lock', 'packed-refs.lock', 'refs/remotes/origin/main.lock']) {
  test(`doctor reports ${lockName} and leaves it, then sync publishes past it`, async (t) => {
    const { root, options, lock, published } = await editedVaultWithLock(t, lockName, 120);
    await assert.rejects(runCli(root, ['doctor']), (error) => error.stdout.includes(`Git lock at ${lock}`));
    assert.equal(await readFile(lock, 'utf8'), '');

    const { removedLocks } = await syncVault(options);
    assert.equal(await published(), EDITED);
    if (['index.lock', 'refs/heads/main.lock', 'HEAD.lock'].includes(lockName)) {
      assert.deepEqual(removedLocks, [lock]);
      assert.equal(await exists(lock), false);
    }
  });
}

test('sync leaves a lock that is too recent to judge', async (t) => {
  const { options, lock } = await editedVaultWithLock(t, 'index.lock', 1);
  await assert.rejects(syncVault(options), /index\.lock/);
  assert.equal(await exists(lock), true);
});

for (const [situation, listing] of [
  ['a Git command has been open since before the lock', '1-02:03:04 git'],
  ['a Git command at a full path has been open since before the lock', '02:03:04 /Applications/My Tools/bin/git'],
  ['the process list cannot be read', null],
]) {
  test(`sync leaves an old lock when ${situation}`, async (t) => {
    const { root, lock, published } = await editedVaultWithLock(t, 'index.lock', 60);
    const lines = listing ? `echo "$PPID 00:01 node"; echo "4242 ${listing}"` : 'exit 1';
    await writeFile(path.join(root, 'ps'), `#!/bin/sh\n${lines}\n`, { mode: 0o755 });
    const env = cliEnv(root, { PATH: `${root}${path.delimiter}${process.env.PATH}` });
    await assert.rejects(runCli(root, ['sync'], { env }), /index\.lock/);
    assert.equal(await exists(lock), true);
    assert.equal(await published(), '# alpha\n');
  });
}

test('sync ignores Git commands that started after the lock, and other programs', async (t) => {
  const { root, lock, published } = await editedVaultWithLock(t, 'index.lock', 60);
  await writeFile(path.join(root, 'ps'), `#!/bin/sh
echo "$PPID 00:01 node"
echo "4242 59:00 git"
echo "4243 49-02:32:36 gitstatusd"
`, { mode: 0o755 });
  const env = cliEnv(root, { PATH: `${root}${path.delimiter}${process.env.PATH}` });
  const { stderr } = await runCli(root, ['sync'], { env });
  assert.match(stderr, /Removed a Git lock left by a crash: .*index\.lock/);
  assert.equal(await exists(lock), false);
  assert.equal(await published(), EDITED);
});
