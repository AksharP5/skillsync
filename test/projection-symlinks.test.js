import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, readlink, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, applyLinks, installSkill, managedProjections, removeTarget, rollbackLinks, uninstallSkill } from '../src/core/device.js';
import { pathInfo } from '../src/core/fs.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';

test('local folder backups and rollback preserve nested symlink targets', async (t) => {
  const root = await tempDir(t, 'skillsync-backup-links-');
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const destination = path.join(targetPath, 'example');
  const options = { vaultPath, deviceId: 'local', replaceUnmanagedPaths: [destination] };
  await mkdir(path.join(vaultPath, 'skills', 'example'), { recursive: true });
  await writeFile(path.join(vaultPath, 'skills', 'example', 'SKILL.md'), '# Vault\n');
  await git(['init', '--quiet'], vaultPath);
  await mkdir(path.join(destination, 'assets'), { recursive: true });
  await writeFile(path.join(destination, 'SKILL.md'), '# Local\n');
  await writeFile(path.join(destination, 'assets', 'notes.txt'), 'Original notes\n');
  const outside = path.join(root, 'outside.txt');
  await writeFile(outside, 'Outside\n');
  const links = { 'notes.txt': 'assets/notes.txt', resources: 'assets', missing: 'not-present', outside };
  for (const [name, link] of Object.entries(links)) {
    await symlink(link, path.join(destination, name));
  }
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath, autoImport: false });
  await installSkill({ ...options, skillName: 'example', targets: ['codex'] });

  await assert.rejects(applyLinks({
    ...options,
    fault: () => { throw new Error('later apply failure'); },
  }), /Projection apply failed and was rolled back: later apply failure/);
  for (const [name, link] of Object.entries(links)) {
    assert.equal(await readlink(path.join(destination, name)), link);
  }
  assert.equal(await readFile(path.join(destination, 'notes.txt'), 'utf8'), 'Original notes\n');

  const applied = await applyLinks(options);
  const manifestPath = await gitPrivatePath(vaultPath, 'transactions', 'backups', 'local', applied.backupId, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const backup = manifest.entries[0].stored;
  for (const [name, link] of Object.entries(links)) {
    assert.equal(await readlink(path.join(backup, name)), link);
  }
  assert.equal(await readFile(path.join(backup, 'notes.txt'), 'utf8'), 'Original notes\n');
  assert.equal(await readFile(path.join(backup, 'resources', 'notes.txt'), 'utf8'), 'Original notes\n');

  await rollbackLinks(options);
  const recovered = path.join(root, 'recovered');
  await rename(destination, recovered);
  for (const [name, link] of Object.entries(links)) {
    assert.equal(await readlink(path.join(recovered, name)), link);
  }
  assert.equal(await readFile(path.join(recovered, 'SKILL.md'), 'utf8'), '# Local\n');
  assert.equal(await readFile(path.join(recovered, 'notes.txt'), 'utf8'), 'Original notes\n');
  assert.equal(await readFile(path.join(recovered, 'resources', 'notes.txt'), 'utf8'), 'Original notes\n');
  assert.equal(await readFile(outside, 'utf8'), 'Outside\n');
});

test('sync and target removal leave your own shortcuts into the vault alone', async (t) => {
  const root = await tempDir(t, 'skillsync-shortcut-');
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local' };
  const skill = path.join(vaultPath, 'skills', 'example');
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, 'SKILL.md'), '# Vault\n');
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath, autoImport: false });
  await installSkill({ ...options, skillName: 'example', targets: ['codex'] });
  await applyLinks(options);
  const shortcuts = {
    'my-shortcut': skill,
    'SKILL.md': path.join(skill, 'SKILL.md'),
    assets: path.join(skill, 'assets'),
    notes: path.join(vaultPath, 'skills', 'notes'),
    stale: path.join(vaultPath, 'skills', 'deleted'),
  };
  await mkdir(shortcuts.assets);
  await writeFile(shortcuts.notes, 'Notes');
  for (const [name, source] of Object.entries(shortcuts)) await symlink(source, path.join(targetPath, name));

  await applyLinks(options);
  assert.deepEqual((await readdir(targetPath)).sort(), ['example', ...Object.keys(shortcuts)].sort());

  await removeTarget({ ...options, name: 'codex' });
  assert.deepEqual((await readdir(targetPath)).sort(), Object.keys(shortcuts).sort());
  for (const [name, source] of Object.entries(shortcuts)) assert.equal(await readlink(path.join(targetPath, name)), source);
});

test('a working shortcut through another agent satisfies a symlink assignment and survives removal', async (t) => {
  const root = await tempDir(t, 'skillsync-shared-shortcut-');
  const { targetPath, options } = await seedAssignedTarget(root, {
    skills: { example: '# Example' }, autoImport: false,
  });
  await applyLinks(options);
  const shared = path.join(root, 'hermes', 'skills');
  await addTarget({ ...options, name: 'hermes', targetPath: shared, autoImport: false });
  await mkdir(shared, { recursive: true });
  const shortcut = path.join(shared, 'example');
  const link = path.relative(shared, path.join(targetPath, 'example'));
  await symlink(link, shortcut, 'dir');

  assert.deepEqual((await applyLinks(options)).operations, []);
  await installSkill({ ...options, skillName: 'example', targets: ['hermes'] });
  assert.deepEqual((await applyLinks(options)).operations, []);
  const hermes = (await managedProjections(options)).find((entry) => entry.targetName === 'hermes');
  assert.equal(hermes.status, 'ok');
  await assert.rejects(
    addTarget({ ...options, name: 'hermes', targetPath: shared, mode: 'copy' }),
    /Refusing to overwrite unmanaged target path/,
  );
  await removeTarget({ ...options, name: 'hermes' });
  assert.equal(await readlink(shortcut), link);
  assert.equal(await readFile(path.join(shortcut, 'SKILL.md'), 'utf8'), '# Example');
});

test('a target cannot be removed out from under another assigned shortcut', async (t) => {
  const root = await tempDir(t, 'skillsync-dependent-shortcut-');
  const { targetPath, options } = await seedAssignedTarget(root, { skills: { example: '# Example' } });
  await applyLinks(options);
  const other = path.join(root, 'other');
  await addTarget({ ...options, name: 'other', targetPath: other });
  await mkdir(other);
  const shortcut = path.join(other, 'example');
  await symlink(path.join(targetPath, 'example') + '/.', path.join(root, 'alias'), 'dir');
  await symlink('../alias/', shortcut, 'dir');
  await installSkill({ ...options, skillName: 'example', targets: ['other'] });

  await assert.rejects(removeTarget({ ...options, name: 'codex' }), /would break the assigned shortcut/);
  await uninstallSkill({ ...options, skillName: 'example', targets: ['codex'] });
  const plan = await applyLinks({ ...options, skipBlockedPaths: true });
  assert.match(plan.blockedPaths[0], /would break the assigned shortcut .*other[/]example/);
  assert.equal(await readFile(path.join(shortcut, 'SKILL.md'), 'utf8'), '# Example');
  assert.equal(await readlink(shortcut), '../alias/');

  await unlink(shortcut);
  await applyLinks(options);
  assert.equal(await readFile(path.join(shortcut, 'SKILL.md'), 'utf8'), '# Example');
  await assert.rejects(readlink(path.join(targetPath, 'example')), { code: 'ENOENT' });
});

for (const link of ['../target/example/../example', '../alias/example']) {
  test(`a shortcut through ${link} stays user-owned when detaching its target`, async (t) => {
    const root = await tempDir(t, 'skillsync-directory-shortcut-');
    const { options } = await seedAssignedTarget(root, { skills: { example: '# Example' } });
    await applyLinks(options);
    const other = path.join(root, 'other');
    await addTarget({ ...options, name: 'other', targetPath: other });
    await mkdir(other);
    const shortcut = path.join(other, 'example');
    await symlink('target/example/..', path.join(root, 'alias'), 'dir');
    await symlink(link, shortcut, 'dir');
    await installSkill({ ...options, skillName: 'example', targets: ['other'] });

    await assert.rejects(removeTarget({ ...options, name: 'codex' }), /would break the assigned shortcut/);
    await removeTarget({ ...options, name: 'other' });
    assert.equal(await readlink(shortcut), link);
    assert.equal(await readFile(path.join(shortcut, 'SKILL.md'), 'utf8'), '# Example');
  });
}

test('removing one skill cannot break a shortcut assigned to another skill', async (t) => {
  const root = await tempDir(t, 'skillsync-cross-skill-');
  const { options } = await seedAssignedTarget(root, {
    skills: { alpha: '# Alpha', beta: '# Beta' }, assigned: ['alpha'],
  });
  await applyLinks(options);
  const other = path.join(root, 'other');
  await addTarget({ ...options, name: 'other', targetPath: other });
  await mkdir(other);
  const shortcut = path.join(other, 'beta');
  await symlink('../target/alpha/../beta', shortcut, 'dir');
  await installSkill({ ...options, skillName: 'beta', targets: ['other'] });

  await assert.rejects(removeTarget({ ...options, name: 'codex' }), /would break the assigned shortcut .*other[/]beta/);
  await uninstallSkill({ ...options, skillName: 'alpha', targets: ['codex'] });
  const plan = await applyLinks({ ...options, skipBlockedPaths: true });
  assert.match(plan.blockedPaths[0], /would break the assigned shortcut .*other[/]beta/);
  assert.equal(await readFile(path.join(shortcut, 'SKILL.md'), 'utf8'), '# Beta');
});

test('changing a working shortcut to a same-named skill outside the vault blocks replacement', async (t) => {
  const root = await tempDir(t, 'skillsync-retargeted-shortcut-');
  const { vaultPath, targetPath, options } = await seedAssignedTarget(root, {
    skills: { example: '# Assigned' }, autoImport: false,
  });
  const alias = path.join(root, 'current');
  const shortcut = path.join(targetPath, 'example');
  await mkdir(targetPath, { recursive: true });
  await symlink(path.join(vaultPath, 'skills'), alias, 'dir');
  await symlink(path.join(alias, 'example'), shortcut, 'dir');
  assert.equal((await managedProjections(options))[0].status, 'ok');
  assert.deepEqual((await applyLinks(options)).operations, []);

  const other = path.join(root, 'other');
  await makeSkill(other, 'example', '# Personal');
  await unlink(alias);
  await symlink(other, alias, 'dir');
  assert.equal((await managedProjections(options))[0].status, 'unmanaged');
  await assert.rejects(applyLinks(options), /Refusing to overwrite unmanaged target path/);
  assert.equal(await readFile(path.join(shortcut, 'SKILL.md'), 'utf8'), '# Personal');
});

test('a shortcut to another skill blocks installation at its name', async (t) => {
  const root = await tempDir(t, 'skillsync-assigned-shortcut-');
  const { vaultPath, targetPath, options } = await seedAssignedTarget(root, {
    skills: { alpha: '# Alpha', beta: '# Beta' }, assigned: ['beta'], autoImport: false,
  });
  await mkdir(targetPath, { recursive: true });
  const alpha = path.join(vaultPath, 'skills', 'alpha');
  const beta = path.join(targetPath, 'beta');
  await symlink(alpha, beta);

  await assert.rejects(applyLinks(options), /Refusing to overwrite unmanaged target path: .*beta/);
  assert.equal((await managedProjections(options))[0].status, 'unmanaged');
  assert.equal(await readlink(beta), alpha);
});

test('a case variant belongs to SkillSync only when both names open the same link', async (t) => {
  const root = await tempDir(t, 'skillsync-case-shortcut-');
  const { vaultPath, targetPath, options } = await seedAssignedTarget(root, {
    skills: { alpha: '# Alpha' }, autoImport: false,
  });
  await mkdir(targetPath, { recursive: true });
  const source = path.join(vaultPath, 'skills', 'alpha');
  const variant = path.join(targetPath, 'Alpha');
  await symlink(source, variant);
  const sameEntry = await pathInfo(path.join(targetPath, 'alpha'));

  await applyLinks(options);
  assert.equal(await readlink(variant), source);
  assert.equal(await readFile(path.join(targetPath, 'alpha', 'SKILL.md'), 'utf8'), '# Alpha');
  await removeTarget({ ...options, name: 'codex' });
  assert.deepEqual(await readdir(targetPath), sameEntry ? [] : ['Alpha']);
});
