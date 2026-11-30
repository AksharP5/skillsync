import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { newDevice, saveDevice } from '../src/core/device.js';
import { commitAllIfChanged, git } from '../src/core/git.js';
import { rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

const skills = ['first', 'second', 'third'];

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-sweep-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote');
  const vaultPath = path.join(root, 'vault');
  const observer = path.join(root, 'observer');
  await git(['init', '--bare', '-b', 'main', remote]);
  const configure = async (repo) => {
    await git(['clone', '--quiet', remote, repo]);
    await git(['config', 'user.name', 'SkillSync Test'], repo);
    await git(['config', 'user.email', 'test@example.invalid'], repo);
    await git(['config', 'commit.gpgsign', 'false'], repo);
    await git(['config', 'core.hooksPath', '/dev/null'], repo);
    await git(['config', 'core.autocrlf', 'false'], repo);
  };
  await configure(vaultPath);
  for (const name of skills) {
    const skill = path.join(vaultPath, 'skills', name);
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, 'SKILL.md'), `# ${name}\n`);
  }
  await rebuildRegistry(vaultPath);
  await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
  await saveDevice(vaultPath, newDevice('local'));
  await commitAllIfChanged(vaultPath, 'seed vault');
  await git(['push', '-u', 'origin', 'main'], vaultPath);
  await configure(observer);
  return { root, vaultPath, observer };
}

for (const [blocked, recreated] of [
  ['first'], ['second'], ['third'], [null, 'first'], [null, 'second'],
]) {
  const scenario = blocked ? `deletion of ${blocked} fails` : `${recreated} is recreated locally`;
  test(`retry preserves newly assigned and detected skills when ${scenario}`, async (t) => {
    const { vaultPath, observer } = await fixture(t);
    const swept = blocked ? skills.slice(0, skills.indexOf(blocked)) : skills;
    const options = { vaultPath, deviceId: 'local' };
    if (blocked) {
      const blockedPath = path.join(vaultPath, 'skills', blocked);
      const rename = fs.rename;
      const failure = t.mock.method(fs, 'rename', (from, to) => {
        if (from === blockedPath) throw new Error('Deletion interrupted');
        return rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(syncVault(options), /Deletion interrupted/);
      } finally {
        failure.mock.restore();
        syncBuiltinESMExports();
      }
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
  const { root, vaultPath } = await fixture(t);
  const options = { vaultPath, pushChanges: false };
  const unsupported = ['constructor', 'prototype', '__proto__'];
  for (const name of unsupported) {
    const directory = path.join(vaultPath, 'skills', name);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, 'notes.md'), name);
  }
  await git(['remote', 'set-url', 'origin', path.join(root, 'missing')], vaultPath);
  await assert.rejects(syncVault(options), /git pull --rebase --autostash failed/);
  for (const name of unsupported) {
    const directory = path.join(vaultPath, 'skills', name);
    assert.equal(await fs.readFile(path.join(directory, 'notes.md'), 'utf8'), name);
    await fs.rename(directory, path.join(root, name));
  }
  await git(['remote', 'set-url', 'origin', path.join(root, 'remote')], vaultPath);
  await syncVault(options);
  for (const name of unsupported) assert.equal(await fs.readFile(path.join(root, name, 'notes.md'), 'utf8'), name);
});
