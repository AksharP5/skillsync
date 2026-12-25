import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { addSkillToVault, ensureVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

test('a skill whose SKILL.md Git ignores is never published to other devices', async (t) => {
  const root = await tempDir(t, 'skillsync-ignored-manifest-');
  const [vaultPath, remote, other] = ['vault', 'remote.git', 'other'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);
  const published = () => git(['rev-parse', 'main'], remote).then(({ stdout }) => stdout);
  const before = await published();

  const exclude = path.join(vaultPath, '.git', 'info', 'exclude');
  await writeFile(exclude, '/skills/note/SKILL.md\n');
  const sourcePath = await makeSkill(root, 'note', '# Note\n');
  await writeFile(path.join(root, 'note', 'helper.txt'), 'helper\n');
  await addSkillToVault({ vaultPath, sourcePath });
  await assert.rejects(syncVault({ vaultPath }), /Git ignores skills\/note\/SKILL\.md.*git check-ignore -v/);
  assert.equal(await published(), before);

  await writeFile(exclude, '');
  assert.equal((await syncVault({ vaultPath })).pushed, true);
  await syncVault({ vaultPath: other });
  assert.equal(await readFile(path.join(other, 'skills', 'note', 'SKILL.md'), 'utf8'), '# Note\n');
});
