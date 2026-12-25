import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { installSkill, loadDevice, uninstallSkill } from '../src/core/device.js';
import {
  assignGlobalInstructionsProfile, globalInstructionsVaultPath, importGlobalInstructionsProfile,
  listGlobalInstructionProfiles, removeGlobalInstructionsPath,
} from '../src/core/instructions.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function setup(t, { mode, skills = { alpha: '# alpha\n', beta: '# beta\n' } } = {}) {
  const root = await tempDir(t, 'skillsync-blocked-');
  const remote = path.join(root, 'remote.git');
  await initGitVault(path.join(root, 'vault'), remote);
  const seeded = await seedAssignedTarget(root, { mode, autoImport: false, skills });
  const options = { ...seeded.options, pull: false, pushChanges: false };
  await syncVault(options);
  await publishGitVault(seeded.vaultPath, remote, 'seed');
  return { ...seeded, root, options, skill: (name) => path.join(seeded.targetPath, name, 'SKILL.md') };
}

test('one occupied path does not keep other skills from syncing', async (t) => {
  const { root, vaultPath, options, skill } = await setup(t);
  await rm(path.dirname(skill('alpha')));
  await mkdir(path.dirname(skill('alpha')));
  await writeFile(skill('alpha'), '# Installed by another tool\n');
  await makeSkill(path.join(vaultPath, 'skills'), 'gamma', '# gamma\n');
  await rebuildRegistry(vaultPath);
  await installSkill({ ...options, skillName: 'gamma', targets: ['codex'] });
  await uninstallSkill({ ...options, skillName: 'beta' });
  await assert.rejects(syncVault(options), /Refusing to overwrite unmanaged target path/);

  await writeCliConfig(root, vaultPath, options.deviceId);
  await assert.rejects(runCli(root, ['sync', '--dry-run']), (error) => {
    assert.match(error.stdout, /create symlink: .*gamma/);
    assert.match(error.stdout, /^remove: .*beta$/m);
    assert.match(error.stderr, /Skipped: Refusing to overwrite unmanaged target path: .*alpha/);
    return true;
  });
  await assert.rejects(runCli(root, ['sync', '--no-pull']), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /Synced/);
    assert.match(error.stderr, /^Skipped: Refusing to overwrite unmanaged target path: .*alpha\. Move or remove it and retry\.\n$/);
    return true;
  });
  assert.equal(await readFile(skill('alpha'), 'utf8'), '# Installed by another tool\n');
  assert.equal(await readFile(skill('gamma'), 'utf8'), '# gamma\n');
  await assert.rejects(readFile(skill('beta')), { code: 'ENOENT' });
  const partial = await loadDevice(vaultPath, options.deviceId);
  assert.notEqual(partial.applied_generation, partial.desired_generation);

  await rm(path.dirname(skill('alpha')), { recursive: true });
  await runCli(root, ['sync', '--no-pull']);
  assert.equal(await readFile(skill('alpha'), 'utf8'), '# alpha\n');
  const complete = await loadDevice(vaultPath, options.deviceId);
  assert.equal(complete.applied_generation, complete.desired_generation);
});

test('a command only fails for blocked paths of the skills it changes', async (t) => {
  const { root, vaultPath, options, skill } = await setup(t);
  await rm(path.dirname(skill('alpha')));
  await mkdir(path.dirname(skill('alpha')));
  await writeFile(skill('alpha'), '# Installed by another tool\n');
  for (const name of ['gamma', 'delta']) await makeSkill(path.join(vaultPath, 'skills'), name, `# ${name}\n`);
  await rebuildRegistry(vaultPath);
  await mkdir(path.dirname(skill('delta')));
  await writeFile(skill('delta'), '# Another folder\n');
  await writeCliConfig(root, vaultPath, options.deviceId);

  await assert.rejects(runCli(root, ['install', 'gamma', '--target', 'codex']), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /Installed gamma/);
    assert.match(error.stderr, /^Skipped: .*alpha\. Move or remove it and retry\.\n$/);
    return true;
  });
  assert.equal(await readFile(skill('gamma'), 'utf8'), '# gamma\n');

  await assert.rejects(runCli(root, ['install', 'delta', '--target', 'codex']), (error) => {
    assert.doesNotMatch(error.stdout, /Installed delta/);
    assert.match(error.stderr, /Refusing to overwrite unmanaged target path: .*delta/);
    return true;
  });
  assert.equal(await readFile(skill('delta'), 'utf8'), '# Another folder\n');
  assert.equal(await readFile(skill('alpha'), 'utf8'), '# Installed by another tool\n');
});

test('instruction commands work around blocked paths and report a replaced file', async (t) => {
  const { root, vaultPath, options, skill } = await setup(t);
  await rm(path.dirname(skill('alpha')));
  await mkdir(path.dirname(skill('alpha')));
  await writeFile(skill('alpha'), '# Installed by another tool\n');
  const [source, instructions] = ['source.md', 'project/AGENTS.md'].map((name) => path.join(root, name));
  await writeFile(source, '# Shared\n');
  await writeCliConfig(root, vaultPath, options.deviceId);

  await assert.rejects(
    runCli(root, ['instructions', 'import', '--name', 'shared', '--from', source, '--to', instructions]),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /^Skipped: .*alpha\. Move or remove it and retry\.\n$/);
      return true;
    },
  );
  assert.equal(await readFile(instructions, 'utf8'), '# Shared\n');

  await rm(instructions);
  await writeFile(instructions, '# Mine\n');
  await assert.rejects(runCli(root, ['instructions', 'status']), (error) => {
    assert.match(error.stdout, /shared \(needs repair\)/);
    return true;
  });
  assert.equal(await readFile(instructions, 'utf8'), '# Mine\n');
});

test('edited copies survive a sync that updates, removes and adds other copies', async (t) => {
  const { vaultPath, options, skill } = await setup(t, {
    mode: 'copy', skills: { alpha: '# alpha\n', beta: '# beta\n', gamma: '# gamma\n' },
  });
  await writeFile(skill('alpha'), '# my edit\n');
  await writeFile(skill('beta'), '# my other edit\n');
  await uninstallSkill({ ...options, skillName: 'beta' });
  for (const name of ['alpha', 'gamma']) {
    await writeFile(path.join(vaultPath, 'skills', name, 'SKILL.md'), `# new ${name}\n`);
  }

  const { blockedPaths } = await syncVault({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 2);
  for (const reason of blockedPaths) assert.match(reason, /Managed copy has local changes/);
  assert.equal(await readFile(skill('alpha'), 'utf8'), '# my edit\n');
  assert.equal(await readFile(skill('beta'), 'utf8'), '# my other edit\n');
  assert.equal(await readFile(skill('gamma'), 'utf8'), '# new gamma\n');
});

test('a replaced instructions file does not keep skills from syncing', async (t) => {
  const { root, vaultPath, options, skill } = await setup(t);
  const [source, kept, replaced] = ['source.md', 'kept/AGENTS.md', 'replaced/AGENTS.md'].map((name) => path.join(root, name));
  await writeFile(source, '# Shared\n');
  await importGlobalInstructionsProfile({ ...options, profile: 'shared', sourcePath: source, targetPaths: [kept, replaced] });
  await syncVault(options);
  for (const file of [kept, replaced]) await rm(file);
  await writeFile(replaced, '# Mine\n');
  await makeSkill(path.join(vaultPath, 'skills'), 'gamma', '# gamma\n');
  await rebuildRegistry(vaultPath);
  await installSkill({ ...options, skillName: 'gamma', targets: ['codex'] });

  const { blockedPaths } = await syncVault({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 1);
  assert.match(blockedPaths[0], /unmanaged global instructions: .*replaced/);
  assert.equal(await readFile(replaced, 'utf8'), '# Mine\n');
  assert.equal(await readFile(kept, 'utf8'), '# Shared\n');
  assert.equal(await readFile(skill('gamma'), 'utf8'), '# gamma\n');
});

test('a link placed inside a managed copy counts as a local edit', async (t) => {
  const { root, vaultPath, options, skill } = await setup(t, { mode: 'copy' });
  const mine = path.join(root, 'mine.md');
  await writeFile(mine, '# alpha\n');
  await rm(skill('alpha'));
  await symlink(mine, skill('alpha'));
  for (const name of ['alpha', 'beta']) {
    await writeFile(path.join(vaultPath, 'skills', name, 'SKILL.md'), `# new ${name}\n`);
  }

  const { blockedPaths } = await syncVault({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 1);
  assert.match(blockedPaths[0], /Managed copy has local changes: .*alpha/);
  assert.equal(await readlink(skill('alpha')), mine);
  assert.equal(await readFile(skill('beta'), 'utf8'), '# new beta\n');
});

test('switching instructions stays pending, and keeps the old profile, until every path shows the new one', async (t) => {
  const { root, vaultPath, options } = await setup(t);
  const [source, kept, replaced] = ['source.md', 'kept/AGENTS.md', 'replaced/AGENTS.md'].map((name) => path.join(root, name));
  await writeFile(source, '# Old\n');
  await importGlobalInstructionsProfile({ ...options, profile: 'old', sourcePath: source, targetPaths: [kept, replaced] });
  await syncVault(options);
  await rm(replaced);
  await writeFile(replaced, '# Mine\n');
  const next = globalInstructionsVaultPath(vaultPath, 'new');
  await mkdir(path.dirname(next), { recursive: true });
  await writeFile(next, '# New\n');
  await assignGlobalInstructionsProfile({ ...options, profile: 'new' });

  await syncVault({ ...options, skipBlockedPaths: true });
  assert.equal(await readFile(kept, 'utf8'), '# New\n');
  const { instructions } = await loadDevice(vaultPath, options.deviceId);
  assert.deepEqual([instructions.agents.profile, instructions.agents.applied_profile], ['new', 'old']);
  assert.deepEqual((await listGlobalInstructionProfiles(vaultPath)).map(({ id }) => id).sort(), ['new', 'old']);

  // A path that already switched can still be given up.
  await removeGlobalInstructionsPath({ ...options, targetPath: kept });
  assert.equal((await lstat(kept)).isFile(), true);
  await rm(replaced);
  await syncVault(options);
  assert.equal((await loadDevice(vaultPath, options.deviceId)).instructions.agents.applied_profile, 'new');
});
