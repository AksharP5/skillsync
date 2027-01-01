import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { cliEnv, cliPath, runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';

// Both syncs must come well before the interval's 40 seconds are over.
test('the daemon shares an edit and fetches another device\'s edit without waiting for the interval', { timeout: 35_000 }, async (t) => {
  const home = await tempDir(t, 'skillsync-daemon-changes-');
  const [vaultPath, remote, other] = ['vault', 'remote.git', 'other'].map((name) => path.join(home, name));
  await initGitVault(vaultPath, remote);
  await makeSkill(path.join(vaultPath, 'skills'), 'demo');
  await publishGitVault(vaultPath, remote, 'seed');
  await writeCliConfig(home, vaultPath, 'local');
  await runCli(home, ['sync']);

  const child = spawn(process.execPath, [cliPath, 'daemon', '--interval', '40'], {
    env: cliEnv(home), stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    child.kill();
    await once(child, 'exit');
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const nextSync = async () => {
    while (!(await lines.next()).value.endsWith('] synced'));
  };
  const skill = path.join('skills', 'demo', 'SKILL.md');
  await nextSync();

  await appendFile(path.join(vaultPath, skill), 'from this device\n');
  await nextSync();
  await git(['clone', '--branch', 'main', remote, other]);
  assert.match(await readFile(path.join(other, skill), 'utf8'), /from this device/);

  await appendFile(path.join(other, skill), 'from the other device\n');
  await git(['commit', '-am', 'edit'], other);
  await git(['push'], other);
  await nextSync();
  assert.match(await readFile(path.join(vaultPath, skill), 'utf8'), /from the other device/);
});
