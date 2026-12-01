import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { addTarget, applyLinks, installSkills, loadDevice, loadLocalDevice, planLinks, saveDevice, scanTargets } from '../src/core/device.js';
import { rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';

const exec = promisify(execFile);
const deviceModule = new URL('../src/core/device.js', import.meta.url).href;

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
  test(`a realpath failure on a ${throughSymlink ? 'symlinked' : 'direct'} skill preserves the report until retry`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-scan-realpath-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const scan = path.join(root, 'scan');
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
    await mkdir(path.join(scan, 'seen'), { recursive: true });
    await writeFile(path.join(scan, 'seen', 'SKILL.md'), '# Seen\n');
    await addTarget({ ...options, name: 'codex', targetPath: scan, autoImport: false });
    await scanTargets(options);
    const report = path.join(options.vaultPath, 'state', 'local.json');
    const before = await readFile(report);
    const pending = path.join(scan, 'pending');
    const source = throughSymlink ? path.join(root, 'pending') : pending;
    await mkdir(source);
    await writeFile(path.join(source, 'SKILL.md'), '# Pending\n');
    if (throughSymlink) await symlink(source, pending, 'dir');

    const error = Object.assign(new Error('Cannot resolve the skill directory'), { code: 'EIO' });
    await scopedMock(t, 'realpath', (realpath, file, ...args) => {
      if (file === pending) throw error;
      return realpath(file, ...args);
    }, () => assert.rejects(scanTargets(options), (failure) => failure === error));
    assert.deepEqual(await readFile(report), before);
    const retry = await scanTargets(options);
    assert.deepEqual(retry.detected.codex.map((skill) => skill.name), ['pending', 'seen']);
  });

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

test('missing scan roots and unresolvable links leave neighboring skills and links intact', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-scan-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scanPath = path.join(root, 'scan');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'test-device' };
  await addTarget({ ...options, name: 'codex', targetPath: scanPath });
  assert.deepEqual((await scanTargets(options)).detected.codex, []);
  await mkdir(path.join(scanPath, 'example'), { recursive: true });
  await writeFile(path.join(scanPath, 'example', 'SKILL.md'), '# Example\n');
  const links = [
    ['dangling', path.join(root, 'missing')],
    ['not-directory', 'example/SKILL.md/child'],
    ['cycle-a', 'cycle-b'], ['cycle-b', 'cycle-a'],
  ];
  for (const [name, to] of links) await symlink(to, path.join(scanPath, name), 'dir');
  assert.deepEqual((await scanTargets(options)).detected.codex.map((skill) => skill.name), ['example']);
  assert.deepEqual((await planLinks(options)).operations, []);
  for (const [name, to] of links) assert.equal(await fs.readlink(path.join(scanPath, name)), to);
});

test('scan persistence is locale independent while inspection retains display order', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-scan-collation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local' };
  for (const parent of ['z', 'ø']) {
    for (const directory of [path.join(vaultPath, 'skills', parent), path.join(targetPath, parent, 'alpha')]) {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, 'SKILL.md'), `# ${parent}\n`);
    }
  }
  // Put projection destinations beside the duplicate-name local skills in the scan.
  const installed = path.join(targetPath, 'installed');
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath: installed, scanPath: targetPath, autoImport: false });
  await installSkills({ ...options, skillNames: ['z', 'ø'], targets: ['codex'] });
  await applyLinks(options);

  const localPath = path.join(vaultPath, '.skillsync-local', 'devices', 'local.json');
  const reportPath = path.join(vaultPath, 'state', 'local.json');
  const snapshot = () => Promise.all([localPath, reportPath].map((file) => readFile(file, 'utf8')));
  let first;
  for (const [locale, names] of [
    ['en_US.UTF-8', ['ø', 'z']],
    ['sv_SE.UTF-8', ['z', 'ø']],
    ['en_US.UTF-8', ['ø', 'z']],
  ]) {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
      const { scanTargets, inspectTargets } = await import(process.argv[1]);
      const options = JSON.parse(process.argv[2]);
      await scanTargets(options);
      console.log(JSON.stringify((await inspectTargets(options)).skills.map(({ path }) => path)));
    `, deviceModule, JSON.stringify(options)], {
      env: { ...process.env, HOME: root, LANG: locale, LC_ALL: locale }, timeout: 20_000,
    });
    assert.deepEqual(JSON.parse(stdout), [
      ...names.map((name) => name + '/alpha'), ...names.map((name) => 'installed/' + name),
    ], locale);
    const current = await snapshot();
    if (first) assert.deepEqual(current, first, locale);
    first ??= current;
  }
  const [local, report] = first.map((value) => JSON.parse(value).detected.codex);
  assert.deepEqual(local.map(({ path }) => path), ['z/alpha', 'ø/alpha', 'installed/z', 'installed/ø']);
  assert.deepEqual(report, [
    { name: 'alpha', in_vault: false }, { name: 'z', in_vault: true }, { name: 'ø', in_vault: true },
  ]);
  for (const name of ['z', 'ø']) {
    assert.equal(await readFile(path.join(installed, name, 'SKILL.md'), 'utf8'), `# ${name}\n`);
  }

  // Keep canonically equivalent spellings distinct, without requiring both as directory names.
  const device = await loadLocalDevice(vaultPath, 'local');
  const [decomposed, composed] = ['cafe\u0301', 'café'];
  const alternate = { name: decomposed, path: 'alternate', in_vault: true };
  let saved;
  for (const names of [[composed, decomposed], [decomposed, composed]]) {
    device.detected.codex = [...names.map((name) => ({ name, path: name })), alternate];
    await saveDevice(vaultPath, device);
    const current = await snapshot();
    if (saved) assert.deepEqual(current, saved);
    saved ??= current;
  }
  assert.deepEqual(JSON.parse(saved[1]).detected.codex, [
    { name: decomposed, in_vault: true }, { name: composed, in_vault: false },
  ]);
});
