import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { makeSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, installSkill, uninstallSkill } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

for (const committed of [true, false]) {
  test(`sync merges assignments that two devices changed at once (${committed ? 'committed' : 'uncommitted'})`, async (t) => {
    const root = await tempDir(t, 'skillsync-assignment-conflict-');
    const [remote, vaultPath, other] = ['remote.git', 'vault', 'other'].map((name) => path.join(root, name));
    const laptop = { vaultPath, deviceId: 'laptop' };
    const fromDesktop = { vaultPath: other, deviceId: 'laptop' };
    const targets = { claude: path.join(root, 'claude'), codex: path.join(root, 'codex') };
    await initGitVault(vaultPath, remote);
    for (const name of ['kept', 'mine', 'removed-here', 'removed-there', 'theirs']) {
      await makeSkill(path.join(vaultPath, 'skills'), name);
    }
    await rebuildRegistry(vaultPath);
    for (const [name, targetPath] of Object.entries(targets)) await addTarget({ ...laptop, name, targetPath });
    for (const skillName of ['kept', 'removed-here', 'removed-there']) {
      await installSkill({ ...laptop, skillName, targets: ['claude'] });
    }
    await syncVault({ ...laptop, pull: false, pushChanges: false });
    await publishGitVault(vaultPath, remote, 'seed');
    await git(['clone', '--quiet', remote, other]);

    await installSkill({ ...fromDesktop, skillName: 'theirs', targets: ['claude'] });
    await installSkill({ ...fromDesktop, skillName: 'kept', targets: ['codex'] });
    await uninstallSkill({ ...fromDesktop, skillName: 'removed-there' });
    await git(['commit', '--quiet', '-am', 'desktop'], other);
    await git(['push', '--quiet'], other);

    await installSkill({ ...laptop, skillName: 'mine', targets: ['claude', 'codex'] });
    await uninstallSkill({ ...laptop, skillName: 'removed-here' });
    if (committed) await git(['commit', '--quiet', '-am', 'laptop'], vaultPath);

    assert.equal((await syncVault(laptop)).pushed, true);
    assert.deepEqual((await readdir(targets.claude)).sort(), ['kept', 'mine', 'theirs']);
    assert.deepEqual((await readdir(targets.codex)).sort(), ['kept', 'mine']);

    await git(['pull', '--quiet'], other);
    const [desired, reported] = await Promise.all(['devices', 'state'].map(async (directory) => (
      JSON.parse(await readFile(path.join(other, directory, 'laptop.json'), 'utf8')))));
    assert.deepEqual(desired.installed, {
      kept: ['claude', 'codex'], mine: ['claude', 'codex'], theirs: ['claude'],
    });
    assert.equal(reported.applied_generation, desired.generation);
  });
}
