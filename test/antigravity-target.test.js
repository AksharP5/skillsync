import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { cliEnv, runCli, writeCliConfig } from '../test-support/cli.js';
import { seedReadmeVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import {
  addTarget,
  defaultDeviceId,
  initializeLocalPathState,
  installSkill,
  loadLocalDevice,
  managedProjections,
  rollbackLinks,
  uninstallSkill,
} from '../src/core/device.js';
import { exists } from '../src/core/fs.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { ensureVault, rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function assertNoSymlinks(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    const info = await lstat(fullPath);
    assert.equal(info.isSymbolicLink(), false, `unexpected symlink at ${fullPath}`);
    if (info.isDirectory()) await assertNoSymlinks(fullPath);
  }
}

async function seedVault(root, deviceId = 'local') {
  const vaultPath = path.join(root, '.skillsync', 'repo');
  const remotePath = path.join(root, '.skillsync', 'remote.git');
  await seedReadmeVault(vaultPath, remotePath);
  await ensureVault(vaultPath);
  await initializeLocalPathState({ vaultPath, deviceId });
  await writeCliConfig(root, vaultPath, deviceId);
  return vaultPath;
}

async function setupEnv(home, remoteUrl) {
  const bin = path.join(home, 'bin');
  await mkdir(bin, { recursive: true });
  const ghShim = path.join(bin, 'gh');
  await writeFile(ghShim, `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  exit 0
fi
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  printf '{"isPrivate":true,"url":"%s"}\\n' "${remoteUrl}"
  exit 0
fi
exit 1
`);
  await chmod(ghShim, 0o755);
  return cliEnv(home, {
    PATH: `${bin}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });
}

test('antigravity target defaults to copy mode, rejects symlink mode, and syncs real files through updates and removals', async (t) => {
  const root = await tempDir(t, 'skillsync-antigravity-');
  const vaultPath = await seedVault(root);
  const targetPath = path.join(root, 'antigravity-skills');
  const options = { vaultPath, deviceId: 'local', pull: false, pushChanges: false };

  const skillDir = await makeSkill(path.join(vaultPath, 'skills'), 'storytelling', '# Storytelling v1\n');
  await mkdir(path.join(skillDir, 'references'), { recursive: true });
  await writeFile(path.join(skillDir, 'references', 'notes.md'), 'Original note\n');
  await makeSkill(path.join(vaultPath, 'skills'), 'unslop', '# Unslop v1\n');
  await rebuildRegistry(vaultPath);

  await assert.rejects(
    addTarget({ ...options, name: 'antigravity', targetPath, mode: 'symlink', autoImport: false }),
    /requires copy mode/,
  );

  await addTarget({ ...options, name: 'antigravity', targetPath, autoImport: false });
  const device = await loadLocalDevice(vaultPath, 'local');
  assert.equal(device.targets.antigravity.mode, 'copy');

  // Unrelated local content in the target folder must stay untouched.
  const unrelatedSkill = await makeSkill(targetPath, 'local-only', '# Local Only\n');
  const unrelatedFile = path.join(targetPath, '.migrated');
  await writeFile(unrelatedFile, '');

  await installSkill({ ...options, skillName: 'storytelling', targets: ['antigravity'] });
  await installSkill({ ...options, skillName: 'unslop', targets: ['antigravity'] });
  await syncVault(options);

  const deployedStory = path.join(targetPath, 'storytelling');
  const deployedUnslop = path.join(targetPath, 'unslop');
  assert.equal((await lstat(deployedStory)).isDirectory(), true);
  assert.equal((await lstat(deployedStory)).isSymbolicLink(), false);
  assert.equal((await lstat(deployedUnslop)).isDirectory(), true);
  assert.equal((await lstat(deployedUnslop)).isSymbolicLink(), false);
  await assertNoSymlinks(deployedStory);
  await assertNoSymlinks(deployedUnslop);
  assert.equal(await readFile(path.join(deployedStory, 'SKILL.md'), 'utf8'), '# Storytelling v1\n');
  assert.equal(await readFile(path.join(deployedStory, 'references', 'notes.md'), 'utf8'), 'Original note\n');

  const projections = await managedProjections(options);
  assert.deepEqual(
    projections.map(({ skillName, mode, status }) => ({ skillName, mode, status })),
    [
      { skillName: 'storytelling', mode: 'copy', status: 'ok' },
      { skillName: 'unslop', mode: 'copy', status: 'ok' },
    ],
  );

  // Updates (including file additions and deletions) propagate cleanly.
  await writeFile(path.join(skillDir, 'SKILL.md'), '# Storytelling v2\n');
  await unlink(path.join(skillDir, 'references', 'notes.md'));
  await writeFile(path.join(skillDir, 'references', 'guide.md'), 'Updated guide\n');
  await syncVault(options);

  await assertNoSymlinks(deployedStory);
  assert.equal(await readFile(path.join(deployedStory, 'SKILL.md'), 'utf8'), '# Storytelling v2\n');
  assert.equal(await exists(path.join(deployedStory, 'references', 'notes.md')), false);
  assert.equal(await readFile(path.join(deployedStory, 'references', 'guide.md'), 'utf8'), 'Updated guide\n');

  // Unassigning removes the materialized copy while keeping unrelated local entries intact.
  await uninstallSkill({ ...options, skillName: 'unslop', targets: ['antigravity'] });
  await syncVault(options);

  assert.equal(await exists(deployedUnslop), false);
  assert.equal(await readFile(path.join(unrelatedSkill, 'SKILL.md'), 'utf8'), '# Local Only\n');
  assert.equal(await exists(unrelatedFile), true);
});

test('sync migrates an existing symlink-mode antigravity target to real copies while preserving unrelated files and rollback', async (t) => {
  const root = await tempDir(t, 'skillsync-antigravity-migrate-');
  const vaultPath = await seedVault(root);
  const targetPath = path.join(root, '.gemini', 'config', 'skills');
  const options = { vaultPath, deviceId: 'local', pull: false, pushChanges: false };

  await makeSkill(path.join(vaultPath, 'skills'), 'storytelling', '# Storytelling\n');
  await rebuildRegistry(vaultPath);

  // Set up target and assignment, then revert the private state and projection to pre-fix symlink mode.
  await addTarget({ ...options, name: 'antigravity', targetPath, autoImport: false });
  await installSkill({ ...options, skillName: 'storytelling', targets: ['antigravity'] });

  await mkdir(targetPath, { recursive: true });
  const deployed = path.join(targetPath, 'storytelling');
  const relativeVaultLink = path.relative(targetPath, path.join(vaultPath, 'skills', 'storytelling'));
  await symlink(relativeVaultLink, deployed, 'dir');

  const externalTarget = path.join(root, 'external-skill');
  await makeSkill(root, 'external-skill', '# External\n');
  const unrelatedLink = path.join(targetPath, 'external-link');
  await symlink(externalTarget, unrelatedLink, 'dir');
  const unrelatedLocal = await makeSkill(targetPath, 'my-local', '# Unrelated\n');

  const localStatePath = await gitPrivatePath(vaultPath, 'local', 'devices', 'local.json');
  await writeFile(localStatePath, JSON.stringify({
    version: 2,
    device_id: 'local',
    targets: {
      antigravity: {
        path: targetPath,
        mode: 'symlink',
        auto_import: false,
      },
    },
    detected: {
      antigravity: [
        { name: 'my-local', path: 'my-local', in_vault: false },
        { name: 'storytelling', path: 'storytelling', in_vault: true },
      ],
    },
    instructions: { paths: [], auto_paths: [] },
  }, null, 2));

  // Before sync, managedProjections reports wrong-mode without mutating private state on disk.
  const before = await managedProjections(options);
  assert.deepEqual(
    before.map(({ skillName, mode, status }) => ({ skillName, mode, status })),
    [{ skillName: 'storytelling', mode: 'copy', status: 'wrong-mode' }],
  );
  assert.equal(JSON.parse(await readFile(localStatePath, 'utf8')).targets.antigravity.mode, 'symlink');

  // Sync migrates the symlink to a materialized copy and updates saved local state to copy mode.
  await syncVault(options);

  assert.equal((await lstat(deployed)).isSymbolicLink(), false);
  assert.equal((await lstat(deployed)).isDirectory(), true);
  await assertNoSymlinks(deployed);
  assert.equal(await readFile(path.join(deployed, 'SKILL.md'), 'utf8'), '# Storytelling\n');
  assert.equal(JSON.parse(await readFile(localStatePath, 'utf8')).targets.antigravity.mode, 'copy');

  // Unrelated local folder and external symlink are preserved untouched.
  assert.equal(await readFile(path.join(unrelatedLocal, 'SKILL.md'), 'utf8'), '# Unrelated\n');
  assert.equal((await lstat(unrelatedLink)).isSymbolicLink(), true);
  assert.equal(await readlink(unrelatedLink), externalTarget);

  // Subsequent idle sync makes no projection changes.
  const idle = await syncVault(options);
  assert.deepEqual(idle.projectionOperations, []);

  // Rollback can still restore the pre-migration symlink if requested.
  await rollbackLinks(options);
  assert.equal((await lstat(deployed)).isSymbolicLink(), true);
  assert.equal(await readlink(deployed), relativeVaultLink);
});

test('CLI detects Antigravity during setup and enforces copy mode for Antigravity paths and aliases', async (t) => {
  const home = await tempDir(t, 'skillsync-antigravity-cli-');
  const vaultPath = await seedVault(home, 'local');
  await makeSkill(path.join(vaultPath, 'skills'), 'unslop', '# Unslop\n');
  await rebuildRegistry(vaultPath);

  // Adding a custom-named target at ~/.gemini/config/skills defaults to copy mode and rejects symlink mode.
  const antigravitySkills = path.join(home, '.gemini', 'config', 'skills');
  await assert.rejects(
    runCli(home, ['target', 'add', 'gemini-cfg', antigravitySkills, '--mode', 'symlink']),
    /requires copy mode/,
  );
  await runCli(home, ['target', 'add', 'gemini-cfg', antigravitySkills, '--no-auto-adopt']);

  // Adding a target at ~/.gemini/antigravity/skills also defaults to copy mode.
  const ideSkills = path.join(home, '.gemini', 'antigravity', 'skills');
  await runCli(home, ['target', 'add', 'agy-ide', ideSkills, '--no-auto-adopt']);

  // A symlinked alias pointing at ~/.gemini/config/skills (like Antigravity's userdata config/skills) also requires copy mode.
  const aliasParent = path.join(home, '.t3', 'userdata', 'antigravity', 'config');
  await mkdir(aliasParent, { recursive: true });
  await mkdir(antigravitySkills, { recursive: true });
  const aliasSkills = path.join(aliasParent, 'skills');
  await symlink(antigravitySkills, aliasSkills, 'dir');
  await assert.rejects(
    runCli(home, ['target', 'add', 'alias-agy', aliasSkills, '--mode', 'symlink']),
    /requires copy mode/,
  );

  await runCli(home, ['install', 'unslop', '--target', 'gemini-cfg,agy-ide']);
  await runCli(home, ['sync', '--no-pull']);

  for (const root of [antigravitySkills, ideSkills]) {
    const deployed = path.join(root, 'unslop');
    assert.equal((await lstat(deployed)).isDirectory(), true);
    assert.equal((await lstat(deployed)).isSymbolicLink(), false);
    await assertNoSymlinks(deployed);
    assert.equal(await readFile(path.join(deployed, 'SKILL.md'), 'utf8'), '# Unslop\n');
  }

  const { stdout: installedOutput } = await runCli(home, ['installed']);
  assert.match(installedOutput, /gemini-cfg: .* \(copy from /);
  assert.match(installedOutput, /agy-ide: .* \(copy from /);

  const { stdout: checkOutput } = await runCli(home, ['check']);
  assert.match(checkOutput, /Vault check passed/);

  // Fresh setup detects ~/.gemini/config and creates the antigravity target in copy mode.
  const setupHome = await tempDir(t, 'skillsync-antigravity-setup-');
  const setupVault = path.join(setupHome, 'vault');
  const remote = path.join(setupHome, 'vault.git');
  await git(['init', '--bare', '--initial-branch=main', remote]);
  await mkdir(path.join(setupHome, '.gemini', 'config'), { recursive: true });
  const env = await setupEnv(setupHome, `file://${remote}`);
  await runCli(setupHome, ['setup', '--repo', 'test/skills', '--path', setupVault, '--yes'], { env });

  const setupDevice = await loadLocalDevice(setupVault, defaultDeviceId());
  assert.deepEqual(setupDevice.targets.antigravity, {
    path: '~/.gemini/config/skills',
    mode: 'copy',
    auto_import: true,
  });

  // Fallback setup detection finds ~/.gemini/antigravity when ~/.gemini/config is absent.
  const ideHome = await tempDir(t, 'skillsync-antigravity-ide-setup-');
  const ideVault = path.join(ideHome, 'vault');
  const ideRemote = path.join(ideHome, 'vault.git');
  await git(['init', '--bare', '--initial-branch=main', ideRemote]);
  await mkdir(path.join(ideHome, '.gemini', 'antigravity'), { recursive: true });
  const ideEnv = await setupEnv(ideHome, `file://${ideRemote}`);
  await runCli(ideHome, ['setup', '--repo', 'test/skills', '--path', ideVault, '--yes'], { env: ideEnv });

  const ideDevice = await loadLocalDevice(ideVault, defaultDeviceId());
  assert.deepEqual(ideDevice.targets.antigravity, {
    path: '~/.gemini/antigravity/skills',
    mode: 'copy',
    auto_import: true,
  });

  // Clean up test symlink before tempDir removal just in case.
  await rm(aliasSkills, { force: true });
});
