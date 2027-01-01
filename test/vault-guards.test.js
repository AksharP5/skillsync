import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { makeSkill } from '../test-support/skill.js';
import { git } from '../src/core/git.js';
import { addSkillToVault, deleteSkillFromVault, rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function fixture(t) {
  const root = await tempDir(t, 'skillsync-vault-guards-');
  const vaultPath = path.join(root, 'vault');
  await makeSkill(path.join(vaultPath, 'skills'), 'alpha', '# alpha\n');
  await git(['init', '--quiet', vaultPath]);
  await rebuildRegistry(vaultPath);
  const sourcePath = path.join(root, 'source', 'bravo');
  await makeSkill(path.dirname(sourcePath), 'bravo', '# bravo\n');
  return { root, vaultPath, sourcePath };
}

test('deleting a name that is not a skill leaves the vault\'s own files alone', async (t) => {
  const { vaultPath } = await fixture(t);
  const ignore = path.join(vaultPath, 'skills', '.gitignore');
  await writeFile(ignore, 'secrets.env\n');
  assert.equal(await deleteSkillFromVault({ vaultPath, skillName: '.gitignore' }), false);
  assert.equal(await readFile(ignore, 'utf8'), 'secrets.env\n');
});

test('a linked skills folder cannot make the vault change files outside it', async (t) => {
  const { root, vaultPath, sourcePath } = await fixture(t);
  const outside = path.join(root, 'outside');
  await rename(path.join(vaultPath, 'skills'), outside);
  await symlink(outside, path.join(vaultPath, 'skills'));
  await makeSkill(outside, 'bravo', '# my own bravo\n');

  await assert.rejects(addSkillToVault({ vaultPath, sourcePath, overwrite: true }), /skills is a link/);
  await assert.rejects(deleteSkillFromVault({ vaultPath, skillName: 'alpha' }), /skills is a link/);
  assert.equal(await readFile(path.join(outside, 'bravo', 'SKILL.md'), 'utf8'), '# my own bravo\n');
  assert.deepEqual((await readdir(outside)).sort(), ['alpha', 'bravo']);
});

test('a skill cannot be named .git, which would hide it from every other device', async (t) => {
  const { vaultPath, sourcePath } = await fixture(t);
  await assert.rejects(addSkillToVault({ vaultPath, sourcePath, name: '.git' }), /Git cannot store a skill named \.git/);
  assert.deepEqual(await readdir(path.join(vaultPath, 'skills')), ['alpha']);
});

test('a failed import leaves nothing staged for the next commit', async (t) => {
  const { vaultPath, sourcePath } = await fixture(t);
  await writeFile(path.join(sourcePath, '.gitignore'), 'build.txt\n');
  await writeFile(path.join(sourcePath, 'build.txt'), 'committed on purpose\n');
  await git(['init', '--quiet', sourcePath]);
  await git(['add', '--force', 'build.txt'], sourcePath);
  const registryPath = path.join(vaultPath, 'registry.json');
  await rm(registryPath);
  await mkdir(registryPath);

  await assert.rejects(addSkillToVault({ vaultPath, sourcePath }));
  assert.equal((await git(['ls-files'], vaultPath)).stdout, '');
});

test('sync says which branch or file stops it and works again once that is fixed', async (t) => {
  const root = await tempDir(t, 'skillsync-vault-guards-');
  const [vaultPath, remote] = ['vault', 'remote.git'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  const { options } = await seedAssignedTarget(root, { skills: { alpha: '# alpha\n' } });
  await syncVault({ ...options, pull: false, pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');

  for (const [change, message] of [
    [['switch', '--quiet', '--detach'], /is not on a branch.*git switch main/],
    [['switch', '--quiet', '--create', 'work'], /Branch work in .* does not follow a branch on GitHub/],
  ]) {
    await git(change, vaultPath);
    // The second sync stops at a different step, because the first one left work to finish.
    for (let attempt = 0; attempt < 2; attempt += 1) await assert.rejects(syncVault(options), message);
    await git(['switch', '--quiet', 'main'], vaultPath);
    await syncVault(options);
  }

  const localState = path.join(vaultPath, '.git/skillsync/local/devices/local.json');
  const saved = await readFile(localState);
  await writeFile(localState, '');
  await assert.rejects(syncVault(options), (error) => error.message.startsWith(`${localState} is damaged`));
  await writeFile(localState, saved);
  await syncVault(options);
});
