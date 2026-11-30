import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadLocalDevice } from '../src/core/device.js';
import {
  disableGlobalInstructions,
  globalInstructionsVaultPath,
  importGlobalInstructionsProfile,
  selectGlobalInstructionsProfile,
} from '../src/core/instructions.js';

for (const failedAt of [0, 1, 2, 3]) {
  test(`disable preserves each active file after a profile switch stops at path ${failedAt}`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-instructions-recovery-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'workstation' };
    const directory = path.join(root, 'config');
    const alias = path.join(root, 'alias');
    await mkdir(directory);
    await symlink(directory, alias, 'dir');
    const paths = ['first.md', 'middle.md', 'last.md'].map(name => path.join(directory, name));
    const aliasedFirst = path.join(alias, 'first.md');
    await writeFile(paths[0], '# Original\n');
    await importGlobalInstructionsProfile({
      ...options, profile: 'original', sourcePath: paths[0], targetPaths: [...paths, aliasedFirst],
    });

    const brokenParent = path.join(root, 'broken-parent');
    await symlink(path.join(root, 'missing'), brokenParent, 'dir');
    await writeFile(globalInstructionsVaultPath(options.vaultPath, 'next'), '# Next\n');
    const targetPaths = [...paths];
    targetPaths.splice(failedAt, 0, path.join(brokenParent, 'AGENTS.md'));
    await assert.rejects(selectGlobalInstructionsProfile({
      ...options, profile: 'next', targetPaths: [...targetPaths, aliasedFirst],
    }), { code: 'ENOENT' });
    const device = await loadLocalDevice(options.vaultPath, options.deviceId);
    assert.equal(device.instructions.agents.applied_profile, 'original');
    const expected = paths.map((_, index) => index < failedAt ? '# Next\n' : '# Original\n');
    assert.deepEqual(await Promise.all(paths.map(file => readFile(file, 'utf8'))), expected);

    // A user may replace any managed link while the profile switch is pending.
    const edited = failedAt % paths.length;
    await unlink(paths[edited]);
    expected[edited] = '# Unmanaged replacement\n';
    await writeFile(paths[edited], expected[edited]);
    await disableGlobalInstructions(options);
    for (const [index, destination] of paths.entries()) {
      assert.equal((await lstat(destination)).isFile(), true);
      assert.equal(await readFile(destination, 'utf8'), expected[index]);
    }
    assert.equal(await readFile(aliasedFirst, 'utf8'), expected[0]);
    for (const profile of ['original', 'next']) {
      await assert.rejects(readFile(globalInstructionsVaultPath(options.vaultPath, profile)), { code: 'ENOENT' });
    }
  });
}
