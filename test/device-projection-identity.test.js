import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { writeNamedSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import {
  addTarget,
  applyLinks,
  initializeLocalPathState,
  inspectTargets,
  installSkill,
  listUnusedSkills,
  loadDevice,
  scanTargets,
  uninstallSkill,
} from '../src/core/device.js';
import { addSkillToVault, loadRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function renamedSkillVault(t) {
  const root = await tempDir(t, 'skillsync-projection-identity-');
  const vaultPath = path.join(root, 'vault');
  const sourcePath = path.join(root, 'original');
  await writeNamedSkill(sourcePath, 'original');
  await addSkillToVault({ vaultPath, sourcePath, name: 'renamed' });
  return { root, vaultPath };
}

for (const mode of ['symlink', 'copy']) {
  test(`renamed ${mode} projections protect the canonical skill until remote removal is reported`, async (t) => {
    const { root, vaultPath } = await renamedSkillVault(t);
    const targetPath = path.join(root, 'remote');
    const options = { vaultPath, deviceId: 'remote' };
    await addTarget({ ...options, name: 'codex', targetPath, mode });
    await installSkill({ ...options, skillName: 'renamed', targets: ['codex'] });
    await applyLinks(options);
    const detected = await scanTargets(options);

    assert.deepEqual(detected.detected.codex, [
      { name: 'renamed', path: 'renamed', in_vault: true },
    ]);
    assert.deepEqual((await loadDevice(vaultPath, 'remote')).detected.codex, [
      { name: 'renamed', in_vault: true },
    ]);
    assert.deepEqual((await inspectTargets(options)).skills, [{
      name: 'renamed', target: 'codex', path: 'renamed', in_vault: true, managed: true, new: false,
    }]);
    await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
    await initializeLocalPathState({ vaultPath, deviceId: 'controller' });
    await uninstallSkill({ ...options, skillName: 'renamed' });

    assert.deepEqual(await listUnusedSkills(vaultPath), []);
    const controllerSync = await syncVault({ vaultPath, deviceId: 'controller', pushChanges: false });
    assert.deepEqual(controllerSync.prunedSkills, []);
    assert.ok((await loadRegistry(vaultPath)).skills.renamed);
    assert.match(await readFile(path.join(targetPath, 'renamed', 'SKILL.md'), 'utf8'), /name: original/);

    const remoteSync = await syncVault({ ...options, pushChanges: false });
    assert.deepEqual(remoteSync.autoImported, []);
    assert.deepEqual(remoteSync.prunedSkills, ['renamed']);
    assert.equal((await loadRegistry(vaultPath)).skills.renamed, undefined);
    await assert.rejects(() => lstat(path.join(targetPath, 'renamed')), { code: 'ENOENT' });
  });
}

test('scans resolve vault identity through aliased vault and scan roots', async (t) => {
  const { root, vaultPath: canonicalVault } = await renamedSkillVault(t);
  const vaultPath = path.join(root, 'vault-alias');
  const targetPath = path.join(root, 'target');
  await symlink(canonicalVault, vaultPath, 'dir');
  await mkdir(targetPath);
  await symlink(path.join(canonicalVault, 'skills'), path.join(targetPath, 'linked-skills'), 'dir');
  await symlink(path.join(canonicalVault, 'skills', 'renamed'), path.join(targetPath, 'alternate'), 'dir');
  const options = { vaultPath, deviceId: 'local' };
  await addTarget({ ...options, name: 'codex', targetPath });

  assert.deepEqual((await scanTargets(options)).detected.codex, [
    { name: 'renamed', path: 'alternate', in_vault: true },
    { name: 'renamed', path: 'linked-skills/renamed', in_vault: true },
  ]);
});

test('a shared scan only marks a direct shortcut under its own install folder as managed', async (t) => {
  const { root, vaultPath } = await renamedSkillVault(t);
  const options = { vaultPath, deviceId: 'local' };
  const scanPath = path.join(root, 'scan');
  const destination = path.join(vaultPath, 'skills', 'renamed');
  const alias = path.join(root, 'alias');
  await symlink(destination, alias, 'dir');
  for (const name of ['left', 'right']) {
    const targetPath = path.join(scanPath, name);
    await mkdir(targetPath, { recursive: true });
    const source = name === 'left' ? destination : alias;
    await symlink(path.relative(targetPath, source), path.join(targetPath, 'renamed'), 'dir');
    await addTarget({ ...options, name, targetPath, scanPath });
  }

  const { skills } = await inspectTargets(options);
  assert.deepEqual(skills.map(({ target, path, managed }) => [target, path, managed]), [
    ['left', 'left/renamed', true],
    ['left', 'right/renamed', false],
    ['right', 'left/renamed', false],
    ['right', 'right/renamed', false],
  ]);
});

test('scans keep frontmatter names for unmanaged paths with unrelated markers or links', async (t) => {
  const { root, vaultPath } = await renamedSkillVault(t);
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local' };
  await addTarget({ ...options, name: 'codex', targetPath });
  const markers = {
    foreign: { skill: 'foreign', vault: path.join(root, 'another-vault') },
    mismatch: { skill: 'renamed', vault: vaultPath },
    malformed: '{',
  };
  const expected = [];
  for (const [folder, marker] of Object.entries(markers)) {
    const directory = path.join(targetPath, folder);
    await writeNamedSkill(directory, `${folder}-name`);
    await writeFile(path.join(directory, '.skillsync-owned.json'), typeof marker === 'string' ? marker : JSON.stringify(marker));
    expected.push({ name: `${folder}-name`, path: folder, in_vault: false });
  }
  const markerSource = path.join(root, 'marker.json');
  await writeFile(markerSource, JSON.stringify({ skill: 'linked-marker', vault: vaultPath }));
  await writeNamedSkill(path.join(targetPath, 'linked-marker'), 'linked-marker-name');
  await symlink(markerSource, path.join(targetPath, 'linked-marker', '.skillsync-owned.json'));
  expected.push({ name: 'linked-marker-name', path: 'linked-marker', in_vault: false });

  const linkedSources = {
    external: path.join(root, 'external'),
    nested: path.join(vaultPath, 'skills', 'renamed', 'nested'),
    sibling: path.join(vaultPath, 'skills-extra', 'sibling'),
  };
  for (const [folder, source] of Object.entries(linkedSources)) {
    await writeNamedSkill(source, `${folder}-name`);
    // A matching marker reached through an unrelated symlink does not establish copy ownership.
    await writeFile(path.join(source, '.skillsync-owned.json'), JSON.stringify({ skill: folder, vault: vaultPath }));
    await symlink(source, path.join(targetPath, folder), 'dir');
    expected.push({ name: `${folder}-name`, path: folder, in_vault: false });
  }

  assert.deepEqual((await scanTargets(options)).detected.codex, expected.sort((a, b) => a.name.localeCompare(b.name)));
});
