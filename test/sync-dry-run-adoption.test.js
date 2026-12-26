import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill, writeNamedSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, installSkill, loadLocalDevice, scanTargets } from '../src/core/device.js';
import { exists } from '../src/core/fs.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';

async function createDryRunFixture(t, { sharing = false } = {}) {
  const home = await tempDir(t, 'skillsync-dry-run-adopt-');
  const vaultPath = path.join(home, 'vault');
  const remote = path.join(home, 'remote.git');
  const deviceId = 'local';
  const options = { vaultPath, deviceId };
  const roots = {
    claude: path.join(home, '.claude', 'skills'),
    codex: path.join(home, '.codex', 'skills'),
    antigravity: path.join(home, '.gemini', 'config', 'skills'),
    other: path.join(home, 'other-skills'),
  };
  await initGitVault(vaultPath, remote);
  await writeCliConfig(home, vaultPath, deviceId);
  for (const [name, targetPath] of Object.entries(roots)) {
    await mkdir(targetPath, { recursive: true });
    await addTarget({ ...options, name, targetPath });
  }
  await scanTargets(options);
  await rebuildRegistry(vaultPath);
  await publishGitVault(vaultPath, remote, 'seed');
  const cli = (...args) => runCli(home, args);
  if (sharing) await cli('share', 'set', '--target', 'claude,codex,antigravity');
  await cli('sync');

  const localState = await gitPrivatePath(vaultPath, 'local', 'devices', `${deviceId}.json`);
  const snapshot = async () => ({
    head: (await git(['rev-parse', 'HEAD'], vaultPath)).stdout,
    remoteHead: (await git(['rev-parse', 'HEAD'], remote)).stdout,
    status: (await git(['status', '--porcelain'], vaultPath)).stdout,
    registry: await readFile(path.join(vaultPath, 'registry.json'), 'utf8'),
    device: await readFile(path.join(vaultPath, 'devices', `${deviceId}.json`), 'utf8'),
    state: await readFile(path.join(vaultPath, 'state', `${deviceId}.json`), 'utf8'),
    localState: await readFile(localState, 'utf8'),
  });

  return { home, vaultPath, remote, deviceId, options, roots, cli, snapshot };
}

test('sync --dry-run previews auto-adoption, sharing, copy mode, and occupied share conflicts without writing', async (t) => {
  const { vaultPath, roots, cli, snapshot } = await createDryRunFixture(t, { sharing: true });
  await cli('target', 'auto-adopt', 'codex', 'off');
  await makeSkill(roots.claude, 'fresh-skill', '# Fresh\n');
  await makeSkill(roots.claude, 'shared-conflict', '# Shared\n');
  await makeSkill(roots.codex, 'shared-conflict', '# Occupied in codex\n');

  const before = await snapshot();
  const preview = await cli('sync', '--dry-run');

  assert.match(preview.stdout, new RegExp(`Would auto-adopt fresh-skill from claude \\(and share with antigravity, codex\\): .*fresh-skill`));
  assert.match(preview.stdout, new RegExp(`replace symlink: .*\\.claude/skills/fresh-skill`));
  assert.match(preview.stdout, new RegExp(`create symlink: .*\\.codex/skills/fresh-skill`));
  assert.match(preview.stdout, new RegExp(`create copy: .*\\.gemini/config/skills/fresh-skill`));
  assert.match(preview.stdout, new RegExp(`Would auto-adopt shared-conflict from claude \\(and share with antigravity\\): .*shared-conflict`));
  assert.match(preview.stdout, /Would skip auto-adoption conflict for shared-conflict at .*\.codex\/skills\/shared-conflict\./);
  assert.match(preview.stdout, /Skipped sharing with codex because the path is occupied\./);
  assert.equal(preview.stderr, '');

  assert.deepEqual(await snapshot(), before);
  assert.equal(await exists(path.join(vaultPath, 'skills', 'fresh-skill')), false);
  assert.equal((await lstat(path.join(roots.claude, 'fresh-skill'))).isDirectory(), true);
  assert.equal(await exists(path.join(roots.codex, 'fresh-skill')), false);
  assert.equal(await exists(path.join(roots.antigravity, 'fresh-skill')), false);

  const synced = await cli('sync');
  assert.match(synced.stdout, /Auto-adopted fresh-skill from claude\./);
  assert.match(synced.stdout, /Auto-adopted shared-conflict from claude\./);
  assert.match(synced.stdout, /Skipped sharing with codex because the path is occupied\./);
  assert.equal((await lstat(path.join(roots.claude, 'fresh-skill'))).isSymbolicLink(), true);
  assert.equal((await lstat(path.join(roots.codex, 'fresh-skill'))).isSymbolicLink(), true);
  assert.equal((await lstat(path.join(roots.antigravity, 'fresh-skill'))).isDirectory(), true);
  assert.equal(await readFile(path.join(roots.codex, 'shared-conflict', 'SKILL.md'), 'utf8'), '# Occupied in codex\n');
});

for (const mode of ['symlink', 'copy']) {
  test(`sync --dry-run does not falsely report blocked for an assigned identical auto-adoptable ${mode} skill`, async (t) => {
    const { home, vaultPath, deviceId, options, cli, snapshot } = await createDryRunFixture(t);
    const targetPath = path.join(home, `custom-${mode}`);
    await mkdir(targetPath, { recursive: true });
    await addTarget({ ...options, name: 'custom', targetPath, mode });
    await makeSkill(path.join(vaultPath, 'skills'), 'same-skill', '# Same\n');
    await rebuildRegistry(vaultPath);
    await cli('sync');

    await makeSkill(targetPath, 'same-skill', '# Same\n');
    // Simulate a remote assignment for this target without running sync yet.
    const desiredPath = path.join(vaultPath, 'devices', `${deviceId}.json`);
    const desired = JSON.parse(await readFile(desiredPath, 'utf8'));
    desired.installed['same-skill'] = ['custom'];
    desired.generation += 1;
    await writeFile(desiredPath, `${JSON.stringify(desired, null, 2)}\n`);

    const before = await snapshot();
    const preview = await cli('sync', '--dry-run');
    assert.match(preview.stdout, /Would auto-adopt same-skill from custom:/);
    assert.match(preview.stdout, new RegExp(`replace ${mode}: .*same-skill`));
    assert.equal(preview.stderr, '');
    assert.deepEqual(await snapshot(), before);

    const synced = await cli('sync', '--no-pull');
    assert.match(synced.stdout, /Auto-adopted same-skill from custom\./);
    assert.equal((await lstat(path.join(targetPath, 'same-skill'))).isSymbolicLink(), mode === 'symlink');
    if (mode === 'copy') {
      assert.equal(await exists(path.join(targetPath, 'same-skill', '.skillsync-owned.json')), true);
    }
  });
}

test('sync --dry-run respects disabled adoption, vendor skills, conflicts, check failures, and standalone edits', async (t) => {
  const { vaultPath, deviceId, options, roots, cli, snapshot } = await createDryRunFixture(t);
  await makeSkill(path.join(vaultPath, 'skills'), 'vault-diff', '# Vault version\n');
  await makeSkill(path.join(vaultPath, 'skills'), 'managed-copy', '# Original\n');
  await makeSkill(path.join(vaultPath, 'skills'), 'replaced-link', '# Linked\n');
  await rebuildRegistry(vaultPath);
  await installSkill({ ...options, skillName: 'managed-copy', targets: ['antigravity'] });
  await installSkill({ ...options, skillName: 'replaced-link', targets: ['claude'] });
  await cli('target', 'auto-adopt', 'other', 'off');
  await cli('sync');

  await makeSkill(roots.other, 'disabled-new', '# Disabled\n');

  const bundle = path.join(roots.claude, 'vendor-bundle');
  await mkdir(path.join(bundle, '.claude-plugin'), { recursive: true });
  await makeSkill(path.join(bundle, 'skills'), 'plugin-owned', '# Plugin\n');
  const bucket = path.join(roots.claude, 'synced', '054b761f-ba9d-409e-9242-6f11f84ba7ee_1bc4a4c2-3111-4572-a982-94898a28534e');
  await makeSkill(bucket, 'account-owned', '# Account\n');
  await writeFile(path.join(bucket, 'manifest.json'), '{}');

  await makeSkill(roots.claude, 'vault-diff', '# Local different\n');
  const badSkill = await makeSkill(roots.claude, 'bad-link-skill', '# Bad\n');
  await symlink('SKILL.md', path.join(badSkill, 'alias.md'));

  await writeFile(path.join(roots.antigravity, 'managed-copy', 'SKILL.md'), '# Edited copy\n');
  await rm(path.join(roots.claude, 'replaced-link'));
  await makeSkill(roots.claude, 'replaced-link', '# Replaced standalone\n');

  const before = await snapshot();
  await assert.rejects(cli('sync', '--dry-run'), (error) => {
    assert.equal(error.code, 1);
    assert.doesNotMatch(error.stdout, /disabled-new|plugin-owned|account-owned/);
    assert.doesNotMatch(error.stdout, /Would auto-adopt/);
    assert.match(error.stdout, /Would skip auto-adoption conflict for vault-diff at .*\.claude\/skills\/vault-diff\./);
    assert.match(error.stdout, /Would skip auto-adoption conflict for bad-link-skill at .*\.claude\/skills\/bad-link-skill\./);
    assert.match(error.stdout, /Skill check failed:/);
    assert.match(error.stderr, /Skipped: Managed copy has local changes: .*managed-copy/);
    assert.match(error.stderr, /Skipped: Refusing to overwrite unmanaged target path: .*replaced-link/);
    return true;
  });
  assert.deepEqual(await snapshot(), before);

  // With --discard-local-changes, the edited managed copy plans a replacement while the replaced link stays blocked.
  await assert.rejects(cli('sync', '--dry-run', '--discard-local-changes'), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /replace copy: .*managed-copy/);
    assert.doesNotMatch(error.stderr, /Managed copy has local changes/);
    assert.match(error.stderr, /Skipped: Refusing to overwrite unmanaged target path: .*replaced-link/);
    return true;
  });

  await assert.rejects(cli('sync', '--no-pull'), (error) => {
    assert.equal(error.code, 1);
    assert.doesNotMatch(error.stdout, /Auto-adopted/);
    assert.match(error.stdout, /Skipped auto-adoption conflict for vault-diff/);
    assert.match(error.stdout, /Skipped auto-adoption conflict for bad-link-skill/);
    assert.match(error.stderr, /Skipped: Managed copy has local changes: .*managed-copy/);
    assert.match(error.stderr, /Skipped: Refusing to overwrite unmanaged target path: .*replaced-link/);
    return true;
  });
  assert.equal(await exists(path.join(vaultPath, 'skills', 'disabled-new')), false);
  assert.equal(await exists(path.join(vaultPath, 'skills', 'plugin-owned')), false);
  assert.equal(await exists(path.join(vaultPath, 'skills', 'account-owned')), false);
  assert.equal(await readFile(path.join(roots.antigravity, 'managed-copy', 'SKILL.md'), 'utf8'), '# Edited copy\n');
  assert.equal(await readFile(path.join(roots.claude, 'replaced-link', 'SKILL.md'), 'utf8'), '# Replaced standalone\n');
  assert.equal((await loadLocalDevice(vaultPath, deviceId)).installed['disabled-new'], undefined);
});

for (const [mode, aliasTarget] of [['symlink', false], ['copy', true]]) {
  test(`sync --dry-run plans auto-adoption across an aliased ${aliasTarget ? 'target' : 'scan'} root in ${mode} mode`, async (t) => {
    const { home, options, cli, snapshot } = await createDryRunFixture(t);
    const physical = path.join(home, 'physical', 'skills');
    const alias = path.join(home, 'alias', 'skills');
    await mkdir(physical, { recursive: true });
    await symlink(path.dirname(physical), path.dirname(alias), 'dir');
    await addTarget({
      ...options,
      name: 'aliased',
      targetPath: aliasTarget ? alias : physical,
      scanPath: aliasTarget ? physical : alias,
      mode,
    });
    await cli('sync');

    await writeNamedSkill(path.join(physical, 'aliased-new'), 'aliased-new', '# Aliased\n');
    const before = await snapshot();
    const preview = await cli('sync', '--dry-run');
    assert.match(preview.stdout, /Would auto-adopt aliased-new from aliased:/);
    assert.match(preview.stdout, new RegExp(`replace ${mode}: .*aliased-new`));
    assert.equal(preview.stderr, '');
    assert.deepEqual(await snapshot(), before);

    const synced = await cli('sync');
    assert.match(synced.stdout, /Auto-adopted aliased-new from aliased\./);
    assert.equal((await lstat(path.join(physical, 'aliased-new'))).isSymbolicLink(), mode === 'symlink');
  });
}

test('sync --dry-run matches real sync when two sharing targets create the same skill name at once', async (t) => {
  const { roots, cli, snapshot } = await createDryRunFixture(t, { sharing: true });
  await makeSkill(roots.claude, 'same-both', '# Identical\n');
  await makeSkill(roots.codex, 'same-both', '# Identical\n');
  await makeSkill(roots.claude, 'diff-both', '# From claude\n');
  await makeSkill(roots.codex, 'diff-both', '# From codex\n');

  const before = await snapshot();
  const preview = await cli('sync', '--dry-run');
  assert.match(preview.stdout, /Would auto-adopt same-both from claude \(and share with antigravity\):/);
  assert.match(preview.stdout, /Would auto-adopt same-both from codex:/);
  assert.match(preview.stdout, /replace symlink: .*\.claude\/skills\/same-both/);
  assert.match(preview.stdout, /replace symlink: .*\.codex\/skills\/same-both/);
  assert.match(preview.stdout, /Would auto-adopt diff-both from claude \(and share with antigravity\):/);
  assert.match(preview.stdout, /Would skip auto-adoption conflict for diff-both at .*\.codex\/skills\/diff-both\./);
  assert.match(preview.stdout, /replace symlink: .*\.claude\/skills\/diff-both/);
  assert.doesNotMatch(preview.stdout, /replace symlink: .*\.codex\/skills\/diff-both/);
  assert.deepEqual(await snapshot(), before);

  const synced = await cli('sync');
  assert.match(synced.stdout, /Auto-adopted same-both from claude\./);
  assert.match(synced.stdout, /Auto-adopted same-both from codex\./);
  assert.match(synced.stdout, /Auto-adopted diff-both from claude\./);
  assert.match(synced.stdout, /Skipped auto-adoption conflict for diff-both at .*\.codex\/skills\/diff-both\./);
  for (const { stdout } of [preview, synced]) {
    assert.doesNotMatch(stdout, /conflict for same-both/);
    assert.equal(stdout.match(/conflict for diff-both/g)?.length, 1);
  }
  assert.equal((await lstat(path.join(roots.codex, 'same-both'))).isSymbolicLink(), true);
  assert.equal((await lstat(path.join(roots.codex, 'diff-both'))).isDirectory(), true);
});

test('sync --dry-run leaves absent devices and state directories uncreated while planning adoption', async (t) => {
  const { vaultPath, roots, cli } = await createDryRunFixture(t);
  await rm(path.join(vaultPath, 'devices'), { recursive: true, force: true });
  await rm(path.join(vaultPath, 'state'), { recursive: true, force: true });
  await makeSkill(roots.claude, 'minimal-vault-skill', '# Minimal\n');

  const preview = await cli('sync', '--dry-run');
  assert.match(preview.stdout, /Would auto-adopt minimal-vault-skill from claude:/);
  assert.match(preview.stdout, /replace symlink: .*minimal-vault-skill/);
  assert.equal(await exists(path.join(vaultPath, 'devices')), false);
  assert.equal(await exists(path.join(vaultPath, 'state')), false);
  assert.equal(await exists(path.join(vaultPath, 'skills', 'minimal-vault-skill')), false);
});
