import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, installSkill, uninstallSkill } from '../src/core/device.js';
import { git, gitPrivatePath } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

for (const state of ['committed', 'uncommitted', 'left in conflict by a killed sync', 'left in a rebase by a killed sync']) {
  test(`sync merges assignments that two devices changed at once (${state})`, async (t) => {
    const root = await tempDir(t, 'skillsync-assignment-conflict-');
    const [remote, vaultPath, other] = ['remote.git', 'vault', 'other'].map((name) => path.join(root, name));
    const laptop = { vaultPath, deviceId: 'laptop' };
    const fromDesktop = { vaultPath: other, deviceId: 'laptop' };
    const targets = { claude: path.join(root, 'claude'), codex: path.join(root, 'codex') };
    await initGitVault(vaultPath, remote);
    for (const name of ['kept', 'mine', 'removed-here', 'removed-there', 'theirs']) {
      await makeSkill(path.join(vaultPath, 'skills'), name);
    }
    await rebuildRegistry(vaultPath);
    for (const [name, targetPath] of Object.entries(targets)) await addTarget({ ...laptop, name, targetPath });
    for (const skillName of ['kept', 'removed-here', 'removed-there']) {
      await installSkill({ ...laptop, skillName, targets: ['claude'] });
    }
    await syncVault({ ...laptop, pull: false, pushChanges: false });
    await publishGitVault(vaultPath, remote, 'seed');
    await git(['clone', '--quiet', remote, other]);

    await installSkill({ ...fromDesktop, skillName: 'theirs', targets: ['claude'] });
    await installSkill({ ...fromDesktop, skillName: 'kept', targets: ['codex'] });
    await uninstallSkill({ ...fromDesktop, skillName: 'removed-there' });
    await git(['commit', '--quiet', '-am', 'desktop'], other);
    await git(['push', '--quiet'], other);

    await installSkill({ ...laptop, skillName: 'mine', targets: ['claude', 'codex'] });
    await uninstallSkill({ ...laptop, skillName: 'removed-here' });
    if (['committed', 'left in a rebase by a killed sync'].includes(state)) {
      await git(['commit', '--quiet', '-am', 'laptop'], vaultPath);
    }
    if (state.startsWith('left')) {
      await git(['pull', '--quiet', '--rebase', '--autostash'], vaultPath).catch(() => {});
      assert.match(await readFile(path.join(vaultPath, 'devices', 'laptop.json'), 'utf8'), /^<<<<<<< /m);
    }
    if (state === 'left in a rebase by a killed sync') {
      // A rebase that SkillSync did not start, or that Git may still be running, is left alone.
      await assert.rejects(syncVault(laptop), /Unresolved Git conflicts/);
      const record = await gitPrivatePath(vaultPath, 'pull.json');
      const { stdout: head } = await git(['rev-parse', 'main'], vaultPath);
      const started = new Date(Date.now() - 180_000);
      for (const [start, minutes] of [[head, 0], [`${head.trim()}~`, 3]]) {
        const { stdout } = await git(['rev-parse', start.trim()], vaultPath);
        await writeFile(record, JSON.stringify({ head: stdout.trim() }));
        if (minutes) await utimes(record, started, started);
        await assert.rejects(syncVault(laptop), /Unresolved Git conflicts/);
      }
      await writeFile(record, JSON.stringify({ head: head.trim() }));
      await utimes(record, started, started);

      // Undoing the rebase would discard an edit made while it was paused.
      const skillFile = path.join(vaultPath, 'skills', 'kept', 'SKILL.md');
      const original = await readFile(skillFile);
      for (const staged of [false, true]) {
        await writeFile(skillFile, '# Edited meanwhile\n');
        if (staged) await git(['add', '--', skillFile], vaultPath);
        await assert.rejects(syncVault(laptop), /edited after a sync was interrupted: skills\/kept\/SKILL\.md/);
        assert.equal(await readFile(skillFile, 'utf8'), '# Edited meanwhile\n');
      }
      await writeFile(skillFile, original);
      await git(['add', '--', skillFile], vaultPath);
    }

    assert.equal((await syncVault(laptop)).pushed, true);
    assert.deepEqual((await readdir(targets.claude)).sort(), ['kept', 'mine', 'theirs']);
    assert.deepEqual((await readdir(targets.codex)).sort(), ['kept', 'mine']);

    await git(['pull', '--quiet'], other);
    const [desired, reported] = await Promise.all(['devices', 'state'].map(async (directory) => (
      JSON.parse(await readFile(path.join(other, directory, 'laptop.json'), 'utf8')))));
    assert.deepEqual(desired.installed, {
      kept: ['claude', 'codex'], mine: ['claude', 'codex'], theirs: ['claude'],
    });
    assert.equal(reported.applied_generation, desired.generation);
    if (state === 'left in a rebase by a killed sync') {
      const backups = await gitPrivatePath(vaultPath, 'interrupted-pulls');
      const [backup] = await readdir(backups);
      assert.match(await readFile(path.join(backups, backup, 'devices', 'laptop.json'), 'utf8'), /^<<<<<<< /m);
    }
    if (state === 'uncommitted') assert.equal((await git(['stash', 'list'], vaultPath)).stdout, '');
  });
}

test('a damaged assignment file never unassigns skills in a merge', async (t) => {
  const root = await tempDir(t, 'skillsync-damaged-assignment-');
  const [remote, vaultPath, other] = ['remote.git', 'vault', 'other'].map((name) => path.join(root, name));
  const laptop = { vaultPath, deviceId: 'laptop' };
  await initGitVault(vaultPath, remote);
  for (const name of ['alpha', 'beta']) await makeSkill(path.join(vaultPath, 'skills'), name);
  await rebuildRegistry(vaultPath);
  await addTarget({ ...laptop, name: 'codex', targetPath: path.join(root, 'codex') });
  await installSkill({ ...laptop, skillName: 'alpha', targets: ['codex'] });
  await syncVault({ ...laptop, pull: false, pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);

  const file = path.join('devices', 'laptop.json');
  const damaged = JSON.parse(await readFile(path.join(other, file), 'utf8'));
  damaged.installed.alpha = 'codex';
  damaged.generation += 1;
  await writeFile(path.join(other, file), `${JSON.stringify(damaged, null, 2)}\n`);
  await git(['commit', '--quiet', '-am', 'damage'], other);
  await git(['push', '--quiet'], other);
  await installSkill({ ...laptop, skillName: 'beta', targets: ['codex'] });
  await git(['commit', '--quiet', '-am', 'mine'], vaultPath);

  await assert.rejects(syncVault(laptop), /Assignment for alpha must be an array/);
  assert.deepEqual((await readdir(path.join(root, 'codex'))).sort(), ['alpha']);
});

test('sync takes each device report from its own device when reports conflict', async (t) => {
  const root = await tempDir(t, 'skillsync-report-conflict-');
  const [remote, vaultPath, other] = ['remote.git', 'vault', 'other'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await rebuildRegistry(vaultPath);
  await syncVault({ vaultPath, deviceId: 'laptop', pull: false, pushChanges: false });
  await syncVault({ vaultPath, deviceId: 'desktop', pull: false, pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);

  // A pull that dies partway can leave another device's newer report here as if it were a local edit.
  const report = async (vault, deviceId, name) => {
    const file = path.join(vault, 'state', `${deviceId}.json`);
    await writeFile(file, (await readFile(file, 'utf8')).replace(/"display_name": .*/, `"display_name": "${name}",`));
  };
  for (const deviceId of ['laptop', 'desktop']) {
    await report(other, deviceId, 'written on desktop');
    await report(vaultPath, deviceId, 'written on laptop');
  }
  await git(['commit', '--quiet', '-am', 'desktop'], other);
  await git(['push', '--quiet'], other);

  assert.equal((await syncVault({ vaultPath, deviceId: 'laptop' })).pushed, true);
  const published = async (deviceId) => (
    JSON.parse((await git(['show', `main:state/${deviceId}.json`], remote)).stdout).display_name);
  assert.equal(await published('desktop'), 'written on desktop');
  assert.equal(await published('laptop'), 'written on laptop');
});
