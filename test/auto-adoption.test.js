import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedSharedPluginProfile } from '../test-support/plugin-profile.js';
import { writeNamedSkill } from '../test-support/skill.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, autoImportNewLocalSkills, loadLocalDevice, migrateLegacyLocalPathState, previewSkillSync, scanTargets } from '../src/core/device.js';
import { loadRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

for (const mode of ['symlink', 'copy']) {
  for (const aliasTarget of [false, true]) {
    test(`auto-adoption consolidates a ${mode} skill with an aliased ${aliasTarget ? 'target' : 'scan'} root`, async (t) => {
      const root = await tempDir(t, 'skillsync-adoption-alias-');
      const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
      const physical = path.join(root, 'physical', 'skills');
      const alias = path.join(root, 'alias', 'skills');
      await writeNamedSkill(path.join(physical, 'existing'), 'existing');
      await symlink(path.dirname(physical), path.dirname(alias), 'dir');
      const targetPath = aliasTarget ? alias : physical;
      const scanPath = aliasTarget ? physical : alias;
      await addTarget({ ...options, name: 'codex', targetPath, scanPath, mode });
      await scanTargets(options);
      await writeNamedSkill(path.join(physical, 'demo'), 'demo');
      await writeNamedSkill(path.join(physical, 'wrong-folder'), 'different-name');
      await writeNamedSkill(path.join(physical, 'category', 'nested'), 'nested');
      const outside = path.join(root, 'outside', 'external');
      await writeNamedSkill(outside, 'external');
      await symlink(outside, path.join(physical, 'external'), 'dir');

      const syncOptions = { ...options, pull: false, pushChanges: false };
      const result = await syncVault(syncOptions);

      assert.deepEqual(result.autoImported, [{ name: 'demo', target: 'codex', status: 'added' }]);
      assert.deepEqual(Object.keys((await loadRegistry(options.vaultPath)).skills), ['demo']);
      assert.deepEqual((await loadLocalDevice(options.vaultPath, 'local')).installed, { demo: ['codex'] });
      assert.equal((await lstat(path.join(physical, 'demo'))).isSymbolicLink(), mode === 'symlink');
      if (mode === 'copy') {
        const marker = JSON.parse(await readFile(path.join(physical, 'demo', '.skillsync-owned.json'), 'utf8'));
        assert.equal(marker.skill, 'demo');
      }
      assert.deepEqual((await syncVault(syncOptions)).autoImported, []);
      for (const name of ['existing', 'wrong-folder', 'category/nested']) {
        assert.equal((await lstat(path.join(physical, name))).isDirectory(), true);
      }
      assert.equal((await lstat(path.join(physical, 'external'))).isSymbolicLink(), true);
      assert.match(await readFile(path.join(outside, 'SKILL.md'), 'utf8'), /name: external/);
    });
  }

  test(`adding another scan alias preserves the ${mode} baseline for an aliased target`, async (t) => {
    const root = await tempDir(t, 'skillsync-baseline-alias-');
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
    const scanPath = path.join(root, 'agent');
    const physical = path.join(root, 'physical');
    const targetPath = path.join(scanPath, 'personal');
    await writeNamedSkill(path.join(physical, 'existing'), 'existing');
    await mkdir(scanPath);
    await symlink(physical, targetPath, 'dir');
    await addTarget({ ...options, name: 'codex', targetPath, scanPath, mode });
    await scanTargets(options);
    await symlink(physical, path.join(scanPath, 'new-alias'), 'dir');
    const syncOptions = { ...options, pull: false, pushChanges: false };

    assert.deepEqual((await syncVault(syncOptions)).autoImported, []);
    assert.equal((await loadRegistry(options.vaultPath)).skills.existing, undefined);
    assert.equal((await lstat(path.join(physical, 'existing'))).isSymbolicLink(), false);
    await writeNamedSkill(path.join(physical, 'new-skill'), 'new-skill');
    assert.deepEqual((await syncVault(syncOptions)).autoImported.map(({ name }) => name), ['new-skill']);
  });
}

for (const legacyManifest of [false, true]) {
  test(`auto-adoption refreshes incomplete baselines from ${legacyManifest ? 'legacy manifests' : 'version 1 local state'}`, async (t) => {
    const root = await tempDir(t, 'skillsync-baseline-upgrade-');
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
    const scanPath = path.join(root, 'hermes');
    const targetPath = path.join(scanPath, 'personal');
    await writeNamedSkill(path.join(targetPath, 'example'), 'example');
    await addTarget({ ...options, name: 'hermes', targetPath, scanPath });
    await scanTargets(options);
    const statePath = path.join(options.vaultPath, '.skillsync-local', 'devices', 'local.json');
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    state.version = 1;
    state.instructions.paths = [path.join(root, 'AGENTS.md')];
    state.detected.hermes = [{ name: 'example', path: 'bundled/example', in_vault: false }];
    if (legacyManifest) {
      await rm(statePath);
      await rm(path.join(options.vaultPath, 'state', 'local.json'));
      await writeFile(path.join(options.vaultPath, 'devices', 'local.json'), JSON.stringify({
        version: 1, device_id: 'local', targets: state.targets, detected: state.detected,
        installed: {}, instructions: { agents: state.instructions },
      }));
      await migrateLegacyLocalPathState(options);
    } else {
      await writeFile(statePath, JSON.stringify(state));
    }

    const syncOptions = { ...options, pull: false, pushChanges: false };
    assert.deepEqual((await syncVault(syncOptions)).autoImported, []);
    assert.equal((await loadRegistry(options.vaultPath)).skills.example, undefined);
    assert.equal((await lstat(path.join(targetPath, 'example'))).isSymbolicLink(), false);
    const device = await loadLocalDevice(options.vaultPath, 'local');
    assert.equal(device.targets.hermes.path, targetPath);
    assert.equal(device.targets.hermes.auto_import, true);
    assert.deepEqual(device.instructions.agents.paths, state.instructions.paths);
    assert.deepEqual(device.detected.hermes, [{ name: 'example', path: 'personal/example', in_vault: false }]);
    await writeNamedSkill(path.join(targetPath, 'new-skill'), 'new-skill');
    assert.deepEqual((await syncVault(syncOptions)).autoImported.map(({ name }) => name), ['new-skill']);
  });
}

for (const alias of [false, true]) {
  test(`auto-adoption baselines every same-name path through ${alias ? 'directory aliases' : 'separate directories'}`, async (t) => {
    const root = await tempDir(t, 'skillsync-auto-adoption-');
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'test-device' };
    const scanPath = path.join(root, 'hermes');
    const targetPath = path.join(scanPath, 'personal');
    const bundled = path.join(scanPath, 'bundled');
    await writeNamedSkill(path.join(targetPath, 'example'), 'example');
    if (alias) {
      await symlink(targetPath, bundled, 'dir');
      await symlink(scanPath, path.join(scanPath, 'loop'), 'dir');
    } else {
      await writeNamedSkill(path.join(bundled, 'example'), 'example');
    }
    await addTarget({ ...options, name: 'hermes', targetPath, scanPath });
    const syncOptions = { ...options, pull: false, pushChanges: false };
    assert.deepEqual((await syncVault(syncOptions)).autoImported, []);
    await rm(bundled, { recursive: true });

    assert.deepEqual((await syncVault(syncOptions)).autoImported, []);
    assert.equal((await loadRegistry(options.vaultPath)).skills.example, undefined);
    assert.equal((await lstat(path.join(targetPath, 'example'))).isSymbolicLink(), false);
    assert.deepEqual((await loadLocalDevice(options.vaultPath, options.deviceId)).detected.hermes, [
      { name: 'example', path: 'personal/example', in_vault: false },
    ]);
  });

  test(`auto-adoption finds a newly added same-name path through ${alias ? 'a directory alias' : 'a parent scan'}`, async (t) => {
    const root = await tempDir(t, 'skillsync-auto-adoption-');
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'test-device' };
    const scanPath = path.join(root, 'hermes');
    const targetPath = path.join(scanPath, 'personal');
    const bundled = path.join(scanPath, 'bundled');
    await mkdir(targetPath, { recursive: true });
    if (alias) await symlink(targetPath, bundled, 'dir');
    else await writeNamedSkill(path.join(bundled, 'example'), 'example');
    await addTarget({ ...options, name: 'hermes', targetPath, scanPath });
    await scanTargets(options);
    await writeNamedSkill(path.join(targetPath, 'example'), 'example');

    const result = await syncVault({ ...options, pull: false, pushChanges: false });

    assert.deepEqual(result.autoImported.map((entry) => entry.name), ['example']);
    assert.ok((await loadRegistry(options.vaultPath)).skills.example);
    assert.equal((await lstat(path.join(targetPath, 'example'))).isSymbolicLink(), true);
    assert.deepEqual((await loadLocalDevice(options.vaultPath, options.deviceId)).installed, { example: ['hermes'] });
  });
}

for (const autoImport of [false, true]) {
  test(`auto-adoption does not inspect ${autoImport ? 'unbaselined' : 'disabled'} targets`, async (t) => {
    const root = await tempDir(t, 'skillsync-auto-adoption-');
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'test-device' };
    const targetPath = path.join(root, 'target');
    await addTarget({ ...options, name: 'codex', targetPath, autoImport });
    if (!autoImport) await scanTargets(options);
    await writeNamedSkill(path.join(targetPath, 'broken-skill'), 'constructor');

    assert.deepEqual(await autoImportNewLocalSkills(options), {
      adopted: [],
      conflicts: [],
      replaceUnmanagedPaths: [],
      seen: new Map(),
    });
    await assert.rejects(() => scanTargets(options), /Detected skill name/);
  });
}

test('auto-adoption requires a skill to occupy its configured projection path', async (t) => {
  const root = await tempDir(t, 'skillsync-auto-adoption-');
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'test-device' };
  await addTarget({ ...options, name: 'codex', targetPath });
  await scanTargets(options);
  const mismatched = path.join(targetPath, 'folder-name');
  const nested = path.join(targetPath, 'category', 'nested');
  await writeNamedSkill(mismatched, 'canonical-name');
  await writeNamedSkill(nested, 'nested');
  await writeNamedSkill(path.join(targetPath, 'ordinary'), 'ordinary');

  const result = await syncVault({ ...options, pull: false, pushChanges: false });

  assert.deepEqual(result.autoImported.map((entry) => entry.name), ['ordinary']);
  assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), ['ordinary']);
  const device = await loadLocalDevice(vaultPath, options.deviceId);
  assert.deepEqual(device.installed, { ordinary: ['codex'] });
  assert.deepEqual(device.detected.codex.map((skill) => skill.name), ['canonical-name', 'nested', 'ordinary']);
  assert.equal((await lstat(path.join(targetPath, 'ordinary'))).isSymbolicLink(), true);
  for (const directory of [mismatched, nested]) {
    assert.equal((await lstat(directory)).isDirectory(), true);
    assert.match(await readFile(path.join(directory, 'SKILL.md'), 'utf8'), /# Skill/);
  }
  await assert.rejects(() => lstat(path.join(targetPath, 'canonical-name')), { code: 'ENOENT' });
  await assert.rejects(() => lstat(path.join(targetPath, 'nested')), { code: 'ENOENT' });
});

test('a new skill that fails the content check is skipped without blocking the sync', async (t) => {
  const root = await tempDir(t, 'skillsync-adoption-check-');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
  const target = path.join(root, 'skills');
  await addTarget({ ...options, name: 'codex', targetPath: target });
  await scanTargets(options);
  const invalid = [];
  for (const nested of [false, true]) {
    for (const linkTarget of ['SKILL.md', 'missing']) {
      const name = `linked-${invalid.length}`;
      invalid.push(name);
      const folder = path.join(target, name);
      await writeNamedSkill(folder, name);
      const parent = nested ? path.join(folder, 'assets') : folder;
      await mkdir(parent, { recursive: true });
      await symlink(nested ? '../' + linkTarget : linkTarget, path.join(parent, 'alias.md'));
    }
  }
  await writeNamedSkill(path.join(target, 'clean'), 'clean');
  const syncOptions = { ...options, pull: false, pushChanges: false };
  const result = await syncVault(syncOptions);

  assert.deepEqual(result.autoImported, [{ name: 'clean', target: 'codex', status: 'added' }]);
  assert.deepEqual(result.autoImportConflicts.map((entry) => entry.name).sort(), invalid);
  for (const { name, reason } of result.autoImportConflicts) {
    assert.match(reason, /Skill check failed/);
    assert.equal((await lstat(path.join(target, name))).isDirectory(), true);
  }
  assert.deepEqual((await syncVault(syncOptions)).autoImportConflicts, []);
});

test('a new skill with unreadable contents is skipped without blocking the sync', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const root = await tempDir(t, 'skillsync-adoption-unreadable-');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
  const target = path.join(root, 'skills');
  await addTarget({ ...options, name: 'codex', targetPath: target });
  await scanTargets(options);
  const blocked = {
    file: path.join(target, 'file', 'notes.txt'),
    folder: path.join(target, 'folder', 'private'),
  };
  for (const name of [...Object.keys(blocked), 'clean']) await writeNamedSkill(path.join(target, name), name);
  await writeFile(blocked.file, 'private\n');
  await mkdir(blocked.folder);
  const modes = new Map();
  try {
    for (const file of Object.values(blocked)) {
      modes.set(file, (await lstat(file)).mode);
      await chmod(file, 0);
    }
    const preview = await previewSkillSync(options);
    const syncOptions = { ...options, pull: false, pushChanges: false };
    const result = await syncVault(syncOptions);

    for (const { autoImported, autoImportConflicts } of [preview, result]) {
      assert.deepEqual(autoImported.map((entry) => entry.name), ['clean']);
      assert.deepEqual(autoImportConflicts.map((entry) => entry.name).sort(), Object.keys(blocked));
      for (const { name, reason } of autoImportConflicts) {
        assert.ok(reason.includes(`not allowed to read ${blocked[name]}`), reason);
      }
    }
    assert.deepEqual((await syncVault(syncOptions)).autoImportConflicts, []);
  } finally {
    for (const [file, mode] of modes) await chmod(file, mode);
  }
});

test('a skill created while a sync is running is adopted by the next one', async (t) => {
  const root = await tempDir(t, 'skillsync-adoption-late-');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
  const targetPath = path.join(root, 'skills');
  await mkdir(targetPath);
  await addTarget({ ...options, name: 'codex', targetPath });
  await scanTargets(options);
  await seedSharedPluginProfile(options.vaultPath, ['local'], { plugins: [] });
  await writeNamedSkill(path.join(targetPath, 'early'), 'early');
  // Sync asks about the agent's CLI after looking for new skills and before saving what it found.
  const commandAvailable = async () => {
    await writeNamedSkill(path.join(targetPath, 'late'), 'late');
    return false;
  };
  const adopt = async (pluginCommands) => (
    await syncVault({ ...options, pull: false, pushChanges: false, pluginCommands })
  ).autoImported.map(({ name }) => name);

  assert.deepEqual(await adopt({ commandAvailable }), ['early']);
  const unavailable = { commandAvailable: async () => false };
  assert.deepEqual(await adopt(unavailable), ['late']);
  assert.deepEqual(await adopt(unavailable), []);
});
