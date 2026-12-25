import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { syncVault } from '../src/core/sync.js';

test('status and doctor report syncs that failed unseen, until one succeeds', async (t) => {
  const home = await tempDir(t, 'skillsync-health-');
  const [vault, remote] = ['vault', 'remote.git'].map((name) => path.join(home, name));
  await initGitVault(vault, remote);
  const { options } = await seedAssignedTarget(home, { autoImport: false, skills: { alpha: '# alpha\n' } });
  await publishGitVault(vault, remote, 'seed');
  await writeCliConfig(home, vault, options.deviceId);
  assert.match((await runCli(home, ['status'])).stdout, /Last sync: none recorded on this device/);
  await syncVault(options);
  assert.match((await runCli(home, ['status'])).stdout, /Last sync: 0 minutes ago/);

  await rename(remote, `${remote}.offline`);
  await assert.rejects(syncVault(options));
  const healthPath = path.join(vault, '.git', 'skillsync', 'last-sync.json');
  const failed = JSON.parse(await readFile(healthPath, 'utf8'));
  const longAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString();
  await writeFile(healthPath, JSON.stringify({ ...failed, synced_at: longAgo, failing_since: longAgo }));
  await assert.rejects(syncVault(options));
  const status = await runCli(home, ['status']);
  assert.match(status.stdout, /Last sync: 6 days ago/);
  assert.match(status.stderr, /Sync is failing for 6 days: git pull --rebase --autostash failed/);
  await assert.rejects(runCli(home, ['doctor']), (error) => /✗ sync failing for 6 days: git pull/.test(error.stdout));

  await rename(`${remote}.offline`, remote);
  await syncVault(options);
  const recovered = await runCli(home, ['status']);
  assert.match(recovered.stdout, /Last sync: 0 minutes ago/);
  assert.equal(recovered.stderr, '');
});
