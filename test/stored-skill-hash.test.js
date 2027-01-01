import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { checkVault } from '../src/core/check.js';
import { git } from '../src/core/git.js';
import { addSkillToVault, ensureVault } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

const windowsText = 'one\r\ntwo\r\n';

// Git on macOS commits the decomposed name composed. Elsewhere both devices keep the same spelling.
for (const [difference, fileName, content] of [
  ['line endings', 'notes.md', windowsText],
  ['file name spelling', 're\u0301sume\u0301.md', 'one\n'],
]) {
  test(`devices stop syncing once they agree, even when Git changes ${difference}`, async (t) => {
    const root = await tempDir(t, 'skillsync-stored-hash-');
    const [remote, vaultPath, other] = ['remote.git', 'vault', 'other'].map((name) => path.join(root, name));
    const laptop = { vaultPath, deviceId: 'laptop' };
    const desktop = { vaultPath: other, deviceId: 'desktop' };
    const registeredHash = async () => (
      JSON.parse(await readFile(path.join(other, 'registry.json'), 'utf8')).skills.demo.hash
    );
    await initGitVault(vaultPath, remote);
    await ensureVault(vaultPath);
    await writeFile(path.join(vaultPath, '.gitattributes'), '* text=auto\n');
    await writeFile(path.join(vaultPath, '.gitignore'), '*.log\n');
    await publishGitVault(vaultPath, remote, 'seed');
    const source = await makeSkill(path.join(root, 'source'), 'demo');
    await writeFile(path.join(source, fileName), content);
    const { path: skill } = await addSkillToVault({ vaultPath, sourcePath: source });
    await writeFile(path.join(skill, 'debug.log'), 'only here\n');
    await syncVault(laptop);
    await git(['clone', '--quiet', remote, other]);
    const registered = await registeredHash();
    await syncVault(desktop);
    assert.equal(await registeredHash(), registered, 'The second device had to correct a new skill');
    await syncVault(laptop);

    const head = () => git(['rev-parse', 'main'], remote).then(({ stdout }) => stdout);
    const settled = await head();
    for (const device of [desktop, laptop, desktop]) {
      assert.equal((await syncVault(device)).committed, false);
      await checkVault(device.vaultPath);
    }
    assert.equal(await head(), settled);

    const before = await registeredHash();
    await writeFile(path.join(skill, fileName), `${content}three\n`);
    await assert.rejects(checkVault(vaultPath), /Registry hash is stale: demo/);
    await syncVault(laptop);
    await syncVault(desktop);
    assert.notEqual(await registeredHash(), before);
    assert.equal((await syncVault(laptop)).committed, false);

    await writeFile(path.join(source, fileName), `${content}replaced\n`);
    await addSkillToVault({ vaultPath, sourcePath: source, overwrite: true });
    await syncVault(laptop);
    assert.equal((await syncVault(desktop)).committed, false, 'The second device had to correct a replaced skill');
  });
}

test('checking and syncing edits leaves the vault index readable and stores no rejected files', async (t) => {
  const root = await tempDir(t, 'skillsync-private-index-');
  const [remote, vaultPath] = ['remote.git', 'vault'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await git(['config', 'core.splitIndex', 'true'], vaultPath);
  await git(['config', 'splitIndex.sharedIndexExpire', 'now'], vaultPath);
  await ensureVault(vaultPath);
  const skill = await makeSkill(path.join(vaultPath, 'skills'), 'demo');
  await publishGitVault(vaultPath, remote, 'seed');
  for (const text of ['first\n', 'second\n']) {
    await writeFile(path.join(skill, 'notes.md'), text);
    await syncVault({ vaultPath, deviceId: 'laptop' });
    assert.equal((await git(['status', '--porcelain'], vaultPath)).stdout, '');
  }

  const objects = () => git(['cat-file', '--batch-all-objects', '--batch-check'], vaultPath).then(({ stdout }) => stdout);
  const before = await objects();
  await writeFile(path.join(skill, 'notes.md'), 'not published\n');
  await assert.rejects(checkVault(vaultPath), /Registry hash is stale: demo/);
  assert.equal(await objects(), before);
});
