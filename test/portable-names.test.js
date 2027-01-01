import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { checkVault } from '../src/core/check.js';
import { exists } from '../src/core/fs.js';
import { git } from '../src/core/git.js';
import { ensureVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function twoDevices(t, skillName) {
  const root = await tempDir(t, 'skillsync-names-');
  const [remote, vaultPath, other] = ['remote.git', 'vault', 'other'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await writeFile(path.join(vaultPath, '.gitignore'), '*.log\n');
  const skill = await makeSkill(path.join(vaultPath, 'skills'), skillName);
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);
  const laptop = { vaultPath, deviceId: 'laptop' };
  const desktop = { vaultPath: other, deviceId: 'desktop' };
  for (const device of [laptop, desktop, laptop]) await syncVault(device);
  return { desktop, laptop, skill, head: () => git(['rev-parse', 'main'], remote).then(({ stdout }) => stdout) };
}

// A Mac finds the folder under both names. Linux sees a deleted skill and a new one.
for (const [difference, before, after] of [
  ['capitals', 'Demo', 'demo'],
  ['accents', 'caf\u00e9', 'cafe\u0301'],
]) {
  test(`devices stop syncing after a skill folder is renamed by ${difference} alone`, async (t) => {
    const { desktop, laptop, skill, head } = await twoDevices(t, before);
    await rename(skill, path.join(laptop.vaultPath, 'skills', after));
    await writeFile(path.join(laptop.vaultPath, 'skills', after, 'notes.md'), 'edited with the rename\n');
    for (const device of [laptop, desktop, laptop, desktop]) await syncVault(device);

    const settled = await head();
    for (const device of [laptop, desktop]) {
      assert.equal((await syncVault(device)).committed, false);
      await checkVault(device.vaultPath);
      const [folder, ...others] = await readdir(path.join(device.vaultPath, 'skills'));
      assert.deepEqual(others, []);
      assert.equal(
        await readFile(path.join(device.vaultPath, 'skills', folder, 'notes.md'), 'utf8'),
        'edited with the rename\n',
      );
    }
    assert.equal(await head(), settled);
  });
}

test('sync holds back new files that a Mac would merge into one', async (t) => {
  const { desktop, laptop, skill, head } = await twoDevices(t, 'demo');
  await writeFile(path.join(skill, 'Notes.md'), 'upper\n');
  if (await exists(path.join(skill, 'notes.md'))) return t.skip('This disk ignores capitals');
  await writeFile(path.join(skill, 'debug.log'), 'ignored\n');
  await writeFile(path.join(skill, 'Debug.log'), 'ignored\n');
  await syncVault(laptop);
  const published = await head();

  await writeFile(path.join(skill, 'notes.md'), 'lower\n');
  await assert.rejects(syncVault(laptop), /skills\/demo\/Notes\.md and skills\/demo\/notes\.md have the same name on a Mac/);
  assert.equal(await head(), published);
  await rm(path.join(skill, 'notes.md'));

  await mkdir(path.join(laptop.vaultPath, 'skills', 'Demo'));
  await writeFile(path.join(laptop.vaultPath, 'skills', 'Demo', 'SKILL.md'), '---\nname: Demo\ndescription: Other\n---\n');
  await assert.rejects(syncVault(laptop), /skills\/Demo and skills\/demo have the same name on a Mac/);
  await rename(path.join(laptop.vaultPath, 'skills', 'Demo'), path.join(laptop.vaultPath, 'skills', 'other'));
  assert.equal((await syncVault(laptop)).pushed, true);

  await syncVault(desktop);
  await writeFile(path.join(skill, 'README.md'), 'from the laptop\n');
  await syncVault(laptop);
  await writeFile(path.join(desktop.vaultPath, 'skills', 'demo', 'readme.md'), 'from the desktop\n');
  await assert.rejects(syncVault(desktop), /skills\/demo\/README\.md and skills\/demo\/readme\.md have the same name on a Mac/);
  await rename(path.join(desktop.vaultPath, 'skills', 'demo', 'readme.md'), path.join(desktop.vaultPath, 'skills', 'demo', 'desktop.md'));
  await syncVault(desktop);
  await syncVault(laptop);
  assert.equal(await readFile(path.join(skill, 'README.md'), 'utf8'), 'from the laptop\n');
  assert.equal(await readFile(path.join(skill, 'desktop.md'), 'utf8'), 'from the desktop\n');

  // Only the spelling that replaces a deleted one counts.
  await rename(path.join(skill, 'Notes.md'), path.join(skill, 'notes.md'));
  assert.equal((await syncVault(laptop)).pushed, true);
});

test('a Mac leaves its files alone when another device publishes names it cannot keep apart', async (t) => {
  const { desktop, laptop, skill, head } = await twoDevices(t, 'demo');
  await writeFile(path.join(skill, 'Notes.md'), 'upper\n');
  await syncVault(laptop);
  if (!await exists(path.join(skill, 'notes.md'))) return t.skip('This disk keeps both names');
  await syncVault(desktop);
  const notes = path.join(desktop.vaultPath, 'skills', 'demo', 'Notes.md');
  const publish = async (entry) => {
    await git(['update-index', '--add', '--remove', '--cacheinfo', entry], laptop.vaultPath);
    await git(['commit', '--quiet', '-m', 'from Linux'], laptop.vaultPath);
    await git(['push', '--quiet'], laptop.vaultPath);
  };
  await writeFile(path.join(laptop.vaultPath, 'lower.log'), 'lower\n');
  const { stdout: blob } = await git(['hash-object', '-w', 'lower.log'], laptop.vaultPath);
  await publish(`100644,${blob.trim()},skills/demo/notes.md`);
  await assert.rejects(syncVault(desktop), /Notes\.md and skills\/demo\/notes\.md have the same name on this disk/);
  assert.equal(await readFile(notes, 'utf8'), 'upper\n');
  // The laptop's disk now stands for a checkout that already merged both names.
  await assert.rejects(syncVault(laptop), /kept only one of them/);

  await git(['-c', 'core.ignorecase=false', 'rm', '--cached', '--quiet', 'skills/demo/notes.md'], laptop.vaultPath);
  await git(['commit', '--quiet', '-m', 'fixed on Linux'], laptop.vaultPath);
  await git(['push', '--quiet'], laptop.vaultPath);
  await syncVault(desktop);
  assert.equal(await readFile(notes, 'utf8'), 'upper\n');
  const settled = await head();
  assert.equal((await syncVault(desktop)).committed, false);
  assert.equal(await head(), settled);
});
