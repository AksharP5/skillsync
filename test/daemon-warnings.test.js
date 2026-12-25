import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { cliEnv, cliPath, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget } from '../src/core/device.js';
import { ensureVault } from '../src/core/registry.js';

test('the daemon logs a lasting warning when it appears, and again only after it was resolved', { timeout: 60_000 }, async (t) => {
  const home = await tempDir(t, 'skillsync-daemon-warnings-');
  const [vaultPath, remote, targetPath] = ['vault', 'remote.git', 'skills'].map((name) => path.join(home, name));
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await mkdir(targetPath);
  await addTarget({ vaultPath, deviceId: 'local', name: 'codex', targetPath, autoImport: false });
  await publishGitVault(vaultPath, remote, 'seed');
  await writeCliConfig(home, vaultPath, 'local');
  const link = (name) => symlink(path.join(home, `missing-${name}`), path.join(targetPath, name));
  await link('first');

  const child = spawn('/bin/sh', ['-c', 'exec "$@" 2>&1', 'daemon', process.execPath, cliPath, 'daemon', '--interval', '0.1'], {
    env: cliEnv(home), stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    child.kill();
    await once(child, 'exit');
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  // A change can land in the middle of a cycle, so look at the ones after it too.
  const warningsInCycles = async (count) => {
    const warnings = [];
    while (count) {
      const { value } = await lines.next();
      assert.doesNotMatch(value, /sync failed/);
      if (value.endsWith('] synced')) count -= 1;
      warnings.push(...value.match(/missing-\w+/) ?? []);
    }
    return warnings;
  };

  assert.deepEqual(await warningsInCycles(3), ['missing-first']);
  await link('second');
  assert.deepEqual(await warningsInCycles(3), ['missing-second']);
  await rm(path.join(targetPath, 'first'));
  assert.deepEqual(await warningsInCycles(3), []);
  await link('first');
  assert.deepEqual(await warningsInCycles(3), ['missing-first']);
});
