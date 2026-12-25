import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git } from '../src/core/git.js';
import { syncVault } from '../src/core/sync.js';

for (const unpushed of [false, true]) {
  test(`a local edit that conflicts with a pull stays as it was${unpushed ? ' beside an unpushed commit' : ''}`, async (t) => {
    const root = await tempDir(t, 'skillsync-autostash-conflict-');
    const [vaultPath, remote, other] = ['vault', 'remote.git', 'other'].map((name) => path.join(root, name));
    await initGitVault(vaultPath, remote);
    const { targetPath, options } = await seedAssignedTarget(root, {
      autoImport: false, skills: { alpha: '# alpha\n', beta: '# beta\n' },
    });
    await syncVault({ ...options, pull: false, pushChanges: false });
    await publishGitVault(vaultPath, remote, 'seed');
    await git(['clone', '--quiet', remote, other]);
    const skill = (vault, name) => path.join(vault, 'skills', name, 'SKILL.md');

    await writeFile(path.join(vaultPath, 'notes.md'), 'stashed by the user\n');
    await git(['stash', 'push', '--quiet', '--include-untracked', '-m', 'mine'], vaultPath);
    await writeFile(skill(other, 'alpha'), '# alpha from the other device\n');
    await syncVault({ vaultPath: other });

    if (unpushed) {
      await writeFile(path.join(vaultPath, 'mine.md'), 'committed here\n');
      await git(['add', '--', 'mine.md'], vaultPath);
      await git(['commit', '--quiet', '-m', 'unpushed'], vaultPath);
    }
    await writeFile(skill(vaultPath, 'alpha'), '# alpha staged here\n');
    await git(['add', '--', 'skills/alpha'], vaultPath);
    await writeFile(skill(vaultPath, 'alpha'), '# alpha edited here\n');
    await writeFile(skill(vaultPath, 'beta'), '# beta edited here\n');
    await writeFile(path.join(vaultPath, 'new.md'), 'untracked\n');
    const state = async () => ({
      head: (await git(['rev-parse', 'HEAD'], vaultPath)).stdout,
      status: (await git(['status', '--porcelain'], vaultPath)).stdout,
      staged: (await git(['show', ':skills/alpha/SKILL.md'], vaultPath)).stdout,
      stashes: (await git(['stash', 'list', '--format=%gs'], vaultPath)).stdout,
      live: await readFile(path.join(targetPath, 'alpha', 'SKILL.md'), 'utf8'),
      beta: await readFile(skill(vaultPath, 'beta'), 'utf8'),
      // Agents read these files live, so one that was replaced and put back could have shown conflict markers.
      written: unpushed || (await stat(skill(vaultPath, 'alpha'), { bigint: true })).ctimeNs,
    });
    const before = await state();
    // The service retries, so the edit must survive any number of attempts.
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(syncVault(options), /conflict with changes from another device: skills\/alpha\/SKILL\.md\. Your edits are still in place/);
      assert.deepEqual(await state(), before);
    }

    await git(['commit', '--quiet', '--all', '-m', 'mine'], vaultPath);
    await assert.rejects(git(['pull', '--rebase'], vaultPath));
    await writeFile(skill(vaultPath, 'alpha'), '# alpha from both\n');
    await git(['add', '--', 'skills/alpha'], vaultPath);
    await git(['-c', 'core.editor=true', 'rebase', '--continue'], vaultPath);
    assert.equal((await syncVault(options)).pushed, true);
    assert.equal((await git(['show', 'main:skills/alpha/SKILL.md'], remote)).stdout, '# alpha from both\n');
  });
}
