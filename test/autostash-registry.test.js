import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, installSkill } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function writeSkill(root, name, content = `# ${name}\n`) {
  await mkdir(path.join(root, name), { recursive: true });
  await writeFile(path.join(root, name, 'SKILL.md'), content);
}

test('sync recovers when a failed sync and another device both add registry entries', async (t) => {
  const root = await tempDir(t, 'skillsync-autostash-');
  const [remote, vaultPath, other, targetPath] = ['remote.git', 'vault', 'other', 'target'].map((name) => path.join(root, name));
  const local = { vaultPath, deviceId: 'local' };
  await initGitVault(vaultPath, remote);
  await writeSkill(path.join(vaultPath, 'skills'), 'alpha');
  await rebuildRegistry(vaultPath);
  await addTarget({ ...local, name: 'agents', targetPath });
  await installSkill({ ...local, skillName: 'alpha', targets: ['agents'] });
  await syncVault({ ...local, pull: false, pushChanges: false });
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);

  const notes = path.join(vaultPath, 'notes.md');
  await writeFile(notes, 'stashed by the user\n');
  await git(['stash', 'push', '--quiet', '--include-untracked', '-m', 'mine'], vaultPath);

  // Another tool replaces a managed link, so sync stops after updating the registry for a new skill.
  await rm(path.join(targetPath, 'alpha'));
  await writeSkill(targetPath, 'alpha', '# Installed by another tool\n');
  await writeSkill(path.join(vaultPath, 'skills'), 'local-skill');
  await assert.rejects(syncVault(local), /Refusing to overwrite unmanaged target path/);
  const staged = path.join(vaultPath, 'staged.md');
  await writeFile(staged, 'only in the index\n');
  await git(['add', 'staged.md'], vaultPath);
  await writeFile(staged, 'in the working tree\n');
  await writeSkill(path.join(other, 'skills'), 'other-skill');
  await syncVault({ vaultPath: other });

  // The occupied path is still the only problem to report once both additions are pulled together.
  await assert.rejects(syncVault(local), /Refusing to overwrite unmanaged target path/);
  await rm(path.join(targetPath, 'alpha'), { recursive: true });
  assert.equal((await syncVault(local)).pushed, true);

  const published = JSON.parse((await git(['show', 'main:registry.json'], remote)).stdout);
  assert.deepEqual(Object.keys(published.skills), ['alpha', 'local-skill', 'other-skill']);
  assert.equal(await readFile(path.join(vaultPath, 'skills', 'other-skill', 'SKILL.md'), 'utf8'), '# other-skill\n');
  assert.equal((await git(['status', '--porcelain'], vaultPath)).stdout, '');
  // Git does not restore staged edits from its stash, so the only copy of this one must stay there.
  assert.match((await git(['stash', 'list', '--format=%gs'], vaultPath)).stdout, /^autostash\nOn main: mine\n$/);
  assert.equal((await git(['show', 'stash@{0}^2:staged.md'], vaultPath)).stdout, 'only in the index\n');
});
