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
import { ensureVault } from '../src/core/registry.js';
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
    await initGitVault(vaultPath, remote);
    await ensureVault(vaultPath);
    await writeFile(path.join(vaultPath, '.gitattributes'), '* text=auto\n');
    await writeFile(path.join(vaultPath, '.gitignore'), '*.log\n');
    await publishGitVault(vaultPath, remote, 'seed');
    const skill = await makeSkill(path.join(vaultPath, 'skills'), 'demo');
    await writeFile(path.join(skill, fileName), content);
    await writeFile(path.join(skill, 'debug.log'), 'only here\n');
    await syncVault(laptop);
    await git(['clone', '--quiet', remote, other]);
    await syncVault(desktop);
    await syncVault(laptop);

    const head = () => git(['rev-parse', 'main'], remote).then(({ stdout }) => stdout);
    const registeredHash = async () => (
      JSON.parse(await readFile(path.join(other, 'registry.json'), 'utf8')).skills.demo.hash
    );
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
  });
}
