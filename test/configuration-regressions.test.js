import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { saveConfig } from '../src/core/config.js';
import { addTarget, inspectTargets, installSkill, loadDevice, loadLocalDevice, planLinks, sweepUnusedSkills, uninstallSkill } from '../src/core/device.js';
import { writeJson } from '../src/core/fs.js';
import { git } from '../src/core/git.js';
import { generateGroups } from '../src/core/groups.js';
import { importGlobalInstructionsProfile, reconcileGlobalInstructionProviders } from '../src/core/instructions.js';
import { renderSkillDeviceMatrix, skillAssignmentTargets } from '../src/core/matrix.js';
import { addSkillToVault, deleteSkillFromVault, saveRegistry } from '../src/core/registry.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-configuration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('saving config preserves a dangling dotfiles symlink', async (t) => {
  const root = await fixture(t);
  const configPath = path.join(root, 'config.json');
  await symlink('missing.json', configPath);

  await assert.rejects(saveConfig({ deviceId: 'local' }, configPath), { code: 'ENOENT' });
  assert.equal(await readlink(configPath), 'missing.json');
});

test('a target cannot use a regular file as its install or scan directory', async (t) => {
  const root = await fixture(t);
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'skills');
  const file = path.join(root, 'notes.md');
  await writeFile(file, 'notes');
  const options = { vaultPath, deviceId: 'local', name: 'codex' };

  await assert.rejects(addTarget({ ...options, targetPath: file }), /Skill target is not a directory/);
  await assert.rejects(addTarget({ ...options, targetPath, scanPath: file }), /Scan path is not a directory/);
  assert.deepEqual((await loadDevice(vaultPath, 'local')).targets, {});
});

test('a circular local symlink does not block scan or projection planning', async (t) => {
  const root = await fixture(t);
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'skills');
  const options = { vaultPath, deviceId: 'local' };
  await mkdir(path.join(targetPath, 'local'), { recursive: true });
  await writeFile(path.join(targetPath, 'local', 'SKILL.md'), '# Local skill');
  await symlink('loop', path.join(targetPath, 'loop'));
  await addTarget({ ...options, name: 'codex', targetPath });

  assert.deepEqual((await inspectTargets(options)).skills.map((skill) => skill.name), ['local']);
  assert.deepEqual((await planLinks(options)).operations, []);
  assert.equal(await readlink(path.join(targetPath, 'loop')), 'loop');
});

test('automatic cleanup requires a boolean policy opt-in', async (t) => {
  const root = await fixture(t);
  const vaultPath = path.join(root, 'vault');
  const sourcePath = path.join(root, 'demo');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'SKILL.md'), '# Demo');
  await addSkillToVault({ vaultPath, sourcePath });
  for (const value of [undefined, null, false, 0, 1, 'false', 'true', [], {}, true]) {
    await writeJson(path.join(vaultPath, 'vault.json'), { version: 1, policies: { delete_unassigned_skills: value } });
    const skill = path.join(vaultPath, 'skills', 'demo', 'SKILL.md');
    assert.deepEqual(await sweepUnusedSkills({ vaultPath }), value === true ? ['demo'] : []);
    if (value === true) await assert.rejects(readFile(skill), { code: 'ENOENT' });
    else assert.equal(await readFile(skill, 'utf8'), '# Demo');
  }
});

test('a failed registry write restores assignments and removes the provisional legacy report', {
  skip: !process.getuid || process.getuid() === 0,
}, async (t) => {
  const root = await fixture(t);
  const vaultPath = path.join(root, 'vault');
  const sourcePath = path.join(root, 'demo');
  await git(['init', vaultPath]);
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'SKILL.md'), '# Demo');
  await addSkillToVault({ vaultPath, sourcePath });
  const manifestPath = path.join(vaultPath, 'devices', 'worker.json');
  const original = {
    version: 1,
    device_id: 'worker',
    display_name: 'Worker',
    desired_generation: 2,
    installed: { demo: ['codex'] },
    detected: { codex: [{ name: 'demo' }] },
  };
  await writeJson(manifestPath, original);

  await chmod(vaultPath, 0o500);
  try {
    await assert.rejects(deleteSkillFromVault({ vaultPath, skillName: 'demo' }), { code: 'EACCES' });
  } finally {
    await chmod(vaultPath, 0o700);
  }

  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')), original);
  await assert.rejects(readFile(path.join(vaultPath, 'state', 'worker.json')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(vaultPath, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Demo');
});

test('the ungrouped category includes configured skills and skills without a category', async (t) => {
  const vaultPath = await fixture(t);
  const names = ['first', 'second', 'third'];
  await saveRegistry(vaultPath, { skills: Object.fromEntries(names.map((name) => [name, {}])) });
  const select = (bits) => names.filter((_, i) => bits & (1 << i));
  for (let grouped = 0; grouped < 8; grouped++) {
    for (let explicit = 0; explicit < 8; explicit++) {
      const listed = select(explicit);
      await writeJson(path.join(vaultPath, 'groups.json'), {
        categories: { named: select(grouped), ungrouped: [...listed, ...listed] },
      });
      await generateGroups({ vaultPath });
      const page = await readFile(path.join(vaultPath, 'GROUPS.md'), 'utf8');
      const section = page.match(/<summary>Ungrouped \((\d+)\)<\/summary>([\s\S]*?)<\/details>/);
      assert.ok(section);
      const expected = select(explicit | ~grouped);
      assert.equal(Number(section[1]), expected.length);
      assert.deepEqual([...section[2].matchAll(/^- \[([^\]]+)\]/gm)].map((match) => match[1]), expected);
    }
  }
});

test('automatic Claude link changes roll back if local configuration cannot be saved', async (t) => {
  const root = await fixture(t);
  const vaultPath = path.join(root, 'vault');
  const deviceId = 'local';
  const options = { vaultPath, deviceId };
  const sourcePath = path.join(root, 'AGENTS.md');
  const claudePath = path.join(root, 'claude', 'CLAUDE.md');
  await writeFile(sourcePath, '# Instructions');
  await importGlobalInstructionsProfile({ ...options, profile: 'shared', sourcePath });
  const reconcile = (installed) => reconcileGlobalInstructionProviders({
    ...options, claudePath, commandExistsFn: async () => installed,
  });
  const localState = path.join(vaultPath, '.skillsync-local', 'devices', 'local.json');
  const failLocalSave = async (operation) => {
    const original = fs.rename;
    const mock = t.mock.method(fs, 'rename', async (source, destination) => {
      if (destination === localState) throw Object.assign(new Error('Local state write failed'), { code: 'EIO' });
      return original(source, destination);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(operation, { code: 'EIO' });
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  };

  await failLocalSave(() => reconcile(true));
  await assert.rejects(readlink(claudePath), { code: 'ENOENT' });

  await reconcile(true);
  const link = await readlink(claudePath);
  await failLocalSave(() => reconcile(false));

  assert.equal(await readlink(claudePath), link);
  assert.equal(await readFile(claudePath, 'utf8'), '# Instructions');
  assert.deepEqual((await loadLocalDevice(vaultPath, deviceId)).instructions.agents.auto_paths, [claudePath]);
});

test('a long skill and device name fit the matrix table on a narrow terminal', () => {
  const devices = ['a-device-with-a-long-name', 'b-device-with-a-long-name', 'short'];
  for (const maxWidth of [40, 41, 58, 60, 80, 120]) {
    const output = renderSkillDeviceMatrix({
      skills: ['a-skill-with-a-name-longer-than-the-whole-terminal', 'short'],
      devices: devices.map((device_id) => ({ device_id })),
      maxWidth,
    });
    const table = output.split('\n\n✓ assigned')[0];
    assert.ok(table.split('\n').every((row) => row.length <= maxWidth), output);
    for (const header of ['a-device-with-a…', 'b-device-with-a…', 'short']) {
      assert.ok(table.split('\n').some((row) => row.startsWith('Skill') && row.includes(header)), output);
    }
  }
});

test('a skill whose name matches an inherited object method can be installed and removed', async (t) => {
  const root = await fixture(t);
  const vaultPath = path.join(root, 'vault');
  const sourcePath = path.join(root, 'demo');
  const targetPath = path.join(root, 'skills');
  const options = { vaultPath, deviceId: 'local', skillName: 'toString' };
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'SKILL.md'), '# Demo');
  await addSkillToVault({ vaultPath, sourcePath, name: options.skillName });
  await addTarget({ ...options, name: 'codex', targetPath });

  assert.deepEqual(skillAssignmentTargets(await loadDevice(vaultPath, options.deviceId), options.skillName), []);
  const installed = await installSkill({ ...options, targets: ['codex'] });
  assert.deepEqual(skillAssignmentTargets(installed, options.skillName), ['codex']);
  const uninstalled = await uninstallSkill(options);
  assert.deepEqual(skillAssignmentTargets(uninstalled, options.skillName), []);
});
