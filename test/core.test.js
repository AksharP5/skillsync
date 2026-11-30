import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  addSkillToVault,
  deleteSkillFromVault,
  loadRegistry,
  loadVaultConfig,
  rebuildRegistry,
  saveRegistry,
  setVaultPolicy,
} from '../src/core/registry.js';
import { checkVault } from '../src/core/check.js';
import {
  addTarget,
  applyLinks,
  configureGlobalInstructions,
  globalInstructionsAssignmentPath,
  initializeLocalPathState,
  installSkill,
  listDevices,
  listUnusedSkills,
  loadDevice,
  loadLocalDevice,
  managedProjections,
  markDeviceApplied,
  migrateLegacyLocalPathState,
  removeTargetAndPrune,
  rollbackLinks,
  scanTargets,
  setDeviceAutoImport,
  setGlobalInstructionsProfile,
  setSkillTargets,
  setTargetAutoImport,
  skillAssignmentCount,
  sweepUnusedSkills,
  uninstallSkill,
  uninstallSkillAndPrune,
} from '../src/core/device.js';
import { generateGroups } from '../src/core/groups.js';
import {
  applyGlobalInstructions,
  assignGlobalInstructionsProfile,
  deviceHasClaude,
  disableGlobalInstructions,
  discoverGlobalInstructions,
  enableGlobalInstructions,
  forkGlobalInstructionsProfile,
  globalInstructionsHash,
  globalInstructionsVaultPath,
  importGlobalInstructionsProfile,
  inspectGlobalInstructions,
  listGlobalInstructionProfiles,
  reconcileGlobalInstructionProviders,
  removeGlobalInstructionsPath,
  selectGlobalInstructionsProfile,
} from '../src/core/instructions.js';
import {
  matrixAssignmentChanges,
  renderSkillSelectionChanges,
  renderSkillDeviceMatrix,
  setDraftSkillAssignmentTargets,
  skillDeviceMarker,
  skillDeviceState,
  skillSelectionChanges,
} from '../src/core/matrix.js';
import { syncVault } from '../src/core/sync.js';

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'skillsync-test-'));
}

async function makeSkill(root, name, body = '# Skill\n') {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), body);
  return dir;
}

test('addSkillToVault copies a SKILL.md folder and updates registry', async () => {
  const root = await tempDir();
  const source = await makeSkill(root, 'bog-hyperframes', '---\nname: bog-hyperframes\n---\n# Bog\n');
  const vault = path.join(root, 'vault');

  await addSkillToVault({ vaultPath: vault, sourcePath: source });

  const registry = await loadRegistry(vault);
  assert.equal(registry.version, 1);
  assert.ok(registry.skills['bog-hyperframes']);
  assert.equal(registry.skills['bog-hyperframes'].path, 'skills/bog-hyperframes');
  assert.match(registry.skills['bog-hyperframes'].hash, /^sha256-v2:/);

  const copied = await readFile(path.join(vault, 'skills', 'bog-hyperframes', 'SKILL.md'), 'utf8');
  assert.match(copied, /# Bog/);
});

test('addSkillToVault skips identical same-name skills already in the vault', async () => {
  const root = await tempDir();
  const source = await makeSkill(root, 'shared-skill', '# Shared\n');
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Shared\n');
  await rebuildRegistry(vault);

  const result = await addSkillToVault({ vaultPath: vault, sourcePath: source });

  assert.equal(result.name, 'shared-skill');
  assert.equal(result.status, 'identical');
  const copied = await readFile(path.join(vault, 'skills', 'shared-skill', 'SKILL.md'), 'utf8');
  assert.equal(copied, '# Shared\n');
});

test('addSkillToVault refuses different same-name skills unless overwrite is explicit', async () => {
  const root = await tempDir();
  const source = await makeSkill(root, 'shared-skill', '# Local\n');
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Vault\n');
  await rebuildRegistry(vault);

  await assert.rejects(
    () => addSkillToVault({ vaultPath: vault, sourcePath: source }),
    /Skill already exists in vault with different content: shared-skill/,
  );

  const result = await addSkillToVault({ vaultPath: vault, sourcePath: source, overwrite: true });

  assert.equal(result.status, 'overwritten');
  const copied = await readFile(path.join(vault, 'skills', 'shared-skill', 'SKILL.md'), 'utf8');
  assert.equal(copied, '# Local\n');
});

test('rebuildRegistry removes stale entries and adds folders from skills directory', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'frontend-design', '# Frontend\n');
  await writeFile(path.join(vault, 'registry.json'), JSON.stringify({ version: 1, skills: { stale: { path: 'skills/stale' } } }));

  const registry = await rebuildRegistry(vault);

  assert.deepEqual(Object.keys(registry.skills), ['frontend-design']);
  assert.match(registry.skills['frontend-design'].hash, /^sha256-v2:/);
});

test('installSkill creates device state and applyLinks creates/removes safe symlinks', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await mkdir(target, { recursive: true });
  await makeSkill(path.join(vault, 'skills'), 'bog-hyperframes', '# Bog\n');
  await rebuildRegistry(vault);

  const deviceId = 'test-device';
  await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: target, mode: 'symlink' });
  await installSkill({ vaultPath: vault, deviceId, skillName: 'bog-hyperframes', targets: ['codex'] });
  await applyLinks({ vaultPath: vault, deviceId });

  const link = path.join(target, 'bog-hyperframes');
  const stat = await lstat(link);
  assert.equal(stat.isSymbolicLink(), true);

  const device = await loadDevice(vault, deviceId);
  assert.deepEqual(device.installed['bog-hyperframes'], ['codex']);

  await uninstallSkill({ vaultPath: vault, deviceId, skillName: 'bog-hyperframes' });
  await applyLinks({ vaultPath: vault, deviceId });

  await assert.rejects(() => lstat(link));
  const skillStillExists = await readFile(path.join(vault, 'skills', 'bog-hyperframes', 'SKILL.md'), 'utf8');
  assert.match(skillStillExists, /# Bog/);
});

test('device generations distinguish desired assignments from locally applied state', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await makeSkill(path.join(vault, 'skills'), 'paper-mcp', '# Paper\n');
  await rebuildRegistry(vault);

  await addTarget({ vaultPath: vault, deviceId: 'remote-device', name: 'codex', targetPath: target });
  await installSkill({
    vaultPath: vault,
    deviceId: 'remote-device',
    skillName: 'paper-mcp',
    targets: ['codex'],
  });

  const pending = await loadDevice(vault, 'remote-device');
  assert.equal(pending.desired_generation, 1);
  assert.equal(pending.applied_generation, 0);

  await applyLinks({ vaultPath: vault, deviceId: 'remote-device' });
  await markDeviceApplied({ vaultPath: vault, deviceId: 'remote-device' });

  const applied = await loadDevice(vault, 'remote-device');
  assert.equal(applied.applied_generation, applied.desired_generation);
});

test('apply repairs vault-owned dangling projections through physical and aliased targets', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const source = await makeSkill(path.join(vaultPath, 'skills'), 'example', '# Canonical\n');
  await rebuildRegistry(vaultPath);
  for (const deviceId of ['physical', 'linked-target', 'linked-parent']) {
    const physical = path.join(root, deviceId, 'dotfiles', 'opencode', 'skills');
    await mkdir(physical, { recursive: true });
    let target = physical;
    if (deviceId === 'linked-target') {
      target = path.join(root, 'target-alias');
      await symlink(physical, target, 'dir');
    }
    if (deviceId === 'linked-parent') {
      const alias = path.join(root, 'parent-alias');
      await symlink(path.dirname(physical), alias, 'dir');
      target = path.join(alias, 'skills');
    }
    const options = { vaultPath, deviceId };
    await addTarget({ ...options, name: 'opencode', targetPath: target });
    await installSkill({ ...options, skillName: 'example', targets: ['opencode'] });
    const projection = path.join(target, 'example');
    const gone = path.join(vaultPath, 'skills', 'deleted');
    // Older versions computed relative links from the configured alias.
    const links = [gone, path.relative(physical, gone)];
    if (target !== physical) links.push(path.relative(target, source));
    for (const link of links) {
      await symlink(link, projection, 'dir');
      await assert.rejects(realpath(projection), { code: 'ENOENT' });
      await applyLinks(options);
      assert.equal(await realpath(projection), await realpath(source));
      assert.equal(await readFile(path.join(projection, 'SKILL.md'), 'utf8'), '# Canonical\n');
      assert.equal((await managedProjections(options))[0].status, 'ok');
      assert.deepEqual((await applyLinks(options)).operations, []);
      await unlink(projection);
    }
  }
});

test('deleting vault skills removes their dangling links behind a target alias and preserves unrelated dangling links', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'home', '.skillsync', 'repo');
  const physical = path.join(root, 'dotfiles-skills');
  const target = path.join(root, 'home', '.claude', 'skills');
  const options = { vaultPath, deviceId: 'laptop' };
  await mkdir(physical, { recursive: true });
  await mkdir(path.dirname(target), { recursive: true });
  await symlink(physical, target, 'dir');
  const skills = ['current', 'legacy'];
  for (const skill of skills) await makeSkill(path.join(vaultPath, 'skills'), skill);
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'claude', targetPath: target });
  for (const skillName of skills) await installSkill({ ...options, skillName, targets: ['claude'] });
  await applyLinks(options);
  const legacy = path.join(target, 'legacy');
  await unlink(legacy);
  await symlink(path.relative(target, path.join(vaultPath, 'skills', 'legacy')), legacy, 'dir');
  const local = path.join(target, 'local-only');
  const external = path.join(root, 'missing-local-skill');
  await symlink(external, local, 'dir');

  for (const skillName of skills) {
    await deleteSkillFromVault({ vaultPath, skillName });
    assert.ok((await lstat(path.join(target, skillName))).isSymbolicLink());
    await assert.rejects(realpath(path.join(target, skillName)), { code: 'ENOENT' });
  }
  await applyLinks(options);
  for (const skill of skills) await assert.rejects(lstat(path.join(target, skill)), { code: 'ENOENT' });
  assert.equal(await readlink(local), external);
});

test('adding two targets accepts exactly disjoint roots or equal roots with equal modes', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const physical = path.join(root, 'skills');
  const alias = path.join(root, 'alias');
  await mkdir(physical);
  await symlink(physical, alias, 'dir');
  const pairs = [
    [physical, alias, 'equal'],
    [physical, path.join(alias, 'missing/child'), 'nested'],
    [path.parse(root).root, physical, 'nested'],
    [physical, path.join(root, 'skills-other'), 'disjoint'],
  ];
  const vaultPath = path.join(root, 'vault');
  let id = 0;
  for (const [left, right, relation] of pairs) {
    for (const [first, second] of [[left, right], [right, left]]) {
      for (const mode of ['copy', 'symlink']) {
        const options = { vaultPath, deviceId: String(++id) };
        await addTarget({ ...options, name: 'first', targetPath: first, mode: 'symlink' });
        const add = () => addTarget({ ...options, name: 'second', targetPath: second, mode });
        if (relation === 'nested' || (relation === 'equal' && mode === 'copy')) {
          await assert.rejects(add, relation === 'nested' ? /cannot overlap/ : /must use the same projection mode/);
          assert.deepEqual(Object.keys((await loadLocalDevice(vaultPath, options.deviceId)).targets), ['first']);
        } else {
          await add();
          assert.deepEqual((await applyLinks(options)).operations, []);
        }
      }
    }
  }
});

test('apply rejects overlapping roots after a configured directory alias moves', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const outer = path.join(root, 'outer');
  const inner = path.join(outer, 'inner');
  const separate = path.join(root, 'separate');
  const alias = path.join(root, 'alias');
  const vaultPath = path.join(root, 'vault');
  await mkdir(inner, { recursive: true });
  await mkdir(separate);
  await makeSkill(path.join(vaultPath, 'skills'), 'demo');
  await rebuildRegistry(vaultPath);
  for (const [fixed, moved] of [[outer, inner], [inner, outer]]) {
    const options = { vaultPath, deviceId: path.basename(fixed) };
    await symlink(separate, alias, 'dir');
    await addTarget({ ...options, name: 'fixed', targetPath: fixed });
    await addTarget({ ...options, name: 'alias', targetPath: alias });
    await installSkill({ ...options, skillName: 'demo', targets: ['fixed', 'alias'] });
    await unlink(alias);
    await symlink(moved, alias, 'dir');

    await assert.rejects(applyLinks(options), /Configured skill targets cannot overlap/);
    for (const directory of [outer, inner, separate]) {
      await assert.rejects(lstat(path.join(directory, 'demo')), { code: 'ENOENT' });
    }
    await unlink(alias);
  }
});

test('installSkill tracks device-global installs without an agent target', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'global-only', '# Global\n');
  await rebuildRegistry(vault);

  const deviceId = 'test-device';
  await initializeLocalPathState({ vaultPath: vault, deviceId });
  await installSkill({ vaultPath: vault, deviceId, skillName: 'global-only', targets: ['global'] });
  await applyLinks({ vaultPath: vault, deviceId });

  const device = await loadDevice(vault, deviceId);
  assert.deepEqual(device.global_installed, ['global-only']);
  assert.equal(device.installed['global-only'], undefined);

  await uninstallSkill({ vaultPath: vault, deviceId, skillName: 'global-only' });
  const uninstalled = await loadDevice(vault, deviceId);
  assert.deepEqual(uninstalled.global_installed, []);
});

test('installSkill adds destinations without removing existing assignments', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Shared\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: path.join(root, 'codex') });
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'opencode', targetPath: path.join(root, 'opencode') });

  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'shared-skill', targets: ['codex'] });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'shared-skill', targets: ['opencode'] });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'shared-skill', targets: ['global'] });

  const device = await loadDevice(vault, 'macbook');
  assert.deepEqual(device.installed['shared-skill'], ['codex', 'opencode']);
  assert.deepEqual(device.global_installed, ['shared-skill']);
});

test('setSkillTargets replaces a skill assignment with exact destinations', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Shared\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: path.join(root, 'codex') });
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'opencode', targetPath: path.join(root, 'opencode') });
  await installSkill({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'shared-skill',
    targets: ['codex', 'opencode', 'global'],
  });

  const before = await loadDevice(vault, 'macbook');
  await setSkillTargets({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'shared-skill',
    targets: ['opencode'],
  });

  const after = await loadDevice(vault, 'macbook');
  assert.deepEqual(after.installed['shared-skill'], ['opencode']);
  assert.deepEqual(after.global_installed, []);
  assert.equal(after.desired_generation, before.desired_generation + 1);
});

test('removing a configured target cleans only its projections and unknown targets leave state untouched', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const target = path.join(root, 'codex');
  const options = { vaultPath, deviceId: 'macbook' };
  await makeSkill(path.join(vaultPath, 'skills'), 'shared-skill', '# Shared\n');
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath: target });
  await installSkill({ ...options, skillName: 'shared-skill', targets: ['codex'] });
  await applyLinks(options);
  await makeSkill(target, 'local-only', '# Local\n');
  const projection = path.join(target, 'shared-skill');

  for (const [name, configured] of [['codx', true], ['toString', true], ['codex', false]]) {
    if (!configured) await removeTargetAndPrune({ ...options, name: 'codex' });
    const before = await loadLocalDevice(vaultPath, options.deviceId);
    await assert.rejects(removeTargetAndPrune({ ...options, name }), { message: `Unknown target on this device: ${name}` });
    assert.deepEqual(await loadLocalDevice(vaultPath, options.deviceId), before);
    if (configured) assert.equal(await readFile(path.join(projection, 'SKILL.md'), 'utf8'), '# Shared\n');
    else await assert.rejects(lstat(projection), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(target, 'local-only', 'SKILL.md'), 'utf8'), '# Local\n');
  }
});

test('scanTargets records unmanaged local skills from a separate scan path', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const projectionTarget = path.join(root, 'hermes-skills', 'personal');
  const scanRoot = path.join(root, 'hermes-skills');
  await makeSkill(path.join(scanRoot, 'software-development'), 'systematic-debugging', '# Debugging\n');
  await makeSkill(path.join(vault, 'skills'), 'bog-hyperframes', '# Bog\n');
  await rebuildRegistry(vault);

  const deviceId = 'vps';
  await addTarget({
    vaultPath: vault,
    deviceId,
    name: 'hermes',
    targetPath: projectionTarget,
    scanPath: scanRoot,
    mode: 'symlink',
  });
  await installSkill({ vaultPath: vault, deviceId, skillName: 'bog-hyperframes', targets: ['hermes'] });
  await applyLinks({ vaultPath: vault, deviceId });

  const device = await scanTargets({ vaultPath: vault, deviceId });

  assert.equal(device.detected.hermes.length, 2);
  assert.deepEqual(
    device.detected.hermes.map((skill) => [skill.name, skill.path, skill.in_vault]).sort(),
    [
      ['bog-hyperframes', 'personal/bog-hyperframes', true],
      ['systematic-debugging', 'software-development/systematic-debugging', false],
    ],
  );
  assert.deepEqual(device.installed['bog-hyperframes'], ['hermes']);
});

test('scan preserves each local path and publishes one path-free record per skill name', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const scanPath = path.join(root, 'scan');
  const options = { vaultPath, deviceId: 'local' };
  await addTarget({ ...options, name: 'agent', targetPath: path.join(scanPath, 'personal'), scanPath });

  const expected = [];
  for (const frontmatter of ['日本語翻訳', '漢字', '!!!']) {
    const branch = `source-${expected.length}`;
    await makeSkill(path.join(scanPath, branch), 'translate', `---\nname: ${frontmatter}\n---\n# Translate\n`);
    expected.push({ name: 'translate', path: `${branch}/translate`, in_vault: false });

    for (let pass = 0; pass < 2; pass++) {
      assert.deepEqual((await scanTargets(options)).detected.agent, expected);
      assert.deepEqual((await loadDevice(vaultPath, options.deviceId)).detected.agent,
        [{ name: 'translate', in_vault: false }]);
    }
  }
});

test('new targets auto-adopt by default and can be disabled for an entire device', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const codex = path.join(root, 'codex');
  const claude = path.join(root, 'claude');
  await makeSkill(codex, 'existing-codex', '# Existing\n');
  await makeSkill(claude, 'existing-claude', '# Existing\n');

  await addTarget({ vaultPath: vault, deviceId: 'linux', name: 'codex', targetPath: codex });
  await addTarget({ vaultPath: vault, deviceId: 'linux', name: 'claude', targetPath: claude });
  let device = await loadDevice(vault, 'linux');
  assert.equal(device.targets.codex.auto_import, true);
  assert.equal(device.targets.claude.auto_import, true);

  await setDeviceAutoImport({ vaultPath: vault, deviceId: 'linux', enabled: false });
  device = await loadDevice(vault, 'linux');
  assert.equal(device.targets.codex.auto_import, false);
  assert.equal(device.targets.claude.auto_import, false);

  await setDeviceAutoImport({ vaultPath: vault, deviceId: 'linux', enabled: true });
  device = await loadDevice(vault, 'linux');
  assert.equal(device.targets.codex.auto_import, true);
  assert.equal(device.targets.claude.auto_import, true);
  assert.deepEqual(device.detected.codex.map((skill) => skill.name), ['existing-codex']);
  assert.deepEqual(device.detected.claude.map((skill) => skill.name), ['existing-claude']);
});

test('legacy device manifests migrate into controller-owned desired state and device-owned reported state', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex');
  await mkdir(path.join(vault, 'devices'), { recursive: true });
  await writeFile(path.join(vault, 'devices', 'macbook.json'), JSON.stringify({
    version: 1,
    device_id: 'macbook',
    display_name: 'MacBook',
    last_seen: '2026-07-01T00:00:00.000Z',
    desired_generation: 4,
    applied_generation: 3,
    targets: {
      codex: { path: target, mode: 'symlink', auto_import: false },
    },
    installed: { 'paper-mcp': ['codex'] },
    global_installed: [],
    detected: { codex: [] },
    instructions: {
      agents: {
        path: path.join(root, '.codex', 'AGENTS.md'),
        enabled: true,
      },
    },
  }));

  await migrateLegacyLocalPathState({ vaultPath: vault, deviceId: 'macbook' });
  await scanTargets({ vaultPath: vault, deviceId: 'macbook' });

  const desired = JSON.parse(await readFile(path.join(vault, 'devices', 'macbook.json'), 'utf8'));
  const reported = JSON.parse(await readFile(path.join(vault, 'state', 'macbook.json'), 'utf8'));
  assert.deepEqual(Object.keys(desired).sort(), ['device_id', 'generation', 'global_installed', 'installed', 'version']);
  assert.equal(desired.generation, 4);
  assert.deepEqual(desired.installed, { 'paper-mcp': ['codex'] });
  assert.deepEqual(Object.keys(reported).sort(), ['applied_generation', 'detected', 'device_id', 'display_name', 'instructions', 'targets', 'version']);
  assert.equal(reported.applied_generation, 3);
  assert.equal(reported.instructions.agents.applied_profile, 'shared');
  assert.equal(reported.targets.codex.auto_adopt, false);
  assert.equal(reported.targets.codex.auto_import, undefined);
});

test('desired assignment edits and reported device scans do not overwrite each other', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex');
  await makeSkill(path.join(vault, 'skills'), 'paper-mcp', '# Paper\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'linux', name: 'codex', targetPath: target });

  const reportedBeforeInstall = await readFile(path.join(vault, 'state', 'linux.json'), 'utf8');
  await installSkill({ vaultPath: vault, deviceId: 'linux', skillName: 'paper-mcp', targets: ['codex'] });
  assert.equal(await readFile(path.join(vault, 'state', 'linux.json'), 'utf8'), reportedBeforeInstall);

  const desiredBeforeScan = await readFile(path.join(vault, 'devices', 'linux.json'), 'utf8');
  await scanTargets({ vaultPath: vault, deviceId: 'linux' });
  assert.equal(await readFile(path.join(vault, 'devices', 'linux.json'), 'utf8'), desiredBeforeScan);
});

test('v0.9 shared instructions migrate in place without changing the selected content', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const canonical = globalInstructionsVaultPath(vault);
  const destination = path.join(root, '.codex', 'AGENTS.md');
  await mkdir(path.join(vault, 'devices'), { recursive: true });
  await mkdir(path.join(vault, 'state'), { recursive: true });
  await mkdir(path.dirname(canonical), { recursive: true });
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(canonical, '# Shared\n');
  await symlink(path.relative(path.dirname(destination), canonical), destination, 'file');
  await writeFile(path.join(vault, 'devices', 'macbook.json'), JSON.stringify({
    version: 1,
    device_id: 'macbook',
    generation: 2,
    installed: {},
    global_installed: [],
  }));
  await writeFile(path.join(vault, 'state', 'macbook.json'), JSON.stringify({
    version: 1,
    device_id: 'macbook',
    display_name: 'MacBook',
    applied_generation: 2,
    targets: {},
    detected: {},
    instructions: {
      agents: {
        path: destination,
        enabled: true,
      },
    },
  }));
  const desiredBefore = await readFile(path.join(vault, 'devices', 'macbook.json'), 'utf8');

  let device = await loadDevice(vault, 'macbook');
  assert.equal(device.instructions.agents.profile, 'shared');
  assert.equal(device.instructions.agents.applied_profile, 'shared');
  await migrateLegacyLocalPathState({ vaultPath: vault, deviceId: 'macbook' });
  await applyGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
  device = await loadLocalDevice(vault, 'macbook');

  assert.equal(device.instructions.version, 1);
  assert.equal(device.instructions.agents.profile, 'shared');
  assert.equal(await readFile(destination, 'utf8'), '# Shared\n');
  assert.equal(await readFile(path.join(vault, 'devices', 'macbook.json'), 'utf8'), desiredBefore);
});

test('global instructions adopt a local AGENTS.md, stay linked to the vault, and disable to a local copy', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const destination = path.join(root, 'device', '.codex', 'AGENTS.md');
  const originalSource = path.join(root, 'dotfiles', 'AGENTS.md');
  await mkdir(path.dirname(destination), { recursive: true });
  await mkdir(path.dirname(originalSource), { recursive: true });
  await writeFile(originalSource, '# Device instructions\n');
  await symlink(originalSource, destination, 'file');

  const enabled = await enableGlobalInstructions({
    vaultPath: vault,
    deviceId: 'macbook',
    targetPath: destination,
    strategy: 'from-local',
  });

  const canonical = globalInstructionsVaultPath(vault, 'macbook');
  assert.equal(await readFile(canonical, 'utf8'), '# Device instructions\n');
  assert.equal((await lstat(destination)).isSymbolicLink(), true);
  assert.equal(path.resolve(path.dirname(destination), await readlink(destination)), canonical);
  assert.equal((await lstat(enabled.backup)).isSymbolicLink(), true);
  assert.equal(await readFile(enabled.backup, 'utf8'), '# Device instructions\n');
  let device = await loadLocalDevice(vault, 'macbook');
  assert.equal(device.instructions.agents.enabled, true);
  assert.equal(device.instructions.agents.profile, 'macbook');
  assert.equal(device.instructions.agents.applied_profile, 'macbook');
  assert.equal(device.instructions.agents.path, destination);

  await writeFile(destination, '# Updated everywhere\n');
  const applied = await applyGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
  assert.equal(applied.hash, await globalInstructionsHash(canonical));
  assert.equal(await readFile(canonical, 'utf8'), '# Updated everywhere\n');

  await disableGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
  assert.equal((await lstat(destination)).isFile(), true);
  assert.equal(await readFile(destination, 'utf8'), '# Updated everywhere\n');
  assert.equal(await readFile(originalSource, 'utf8'), '# Device instructions\n');
  device = await loadLocalDevice(vault, 'macbook');
  assert.equal(device.instructions.agents.enabled, false);
  assert.equal(device.instructions.agents.profile, null);
  assert.equal(device.instructions.agents.applied_profile, null);
});

test('global instructions require explicit conflict resolution and never overwrite an unmanaged replacement', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const canonical = globalInstructionsVaultPath(vault);
  const destination = path.join(root, 'device', '.codex', 'AGENTS.md');
  await mkdir(path.dirname(canonical), { recursive: true });
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(canonical, '# Vault\n');
  await writeFile(destination, '# Local\n');

  await assert.rejects(
    () => enableGlobalInstructions({
      vaultPath: vault,
      deviceId: 'linux',
      targetPath: destination,
    }),
    /Choose --from-local or --use-vault/,
  );

  const enabled = await enableGlobalInstructions({
    vaultPath: vault,
    deviceId: 'linux',
    targetPath: destination,
    strategy: 'use-vault',
  });
  assert.equal(await readFile(enabled.backup, 'utf8'), '# Local\n');
  assert.equal(await readFile(destination, 'utf8'), '# Vault\n');

  await unlink(destination);
  await writeFile(destination, '# Unmanaged replacement\n');
  await assert.rejects(
    () => applyGlobalInstructions({ vaultPath: vault, deviceId: 'linux' }),
    /Refusing to overwrite unmanaged global instructions/,
  );
  assert.equal(await readFile(destination, 'utf8'), '# Unmanaged replacement\n');
});

test('global instruction profiles preserve distinct device versions and deduplicate exact imports', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const mac = path.join(root, 'mac', 'AGENTS.md');
  const arch = path.join(root, 'arch', 'AGENTS.md');
  const devbox = path.join(root, 'devbox', 'AGENTS.md');
  await mkdir(path.dirname(mac), { recursive: true });
  await mkdir(path.dirname(arch), { recursive: true });
  await mkdir(path.dirname(devbox), { recursive: true });
  await writeFile(mac, '# Mac\n');
  await writeFile(arch, '# Arch\n');
  await writeFile(devbox, '# Arch\n');

  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'macbook',
    sourcePath: mac,
  });
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'archlinux',
    profile: 'archlinux',
    sourcePath: arch,
  });
  const duplicate = await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'devbox',
    profile: 'devbox',
    sourcePath: devbox,
  });

  assert.equal(duplicate.profile, 'archlinux');
  assert.equal(duplicate.deduplicated, true);
  assert.deepEqual(
    (await listGlobalInstructionProfiles(vault)).map((profile) => profile.id),
    ['archlinux', 'macbook'],
  );
  assert.equal(await readFile(globalInstructionsVaultPath(vault, 'macbook'), 'utf8'), '# Mac\n');
  assert.equal(await readFile(globalInstructionsVaultPath(vault, 'archlinux'), 'utf8'), '# Arch\n');

  await selectGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'archlinux',
  });
  assert.equal(await readFile(mac, 'utf8'), '# Arch\n');
  await assert.rejects(
    () => readFile(globalInstructionsVaultPath(vault, 'macbook'), 'utf8'),
    { code: 'ENOENT' },
  );
});

test('forking a shared instruction profile gives one device an independent editable copy', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const mac = path.join(root, 'mac', 'AGENTS.md');
  const arch = path.join(root, 'arch', 'AGENTS.md');
  await mkdir(path.dirname(mac), { recursive: true });
  await mkdir(path.dirname(arch), { recursive: true });
  await writeFile(mac, '# Shared\n');
  await writeFile(arch, '# Shared\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'shared-team',
    sourcePath: mac,
    separate: true,
  });
  await selectGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'archlinux',
    profile: 'shared-team',
    targetPaths: [arch],
  });

  await forkGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'mac-own',
  });
  await writeFile(mac, '# Mac only\n');

  assert.equal(await readFile(globalInstructionsVaultPath(vault, 'mac-own'), 'utf8'), '# Mac only\n');
  assert.equal(await readFile(globalInstructionsVaultPath(vault, 'shared-team'), 'utf8'), '# Shared\n');
  assert.equal(await readFile(arch, 'utf8'), '# Shared\n');
  assert.equal((await loadDevice(vault, 'macbook')).instructions.agents.profile, 'mac-own');
  assert.equal((await loadDevice(vault, 'archlinux')).instructions.agents.profile, 'shared-team');
});

test('replacing instruction paths preserves local content for every retained destination subset', async (t) => {
  for (const keepManaged of [false, true]) for (const keepUnmanaged of [false, true]) {
    const root = await tempDir();
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'workstation' };
    const managed = path.join(root, 'codex.md');
    const unmanaged = path.join(root, 'opencode.md');
    const added = path.join(root, 'grok.md');
    await writeFile(managed, '# Original\n');
    await importGlobalInstructionsProfile({
      ...options, profile: 'original', sourcePath: managed, targetPaths: [managed, unmanaged],
    });
    await unlink(unmanaged);
    await writeFile(unmanaged, '# Local replacement\n');
    await writeFile(globalInstructionsVaultPath(options.vaultPath, 'next'), '# Next\n');
    const targetPaths = [added, ...(keepManaged ? [managed] : []), ...(keepUnmanaged ? [unmanaged] : [])];

    const selected = await selectGlobalInstructionsProfile({ ...options, profile: 'next', targetPaths });

    assert.equal((await lstat(managed)).isFile(), !keepManaged);
    assert.equal(await readFile(managed, 'utf8'), keepManaged ? '# Next\n' : '# Original\n');
    assert.equal((await lstat(unmanaged)).isFile(), !keepUnmanaged);
    assert.equal(await readFile(unmanaged, 'utf8'), keepUnmanaged ? '# Next\n' : '# Local replacement\n');
    assert.deepEqual(selected.backups.map(({ destination }) => destination), keepUnmanaged ? [unmanaged] : []);
    if (keepUnmanaged) assert.equal(await readFile(selected.backups[0].backup, 'utf8'), '# Local replacement\n');
    assert.equal(await readFile(added, 'utf8'), '# Next\n');
    assert.deepEqual((await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents.paths, targetPaths);
    await assert.rejects(readFile(globalInstructionsVaultPath(options.vaultPath, 'original')), { code: 'ENOENT' });
  }
});

test('switching an instruction path between its physical and aliased directories keeps it linked', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const directory = path.join(root, 'config');
  const alias = path.join(root, 'config-alias');
  const original = path.join(directory, 'AGENTS.md');
  const targetPath = path.join(alias, 'AGENTS.md');
  await mkdir(directory);
  await symlink(directory, alias, 'dir');
  await writeFile(original, '# Instructions\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'workstation',
    profile: 'shared',
    sourcePath: original,
  });

  for (const selected of [targetPath, original]) {
    await selectGlobalInstructionsProfile({
      vaultPath: vault, deviceId: 'workstation', profile: 'shared', targetPaths: [selected],
    });
    assert.equal((await lstat(original)).isSymbolicLink(), true);
    assert.equal(await readFile(targetPath, 'utf8'), '# Instructions\n');
    assert.deepEqual((await loadLocalDevice(vault, 'workstation')).instructions.agents.paths, [selected]);
  }
});

test('an unmanaged instruction conflict preserves every destination regardless of its position', async (t) => {
  for (const conflictIndex of [0, 1, 2]) for (const kind of ['file', 'link']) {
    const root = await tempDir();
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'workstation' };
    const paths = ['a.md', 'b.md', 'c.md'].map((name) => path.join(root, name));
    const conflict = paths[conflictIndex];
    const missing = paths[(conflictIndex + 1) % paths.length];
    const managed = paths[(conflictIndex + 2) % paths.length];
    await writeFile(paths[0], '# Original\n');
    await importGlobalInstructionsProfile({ ...options, profile: 'original', sourcePath: paths[0], targetPaths: paths });
    const originalLink = await readlink(managed);
    await unlink(missing);
    await unlink(conflict);
    const external = path.join(root, 'local-edit.md');
    await writeFile(kind === 'file' ? conflict : external, '# Local replacement\n');
    if (kind === 'link') await symlink(external, conflict);
    await writeFile(globalInstructionsVaultPath(options.vaultPath, 'next'), '# Next\n');
    await assignGlobalInstructionsProfile({ ...options, profile: 'next' });

    await assert.rejects(applyGlobalInstructions(options), /Refusing to overwrite unmanaged global instructions/);
    assert.equal(await readlink(managed), originalLink);
    await assert.rejects(lstat(missing), { code: 'ENOENT' });
    assert.equal((await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents.applied_profile, 'original');
    await disableGlobalInstructions(options);
    assert.equal((await lstat(managed)).isFile(), true);
    assert.equal(await readFile(managed, 'utf8'), '# Original\n');
    assert.equal(await readFile(conflict, 'utf8'), '# Local replacement\n');
    if (kind === 'link') assert.equal(await readlink(conflict), external);
  }
});

test('remote profile selection stays pending until that device applies it', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const remote = path.join(root, 'remote', 'AGENTS.md');
  const alternate = path.join(root, 'alternate', 'AGENTS.md');
  await mkdir(path.dirname(remote), { recursive: true });
  await mkdir(path.dirname(alternate), { recursive: true });
  await writeFile(remote, '# Original\n');
  await writeFile(alternate, '# Alternate\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'remote',
    profile: 'original',
    sourcePath: remote,
  });
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'controller',
    profile: 'alternate',
    sourcePath: alternate,
  });
  const originalLink = await readlink(remote);
  const reportedBeforeAssignment = await readFile(path.join(vault, 'state', 'remote.json'), 'utf8');
  const desiredBeforeAssignment = await readFile(path.join(vault, 'devices', 'remote.json'), 'utf8');

  await assignGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'remote',
    profile: 'alternate',
  });
  let device = await loadDevice(vault, 'remote');
  assert.equal(device.instructions.agents.profile, 'alternate');
  assert.equal(device.instructions.agents.applied_profile, 'original');
  assert.equal(await readlink(remote), originalLink);
  assert.equal(await readFile(path.join(vault, 'state', 'remote.json'), 'utf8'), reportedBeforeAssignment);
  assert.equal(await readFile(path.join(vault, 'devices', 'remote.json'), 'utf8'), desiredBeforeAssignment);
  assert.equal(
    JSON.parse(await readFile(globalInstructionsAssignmentPath(vault, 'remote'), 'utf8')).profile,
    'alternate',
  );
  assert.equal(await readFile(globalInstructionsVaultPath(vault, 'original'), 'utf8'), '# Original\n');

  await initializeLocalPathState({ vaultPath: vault, deviceId: 'remote' });
  await applyGlobalInstructions({ vaultPath: vault, deviceId: 'remote' });
  await markDeviceApplied({ vaultPath: vault, deviceId: 'remote' });
  device = await loadDevice(vault, 'remote');
  assert.equal(device.instructions.agents.applied_profile, 'alternate');
  assert.equal(device.desired_generation, device.applied_generation);
  assert.equal(await readFile(remote, 'utf8'), '# Alternate\n');
  await assert.rejects(
    () => readFile(globalInstructionsVaultPath(vault, 'original'), 'utf8'),
    { code: 'ENOENT' },
  );
});

test('v0.9 device rewrites cannot erase a profile assignment from another device', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const remote = path.join(root, 'remote', 'AGENTS.md');
  const alternate = path.join(root, 'alternate', 'AGENTS.md');
  await mkdir(path.dirname(remote), { recursive: true });
  await mkdir(path.dirname(alternate), { recursive: true });
  await writeFile(remote, '# Original\n');
  await writeFile(alternate, '# Alternate\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'remote',
    profile: 'original',
    sourcePath: remote,
  });
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'controller',
    profile: 'alternate',
    sourcePath: alternate,
  });
  await assignGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'remote',
    profile: 'alternate',
  });

  const desiredPath = path.join(vault, 'devices', 'remote.json');
  await writeFile(desiredPath, `${JSON.stringify({
    version: 1,
    device_id: 'remote',
    display_name: 'remote',
    desired_generation: 0,
    applied_generation: 0,
    targets: {},
    installed: {},
    global_installed: [],
    detected: {},
  }, null, 2)}\n`);

  const desired = JSON.parse(await readFile(desiredPath, 'utf8'));
  const assignment = JSON.parse(
    await readFile(globalInstructionsAssignmentPath(vault, 'remote'), 'utf8'),
  );
  const device = await loadDevice(vault, 'remote');
  assert.equal(Object.hasOwn(desired, 'instructions'), false);
  assert.equal(assignment.profile, 'alternate');
  assert.equal(device.instructions.agents.profile, 'alternate');
  assert.equal(device.instructions.agents.applied_profile, 'original');
});

test('one device profile can safely project to both Codex and OpenCode global paths', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const source = path.join(root, 'source', 'AGENTS.md');
  const codex = path.join(root, '.codex', 'AGENTS.md');
  const opencode = path.join(root, '.config', 'opencode', 'AGENTS.md');
  await mkdir(path.dirname(source), { recursive: true });
  await mkdir(path.dirname(codex), { recursive: true });
  await mkdir(path.dirname(opencode), { recursive: true });
  await writeFile(source, '# Device profile\n');
  await writeFile(codex, '# Old Codex\n');
  await writeFile(opencode, '# Old OpenCode\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'macbook',
    sourcePath: source,
    targetPaths: [codex, opencode],
  });

  assert.equal(await readFile(codex, 'utf8'), '# Device profile\n');
  assert.equal(await readFile(opencode, 'utf8'), '# Device profile\n');
  const device = await loadLocalDevice(vault, 'macbook');
  assert.deepEqual(device.instructions.agents.paths, [codex, opencode]);
});

test('Cursor rule stays linked to the selected AGENTS.md profile as it changes', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const source = path.join(root, 'source', 'AGENTS.md');
  const codex = path.join(root, '.codex', 'AGENTS.md');
  const cursor = path.join(root, '.cursor', 'rules', 'skillsync.mdc');
  const cursorDirectory = path.join(root, 'dotfiles', '.cursor');
  const aliasDirectory = path.join(root, 'alias', '.cursor');
  const aliasedCursor = path.join(aliasDirectory, 'rules', 'skillsync.mdc');
  await mkdir(path.dirname(source), { recursive: true });
  await mkdir(path.join(cursorDirectory, 'rules'), { recursive: true });
  await mkdir(path.dirname(aliasDirectory), { recursive: true });
  await symlink(cursorDirectory, path.join(root, '.cursor'), 'dir');
  await symlink(cursorDirectory, aliasDirectory, 'dir');
  await writeFile(source, '# First version\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'shared',
    sourcePath: source,
    targetPaths: [codex, cursor, aliasedCursor],
  });

  const profile = globalInstructionsVaultPath(vault, 'shared');
  assert.equal(await realpath(codex), await realpath(profile));
  assert.equal((await lstat(cursor)).isSymbolicLink(), true);
  assert.equal(await readFile(cursor, 'utf8'),
    '---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n# First version\n');

  await writeFile(profile, '# Updated version\n');
  await applyGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
  assert.match(await readFile(cursor, 'utf8'), /# Updated version\n$/);
  assert.equal((await inspectGlobalInstructions({
    vaultPath: vault,
    profile: 'shared',
    targetPath: cursor,
  })).destinationOwned, true);
  await removeGlobalInstructionsPath({
    vaultPath: vault,
    deviceId: 'macbook',
    targetPath: aliasedCursor,
  });
  await applyGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
  assert.equal((await lstat(cursor)).isSymbolicLink(), true);
  await assert.rejects(
    () => importGlobalInstructionsProfile({
      vaultPath: vault,
      deviceId: 'other',
      profile: 'other',
      sourcePath: cursor,
    }),
    /Import an AGENTS.md file/,
  );
});

test('Cursor rule repair recognizes a missing generated file through aliased parent and vault directories', async () => {
  const physicalRoot = await tempDir();
  const root = path.join(await tempDir(), 'root');
  await symlink(physicalRoot, root, 'dir');
  const physicalVault = path.join(root, 'physical-vault');
  const vault = path.join(root, 'vault');
  const source = path.join(root, 'AGENTS.md');
  const cursor = path.join(root, '.cursor', 'rules', 'skillsync.mdc');
  await mkdir(physicalVault);
  await symlink(physicalVault, vault, 'dir');
  await writeFile(source, '# Shared\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'shared',
    sourcePath: source,
    targetPaths: [cursor],
  });
  const generatedRule = await realpath(cursor);
  await unlink(generatedRule);

  await applyGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
  assert.equal(await realpath(cursor), generatedRule);
  assert.match(await readFile(cursor, 'utf8'), /alwaysApply: true\n---\n# Shared\n$/);
});

for (const action of ['unlink', 'remote disable']) {
  test(`Cursor ${action} preserves standalone instructions when the generated rule is missing`, async () => {
    const root = await tempDir();
    const vault = path.join(root, 'vault');
    const source = path.join(root, 'AGENTS.md');
    const codex = path.join(root, '.codex', 'AGENTS.md');
    const cursor = path.join(root, '.cursor', 'rules', 'skillsync.mdc');
    await writeFile(source, '# Original\n');
    await importGlobalInstructionsProfile({
      vaultPath: vault,
      deviceId: 'macbook',
      profile: 'shared',
      sourcePath: source,
      targetPaths: [codex, cursor],
    });
    const profile = globalInstructionsVaultPath(vault);
    await writeFile(profile, '# Latest instructions\n');
    await unlink(await realpath(cursor));

    if (action === 'unlink') {
      await removeGlobalInstructionsPath({ vaultPath: vault, deviceId: 'macbook', targetPath: cursor });
      assert.equal((await lstat(codex)).isSymbolicLink(), true);
      assert.equal(await readFile(codex, 'utf8'), '# Latest instructions\n');
    }
    if (action === 'remote disable') {
      await unlink(codex);
      await writeFile(codex, '# Unmanaged local instructions\n');
      await setGlobalInstructionsProfile({ vaultPath: vault, deviceId: 'macbook', profile: null });
      const applied = await applyGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
      assert.equal(applied.enabled, false);
      assert.deepEqual(applied.prunedProfiles, ['shared']);
      assert.equal(await readFile(codex, 'utf8'), '# Unmanaged local instructions\n');
    }

    assert.equal((await lstat(cursor)).isFile(), true);
    assert.match(await readFile(cursor, 'utf8'), /alwaysApply: true\n---\n# Latest instructions\n$/);
    const device = await loadLocalDevice(vault, 'macbook');
    assert.equal(device.instructions.agents.applied_profile, action === 'unlink' ? 'shared' : null);
  });
}

for (const localRule of [null, 'matching', 'different']) {
  test(`first-time Cursor enable handles a ${localRule || 'missing'} local rule without a generated cache`, async () => {
    const root = await tempDir();
    const vault = path.join(root, 'vault');
    const profile = globalInstructionsVaultPath(vault);
    const cursor = path.join(root, '.cursor', 'rules', 'skillsync.mdc');
    const expected = '---\ndescription: Shared SkillSync instructions\nalwaysApply: true\n---\n# Shared\n';
    const localContent = localRule === 'matching' ? expected : '# Local rule\n';
    await mkdir(path.dirname(profile), { recursive: true });
    await writeFile(profile, '# Shared\n');
    if (localRule) {
      await mkdir(path.dirname(cursor), { recursive: true });
      await writeFile(cursor, localContent);
    }

    const inspected = await inspectGlobalInstructions({ vaultPath: vault, targetPath: cursor });
    assert.equal(inspected.canonicalExists, true);
    assert.equal(inspected.sameContents, localRule === 'matching');
    if (localRule === 'different') {
      await assert.rejects(
        () => enableGlobalInstructions({ vaultPath: vault, deviceId: 'macbook', targetPath: cursor }),
        /--use-vault/,
      );
      assert.equal(await readFile(cursor, 'utf8'), localContent);
    }
    const result = await enableGlobalInstructions({
      vaultPath: vault,
      deviceId: 'macbook',
      targetPath: cursor,
      strategy: localRule === 'different' ? 'use-vault' : undefined,
    });
    assert.equal((await lstat(cursor)).isSymbolicLink(), true);
    assert.equal(await readFile(cursor, 'utf8'), expected);
    assert.equal(await readFile(profile, 'utf8'), '# Shared\n');
    assert.equal(result.profile, 'shared');
    if (localRule) assert.equal(await readFile(result.backup, 'utf8'), localContent);
  });
}

test('Cursor rules preserve their format and latest profile content when switching, unlinking, and disabling', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const source = path.join(root, 'AGENTS.md');
  const codex = path.join(root, '.codex', 'AGENTS.md');
  const cursor = path.join(root, '.cursor', 'rules', 'skillsync.mdc');
  await writeFile(source, '# Original\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'shared',
    sourcePath: source,
    targetPaths: [codex, cursor],
  });
  const originalRule = await realpath(cursor);
  const alternate = globalInstructionsVaultPath(vault, 'alternate');
  await mkdir(path.dirname(alternate), { recursive: true });
  await writeFile(alternate, '# Alternate\n');
  await selectGlobalInstructionsProfile({ vaultPath: vault, deviceId: 'macbook', profile: 'alternate' });
  assert.equal(await readFile(codex, 'utf8'), '# Alternate\n');
  assert.match(await readFile(cursor, 'utf8'), /alwaysApply: true\n---\n# Alternate\n$/);
  await assert.rejects(() => lstat(originalRule), { code: 'ENOENT' });

  await writeFile(alternate, '# Updated before unlink\n');
  await removeGlobalInstructionsPath({ vaultPath: vault, deviceId: 'macbook', targetPath: cursor });
  assert.equal((await lstat(cursor)).isFile(), true);
  assert.match(await readFile(cursor, 'utf8'), /alwaysApply: true\n---\n# Updated before unlink\n$/);

  await selectGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'alternate',
    targetPaths: [codex, cursor],
  });
  const generatedRule = await realpath(cursor);
  await writeFile(alternate, '# Updated before disable\n');
  await disableGlobalInstructions({ vaultPath: vault, deviceId: 'macbook' });
  assert.equal((await lstat(cursor)).isFile(), true);
  assert.match(await readFile(cursor, 'utf8'), /alwaysApply: true\n---\n# Updated before disable\n$/);
  assert.equal(await readFile(codex, 'utf8'), '# Updated before disable\n');
  await assert.rejects(() => lstat(generatedRule), { code: 'ENOENT' });
});

for (const form of ['absolute', 'relative', 'legacy alias-relative']) {
  test(`global instructions resolve ${form} links through a symlinked config directory`, async (t) => {
    const root = await tempDir();
    t.after(() => rm(root, { recursive: true, force: true }));
    const vaultPath = path.join(root, 'vault');
    const options = { vaultPath, deviceId: 'macbook' };
    const physical = path.join(root, 'dotfiles');
    const alias = path.join(root, 'home', '.config');
    const destination = path.join(alias, 'opencode', 'AGENTS.md');
    const physicalParent = path.join(physical, 'opencode');
    await mkdir(path.dirname(alias), { recursive: true });
    await mkdir(physicalParent, { recursive: true });
    await symlink(physical, alias, 'dir');
    const profile = globalInstructionsVaultPath(vaultPath);
    await mkdir(path.dirname(profile), { recursive: true });
    await writeFile(profile, '# Shared instructions\n');
    let link = profile;
    if (form === 'relative') link = path.relative(physicalParent, profile);
    if (form === 'legacy alias-relative') link = path.relative(path.dirname(destination), profile);
    await symlink(link, destination, 'file');
    if (form === 'legacy alias-relative') await assert.rejects(readFile(destination), { code: 'ENOENT' });

    const selected = await selectGlobalInstructionsProfile({ ...options, profile: 'shared', targetPaths: [destination] });
    if (form !== 'legacy alias-relative') assert.deepEqual(selected.backups, []);
    assert.equal(await realpath(destination), await realpath(profile));
    const before = await lstat(destination);
    await applyGlobalInstructions(options);
    assert.equal((await lstat(destination)).ino, before.ino);
    assert.equal(await readFile(destination, 'utf8'), '# Shared instructions\n');
  });
}

test('global instruction discovery inventories managed and differing provider files', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const codex = path.join(root, '.codex', 'AGENTS.md');
  const opencode = path.join(root, '.config', 'opencode', 'AGENTS.md');
  await mkdir(path.dirname(codex), { recursive: true });
  await mkdir(path.dirname(opencode), { recursive: true });
  await writeFile(codex, '# Codex\n');
  await writeFile(opencode, '# OpenCode\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'macbook',
    sourcePath: codex,
  });

  const discovered = await discoverGlobalInstructions({
    vaultPath: vault,
    providerPaths: [
      { provider: 'codex', path: codex },
      { provider: 'opencode', path: opencode },
    ],
  });
  assert.equal(discovered[0].profile, 'macbook');
  assert.equal(discovered[1].profile, null);
  assert.match(discovered[1].hash, /^sha256:/);
  assert.notEqual(discovered[0].hash, discovered[1].hash);
});

test('the shared profile projects CLAUDE.md only while the Claude executable is installed', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const codex = path.join(root, '.codex', 'AGENTS.md');
  const claude = path.join(root, '.claude', 'CLAUDE.md');
  const claudeSkills = path.join(root, '.claude', 'skills');
  await mkdir(path.dirname(codex), { recursive: true });
  await writeFile(codex, '# Shared instructions\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'workstation',
    profile: 'workstation',
    sourcePath: codex,
  });

  const commandMissing = async () => false;
  let reconciled = await reconcileGlobalInstructionProviders({
    vaultPath: vault,
    deviceId: 'workstation',
    claudePath: claude,
    commandExistsFn: commandMissing,
  });
  assert.equal(reconciled.changed, false);
  await assert.rejects(() => lstat(claude), { code: 'ENOENT' });

  await addTarget({
    vaultPath: vault,
    deviceId: 'workstation',
    name: 'claude',
    targetPath: claudeSkills,
  });
  assert.equal(
    await deviceHasClaude({
      commandExistsFn: commandMissing,
    }),
    false,
  );
  reconciled = await reconcileGlobalInstructionProviders({
    vaultPath: vault,
    deviceId: 'workstation',
    claudePath: claude,
    commandExistsFn: commandMissing,
  });
  assert.equal(reconciled.changed, false);
  await assert.rejects(() => lstat(claude), { code: 'ENOENT' });

  reconciled = await reconcileGlobalInstructionProviders({
    vaultPath: vault,
    deviceId: 'workstation',
    claudePath: path.relative(process.cwd(), claude),
    commandExistsFn: async () => true,
  });
  assert.equal(reconciled.changed, true);
  await applyGlobalInstructions({ vaultPath: vault, deviceId: 'workstation' });
  assert.equal(await readFile(claude, 'utf8'), '# Shared instructions\n');
  assert.equal(
    path.resolve(path.dirname(claude), await readlink(claude)),
    globalInstructionsVaultPath(vault, 'workstation'),
  );
  await selectGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'workstation',
    profile: 'workstation',
  });
  assert.deepEqual(
    (await loadLocalDevice(vault, 'workstation')).instructions.agents.auto_paths,
    [claude],
  );

  reconciled = await reconcileGlobalInstructionProviders({
    vaultPath: vault,
    deviceId: 'workstation',
    claudePath: claude,
    commandExistsFn: commandMissing,
  });
  assert.equal(reconciled.changed, true);
  await assert.rejects(() => lstat(claude), { code: 'ENOENT' });
  assert.equal(
    (await loadLocalDevice(vault, 'workstation')).instructions.agents.paths.includes(claude),
    false,
  );
});

test('automatic Claude projection preserves differing unmanaged instructions', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const codex = path.join(root, '.codex', 'AGENTS.md');
  const claude = path.join(root, '.claude', 'CLAUDE.md');
  await mkdir(path.dirname(codex), { recursive: true });
  await mkdir(path.dirname(claude), { recursive: true });
  await writeFile(codex, '# Shared\n');
  await writeFile(claude, '# Claude only\n');
  await importGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'workstation',
    profile: 'workstation',
    sourcePath: codex,
  });

  const reconciled = await reconcileGlobalInstructionProviders({
    vaultPath: vault,
    deviceId: 'workstation',
    claudePath: claude,
    commandExistsFn: async () => true,
  });
  assert.deepEqual(reconciled.conflicts, [claude]);
  assert.equal(await readFile(claude, 'utf8'), '# Claude only\n');
  assert.equal(
    (await loadDevice(vault, 'workstation')).instructions.agents.paths.includes(claude),
    false,
  );
});

test('instruction profile names cannot escape the vault', async () => {
  const root = await tempDir();
  const source = path.join(root, 'AGENTS.md');
  await writeFile(source, '# Safe\n');
  await assert.rejects(
    () => importGlobalInstructionsProfile({
      vaultPath: path.join(root, 'vault'),
      deviceId: 'macbook',
      profile: '../outside',
      sourcePath: source,
    }),
    /one non-empty path segment/,
  );
});

test('remote instruction assignment waits for the target to report profile support', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const profile = globalInstructionsVaultPath(vault);
  const controller = path.join(root, 'controller', 'AGENTS.md');
  await mkdir(path.dirname(profile), { recursive: true });
  await mkdir(path.dirname(controller), { recursive: true });
  await writeFile(profile, '# Shared\n');
  await selectGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'controller',
    profile: 'shared',
    targetPaths: [controller],
  });

  await assert.rejects(
    () => assignGlobalInstructionsProfile({
      vaultPath: vault,
      deviceId: 'remote',
      profile: 'shared',
    }),
    /must sync with a profile-capable SkillSync version first/,
  );

  await initializeLocalPathState({ vaultPath: vault, deviceId: 'remote' });
  await applyGlobalInstructions({ vaultPath: vault, deviceId: 'remote' });
  assert.equal((await loadDevice(vault, 'remote')).instructions.version, 1);
  await assignGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'remote',
    profile: 'shared',
  });
  assert.equal((await loadDevice(vault, 'remote')).instructions.agents.profile, 'shared');
});

for (const first of ['physical', 'alias']) {
  test(`instruction paths sharing a file preserve one backup and stay linked until the last unlink (${first} first)`, async (t) => {
    const root = await tempDir();
    t.after(() => rm(root, { recursive: true, force: true }));
    const vaultPath = path.join(root, 'vault');
    const options = { vaultPath, deviceId: 'macbook' };
    const profile = globalInstructionsVaultPath(vaultPath);
    const directory = path.join(root, 'physical');
    const alias = path.join(root, 'alias');
    const localFile = path.join(directory, 'AGENTS.md');
    const aliasedFile = path.join(alias, 'AGENTS.md');
    const otherFile = path.join(root, 'other', 'AGENTS.md');
    await mkdir(path.dirname(profile), { recursive: true });
    await mkdir(directory);
    await symlink(directory, alias, 'dir');
    await writeFile(profile, '# Shared\n');
    await writeFile(localFile, '# Local\n');
    const [removed, remaining] = first === 'alias' ? [aliasedFile, localFile] : [localFile, aliasedFile];
    const selected = await selectGlobalInstructionsProfile({
      ...options, profile: 'shared', targetPaths: [removed, remaining, otherFile],
    });
    assert.equal(selected.backups.length, 1);
    assert.equal(await readFile(selected.backups[0].backup, 'utf8'), '# Local\n');
    assert.equal(await realpath(removed), await realpath(profile));

    const result = await removeGlobalInstructionsPath({ ...options, targetPath: removed });
    assert.deepEqual(result.paths, [remaining, otherFile]);
    assert.equal(await realpath(remaining), await realpath(profile));
    await writeFile(profile, '# Updated\n');
    await applyGlobalInstructions(options);
    for (const file of [removed, remaining, otherFile]) {
      assert.equal(await realpath(file), await realpath(profile));
      assert.equal(await readFile(file, 'utf8'), '# Updated\n');
    }
    await removeGlobalInstructionsPath({ ...options, targetPath: remaining });
    assert.equal((await lstat(localFile)).isFile(), true);
    assert.equal(await readFile(localFile, 'utf8'), '# Updated\n');
    assert.equal(await realpath(otherFile), await realpath(profile));
  });
}

test('instruction profile selection validates every destination before moving local files', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const profile = globalInstructionsVaultPath(vault);
  const localFile = path.join(root, 'local', 'AGENTS.md');
  const localDirectory = path.join(root, 'directory');
  await mkdir(path.dirname(profile), { recursive: true });
  await mkdir(path.dirname(localFile), { recursive: true });
  await mkdir(localDirectory, { recursive: true });
  await writeFile(profile, '# Shared\n');
  await writeFile(localFile, '# Local\n');

  await assert.rejects(
    () => selectGlobalInstructionsProfile({
      vaultPath: vault,
      deviceId: 'macbook',
      profile: 'shared',
      targetPaths: [localFile, localDirectory],
    }),
    /destination is a directory/,
  );
  assert.equal(await readFile(localFile, 'utf8'), '# Local\n');
  assert.equal(await readFile(profile, 'utf8'), '# Shared\n');

  const profileAlias = path.join(root, 'profile-alias');
  await symlink(path.dirname(profile), profileAlias, 'dir');
  for (const destination of [profile, path.join(profileAlias, 'AGENTS.md')]) {
    await assert.rejects(
      () => selectGlobalInstructionsProfile({
        vaultPath: vault,
        deviceId: 'macbook',
        profile: 'shared',
        targetPaths: [localFile, destination],
      }),
      /cannot be its vault profile file/,
    );
    assert.equal(await readFile(profile, 'utf8'), '# Shared\n');
    assert.equal(await readFile(localFile, 'utf8'), '# Local\n');
  }
});

test('skill matrix distinguishes assigned, detected, and absent skills', () => {
  const output = renderSkillDeviceMatrix({
    skills: ['paper-mcp', 'bog-hyperframes', 'product-video'],
    devices: [
      {
        device_id: 'macbook',
        installed: { 'paper-mcp': ['codex'] },
        global_installed: [],
        detected: { claude: [{ name: 'product-video', path: 'product-video' }] },
        desired_generation: 2,
        applied_generation: 2,
      },
      {
        device_id: 'devbox',
        installed: {},
        global_installed: ['bog-hyperframes'],
        desired_generation: 3,
        applied_generation: 2,
      },
    ],
    maxWidth: 120,
  });

  assert.match(output, /Skill\s+\| devbox\s+\| macbook/);
  assert.match(output, /bog-hyperframes\s+\| ✓\s+\| ·/);
  assert.match(output, /paper-mcp\s+\| ·\s+\| ✓/);
  assert.match(output, /product-video\s+\| ·\s+\| ○/);
  assert.match(output, /✓ assigned\s+○ detected locally\s+· absent/);
  assert.match(output, /Pending sync: devbox/);
});

test('matrix refreshes assignments and detections across wrapped device columns', () => {
  const device = {
    device_id: 'first-device',
    installed: { example: ['codex'] },
    global_installed: [],
    detected: { codex: [{ name: 'example' }] },
  };
  const other = { device_id: 'second-device', global_installed: ['example'] };
  const render = () => renderSkillDeviceMatrix({
    skills: ['example-with-a-long-name', 'example'],
    devices: [other, device],
    maxWidth: 40,
  });

  assert.match(render(), /example\s+\| ✓[\s\S]*Skill\s+\| second-device[\s\S]*example\s+\| ✓/);
  delete device.installed.example;
  other.global_installed = [];
  assert.match(render(), /example\s+\| ○[\s\S]*Skill\s+\| second-device[\s\S]*example\s+\| ·/);
  device.detected.codex = [];
  assert.match(render(), /example\s+\| ·/);
});

test('editable matrix stages exact device assignment changes without mutating the initial state', () => {
  const initial = [
    {
      device_id: 'macbook',
      display_name: 'MacBook',
      installed: { 'paper-mcp': ['codex'] },
      global_installed: [],
      detected: { codex: [{ name: 'paper-mcp', path: 'paper-mcp' }] },
    },
    {
      device_id: 'linux',
      display_name: 'Linux',
      installed: {},
      global_installed: [],
      detected: { claude: [{ name: 'paper-mcp', path: 'paper-mcp' }] },
    },
  ];
  const draft = structuredClone(initial);

  assert.equal(skillDeviceState(initial[0], 'paper-mcp'), 'assigned');
  assert.equal(skillDeviceState(initial[1], 'paper-mcp'), 'detected');
  assert.equal(skillDeviceMarker(initial[1], 'paper-mcp'), '○');

  setDraftSkillAssignmentTargets(draft[0], 'paper-mcp', []);
  setDraftSkillAssignmentTargets(draft[1], 'paper-mcp', ['global']);

  assert.deepEqual(matrixAssignmentChanges(initial, draft), [
    {
      deviceId: 'linux',
      displayName: 'Linux',
      skillName: 'paper-mcp',
      before: [],
      after: ['global'],
    },
    {
      deviceId: 'macbook',
      displayName: 'MacBook',
      skillName: 'paper-mcp',
      before: ['codex'],
      after: [],
    },
  ]);
  assert.deepEqual(initial[0].installed, { 'paper-mcp': ['codex'] });
  assert.deepEqual(initial[1].global_installed, []);
});

test('skill browser summarizes only the install and removal delta', () => {
  const changes = skillSelectionChanges({
    skills: ['already-installed', 'new-skill', 'removed-skill'],
    installed: ['already-installed', 'removed-skill'],
    selected: ['already-installed', 'new-skill'],
  });

  assert.deepEqual(changes, {
    toInstall: ['new-skill'],
    toUninstall: ['removed-skill'],
  });
  assert.equal(renderSkillSelectionChanges(changes), 'Install: new-skill; Remove: removed-skill');
  assert.equal(renderSkillSelectionChanges({ toInstall: [], toUninstall: [] }), 'No changes');
});

test('auto-import baselines existing local skills and adopts only newly detected skills', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await makeSkill(target, 'existing-local', '# Existing\n');
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await scanTargets({ vaultPath: vault, deviceId: 'macbook' });
  await setTargetAutoImport({
    vaultPath: vault,
    deviceId: 'macbook',
    name: 'codex',
    enabled: true,
  });

  await makeSkill(target, 'new-local', '---\nname: new-local\n---\n# New\n');
  const result = await syncVault({
    vaultPath: vault,
    deviceId: 'macbook',
    pull: false,
    pushChanges: false,
  });

  assert.deepEqual(result.autoImported.map((entry) => entry.name), ['new-local']);
  const registry = await loadRegistry(vault);
  assert.equal(registry.skills['existing-local'], undefined);
  assert.ok(registry.skills['new-local']);
  const device = await loadDevice(vault, 'macbook');
  assert.deepEqual(device.installed['new-local'], ['codex']);
  assert.equal((await lstat(path.join(target, 'new-local'))).isSymbolicLink(), true);
  assert.equal((await lstat(path.join(target, 'existing-local'))).isDirectory(), true);

  const secondSync = await syncVault({
    vaultPath: vault,
    deviceId: 'macbook',
    pull: false,
    pushChanges: false,
  });
  assert.deepEqual(secondSync.autoImported, []);
});

test('auto-import leaves a different same-name local skill untouched for explicit conflict resolution', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Vault\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await scanTargets({ vaultPath: vault, deviceId: 'macbook' });
  await setTargetAutoImport({
    vaultPath: vault,
    deviceId: 'macbook',
    name: 'codex',
    enabled: true,
  });
  await makeSkill(target, 'shared-skill', '# Local\n');

  const result = await syncVault({
    vaultPath: vault,
    deviceId: 'macbook',
    pull: false,
    pushChanges: false,
  });

  assert.deepEqual(result.autoImported, []);
  assert.equal(result.autoImportConflicts.length, 1);
  assert.equal(await readFile(path.join(target, 'shared-skill', 'SKILL.md'), 'utf8'), '# Local\n');
  assert.equal(await readFile(path.join(vault, 'skills', 'shared-skill', 'SKILL.md'), 'utf8'), '# Vault\n');
});

test('auto-import will not follow a symlinked parent outside the managed target', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  const external = path.join(root, 'external');
  await mkdir(target, { recursive: true });
  await mkdir(external, { recursive: true });
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await scanTargets({ vaultPath: vault, deviceId: 'macbook' });
  await setTargetAutoImport({
    vaultPath: vault,
    deviceId: 'macbook',
    name: 'codex',
    enabled: true,
  });
  await makeSkill(external, 'outside-skill', '# Outside\n');
  await symlink(external, path.join(target, 'linked-parent'), 'dir');

  const result = await syncVault({
    vaultPath: vault,
    deviceId: 'macbook',
    pull: false,
    pushChanges: false,
  });

  assert.deepEqual(result.autoImported, []);
  assert.equal((await loadRegistry(vault)).skills['outside-skill'], undefined);
  assert.equal(
    await readFile(path.join(external, 'outside-skill', 'SKILL.md'), 'utf8'),
    '# Outside\n',
  );
});

test('copy projection ownership requires a matching vault marker', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  const unmanaged = await makeSkill(target, 'unmanaged', '# Keep\n');
  await writeFile(path.join(unmanaged, '.skillsync-owned.json'), JSON.stringify({
    skill: 'unmanaged',
    vault: path.join(root, 'different-vault'),
  }));
  await addTarget({
    vaultPath: vault,
    deviceId: 'macbook',
    name: 'codex',
    targetPath: target,
    mode: 'copy',
  });

  await applyLinks({ vaultPath: vault, deviceId: 'macbook' });

  assert.equal(await readFile(path.join(unmanaged, 'SKILL.md'), 'utf8'), '# Keep\n');
});

test('approved local skill replacement is backed up without weakening unmanaged path protection', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  const destination = await makeSkill(target, 'shared-skill', '# Local\n');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Vault\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await installSkill({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'shared-skill',
    targets: ['codex'],
  });

  await assert.rejects(
    () => applyLinks({ vaultPath: vault, deviceId: 'macbook' }),
    /Refusing to overwrite unmanaged target path/,
  );

  await applyLinks({
    vaultPath: vault,
    deviceId: 'macbook',
    replaceUnmanagedPaths: [destination],
  });
  assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), '# Vault\n');

  await rollbackLinks({ vaultPath: vault, deviceId: 'macbook' });
  assert.equal((await lstat(destination)).isDirectory(), true);
  assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), '# Local\n');
  await assert.rejects(() => lstat(path.join(destination, '.skillsync-owned.json')), { code: 'ENOENT' });
});

test('replacement approvals for either target alias or the physical path cover the same skill', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const physicalTarget = path.join(root, 'physical-skills');
  const firstAlias = path.join(root, 'first-skills');
  const secondAlias = path.join(root, 'second-skills');
  await makeSkill(physicalTarget, 'shared-skill', '# Local\n');
  await symlink(physicalTarget, firstAlias, 'dir');
  await symlink(physicalTarget, secondAlias, 'dir');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Vault\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'first', targetPath: firstAlias });
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'second', targetPath: secondAlias });
  await installSkill({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'shared-skill',
    targets: ['second'],
  });

  const contentPath = path.join(physicalTarget, 'shared-skill', 'SKILL.md');
  for (const approved of [physicalTarget, firstAlias, secondAlias]) {
    const result = await applyLinks({
      vaultPath: vault, deviceId: 'macbook', replaceUnmanagedPaths: [path.join(approved, 'shared-skill')],
    });
    assert.equal(result.operations.length, 1);
    assert.equal(await readFile(contentPath, 'utf8'), '# Vault\n');
    await rollbackLinks({ vaultPath: vault, deviceId: 'macbook' });
    assert.equal(await readFile(contentPath, 'utf8'), '# Local\n');
  }
});

test('copy projections refuse local edits unless discarding them is explicit', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# Vault\n');
  await rebuildRegistry(vault);
  await addTarget({
    vaultPath: vault,
    deviceId: 'macbook',
    name: 'codex',
    targetPath: target,
    mode: 'copy',
  });
  await installSkill({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'shared-skill',
    targets: ['codex'],
  });
  await applyLinks({ vaultPath: vault, deviceId: 'macbook' });

  const localSkill = path.join(target, 'shared-skill', 'SKILL.md');
  await writeFile(localSkill, '# Local edit\n');

  await assert.rejects(
    () => applyLinks({ vaultPath: vault, deviceId: 'macbook' }),
    /Managed copy has local changes/,
  );
  assert.equal(await readFile(localSkill, 'utf8'), '# Local edit\n');

  await applyLinks({
    vaultPath: vault,
    deviceId: 'macbook',
    discardLocalChanges: true,
  });
  assert.equal(await readFile(localSkill, 'utf8'), '# Vault\n');
});

test('copy projections update when the vault changes without local drift', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  const vaultSkill = await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# First\n');
  await rebuildRegistry(vault);
  await addTarget({
    vaultPath: vault,
    deviceId: 'macbook',
    name: 'codex',
    targetPath: target,
    mode: 'copy',
  });
  await installSkill({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'shared-skill',
    targets: ['codex'],
  });
  await applyLinks({ vaultPath: vault, deviceId: 'macbook' });

  await writeFile(path.join(vaultSkill, 'SKILL.md'), '# Second\n');
  await rebuildRegistry(vault);
  await applyLinks({ vaultPath: vault, deviceId: 'macbook' });

  assert.equal(
    await readFile(path.join(target, 'shared-skill', 'SKILL.md'), 'utf8'),
    '# Second\n',
  );
});

test('projection apply restores every destination after a write failure', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await makeSkill(path.join(vault, 'skills'), 'alpha', '# Alpha\n');
  await makeSkill(path.join(vault, 'skills'), 'beta', '# Beta\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'alpha', targets: ['codex'] });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'beta', targets: ['codex'] });

  await assert.rejects(
    () => applyLinks({
      vaultPath: vault,
      deviceId: 'macbook',
      fault: async (index) => {
        if (index === 0) throw new Error('simulated failure');
      },
    }),
    /Projection apply failed and was rolled back/,
  );
  await assert.rejects(() => lstat(path.join(target, 'alpha')));
  await assert.rejects(() => lstat(path.join(target, 'beta')));
});

test('projection apply refuses concurrent writers', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await makeSkill(path.join(vault, 'skills'), 'alpha', '# Alpha\n');
  await makeSkill(path.join(vault, 'skills'), 'beta', '# Beta\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'alpha', targets: ['codex'] });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'beta', targets: ['codex'] });

  let releaseFirst;
  let firstOperationApplied;
  const started = new Promise((resolve) => { firstOperationApplied = resolve; });
  const release = new Promise((resolve) => { releaseFirst = resolve; });
  const first = applyLinks({
    vaultPath: vault,
    deviceId: 'macbook',
    fault: async (index) => {
      if (index !== 0) return;
      firstOperationApplied();
      await release;
    },
  });
  await started;
  try {
    await assert.rejects(
      () => applyLinks({ vaultPath: vault, deviceId: 'macbook' }),
      /Another SkillSync apply is already running/,
    );
  } finally {
    releaseFirst();
  }
  await first;
});

test('projection planning runs after interrupted apply recovery', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  await makeSkill(path.join(vault, 'skills'), 'alpha', '# Alpha\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'alpha', targets: ['codex'] });
  const first = await applyLinks({ vaultPath: vault, deviceId: 'macbook' });

  const transactionRoot = path.join(vault, '.skillsync-local', 'transactions');
  const manifestPath = path.join(transactionRoot, 'backups', 'macbook', first.backupId, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, state: 'in-progress' }, null, 2)}\n`);
  await writeFile(path.join(transactionRoot, 'in-progress.json'), `${JSON.stringify({
    version: 1,
    device_id: 'macbook',
    backup_id: first.backupId,
  }, null, 2)}\n`);

  const second = await applyLinks({ vaultPath: vault, deviceId: 'macbook' });

  assert.equal(second.applied, true);
  assert.notEqual(second.backupId, first.backupId);
  assert.equal((await lstat(path.join(target, 'alpha'))).isSymbolicLink(), true);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'recovered');
});

test('rollback restores the previous copy projection', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  const vaultSkill = await makeSkill(path.join(vault, 'skills'), 'shared-skill', '# First\n');
  await rebuildRegistry(vault);
  await addTarget({
    vaultPath: vault,
    deviceId: 'macbook',
    name: 'codex',
    targetPath: target,
    mode: 'copy',
  });
  await installSkill({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'shared-skill',
    targets: ['codex'],
  });
  await applyLinks({ vaultPath: vault, deviceId: 'macbook' });
  await writeFile(path.join(vaultSkill, 'SKILL.md'), '# Second\n');
  await rebuildRegistry(vault);
  await applyLinks({ vaultPath: vault, deviceId: 'macbook' });

  const result = await rollbackLinks({ vaultPath: vault, deviceId: 'macbook' });

  assert.equal(result.restored, 1);
  assert.equal(
    await readFile(path.join(target, 'shared-skill', 'SKILL.md'), 'utf8'),
    '# First\n',
  );
});

test('rollback restores the captured projection after its target is removed', async (t) => {
  for (const mode of ['copy', 'symlink']) for (const keepOther of [false, true]) {
    const root = await tempDir();
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'macbook' };
    const target = path.join(root, 'codex-skills');
    const destination = path.join(target, 'shared-skill');
    const skill = await makeSkill(path.join(options.vaultPath, 'skills'), 'shared-skill', '# Shared\n');
    await rebuildRegistry(options.vaultPath);
    await addTarget({ ...options, name: 'codex', targetPath: target, mode });
    if (keepOther) await addTarget({ ...options, name: 'other', targetPath: path.join(root, 'other') });
    await installSkill({ ...options, skillName: 'shared-skill', targets: ['codex'] });
    await applyLinks(options);
    await removeTargetAndPrune({ ...options, name: 'codex' });
    await assert.rejects(lstat(destination), { code: 'ENOENT' });
    await writeFile(path.join(skill, 'SKILL.md'), '# New canonical content\n');

    const result = await rollbackLinks(options);

    assert.equal(result.restored, 1);
    assert.equal((await lstat(destination)).isSymbolicLink(), mode === 'symlink');
    assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), mode === 'copy' ? '# Shared\n' : '# New canonical content\n');
    assert.deepEqual(Object.keys((await loadLocalDevice(options.vaultPath, options.deviceId)).targets), keepOther ? ['other'] : []);
  }
});

test('vault checks reject stale registry entries, secrets, and symlinks', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const skill = await makeSkill(path.join(vault, 'skills'), 'safe-skill', '# Safe\n');
  await rebuildRegistry(vault);
  await checkVault(vault);

  await writeFile(path.join(skill, 'SKILL.md'), '# Changed\n');
  await assert.rejects(() => checkVault(vault), /Registry hash is stale: safe-skill/);
  await rebuildRegistry(vault);

  await writeFile(path.join(skill, 'token.txt'), 'sk-proj-1234567890abcdefghijklmnop\n');
  await assert.rejects(() => checkVault(vault), /Possible API key: skills\/safe-skill\/token.txt/);
  await unlink(path.join(skill, 'token.txt'));
  await symlink(path.join(root, 'outside'), path.join(skill, 'outside'));
  await assert.rejects(() => checkVault(vault), /Symlinks are not allowed: skills\/safe-skill\/outside/);
  await unlink(path.join(skill, 'outside'));
  await mkdir(path.join(vault, 'state'), { recursive: true });
  await writeFile(path.join(vault, 'state', 'broken.json'), '{not json}\n');
  await assert.rejects(() => checkVault(vault), /Invalid JSON: state\/broken.json/);
});

test('Git vaults accept the empty plain-vault references directory and reject other local state', async (t) => {
  const root = await tempDir();
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const local = path.join(vault, '.skillsync-local');
  await rebuildRegistry(vault);
  await mkdir(path.join(vault, '.git'));
  await checkVault(vault);
  const unexpected = [
    ['directory', '.'], ['directory', 'other'],
    ['symlink', '.'], ['symlink', 'references'],
    ['file', 'device.json'], ['file', 'references/inventory.json'],
  ];
  for (const [type, relative] of unexpected) {
    await rm(local, { recursive: true, force: true });
    const destination = path.join(local, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    if (type === 'directory') await mkdir(destination);
    if (type === 'symlink') await symlink(root, destination, 'dir');
    if (type === 'file') await writeFile(destination, '{}');
    await assert.rejects(checkVault(vault), /Reserved local state path in Git-backed vault/);
  }
});

test('adding a skill rejects credentials before copying it into the vault', async () => {
  const root = await tempDir();
  const source = await makeSkill(root, 'unsafe-skill', '# Unsafe\n');
  const vault = path.join(root, 'vault');
  await writeFile(path.join(source, 'credentials.txt'), 'ghp_1234567890abcdefghijklmnop\n');

  await assert.rejects(
    () => addSkillToVault({ vaultPath: vault, sourcePath: source }),
    /Possible GitHub token/,
  );
  await assert.rejects(() => lstat(path.join(vault, 'skills', 'unsafe-skill')));
});

test('unused-skill sweep is disabled by default', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'library-skill', '# Library\n');
  await rebuildRegistry(vault);

  assert.equal((await loadVaultConfig(vault)).policies.delete_unassigned_skills, false);
  assert.deepEqual(await listUnusedSkills(vault), ['library-skill']);
  assert.deepEqual(await sweepUnusedSkills({ vaultPath: vault }), []);
  assert.ok((await loadRegistry(vault)).skills['library-skill']);
});

test('unused-skill sweep removes fully absent skills and protects assigned or detected skills', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex');
  await makeSkill(path.join(vault, 'skills'), 'assigned-skill', '# Assigned\n');
  await makeSkill(path.join(vault, 'skills'), 'detected-skill', '# Detected vault\n');
  await makeSkill(path.join(vault, 'skills'), 'absent-skill', '# Absent\n');
  await makeSkill(target, 'detected-skill', '# Detected local\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'assigned-skill', targets: ['codex'] });
  await scanTargets({ vaultPath: vault, deviceId: 'macbook' });
  await setVaultPolicy({ vaultPath: vault, name: 'delete_unassigned_skills', enabled: true });

  assert.deepEqual(await listUnusedSkills(vault), ['absent-skill']);
  assert.deepEqual(await sweepUnusedSkills({ vaultPath: vault }), ['absent-skill']);
  const registry = await loadRegistry(vault);
  assert.ok(registry.skills['assigned-skill']);
  assert.ok(registry.skills['detected-skill']);
  assert.equal(registry.skills['absent-skill'], undefined);
});

test('remote uninstall defers cleanup until that device applies and reports the removal', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const remoteTarget = path.join(root, 'remote');
  await makeSkill(path.join(vault, 'skills'), 'temporary-skill', '# Temporary\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'remote', name: 'codex', targetPath: remoteTarget });
  await installSkill({ vaultPath: vault, deviceId: 'remote', skillName: 'temporary-skill', targets: ['codex'] });
  await applyLinks({ vaultPath: vault, deviceId: 'remote' });
  await markDeviceApplied({ vaultPath: vault, deviceId: 'remote' });
  await scanTargets({ vaultPath: vault, deviceId: 'remote' });
  await setVaultPolicy({ vaultPath: vault, name: 'delete_unassigned_skills', enabled: true });

  const result = await uninstallSkillAndPrune({
    vaultPath: vault,
    deviceId: 'remote',
    skillName: 'temporary-skill',
  });
  assert.equal(result.pruned, false);
  assert.deepEqual(await sweepUnusedSkills({ vaultPath: vault }), []);
  assert.ok((await loadRegistry(vault)).skills['temporary-skill']);

  const syncResult = await syncVault({
    vaultPath: vault,
    deviceId: 'remote',
    pull: true,
    pushChanges: false,
  });
  assert.deepEqual(syncResult.prunedSkills, ['temporary-skill']);
  assert.equal((await loadRegistry(vault)).skills['temporary-skill'], undefined);
});

test('background sync does not persist heartbeat timestamps', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const scanRoot = path.join(root, 'hermes-skills');
  await makeSkill(path.join(scanRoot, 'openclaw-imports'), 'bog-hyperframes', '# Bog\n');

  const deviceId = 'vps';
  await addTarget({ vaultPath: vault, deviceId, name: 'hermes', targetPath: path.join(scanRoot, 'personal'), scanPath: scanRoot });
  await syncVault({ vaultPath: vault, deviceId, pull: false, pushChanges: false, heartbeat: true });
  const reported = JSON.parse(await readFile(path.join(vault, 'state', `${deviceId}.json`), 'utf8'));

  assert.equal(reported.last_seen, undefined);
});

test('deleteSkillFromVault removes the skill from registry and every device manifest', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'bog-hyperframes', '# Bog\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: path.join(root, 'codex'), mode: 'symlink' });
  await installSkill({ vaultPath: vault, deviceId: 'macbook', skillName: 'bog-hyperframes', targets: ['codex'] });

  await deleteSkillFromVault({ vaultPath: vault, skillName: 'bog-hyperframes' });

  const registry = await loadRegistry(vault);
  assert.equal(registry.skills['bog-hyperframes'], undefined);
  const device = await loadDevice(vault, 'macbook');
  assert.equal(device.installed['bog-hyperframes'], undefined);
  assert.ok(device.desired_generation > device.applied_generation);
});

test('deleteSkillFromVault reports whether it removed a folder or registry entry', async () => {
  const vault = path.join(await tempDir(), 'vault');
  for (const name of ['registered-only', 'folder-only']) await makeSkill(path.join(vault, 'skills'), name);
  await rebuildRegistry(vault);
  await rm(path.join(vault, 'skills', 'registered-only'), { recursive: true });
  const registry = await loadRegistry(vault);
  delete registry.skills['folder-only'];
  await saveRegistry(vault, registry);

  assert.equal(await deleteSkillFromVault({ vaultPath: vault, skillName: 'registered-only' }), true);
  assert.equal(await deleteSkillFromVault({ vaultPath: vault, skillName: 'folder-only' }), true);
  assert.equal(await deleteSkillFromVault({ vaultPath: vault, skillName: 'folder-only' }), false);
});

test('deleteSkillFromVault leaves a folder whose name differs only by case', async (t) => {
  const vault = path.join(await tempDir(), 'vault');
  await makeSkill(path.join(vault, 'skills'), 'demo');
  await rebuildRegistry(vault);
  // Runs where lookups ignore case, such as the default macOS filesystem.
  if (!await lstat(path.join(vault, 'skills', 'Demo')).then(() => true, () => false)) {
    t.skip('filesystem is case-sensitive');
    return;
  }

  assert.equal(await deleteSkillFromVault({ vaultPath: vault, skillName: 'Demo' }), false);
  assert.equal(await readFile(path.join(vault, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Skill\n');
  assert.ok((await loadRegistry(vault)).skills.demo);
});

test('deleteSkillFromVault removes a folder listed in decomposed Unicode form', async () => {
  const vault = path.join(await tempDir(), 'vault');
  // macOS can list `café` as `cafe` plus a combining accent; the name to delete is composed.
  const decomposed = 'café';
  await makeSkill(path.join(vault, 'skills'), decomposed);

  assert.equal(await deleteSkillFromVault({ vaultPath: vault, skillName: 'café' }), true);
  await assert.rejects(() => lstat(path.join(vault, 'skills', decomposed)), { code: 'ENOENT' });
});

test('path-like skill names and device IDs are rejected before filesystem access', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const outside = path.join(root, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'keep.txt'), 'keep');

  await assert.rejects(
    () => deleteSkillFromVault({ vaultPath: vault, skillName: '../outside' }),
    /Skill name must be one non-empty path segment/,
  );
  await assert.rejects(
    () => loadDevice(vault, '../outside'),
    /Device ID must be one non-empty path segment/,
  );
  await assert.rejects(
    () => addTarget({
      vaultPath: vault,
      deviceId: 'safe-device',
      name: '__proto__',
      targetPath: path.join(root, 'target'),
    }),
    /Target name must be one non-empty path segment/,
  );
  assert.equal(await readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
});

test('generated pack names cannot escape the vault output folders', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await makeSkill(path.join(vault, 'skills'), 'paper-mcp', '# Paper\n');
  await rebuildRegistry(vault);
  await writeFile(path.join(vault, 'groups.json'), JSON.stringify({
    packs: {
      '../escape': {
        skills: ['paper-mcp'],
      },
    },
  }));

  await assert.rejects(
    () => generateGroups({ vaultPath: vault, write: true }),
    /Pack name must be one non-empty path segment/,
  );
  await assert.rejects(() => lstat(path.join(root, 'escape.json')));
});

test('pack preview and generation agree on filenames and preserve output for invalid names', async (t) => {
  const vault = await tempDir();
  t.after(() => rm(vault, { recursive: true, force: true }));
  await makeSkill(path.join(vault, 'skills'), 'paper-mcp');
  await rebuildRegistry(vault);
  const names = ['research', 'Team notes.v2'];
  const config = path.join(vault, 'groups.json');
  const packs = Object.fromEntries(names.map((name) => [name, ['paper-mcp']]));
  await writeFile(config, JSON.stringify({ packs }));
  const packFiles = names.flatMap((name) => [`packs/${name}.json`, `groups/${name}.md`]);
  const files = ['README.md', 'GROUPS.md', ...packFiles].sort();

  assert.deepEqual((await generateGroups({ vaultPath: vault, write: false })).files.sort(), files);
  for (const file of packFiles) await assert.rejects(lstat(path.join(vault, file)), { code: 'ENOENT' });
  assert.deepEqual((await generateGroups({ vaultPath: vault, write: true })).files.sort(), files);
  for (const name of names) {
    const pack = JSON.parse(await readFile(path.join(vault, 'packs', `${name}.json`), 'utf8'));
    assert.equal(pack.name, name);
    assert.deepEqual(pack.skills, ['paper-mcp']);
    assert.match(await readFile(path.join(vault, 'groups', `${name}.md`), 'utf8'), /paper-mcp/);
  }
  const readOutputs = () => Promise.all(files.map((file) => readFile(path.join(vault, file))));
  const previous = await readOutputs();
  for (const name of ['', '.', 'reading/week one']) {
    await writeFile(config, JSON.stringify({ packs: { changed: ['paper-mcp'], [name]: ['paper-mcp'] } }));
    for (const write of [false, true]) {
      await assert.rejects(generateGroups({ vaultPath: vault, write }), /Pack name must be one non-empty path segment/);
      assert.deepEqual(await readOutputs(), previous);
      await assert.rejects(lstat(path.join(vault, 'packs', 'changed.json')), { code: 'ENOENT' });
    }
  }
});

test('device manifest payload cannot override its filename identity', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  await mkdir(path.join(vault, 'devices'), { recursive: true });
  await writeFile(path.join(vault, 'devices', 'safe-device.json'), JSON.stringify({
    version: 1,
    device_id: '../../escape',
    display_name: 'Untrusted payload',
    targets: {},
    installed: {},
    global_installed: [],
    detected: {},
  }));

  const [device] = await listDevices(vault);

  assert.equal(device.device_id, 'safe-device');
  assert.equal(device.display_name, 'Untrusted payload');
});

test('listing and loading devices keep assignments with the filename even when declarations are swapped', async (t) => {
  const vault = await tempDir();
  t.after(() => rm(vault, { recursive: true, force: true }));
  const directory = path.join(vault, 'devices');
  await mkdir(directory);
  const ids = ['desktop', 'field-laptop', 'studio.v2'];
  for (let offset = 0; offset < ids.length; offset++) {
    for (const [index, id] of ids.entries()) {
      const device = {
        device_id: ids[(index + offset) % ids.length],
        display_name: `Station ${index + 1}`,
        global_installed: [`skill-${id}`],
      };
      await writeFile(path.join(directory, `${id}.json`), JSON.stringify(device));
    }
    const devices = await listDevices(vault);
    assert.deepEqual(devices.map((device) => device.device_id), ids);
    for (const [index, id] of ids.entries()) {
      const device = await loadDevice(vault, id);
      assert.equal(device.device_id, id);
      assert.equal(device.display_name, `Station ${index + 1}`);
      assert.deepEqual(device.global_installed, [`skill-${id}`]);
      assert.deepEqual(devices[index].global_installed, device.global_installed);
    }
  }
});

test('sync applies the latest desired generation on the target device', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'remote-codex');
  await makeSkill(path.join(vault, 'skills'), 'paper-mcp', '# Paper\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'remote', name: 'codex', targetPath: target });
  await installSkill({
    vaultPath: vault,
    deviceId: 'remote',
    skillName: 'paper-mcp',
    targets: ['codex'],
  });

  const pending = await loadDevice(vault, 'remote');
  assert.ok(pending.desired_generation > pending.applied_generation);

  await syncVault({
    vaultPath: vault,
    deviceId: 'remote',
    pull: false,
    pushChanges: false,
  });

  const applied = await loadDevice(vault, 'remote');
  assert.equal(applied.applied_generation, applied.desired_generation);
  assert.equal((await lstat(path.join(target, 'paper-mcp'))).isSymbolicLink(), true);
});

test('sync restores projection changes when a later step fails', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'codex-skills');
  const instructions = path.join(root, 'AGENTS.md');
  await makeSkill(path.join(vault, 'skills'), 'paper-mcp', '# Paper\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId: 'macbook', name: 'codex', targetPath: target });
  await installSkill({
    vaultPath: vault,
    deviceId: 'macbook',
    skillName: 'paper-mcp',
    targets: ['codex'],
  });
  await setGlobalInstructionsProfile({
    vaultPath: vault,
    deviceId: 'macbook',
    profile: 'missing-profile',
  });
  await configureGlobalInstructions({
    vaultPath: vault,
    deviceId: 'macbook',
    targetPaths: [instructions],
    appliedProfile: null,
  });

  await assert.rejects(
    () => syncVault({
      vaultPath: vault,
      deviceId: 'macbook',
      pull: false,
      pushChanges: false,
    }),
    /Unknown global instructions profile: missing-profile/,
  );
  await assert.rejects(() => lstat(path.join(target, 'paper-mcp')));
  const device = await loadDevice(vault, 'macbook');
  assert.ok(device.desired_generation > device.applied_generation);
});
