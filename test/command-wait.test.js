import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { gitPrivatePath } from '../src/core/git.js';
import { acquireDirectoryLease } from '../src/core/lease.js';
import { ensureVault } from '../src/core/registry.js';

test('a command started while the service is syncing waits for it and then runs', async (t) => {
  const home = await tempDir(t, 'skillsync-command-wait-');
  const [vaultPath, remote] = ['vault', 'remote.git'].map((name) => path.join(home, name));
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await publishGitVault(vaultPath, remote, 'seed');
  await writeCliConfig(home, vaultPath, 'local');

  const release = await acquireDirectoryLease(await gitPrivatePath(vaultPath, 'sync'), { label: 'sync' });
  const command = runCli(home, ['policy', 'set', 'delete-unassigned-skills', 'on']);
  const early = await Promise.race([command.then(() => 'finished', () => 'failed'), sleep(3000, 'waiting')]);
  await release();
  assert.equal(early, 'waiting');
  const { stdout, stderr } = await command;
  assert.match(stderr, /^Waiting for another SkillSync sync to finish\.\.\.\n$/);
  assert.match(stdout, /delete-unassigned-skills/);
});
