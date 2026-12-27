import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, initializeLocalPathState, installSkill, loadDevice } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { ensureVault, loadRegistry, rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

test('cleanup restores exactly the swept skills another device assigns or detects before the push', async (t) => {
  const root = await tempDir(t, 'skillsync-cleanup-race-');
  const remote = path.join(root, 'remote.git');
  const cleaner = path.join(root, 'cleaner');
  const assigner = path.join(root, 'assigner');
  const target = path.join(root, 'assigner-codex');
  const scanPath = path.join(root, 'assigner-scan');
  const cases = [];
  for (const named of [false, true]) for (const global of [false, true]) for (const detected of [false, true]) {
    const targets = [...(named ? ['codex'] : []), ...(global ? ['global'] : [])];
    const name = [...targets, ...(detected ? ['detected'] : [])].join('-') || 'unused';
    cases.push({ name, targets, detected });
  }
  if (process.platform !== 'win32') {
    // Git must treat each name literally, including the wildcard and newline.
    cases.push(
      { name: 'team[1]*', targets: ['global'], detected: false },
      { name: 'team1', targets: [], detected: false },
      { name: 'two\nlines', targets: ['global'], detected: false },
    );
  }
  const referenced = cases.filter(({ targets, detected }) => targets.length || detected).map(({ name }) => name).sort();
  await git(['init', '--bare', '--quiet', '--initial-branch=main', remote]);
  await git(['clone', '--quiet', remote, cleaner]);
  await git(['checkout', '-q', '-b', 'main'], cleaner);
  await ensureVault(cleaner);
  for (const { name } of cases) {
    const directory = path.join(cleaner, 'skills', name);
    await mkdir(directory);
    await writeFile(path.join(directory, 'SKILL.md'), `# Canonical ${name}\n`);
  }
  await rebuildRegistry(cleaner);
  await initializeLocalPathState({ vaultPath: cleaner, deviceId: 'cleaner' });
  await git(['add', '-A'], cleaner);
  await git(['commit', '-qm', 'initial vault'], cleaner);
  await git(['push', '-qu', 'origin', 'main'], cleaner);
  await git(['clone', '--quiet', remote, assigner]);
  await initializeLocalPathState({ vaultPath: assigner, deviceId: 'assigner' });
  await addTarget({ vaultPath: assigner, deviceId: 'assigner', name: 'codex', targetPath: target, scanPath, autoImport: false });
  await syncVault({ vaultPath: assigner, deviceId: 'assigner' });
  await syncVault({ vaultPath: cleaner, deviceId: 'cleaner' });

  // Hold the deletion commit locally until the other clone has pushed fresh references.
  await setVaultPolicy({ vaultPath: cleaner, name: 'delete_unassigned_skills', enabled: true });
  const swept = await syncVault({ vaultPath: cleaner, deviceId: 'cleaner', pushChanges: false });
  assert.deepEqual(swept.prunedSkills.toSorted(), cases.map(({ name }) => name).sort());
  for (const { name, targets, detected } of cases) {
    if (targets.length) await installSkill({ vaultPath: assigner, deviceId: 'assigner', skillName: name, targets });
    if (detected) {
      const directory = path.join(scanPath, name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'SKILL.md'), '# Local observation\n');
    }
  }
  await syncVault({ vaultPath: assigner, deviceId: 'assigner' });

  const result = await syncVault({ vaultPath: cleaner, deviceId: 'cleaner', pull: false });

  assert.equal(result.pushed, true);
  assert.deepEqual((await readdir(path.join(cleaner, 'skills'))).sort(), referenced);
  await syncVault({ vaultPath: assigner, deviceId: 'assigner' });
  assert.deepEqual(Object.keys((await loadRegistry(assigner)).skills).sort(), referenced);
  assert.deepEqual(result.restoredSkills.toSorted(), referenced);
  for (const name of referenced) {
    assert.equal(await readFile(path.join(assigner, 'skills', name, 'SKILL.md'), 'utf8'), `# Canonical ${name}\n`);
  }
  const device = await loadDevice(assigner, 'assigner');
  for (const { name, targets } of cases) {
    assert.equal(device.global_installed.includes(name), targets.includes('global'), name);
    assert.deepEqual(device.installed[name] ?? [], targets.filter((target) => target !== 'global'), name);
    if (targets.includes('codex')) assert.equal((await lstat(path.join(target, name))).isSymbolicLink(), true);
  }
});
