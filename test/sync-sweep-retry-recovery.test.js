import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { newDevice, saveDevice } from '../src/core/device.js';
import { commitAllIfChanged, git } from '../src/core/git.js';
import { rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';

const skills = ['first', 'second', 'third'];

async function fixture(t, { notesFor } = {}) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-sweep-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote');
  const vaultPath = path.join(root, 'vault');
  await initGitVault(vaultPath, remote);
  for (const name of skills) {
    const skill = path.join(vaultPath, 'skills', name);
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, 'SKILL.md'), `# ${name}\n`);
    if (name === notesFor) await fs.writeFile(path.join(skill, 'notes.txt'), 'Original notes\n');
  }
  await rebuildRegistry(vaultPath);
  await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
  await saveDevice(vaultPath, newDevice('local'));
  await publishGitVault(vaultPath, remote, 'seed vault');
  return { root, vaultPath, remote };
}

for (const [blocked, recreated] of [
  ['first'], ['second'], ['third'], [null, 'first'], [null, 'second'],
]) {
  const scenario = blocked ? `deletion of ${blocked} fails` : `${recreated} is recreated locally`;
  test(`retry preserves newly assigned and detected skills when ${scenario}`, async (t) => {
    const { root, vaultPath, remote } = await fixture(t);
    const observer = path.join(root, 'observer');
    await git(['clone', '--quiet', remote, observer]);
    const swept = blocked ? skills.slice(0, skills.indexOf(blocked)) : skills;
    const options = { vaultPath, deviceId: 'local' };
    if (blocked) {
      const skillsDir = path.join(vaultPath, 'skills');
      const blockedPath = path.join(skillsDir, blocked);
      await scopedMock(t, 'rename', (rename, from, to) => {
        // Keep the directory unwritable through rollback so retry sees a partial sweep.
        if (from === blockedPath || path.dirname(to) === skillsDir) throw new Error('Deletion interrupted');
        return rename(from, to);
      }, () => assert.rejects(syncVault(options), /Deletion interrupted/));
    } else {
      assert.deepEqual((await syncVault({ ...options, pushChanges: false })).prunedSkills, skills);
    }
    for (const name of skills) {
      const file = path.join(vaultPath, 'skills', name, 'SKILL.md');
      if (swept.includes(name)) await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
      else assert.equal(await fs.readFile(file, 'utf8'), `# ${name}\n`);
    }
    const localContents = Buffer.from('# Local copy\r\nCafé\r\n');
    if (recreated) {
      const directory = path.join(vaultPath, 'skills', recreated);
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, 'SKILL.md'), localContents);
    }
    await saveDevice(observer, {
      ...newDevice('observer'),
      global_installed: ['first'],
      detected: { codex: [{ name: 'second', path: 'second' }] },
    });
    await commitAllIfChanged(observer, 'assign first and detect second on observer');
    await git(['push'], observer);
    const result = await syncVault(options);

    await git(['pull', '--ff-only'], observer);
    for (const checkout of [vaultPath, observer]) {
      assert.deepEqual((await fs.readdir(path.join(checkout, 'skills'))).sort(), ['first', 'second']);
      for (const name of ['first', 'second']) {
        const expected = name === recreated ? localContents : Buffer.from(`# ${name}\n`);
        assert.deepEqual(await fs.readFile(path.join(checkout, 'skills', name, 'SKILL.md')), expected);
      }
    }
    assert.deepEqual(result.restoredSkills, swept.filter((name) => name !== recreated && name !== 'third'));
    assert.deepEqual(result.prunedSkills, swept.includes('third') ? [] : ['third']);
    const again = await syncVault(options);
    assert.deepEqual(again.restoredSkills, []);
    assert.deepEqual(again.prunedSkills, []);
  });
}

test('a retry without an upstream keeps cleanup recoverable until the deletion is pushed', async (t) => {
  const { root, vaultPath, remote } = await fixture(t, { notesFor: 'first' });
  const observer = path.join(root, 'observer');
  const options = { vaultPath, deviceId: 'local' };
  await git(['clone', '--quiet', remote, observer]);
  await syncVault({ ...options, pushChanges: false });
  await commitAllIfChanged(vaultPath, 'unpublished cleanup');
  await git(['branch', '--unset-upstream'], vaultPath);
  await assert.rejects(syncVault({ ...options, pull: false }), /cannot check for unpushed commits/i);

  await saveDevice(observer, { ...newDevice('observer'), global_installed: ['first'] });
  await commitAllIfChanged(observer, 'assign first');
  await git(['push'], observer);
  await git(['branch', '--set-upstream-to=origin/main'], vaultPath);
  const result = await syncVault(options);
  assert.deepEqual(result.restoredSkills, ['first']);
  assert.equal((await git(['show', 'main:skills/first/notes.txt'], remote)).stdout, 'Original notes\n');
  assert.deepEqual(await fs.readdir(path.join(vaultPath, 'skills')), ['first']);
});

test('a failed attachment checkout cannot publish a partial skill on a --no-pull retry', async (t) => {
  const { vaultPath, remote } = await fixture(t, { notesFor: 'second' });
  const skill = path.join(vaultPath, 'skills', 'second');
  const notes = 'skills/second/notes.txt';
  const options = { vaultPath, deviceId: 'local' };
  await syncVault({ ...options, pushChanges: false });
  await saveDevice(vaultPath, { ...newDevice('observer'), global_installed: ['first', 'second'] });

  // Fail after Git writes SKILL.md, as happens when a required filter is unavailable.
  const attributes = path.join(vaultPath, '.git', 'info', 'attributes');
  await fs.mkdir(path.dirname(attributes), { recursive: true });
  await fs.writeFile(attributes, `${notes} filter=notes\n`);
  await git(['config', 'filter.notes.clean', 'cat'], vaultPath);
  await git(['config', 'filter.notes.smudge', 'false'], vaultPath);
  await git(['config', 'filter.notes.required', 'true'], vaultPath);
  await assert.rejects(syncVault(options), /notes\.txt/);
  await assert.rejects(fs.lstat(path.join(skill, 'SKILL.md')), { code: 'ENOENT' });

  await fs.unlink(attributes);
  await syncVault({ ...options, pull: false });
  assert.equal(await fs.readFile(path.join(vaultPath, notes), 'utf8'), 'Original notes\n');
  assert.equal((await git(['show', `main:${notes}`], remote)).stdout, 'Original notes\n');
});

test('skill recovery preserves staged drafts even after moving the blocking folder aside', async (t) => {
  const { root, vaultPath, remote } = await fixture(t, { notesFor: 'first' });
  const folder = path.join(vaultPath, 'skills', 'first');
  const notes = 'skills/first/notes.txt';
  const options = { vaultPath, deviceId: 'local' };
  await syncVault({ ...options, pushChanges: false });
  await saveDevice(vaultPath, { ...newDevice('observer'), global_installed: ['first'] });
  await fs.mkdir(folder);
  await fs.writeFile(path.join(vaultPath, notes), 'Staged draft');
  await git(['add', '--', notes], vaultPath);
  await fs.writeFile(path.join(vaultPath, notes), 'Latest draft');
  await assert.rejects(syncVault({ ...options, pull: false }), /Move .*first aside and retry/);
  assert.deepEqual(await fs.readdir(folder), ['notes.txt']);
  assert.equal((await git(['show', `:${notes}`], vaultPath)).stdout, 'Staged draft');
  assert.equal(await fs.readFile(path.join(vaultPath, notes), 'utf8'), 'Latest draft');

  await fs.rename(folder, path.join(root, 'draft'));
  await assert.rejects(syncVault({ ...options, pull: false }), /staged changes.*notes\.txt/);
  assert.equal((await git(['show', `:${notes}`], vaultPath)).stdout, 'Staged draft');
  await assert.rejects(fs.lstat(folder), { code: 'ENOENT' });

  await git(['restore', '--staged', '--', notes], vaultPath);
  await syncVault(options);
  assert.equal((await git(['show', `main:${notes}`], remote)).stdout, 'Original notes\n');
});

for (const phase of ['before pull', 'after pull']) {
  test(`overlapping syncs ${phase} preserve the active checkpoint and leave linked worktrees independent`, async (t) => {
    const { root, vaultPath } = await fixture(t);
    const linked = path.join(root, 'linked');
    await git(['worktree', 'add', '--track', '-b', 'linked', linked, 'origin/main'], vaultPath);
    const options = { vaultPath, pushChanges: false };
    const checkpoint = path.join(vaultPath, '.git', 'skillsync', 'remnant-recovery.json');
    let reachedCheckpoint;
    let resume;
    const checkpointReached = new Promise((resolve) => { reachedCheckpoint = resolve; });
    const resumeSync = new Promise((resolve) => { resume = resolve; });
    let paused = false;
    const block = async () => {
      paused = true;
      reachedCheckpoint();
      await resumeSync;
    };
    const operation = phase === 'before pull' ? 'rename' : 'rm';
    const original = fs[operation];
    const pending = t.mock.method(fs, operation, async (file, ...args) => {
      if (!paused && operation === 'rm' && file === checkpoint) await block();
      const result = await original(file, ...args);
      if (!paused && operation === 'rename' && args[0] === checkpoint) await block();
      return result;
    });
    syncBuiltinESMExports();
    const firstSync = syncVault(options);
    try {
      await Promise.race([checkpointReached, firstSync]);
      assert.equal(paused, true);
      const saved = await fs.readFile(checkpoint);
      await assert.rejects(syncVault(options), /Another SkillSync sync is already running/);
      await syncVault({ ...options, vaultPath: linked });
      assert.deepEqual(await fs.readFile(checkpoint), saved);
    } finally {
      resume();
      await firstSync.finally(() => {
        pending.mock.restore();
        syncBuiltinESMExports();
      });
    }
    await assert.rejects(fs.lstat(checkpoint), { code: 'ENOENT' });
    await syncVault(options);
  });
}

test('a failed pull cannot create a recovery checkpoint that blocks a repaired vault', async (t) => {
  const { root, vaultPath, remote } = await fixture(t);
  const options = { vaultPath, pushChanges: false };
  const unsupported = ['constructor', 'prototype', '__proto__'];
  for (const name of unsupported) {
    const directory = path.join(vaultPath, 'skills', name);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'notes.md'), name);
  }
  await git(['remote', 'set-url', 'origin', path.join(root, 'missing')], vaultPath);
  await assert.rejects(syncVault(options), /git fetch --quiet failed/);
  for (const name of unsupported) {
    const directory = path.join(vaultPath, 'skills', name);
    assert.equal(await fs.readFile(path.join(directory, 'notes.md'), 'utf8'), name);
    await fs.rename(directory, path.join(root, name));
  }
  await git(['remote', 'set-url', 'origin', remote], vaultPath);
  await syncVault(options);
  for (const name of unsupported) assert.equal(await fs.readFile(path.join(root, name, 'notes.md'), 'utf8'), name);
});
