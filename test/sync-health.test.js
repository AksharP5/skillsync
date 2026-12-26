import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { cliEnv, cliPath, runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git, run } from '../src/core/git.js';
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
  assert.match(status.stderr, /Sync is failing for 6 days: git fetch --quiet failed/);
  await assert.rejects(runCli(home, ['doctor']), (error) => /✗ sync failing for 6 days: git fetch/.test(error.stdout));

  await rename(`${remote}.offline`, remote);
  await syncVault(options);
  const recovered = await runCli(home, ['status']);
  assert.match(recovered.stdout, /Last sync: 0 minutes ago/);
  assert.equal(recovered.stderr, '');
});

test('an assignment to a removed target is reported until it is uninstalled, even while sync fails', async (t) => {
  const home = await tempDir(t, 'skillsync-missing-target-');
  const [vault, remote] = ['vault', 'remote.git'].map((name) => path.join(home, name));
  await initGitVault(vault, remote);
  const { options } = await seedAssignedTarget(home, { autoImport: false, skills: { alpha: '# alpha\n' } });
  // Another device can assign a skill to a target while this device removes it.
  const devicePath = path.join(vault, 'devices', `${options.deviceId}.json`);
  const device = JSON.parse(await readFile(devicePath, 'utf8'));
  device.installed.alpha.push('gone');
  await writeFile(devicePath, JSON.stringify(device));
  await publishGitVault(vault, remote, 'seed');
  await writeCliConfig(home, vault, options.deviceId);

  await assert.rejects(runCli(home, ['sync']), (error) => /alpha is assigned to gone, which this device no longer has/.test(error.stderr));
  await rename(remote, `${remote}.offline`);
  await assert.rejects(runCli(home, ['sync']));
  assert.match((await runCli(home, ['status'])).stderr, /Skipped by the last sync: alpha is assigned to gone/);

  await rename(`${remote}.offline`, remote);
  await runCli(home, ['uninstall', 'alpha', '--target', 'gone']);
  await runCli(home, ['sync']);
  assert.equal((await runCli(home, ['status'])).stderr, '');
});

test('the suggested uninstall removes only the missing comma target', async (t) => {
  const home = await tempDir(t, 'skillsync-missing-comma-target-');
  const [vault, remote] = ['vault', 'remote.git'].map((name) => path.join(home, name));
  await initGitVault(vault, remote);
  const skill = "team's notes";
  const { options } = await seedAssignedTarget(home, { skills: { [skill]: '# Notes\n' } });
  const devicePath = path.join(vault, 'devices', `${options.deviceId}.json`);
  const device = JSON.parse(await readFile(devicePath, 'utf8'));
  device.installed[skill].push('codex,global');
  await writeFile(devicePath, JSON.stringify(device));
  await publishGitVault(vault, remote, 'seed');
  await writeCliConfig(home, vault, options.deviceId);

  const { stderr } = await runCli(home, ['sync']).catch((error) => error);
  const command = stderr.match(/run (skillsync uninstall .+)\.$/m)?.[1];
  assert.ok(command, stderr);
  await assert.rejects(runCli(home, ['uninstall', skill, '--target', 'codex,global']), /Ambiguous --target/);
  await symlink(cliPath, path.join(home, 'skillsync'));
  await run('sh', ['-c', command], { env: cliEnv(home, { PATH: `${home}:${process.env.PATH}` }) });
  assert.deepEqual(JSON.parse(await readFile(devicePath, 'utf8')).installed[skill], ['codex']);
});

test('other devices see a blocked copy as pending even when its assignment has not changed', async (t) => {
  const home = await tempDir(t, 'skillsync-blocked-copy-');
  const [vault, remote, other] = ['vault', 'remote.git', 'other'].map((name) => path.join(home, name));
  await initGitVault(vault, remote);
  const { options, targetPath } = await seedAssignedTarget(home, {
    mode: 'copy', autoImport: false, skills: { alpha: '# alpha\n' },
  });
  await publishGitVault(vault, remote, 'seed');
  await syncVault(options);
  await writeFile(path.join(targetPath, 'alpha', 'SKILL.md'), '# local work\n');
  await writeFile(path.join(vault, 'skills', 'alpha', 'SKILL.md'), '# update\n');
  await syncVault({ ...options, skipBlockedPaths: true });

  await git(['clone', '--quiet', remote, other]);
  await writeCliConfig(home, other, 'reader');
  const report = await readFile(path.join(other, 'state', 'local.json'), 'utf8');
  assert.ok(!report.includes(targetPath));
  assert.match((await runCli(home, ['device', 'show', 'local'])).stdout, /blocked/);
  assert.match((await runCli(home, ['matrix'])).stdout, /Pending sync: local/);

  await syncVault({ ...options, discardLocalChanges: true });
  await git(['pull', '--quiet'], other);
  assert.match((await runCli(home, ['device', 'show', 'local'])).stdout, /applied generation/);
  assert.doesNotMatch((await runCli(home, ['matrix'])).stdout, /Pending sync/);
});
