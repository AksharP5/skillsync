import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import { git, run } from '../src/core/git.js';

test('checking unpushed commits finds a secret inside a large file without loading the file', async (t) => {
  const root = await tempDir(t, 'skillsync-history-memory-');
  const vaultPath = path.join(root, 'vault');
  await initGitVault(vaultPath, path.join(root, 'remote.git'));
  // One line, so the check cannot rely on line breaks to stay small.
  const token = ` ghp_${'a'.repeat(30)} `;
  await writeFile(path.join(vaultPath, 'asset.bin'), 'x'.repeat(24 * 1024 * 1024) + token + 'y'.repeat(1024 * 1024));
  await git(['add', '--', 'asset.bin'], vaultPath);
  await git(['commit', '--quiet', '-m', 'asset'], vaultPath);
  const checkModule = new URL('../src/core/check.js', import.meta.url).href;
  await assert.rejects(run(process.execPath, [
    '--max-old-space-size=32', '--input-type=module', '--eval',
    `const { checkPendingGitHistory } = await import(${JSON.stringify(checkModule)});
     await checkPendingGitHistory(${JSON.stringify(vaultPath)});`,
  ]), /Possible GitHub token in an unpushed commit: asset\.bin/);
});
