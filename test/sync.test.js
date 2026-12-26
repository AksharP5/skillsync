import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { writeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { checkVault } from '../src/core/check.js';
import { addTarget, installSkill } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { loadRegistry, rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';
import { observeFileReads } from '../test-support/scoped-fs-mock.js';

for (const deviceId of [undefined, 'test-device']) {
  test(`sync refreshes changed skills ${deviceId ? 'and applies their copies' : 'without a device'}`, async (t) => {
    const root = await tempDir(t, 'skillsync-sync-');
    const vaultPath = path.join(root, 'vault');
    const targetPath = path.join(root, 'target');
    const skillPath = path.join(vaultPath, 'skills', 'example');
    const notes = path.join(vaultPath, 'notes.json');
    const options = { vaultPath, deviceId, pull: false, pushChanges: false };
    await mkdir(skillPath, { recursive: true });
    await writeFile(path.join(skillPath, 'SKILL.md'), '# Original\n');
    await writeFile(notes, '{}');
    const before = await rebuildRegistry(vaultPath);
    if (deviceId) {
      await addTarget({ vaultPath, deviceId, name: 'codex', targetPath, mode: 'copy' });
      await installSkill({ vaultPath, deviceId, skillName: 'example', targets: ['codex'] });
      await syncVault(options);
    }
    await writeFile(path.join(skillPath, 'SKILL.md'), '# Updated\n');

    await syncVault(options);

    const after = await loadRegistry(vaultPath);
    assert.notEqual(after.skills.example.hash, before.skills.example.hash);
    assert.equal((await checkVault(vaultPath)).skills, 1);
    if (deviceId) {
      assert.equal(await readFile(path.join(targetPath, 'example', 'SKILL.md'), 'utf8'), '# Updated\n');
    }
    const registryPath = path.join(vaultPath, 'registry.json');
    await utimes(registryPath, 1, 1);
    const unchangedMtime = (await stat(registryPath)).mtimeMs;
    let reads = 0;
    await observeFileReads(t, (file) => {
      if (file === notes) reads++;
    }, () => syncVault(options));
    assert.ok(reads <= 2, `Read notes.json ${reads} times during local sync`);
    assert.deepEqual(await loadRegistry(vaultPath), after);
    assert.equal((await stat(registryPath)).mtimeMs, unchangedMtime);
  });
}

test('sync repairs registry shape and paths even when skill hashes have not changed', async (t) => {
  const vaultPath = await tempDir(t, 'skillsync-registry-');
  const skillPath = path.join(vaultPath, 'skills', 'example');
  await mkdir(skillPath, { recursive: true });
  await writeFile(path.join(skillPath, 'SKILL.md'), '# Example\n');
  const registry = await rebuildRegistry(vaultPath);
  const invalidRegistries = [
    null,
    { ...registry, version: 0 },
    { ...registry, skills: { example: { ...registry.skills.example, path: 'wrong' } } },
  ];

  for (const invalid of invalidRegistries) {
    await writeFile(path.join(vaultPath, 'registry.json'), JSON.stringify(invalid));

    await syncVault({ vaultPath, pull: false, pushChanges: false });

    assert.equal((await checkVault(vaultPath)).skills, 1);
    if (invalid) assert.deepEqual(await loadRegistry(vaultPath), registry);
  }
});

test('sync rejects unsafe content outside skills before creating assigned projections', async (t) => {
  const root = await tempDir(t, 'skillsync-sync-');
  const { vaultPath, targetPath, options: { deviceId } } = await seedAssignedTarget(root, {
    deviceId: 'test-device', mode: 'copy', skills: { example: '# Example\n' },
  });
  await writeFile(path.join(vaultPath, 'notes.txt'), `ghp_${'a'.repeat(25)}\n`);

  await assert.rejects(
    () => syncVault({ vaultPath, deviceId, pull: false, pushChanges: false }),
    /Possible GitHub token: notes\.txt/,
  );
  await assert.rejects(() => lstat(path.join(targetPath, 'example')), { code: 'ENOENT' });
});

async function seedPushingVault(t) {
  const root = await tempDir(t, 'skillsync-sync-push-');
  const remote = path.join(root, 'remote.git');
  await initGitVault(path.join(root, 'vault'), remote);
  const seeded = await seedAssignedTarget(root, { skills: { example: '# Example\n' }, autoImport: false });
  await writeFile(path.join(seeded.vaultPath, 'notes.json'), '{}');
  await publishGitVault(seeded.vaultPath, remote, 'seed');
  await syncVault(seeded.options);
  return { ...seeded, remote };
}

test('sync publishes new files hidden by Git status preferences and leaves ignored files local', async (t) => {
  const { vaultPath, options, remote } = await seedPushingVault(t);
  await git(['config', 'status.showUntrackedFiles', 'no'], vaultPath);
  await mkdir(path.join(vaultPath, '.git', 'info'), { recursive: true });
  await writeFile(path.join(vaultPath, '.git', 'info', 'exclude'), 'local.md\n');
  await writeFile(path.join(vaultPath, 'local.md'), 'Private notes\n');
  await writeFile(path.join(vaultPath, 'README.md'), 'Vault instructions\n');

  await syncVault(options);

  assert.equal((await git(['show', 'main:README.md'], remote)).stdout, 'Vault instructions\n');
  assert.equal((await git(['ls-tree', 'main', '--', 'local.md'], remote)).stdout, '');
  assert.equal(await readFile(path.join(vaultPath, 'local.md'), 'utf8'), 'Private notes\n');
});

test('a pushing sync checks the vault again only when reconciliation leaves changes to commit', async (t) => {
  const { vaultPath, targetPath, options } = await seedPushingVault(t);
  const notes = path.join(vaultPath, 'notes.json');
  const head = (await git(['rev-parse', 'HEAD'], vaultPath)).stdout;

  let reads = 0;
  await observeFileReads(t, (file) => {
    if (file === notes) reads++;
  }, () => syncVault(options));
  assert.ok(reads <= 2, `Read notes.json ${reads} times during an idle sync`);

  // Only the device report, written after reconciliation's check, records this name.
  await writeSkill(path.join(targetPath, `ghp_${'a'.repeat(25)}`), '# Local\n');
  await assert.rejects(() => syncVault(options), /Possible GitHub token: state\/local\.json/);
  assert.equal((await git(['rev-parse', 'HEAD'], vaultPath)).stdout, head);
});

test('sync does not publish a skill a commit hook changed after its registry hash was taken', async (t) => {
  const { vaultPath, options, remote } = await seedPushingVault(t);
  const published = (await git(['rev-parse', 'main'], remote)).stdout;
  const skill = path.join(vaultPath, 'skills', 'example', 'SKILL.md');
  await writeFile(path.join(vaultPath, '.git', 'hooks', 'pre-commit'),
    '#!/bin/sh\necho "<!-- formatted -->" >> skills/example/SKILL.md && git add skills/example/SKILL.md\n', { mode: 0o755 });
  await writeFile(skill, '# Edited\n');

  await assert.rejects(() => syncVault(options), /Registry hash is stale: example/);
  assert.equal((await git(['rev-parse', 'main'], remote)).stdout, published);
});

test('malformed plugin reports from other devices do not stop skill sync, and ours is never published', async (t) => {
  const root = await tempDir(t, 'skillsync-sync-');
  const { vaultPath, targetPath, options: { deviceId } } = await seedAssignedTarget(root, {
    deviceId: 'test-device', mode: 'copy', skills: { example: '# Example\n' },
  });
  const foreign = path.join(vaultPath, 'plugins', 'claude', 'state', 'newer-client.json');
  const own = path.join(vaultPath, 'plugins', 'state', `${deviceId}.json`);
  for (const file of [foreign, own]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"version": 3, "installed": [');
  }

  const result = await syncVault({ vaultPath, deviceId, pull: false, pushChanges: false });

  assert.equal(await readFile(path.join(targetPath, 'example', 'SKILL.md'), 'utf8'), '# Example\n');
  assert.deepEqual(result.plugins.errors, ["Rewrote this device's unreadable Codex plugin report"]);
  assert.equal(JSON.parse(await readFile(own, 'utf8')).device_id, deviceId);
  assert.equal(await readFile(foreign, 'utf8'), '{"version": 3, "installed": [');
});
