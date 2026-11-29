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
  };
  await configure(vaultPath);
  const first = path.join(vaultPath, 'skills', 'first');
  const second = path.join(vaultPath, 'skills', 'second');
  for (const skill of [first, second]) {
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, 'SKILL.md'), `# ${path.basename(skill)}\n`);
  }
  await rebuildRegistry(vaultPath);
  await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
  await saveDevice(vaultPath, newDevice('local'));
  await commitAllIfChanged(vaultPath, 'seed vault');
  await git(['push', '-u', 'origin', 'main'], vaultPath);
  await configure(observer);
  return { root, vaultPath, observer, first, second };
}

test('sync restores a newly referenced skill after a later automatic deletion fails', async (t) => {
  const { vaultPath, observer, first, second } = await fixture(t);
  const rename = fs.rename;
  const failure = t.mock.method(fs, 'rename', async (from, to) => {
    if (from === second) throw new Error('Second deletion failed');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  const options = { vaultPath, deviceId: 'local', pushChanges: false };
  try {
    await assert.rejects(syncVault(options), /Second deletion failed/);
  } finally {
    failure.mock.restore();
    syncBuiltinESMExports();
  }
  await assert.rejects(fs.lstat(first), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(second, 'SKILL.md'), 'utf8'), '# second\n');

  await saveDevice(observer, { ...newDevice('observer'), global_installed: ['first'] });
  await commitAllIfChanged(observer, 'assign first on observer');
  await git(['push'], observer);
  const result = await syncVault(options);

  assert.deepEqual(result.restoredSkills, ['first']);
  assert.equal(await fs.readFile(path.join(first, 'SKILL.md'), 'utf8'), '# first\n');
  assert.deepEqual(result.prunedSkills, ['second']);
});

test('overlapping syncs cannot replace their checkpoint and linked worktrees remain independent', async (t) => {
  const { root, vaultPath } = await fixture(t);
  const linked = path.join(root, 'linked');
  await git(['worktree', 'add', '--track', '-b', 'linked', linked, 'origin/main'], vaultPath);
  const options = { vaultPath, pushChanges: false };
  const checkpoint = path.join(vaultPath, '.git', 'skillsync', 'remnant-recovery.json');
  let reachedCheckpoint;
  let resume;
  const checkpointReached = new Promise((resolve) => { reachedCheckpoint = resolve; });
  const resumeSync = new Promise((resolve) => { resume = resolve; });
  const rm = fs.rm;
  let paused = false;
  const removal = t.mock.method(fs, 'rm', async (file, ...args) => {
    if (!paused && file === checkpoint) {
      paused = true;
      reachedCheckpoint();
      await resumeSync;
    }
    return rm(file, ...args);
  });
  syncBuiltinESMExports();
  const firstSync = syncVault(options);
  try {
    await Promise.race([checkpointReached, firstSync]);
    assert.equal(paused, true);
    await assert.rejects(syncVault(options), /Another SkillSync sync is already running/);
    await syncVault({ ...options, vaultPath: linked });
    await fs.lstat(checkpoint);
  } finally {
    resume();
    await firstSync.finally(() => {
      removal.mock.restore();
      syncBuiltinESMExports();
    });
  }
  await assert.rejects(fs.lstat(checkpoint), { code: 'ENOENT' });
  await syncVault(options);
});

test('a failed pull cannot create a recovery checkpoint that blocks a repaired vault', async (t) => {
  const { root, vaultPath } = await fixture(t);
  const options = { vaultPath, pushChanges: false };
  const unsupported = path.join(vaultPath, 'skills', 'constructor');
  await fs.mkdir(unsupported);
  await fs.writeFile(path.join(unsupported, 'notes.md'), 'Local notes\n');
  await git(['remote', 'set-url', 'origin', path.join(root, 'missing')], vaultPath);
  await assert.rejects(syncVault(options), /git pull --rebase --autostash failed/);
  assert.equal(await fs.readFile(path.join(unsupported, 'notes.md'), 'utf8'), 'Local notes\n');

  await fs.rename(unsupported, path.join(root, 'notes'));
  await git(['remote', 'set-url', 'origin', path.join(root, 'remote')], vaultPath);
  await syncVault(options);
  assert.equal(await fs.readFile(path.join(root, 'notes', 'notes.md'), 'utf8'), 'Local notes\n');
});
