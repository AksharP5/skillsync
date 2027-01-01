import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, open, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { assertPushableFiles, git } from '../src/core/git.js';
import { addSkillToVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function setup(t) {
  const root = await tempDir(t, 'skillsync-large-files-');
  const [vaultPath, remote] = ['vault', 'remote.git'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  const { targetPath, options } = await seedAssignedTarget(root, { skills: { alpha: '# alpha\n' } });
  await syncVault({ ...options, pull: false, pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');
  const files = async () => (await git(['ls-tree', '-r', '--name-only', 'main'], remote)).stdout;
  return { root, vaultPath, targetPath, options, files };
}

async function writeLargeFile(file) {
  const handle = await open(file, 'w');
  await handle.truncate(101 * 1024 * 1024);
  await handle.close();
}

test('a new skill with a file GitHub rejects is skipped while other skills sync', async (t) => {
  const { targetPath, options, files } = await setup(t);
  await makeSkill(targetPath, 'good');
  await writeLargeFile(path.join(await makeSkill(targetPath, 'heavy'), 'model.bin'));

  const { pushed, autoImportConflicts: [{ name, reason }, ...others] } = await syncVault(options);
  assert.equal(pushed, true);
  assert.equal(name, 'heavy');
  assert.match(reason, /100 MB.*model\.bin \(101\.0 MB\)/s);
  assert.deepEqual(others, []);
  assert.match(await files(), /skills\/good\/SKILL\.md/);
  assert.doesNotMatch(await files(), /heavy/);
});

test('removing a large file from a vault skill is enough to sync again', async (t) => {
  const { vaultPath, options, files } = await setup(t);
  const model = path.join(vaultPath, 'skills', 'alpha', 'model.bin');
  const before = (await git(['rev-parse', 'HEAD'], vaultPath)).stdout;
  await writeLargeFile(model);
  await assert.rejects(syncVault(options), /100 MB.*skills\/alpha\/model\.bin \(101\.0 MB\)/s);
  assert.equal((await git(['rev-parse', 'HEAD'], vaultPath)).stdout, before);

  await rm(model);
  await writeFile(path.join(vaultPath, 'skills', 'alpha', 'notes.md'), 'small\n');
  assert.equal((await syncVault(options)).pushed, true);
  assert.match(await files(), /skills\/alpha\/notes\.md/);
});

test('large files that Git ignores or stores elsewhere do not stop a skill', async (t) => {
  const { root, vaultPath, options, files } = await setup(t);
  await git(['config', 'filter.lfs.clean', 'head -c 9'], vaultPath);
  await git(['config', 'filter.lfs.smudge', 'cat'], vaultPath);
  const source = await makeSkill(path.join(root, 'source'), 'heavy');
  await writeFile(path.join(source, '.gitignore'), 'cache.bin\n');
  await writeFile(path.join(source, '.gitattributes'), 'model.bin filter=lfs\n');
  await writeLargeFile(path.join(source, 'cache.bin'));
  await writeLargeFile(path.join(source, 'model.bin'));

  await addSkillToVault({ vaultPath, sourcePath: source });
  assert.equal((await syncVault(options)).pushed, true);
  assert.match(await files(), /skills\/heavy\/model\.bin/);
  assert.doesNotMatch(await files(), /cache\.bin/);
});

test('a skill folder replaced by a file or a link still syncs', async (t) => {
  const { vaultPath, options, files } = await setup(t);
  const skill = path.join(vaultPath, 'skills', 'alpha');
  for (const name of ['notes', 'refs']) {
    await mkdir(path.join(skill, name));
    await writeFile(path.join(skill, name, 'page.md'), 'page\n');
  }
  await syncVault(options);
  assert.match(await files(), /alpha\/notes\/page\.md/);

  for (const name of ['notes', 'refs']) await rm(path.join(skill, name), { recursive: true });
  await writeFile(path.join(skill, 'notes'), 'one file now\n');
  await symlink('refs', path.join(skill, 'refs'));
  await assertPushableFiles(vaultPath);
  await rm(path.join(skill, 'refs'));

  assert.equal((await syncVault(options)).pushed, true);
  assert.match(await files(), /alpha\/notes$/m);
});
