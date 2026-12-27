import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runCli, writeCliConfig } from '../test-support/cli.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { permissionsRequired, tempDir } from '../test-support/temp-dir.js';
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

for (const overwrite of [false, true]) {
  test(`failed ${overwrite ? 'overwrite' : 'identical repair'} preserves the index and working copy of ignored assets`, permissionsRequired, async (t) => {
    const root = await tempDir(t, 'skillsync-ignored-rollback-');
    const vaultPath = path.join(root, 'vault');
    const sourcePath = await makeSkill(root, 'demo');
    await writeFile(path.join(sourcePath, '.gitignore'), '*.txt\n');
    await writeFile(path.join(sourcePath, 'asset.txt'), 'original\n');
    await git(['init', '--quiet', vaultPath]);
    await addSkillToVault({ vaultPath, sourcePath });
    const asset = 'skills/demo/asset.txt';
    if (overwrite) {
      await writeFile(path.join(vaultPath, asset), 'staged\n');
      await git(['add', '--force', asset], vaultPath);
      await writeFile(path.join(vaultPath, asset), 'working copy\n');
      // One incoming file needs force-adding while the other already has a staged edit.
      await writeFile(path.join(sourcePath, 'second.txt'), 'incoming\n');
    }
    await git(['init', '--quiet', sourcePath]);
    await git(['add', '--force', '.'], sourcePath);
    await git(['commit', '-m', 'include ignored asset'], sourcePath);
    const registry = path.join(vaultPath, 'registry.json');
    await chmod(registry, 0o000);
    try {
      await assert.rejects(addSkillToVault({ vaultPath, sourcePath, overwrite }), { code: 'EACCES' });
    } finally {
      await chmod(registry, 0o600);
    }

    assert.equal((await git(['ls-files', '--', 'skills/demo'], vaultPath)).stdout, overwrite ? `${asset}\n` : '');
    if (overwrite) assert.equal((await git(['show', `:${asset}`], vaultPath)).stdout, 'staged\n');
    assert.equal(await readFile(path.join(vaultPath, asset), 'utf8'), overwrite ? 'working copy\n' : 'original\n');
  });
}

test('doctor names ignored skill files that stay on this device, but not files that tools regenerate', async (t) => {
  const home = await tempDir(t, 'skillsync-doctor-ignored-');
  const vaultPath = path.join(home, 'vault');
  await git(['init', '--quiet', vaultPath]);
  await ensureVault(vaultPath);
  await writeCliConfig(home, vaultPath, 'laptop');
  const skillPath = await makeSkill(path.join(home, 'source'), 'captions', '# Captions\n');
  await mkdir(path.join(skillPath, '__pycache__'));
  await writeFile(path.join(skillPath, '.gitignore'), '*.json\n__pycache__\n');
  await writeFile(path.join(skillPath, '__pycache__', 'run.pyc'), '');
  for (const name of ['a', 'b', 'c', 'd']) await writeFile(path.join(skillPath, `${name}.json`), '{}\n');
  await addSkillToVault({ vaultPath, sourcePath: skillPath });

  // Doctor's exit code also depends on gh, which this test does not control.
  const { stdout } = await runCli(home, ['doctor']).catch((error) => error);
  assert.deepEqual(stdout.split('\n').filter((line) => line.startsWith('- ')), [
    '- captions: Git ignores files that other devices will not get: a.json, b.json, c.json and 1 more',
  ]);
});
