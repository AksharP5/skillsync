import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { cliEnv, runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { initializeLocalPathState, loadDevice } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { applyGlobalInstructions, globalInstructionsVaultPath, importGlobalInstructionsProfile } from '../src/core/instructions.js';

async function fixture(t, deviceId = 'controller') {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-disable-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const destination = path.join(root, 'laptop', 'AGENTS.md');
  const env = cliEnv(root);
  const fixtureGit = (args, cwd) => git(args, cwd, { env });
  await initGitVault(vaultPath, remote, fixtureGit);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, '# Laptop instructions\n');
  await importGlobalInstructionsProfile({
    vaultPath, deviceId: 'laptop', profile: 'laptop', sourcePath: destination,
  });
  await initializeLocalPathState({ vaultPath, deviceId });
  await writeCliConfig(root, vaultPath, deviceId);
  await publishGitVault(vaultPath, remote, 'seed instructions', fixtureGit);
  const cli = (args) => runCli(root, ['instructions', ...args], { env, timeout: 15000 });
  return { vaultPath, destination, cli };
}

for (const appliedBeforeDisable of [false, true]) {
  test(`remote disable stays pending when the preceding assignment was ${appliedBeforeDisable ? 'applied' : 'pending'}`, async (t) => {
    const { vaultPath, destination, cli } = await fixture(t);
    const initial = await cli(['status']);
    assert.match(initial.stdout, /- laptop: laptop \(applied\)/);
    assert.match(initial.stdout, /- controller: off\n/);

    const updated = '# Updated instructions\n';
    await writeFile(globalInstructionsVaultPath(vaultPath, 'updated'), updated);
    await cli(['use', 'updated', '--device', 'laptop']);
    if (appliedBeforeDisable) await applyGlobalInstructions({ vaultPath, deviceId: 'laptop' });
    const lastApplied = appliedBeforeDisable ? 'updated' : 'laptop';
    const expectedContent = appliedBeforeDisable ? updated : '# Laptop instructions\n';

    const disabled = await cli(['disable', '--device', 'laptop']);
    const pending = await cli(['status']);

    assert.ok(pending.stdout.includes(`- laptop: off (pending disable; applied: ${lastApplied})`));
    assert.match(disabled.stdout, /Queued global AGENTS\.md disable for laptop; it will apply on that device's next sync\./);
    assert.equal((await loadDevice(vaultPath, 'laptop')).instructions.agents.applied_profile, lastApplied);
    assert.equal((await lstat(destination)).isSymbolicLink(), true);
    await applyGlobalInstructions({ vaultPath, deviceId: 'laptop' });

    const applied = await cli(['status']);

    assert.match(applied.stdout, /- laptop: off\n/);
    assert.doesNotMatch(applied.stdout, /pending disable/);
    assert.equal((await lstat(destination)).isFile(), true);
    assert.equal(await readFile(destination, 'utf8'), expectedContent);
  });
}

test('local instruction disable reports completion and leaves a standalone copy', async (t) => {
  const { destination, cli } = await fixture(t, 'laptop');

  const disabled = await cli(['disable']);
  const status = await cli(['status']);

  assert.match(disabled.stdout, /Global AGENTS\.md sync disabled for laptop\. Standalone local copies remain\./);
  assert.match(status.stdout, /- laptop: off\n/);
  assert.doesNotMatch(status.stdout, /pending disable/);
  assert.equal((await lstat(destination)).isFile(), true);
  assert.equal(await readFile(destination, 'utf8'), '# Laptop instructions\n');
});
