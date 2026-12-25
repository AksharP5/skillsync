import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { addSkillToVault, ensureVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

test('files a skill author committed despite .gitignore reach every device', async (t) => {
  const root = await tempDir(t, 'skillsync-ignored-files-');
  const [vaultPath, remote, other, source] = ['vault', 'remote.git', 'other', 'source'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', remote, other]);

  const sourcePath = await makeSkill(source, 'captions', '# Captions\n');
  await mkdir(path.join(sourcePath, 'fixtures'));
  await writeFile(path.join(sourcePath, '.gitignore'), 'transcript*.json\n');
  await writeFile(path.join(sourcePath, 'fixtures', 'transcript [1].json'), '{"committed":true}\n');
  await git(['init', '--quiet', source]);
  await git(['add', '--force', '.'], source);
  await writeFile(path.join(sourcePath, 'transcript-local.json'), '{"scratch":true}\n');

  const syncBoth = async () => {
    await syncVault({ vaultPath });
    await syncVault({ vaultPath: other });
  };
  const received = (...file) => readFile(path.join(other, 'skills', 'captions', ...file), 'utf8');

  await addSkillToVault({ vaultPath, sourcePath });
  await syncBoth();
  assert.equal(await received('fixtures', 'transcript [1].json'), '{"committed":true}\n');
  await assert.rejects(received('transcript-local.json'), { code: 'ENOENT' });

  // A vault that an earlier release filled is missing the file. Adding the skill again completes it.
  await git(['rm', '-r', '--quiet', '--cached', '--', 'skills/captions/fixtures'], vaultPath);
  await syncBoth();
  await assert.rejects(received('fixtures', 'transcript [1].json'), { code: 'ENOENT' });
  assert.equal((await addSkillToVault({ vaultPath, sourcePath })).status, 'identical');
  await syncBoth();
  assert.equal(await received('fixtures', 'transcript [1].json'), '{"committed":true}\n');
});
