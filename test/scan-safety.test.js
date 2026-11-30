import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { addTarget, loadDevice, loadLocalDevice, scanTargets } from '../src/core/device.js';
import { rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

test('invalid detected names preserve the last valid inventory and remain recoverable', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-scan-names-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scanPath = path.join(root, 'scan');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
  await addTarget({ ...options, name: 'codex', targetPath: scanPath, autoImport: false });
  await mkdir(path.join(scanPath, 'seen'), { recursive: true });
  await writeFile(path.join(scanPath, 'seen', 'SKILL.md'), '# Seen\n');
  const baseline = await scanTargets(options);
  const reportPath = path.join(options.vaultPath, 'state', 'local.json');
  const report = await readFile(reportPath, 'utf8');
  await mkdir(path.join(scanPath, 'pending'));
  await writeFile(path.join(scanPath, 'pending', 'SKILL.md'), '# Pending\n');
  for (const reserved of ['__proto__', 'prototype', 'constructor', '.', '..']) {
    const spelling = `--${reserved.toUpperCase()}--`;
    for (const [directory, content] of [
      [spelling, '# Use the directory name\n'],
      ['example', `---\nname: "${spelling}"\n---\n`],
    ]) {
      const skillPath = path.join(scanPath, directory);
      await mkdir(skillPath);
      await writeFile(path.join(skillPath, 'SKILL.md'), content);
      await assert.rejects(scanTargets(options), /Detected skill name/);
      assert.equal(await readFile(reportPath, 'utf8'), report);
      assert.deepEqual((await loadLocalDevice(options.vaultPath, options.deviceId)).detected, baseline.detected);
      await rm(skillPath, { recursive: true });
    }
  }
  await mkdir(path.join(scanPath, 'corrected'));
  await writeFile(path.join(scanPath, 'corrected', 'SKILL.md'), '# Corrected\n');
  assert.deepEqual((await scanTargets(options)).detected.codex.map((skill) => skill.name), ['corrected', 'pending', 'seen']);
});

for (const throughSymlink of [false, true]) {
  test(`failed ${throughSymlink ? 'symlink target inspection' : 'directory read'} preserves inventory and prevents cleanup`, {
    skip: !process.getuid || process.getuid() === 0,
  }, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-scan-safety-'));
    const scanPath = path.join(root, 'scan');
    const sourceRoot = throughSymlink ? path.join(root, 'source') : path.join(scanPath, 'source');
    await mkdir(path.join(sourceRoot, 'example'), { recursive: true });
    t.after(async () => {
      await chmod(sourceRoot, 0o755);
      await rm(root, { recursive: true, force: true });
    });
    const vaultPath = path.join(root, 'vault');
    const vaultSkill = path.join(vaultPath, 'skills', 'example', 'SKILL.md');
    const localSkill = path.join(sourceRoot, 'example', 'SKILL.md');
    await mkdir(path.dirname(vaultSkill), { recursive: true });
    await writeFile(vaultSkill, '# Canonical content\n');
    await writeFile(localSkill, '# Local content\n');
    await mkdir(scanPath, { recursive: true });
    if (throughSymlink) await symlink(path.dirname(localSkill), path.join(scanPath, 'example'), 'dir');
    await rebuildRegistry(vaultPath);
    const options = { vaultPath, deviceId: 'test-device' };
    await addTarget({ ...options, name: 'codex', targetPath: path.join(root, 'target'), scanPath, autoImport: false });
    const baseline = await scanTargets(options);
    assert.deepEqual(baseline.detected.codex.map((skill) => skill.name), ['example']);
    const reportedBefore = (await loadDevice(vaultPath, options.deviceId)).detected;
    await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
    await chmod(sourceRoot, throughSymlink ? 0o000 : 0o111);

    await assert.rejects(
      () => syncVault({ ...options, pull: true, pushChanges: false }),
      { code: 'EACCES' },
    );

    assert.deepEqual((await loadDevice(vaultPath, options.deviceId)).detected, reportedBefore);
    assert.deepEqual((await loadLocalDevice(vaultPath, options.deviceId)).detected, baseline.detected);
    assert.equal(await readFile(vaultSkill, 'utf8'), '# Canonical content\n');
    await chmod(sourceRoot, 0o755);
    assert.equal(await readFile(localSkill, 'utf8'), '# Local content\n');
  });
}

test('scans allow missing roots and ignore dangling directory symlinks', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-scan-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scanPath = path.join(root, 'scan');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'test-device' };
  await addTarget({ ...options, name: 'codex', targetPath: scanPath });
  assert.deepEqual((await scanTargets(options)).detected.codex, []);
  await mkdir(path.join(scanPath, 'example'), { recursive: true });
  await writeFile(path.join(scanPath, 'example', 'SKILL.md'), '# Example\n');
  await symlink(path.join(root, 'missing'), path.join(scanPath, 'dangling'), 'dir');

  const device = await scanTargets(options);

  assert.deepEqual(device.detected.codex.map((skill) => skill.name), ['example']);
});
