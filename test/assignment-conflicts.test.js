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

for (const state of ['committed', 'uncommitted', 'left in conflict by a killed sync', 'left in a manual rebase']) {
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
    if (['committed', 'left in a manual rebase'].includes(state)) {
      await git(['commit', '--quiet', '-am', 'laptop'], vaultPath);
    }
    if (state.startsWith('left')) {
      await git(['pull', '--quiet', '--rebase', '--autostash'], vaultPath).catch(() => {});
      assert.match(await readFile(path.join(vaultPath, 'devices', 'laptop.json'), 'utf8'), /^<<<<<<< /m);
    }
    if (state === 'left in a manual rebase') {
      // Even an old SkillSync pull record naming this exact commit cannot prove ownership.
      const record = await gitPrivatePath(vaultPath, 'pull.json');
      const { stdout: head } = await git(['rev-parse', 'main'], vaultPath);
      const started = new Date(Date.now() - 180_000);
      await writeFile(record, JSON.stringify({ head: head.trim() }));
      await utimes(record, started, started);
      const skillFile = path.join(vaultPath, 'skills', 'kept', 'SKILL.md');
      await writeFile(skillFile, '# Edited meanwhile\n');
      await git(['add', '--', skillFile], vaultPath);
      await assert.rejects(syncVault(laptop), /Unresolved Git conflicts/);
      assert.equal((await git(['show', ':skills/kept/SKILL.md'], vaultPath)).stdout, '# Edited meanwhile\n');
      assert.match(await readFile(path.join(vaultPath, 'devices', 'laptop.json'), 'utf8'), /^<<<<<<< /m);
      return;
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
  await installSkill({ ...laptop, skillName: 'beta', targets: ['codex'] });
  await git(['commit', '--quiet', '-am', 'mine'], vaultPath);

  for (const [value, error] of [[damaged, /Assignment for alpha must be an array/], [null, /Device state must be an object/]]) {
    await writeFile(path.join(other, file), `${JSON.stringify(value, null, 2)}\n`);
    await git(['commit', '--quiet', '-am', 'damage'], other);
    await git(['push', '--quiet'], other);
    await assert.rejects(syncVault(laptop), error);
    const local = JSON.parse(await readFile(path.join(vaultPath, file), 'utf8'));
    assert.deepEqual(local.installed, { alpha: ['codex'], beta: ['codex'] });
  }
  assert.deepEqual((await readdir(path.join(root, 'codex'))).sort(), ['alpha']);
});

test('sync leaves a manual merge of device reports alone, even after staging', async (t) => {
  const root = await tempDir(t, 'skillsync-manual-merge-');
  const [remote, vaultPath, other] = ['remote.git', 'vault', 'other'].map((name) => path.join(root, name));
  const file = 'state/desktop.json';
  const options = { vaultPath, deviceId: 'laptop', pull: false };
  await initGitVault(vaultPath, remote);
  await rebuildRegistry(vaultPath);
  await syncVault({ ...options, deviceId: 'desktop', pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);
  for (const [vault, name] of [[vaultPath, 'local'], [other, 'remote']]) {
    const report = JSON.parse(await readFile(path.join(vault, file), 'utf8'));
    await writeFile(path.join(vault, file), JSON.stringify({ ...report, display_name: name }));
    await git(['commit', '--quiet', '-am', name], vault);
  }
  await git(['push', '--quiet'], other);
  await assert.rejects(git(['pull', '--no-rebase'], vaultPath), { stdout: /CONFLICT/ });
  const stages = (await git(['ls-files', '--unmerged'], vaultPath)).stdout;
  const original = await readFile(path.join(vaultPath, file), 'utf8');
  await assert.rejects(syncVault(options), /Unresolved Git conflicts/);
  assert.equal((await git(['ls-files', '--unmerged'], vaultPath)).stdout, stages);
  assert.equal(await readFile(path.join(vaultPath, file), 'utf8'), original);
  await git(['checkout', '--theirs', '--', file], vaultPath);
  await git(['add', '--', file], vaultPath);
  await assert.rejects(syncVault({ ...options, pull: true }), /Git merge is already in progress/);
  assert.equal((await git(['rev-parse', 'MERGE_HEAD'], vaultPath)).stdout, (await git(['rev-parse', 'HEAD'], other)).stdout);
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
