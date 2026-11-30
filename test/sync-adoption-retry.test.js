import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { addTarget, installSkills, loadLocalDevice, managedProjections, scanTargets } from '../src/core/device.js';
import { rebuildRegistry, setVaultPolicy } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

async function makeSkill(directory, body = '# Complete skill\n') {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'SKILL.md'), body);
}

for (const mode of ['copy', 'symlink']) {
  test(`failed ${mode} adoption report preserves the baseline and ordinary sync retry`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-adoption-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local', pull: false, pushChanges: false };
    const targetPath = path.join(root, 'target');
    const destination = path.join(targetPath, 'demo');
    await addTarget({ ...options, name: 'codex', targetPath, mode });
    await scanTargets(options);
    const before = await loadLocalDevice(options.vaultPath, 'local');
    const content = '---\nname: demo\n---\n# Complete user-authored skill\n';
    await makeSkill(destination, content);

    const statePath = path.join(options.vaultPath, 'state', 'local.json');
    const originalRename = fs.rename;
    const failure = Object.assign(new Error('Simulated full report filesystem'), { code: 'ENOSPC' });
    let injected = false;
    const mock = t.mock.method(fs, 'rename', async (source, target, ...args) => {
      if (!injected && target === statePath) {
        const report = JSON.parse(await readFile(source, 'utf8'));
        if (report.applied_generation === 1 && report.detected.codex.some((skill) => skill.name === 'demo')) {
          injected = true;
          throw failure;
        }
      }
      return originalRename(source, target, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => syncVault(options), (error) => error === failure);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }

    assert.equal(injected, true);
    const after = await loadLocalDevice(options.vaultPath, 'local');
    assert.deepEqual(after.detected, before.detected);
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).detected.codex, []);
    assert.equal(after.applied_generation, before.applied_generation);
    assert.deepEqual(after.installed, { demo: ['codex'] });
    assert.equal(after.desired_generation, 1);
    assert.equal((await lstat(destination)).isDirectory(), true);
    assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), content);

    const retry = await syncVault(options);

    assert.deepEqual(retry.autoImported.map(({ name }) => name), ['demo']);
    assert.equal((await lstat(destination)).isSymbolicLink(), mode === 'symlink');
    assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), content);
    assert.equal((await managedProjections(options))[0].status, 'ok');
    const applied = await loadLocalDevice(options.vaultPath, 'local');
    assert.equal(applied.applied_generation, applied.desired_generation);
    assert.deepEqual(applied.detected.codex.map(({ name }) => name), ['demo']);
    assert.deepEqual((await syncVault(options)).autoImported, []);
  });
}

test('cleanup uses the current local scan and keeps every other device reference', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-staged-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const options = { vaultPath, deviceId: 'local', pushChanges: false };
  const remote = { vaultPath, deviceId: 'other' };
  const target = path.join(root, 'target');
  const otherTarget = path.join(root, 'other-target');
  const cases = [];
  for (const before of [false, true]) {
    for (const now of [false, true]) {
      for (const reference of ['none', 'detected', 'assigned', 'both', 'global']) {
        const name = `${before ? 'seen' : 'new'}-${now ? 'present' : 'absent'}-${reference}`;
        cases.push({ name, before, now, reference });
        await makeSkill(path.join(vaultPath, 'skills', name), `# Canonical ${name}\n`);
        if (before) await makeSkill(path.join(target, name), `# Standalone ${name}\n`);
        if (reference === 'detected' || reference === 'both') await makeSkill(path.join(otherTarget, name));
      }
    }
  }
  await rebuildRegistry(vaultPath);
  await addTarget({ ...options, name: 'codex', targetPath: target, autoImport: false });
  await addTarget({ ...remote, name: 'codex', targetPath: otherTarget, autoImport: false });
  const names = entries => entries.map(({ name }) => name).sort();
  await installSkills({ ...remote, targets: ['codex'], skillNames: names(cases.filter(c => ['assigned', 'both'].includes(c.reference))) });
  await installSkills({ ...remote, targets: ['global'], skillNames: names(cases.filter(c => c.reference === 'global')) });
  await scanTargets(remote);
  await scanTargets(options);
  for (const { name, before, now } of cases) {
    if (!before && now) await makeSkill(path.join(target, name), `# Standalone ${name}\n`);
    if (before && !now) await rm(path.join(target, name), { recursive: true });
  }
  await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
  const first = await syncVault(options);
  assert.deepEqual(first.prunedSkills, names(cases.filter(c => !c.now && c.reference === 'none')));
  for (const { name, now, reference } of cases) {
    const canonical = path.join(vaultPath, 'skills', name, 'SKILL.md');
    if (now || reference !== 'none') assert.equal(await readFile(canonical, 'utf8'), `# Canonical ${name}\n`);
    else await assert.rejects(lstat(canonical), { code: 'ENOENT' });
    if (now) assert.equal(await readFile(path.join(target, name, 'SKILL.md'), 'utf8'), `# Standalone ${name}\n`);
  }
  const reported = await loadLocalDevice(vaultPath, 'local');
  assert.deepEqual(names(reported.detected.codex), names(cases.filter(c => c.now)));
  assert.deepEqual(reported.installed, {});

  await rm(target, { recursive: true });
  const second = await syncVault(options);
  assert.deepEqual(second.prunedSkills, names(cases.filter(c => c.now && c.reference === 'none')));
  const reportPath = path.join(options.vaultPath, 'state', 'local.json');
  const baselinePath = path.join(options.vaultPath, '.skillsync-local', 'devices', 'local.json');
  const unchanged = await Promise.all([reportPath, baselinePath].map((file) => readFile(file, 'utf8')));
  await syncVault(options);
  assert.deepEqual(await Promise.all([reportPath, baselinePath].map((file) => readFile(file, 'utf8'))), unchanged);
});
