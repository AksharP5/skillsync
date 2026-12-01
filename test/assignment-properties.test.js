import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { addTarget, devicePath, installSkill, listUnusedSkills, loadDevice, setSkillTargets, sweepUnusedSkills, uninstallSkill } from '../src/core/device.js';
import { matrixAssignmentChanges, skillAssignmentTargets } from '../src/core/matrix.js';
import { loadRegistry, loadVaultConfig, rebuildRegistry } from '../src/core/registry.js';

const destinations = ['a', 'b', 'global'];
const targetsOf = (mask) => destinations.filter((_, index) => mask & (1 << index));

test('all assignment transitions preserve unrelated skills and advance generation exactly once per change', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-assignment-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const options = { vaultPath, deviceId: 'local', skillName: 'toString' };
  const manifest = devicePath(vaultPath, 'local');
  const sequenceSkill = 'shared-skill';
  for (const skillName of [sequenceSkill, options.skillName]) {
    const directory = path.join(vaultPath, 'skills', skillName);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'SKILL.md'), '# Skill\n');
  }
  await rebuildRegistry(vaultPath);
  for (const name of ['a', 'b']) await addTarget({ ...options, name, targetPath: path.join(root, name) });

  // Reuse the current-format manifest from target setup for both assignment sequences.
  const emptyManifest = await readFile(manifest, 'utf8');
  for (const steps of [
    [
      [installSkill, ['a'], ['a'], []],
      [installSkill, ['b'], ['a', 'b'], []],
      [installSkill, ['global'], ['a', 'b'], [sequenceSkill]],
    ],
    [
      [installSkill, ['a', 'b', 'global'], ['a', 'b'], [sequenceSkill]],
      [setSkillTargets, ['b'], ['b'], []],
    ],
  ]) {
    await writeFile(manifest, emptyManifest);
    let generation = (await loadDevice(vaultPath, 'local')).desired_generation;
    for (const [operation, targets, installed, globalInstalled] of steps) {
      await operation({ ...options, skillName: sequenceSkill, targets });
      const saved = await loadDevice(vaultPath, 'local');
      generation += 1;
      assert.equal(saved.desired_generation, generation);
      assert.deepEqual(saved.installed, { [sequenceSkill]: installed });
      assert.deepEqual(saved.global_installed, globalInstalled);
    }
  }

  // Bits represent presence on a, b, and the device itself. Empty input selects
  // both configured targets for install/set and every destination for uninstall.
  for (let before = 0; before < 8; before++) {
    for (let request = 0; request < 8; request++) {
      for (const [operation, expected] of [
        [installSkill, before | (request || 3)],
        [setSkillTargets, request || 3],
        [uninstallSkill, before & ~(request || 7)],
      ]) {
        const description = JSON.stringify({ operation: operation.name, before, request });
        await writeFile(manifest, JSON.stringify({
          generation: 5,
          installed: { retained: ['b'], toString: targetsOf(before).map((target) => target === 'global' ? '@global' : target) },
          globalInstalled: ['retained'],
        }));
        const initial = await loadDevice(vaultPath, 'local');
        const targets = targetsOf(request).reverse().flatMap((target) => target === 'global' ? ['@global', 'global'] : [target, target]);
        await operation({ ...options, targets });
        const after = await loadDevice(vaultPath, 'local');
        const saved = JSON.parse(await readFile(manifest, 'utf8'));

        assert.deepEqual(skillAssignmentTargets(after, 'toString'), targetsOf(expected), description);
        assert.deepEqual(skillAssignmentTargets(after, 'retained'), ['b', 'global'], description);
        assert.equal(after.desired_generation, before === expected ? 5 : 6, description);
        assert.equal(after.applied_generation, 0, description);
        assert.deepEqual(matrixAssignmentChanges([initial], [after]), before === expected ? [] : [{
          deviceId: 'local', displayName: 'local', skillName: 'toString', before: targetsOf(before), after: targetsOf(expected),
        }], description);
        if (before !== expected) {
          assert.equal(Object.hasOwn(saved.installed, 'toString'), Boolean(expected & 3), description);
          assert.deepEqual(saved.global_installed, expected & 4 ? ['retained', 'toString'] : ['retained'], description);
        }
      }
    }
  }
});

test('every target, global or detected reference on either device protects its skill from cleanup', async (t) => {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-presence-model-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const names = Array.from({ length: 64 }, (_, i) => `skill-${String(i).padStart(2, '0')}`);
  for (const name of names) {
    const folder = path.join(vaultPath, 'skills', name);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'SKILL.md'), name);
  }
  await rebuildRegistry(vaultPath);
  assert.equal((await loadVaultConfig(vaultPath)).policies.delete_unassigned_skills, false);
  assert.deepEqual(await listUnusedSkills(vaultPath), names);
  assert.deepEqual(await sweepUnusedSkills({ vaultPath }), []);
  assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills).sort(), names);

  for (const [index, deviceId] of ['legacy', 'current'].entries()) {
    const referenced = (bit) => names.filter((_, mask) => mask & (1 << (index * 3 + bit)));
    const installed = Object.fromEntries(referenced(0).map((name) => [name, ['agent']]));
    const detected = { agent: referenced(2).map((name) => ({ name, in_vault: true })) };
    const manifest = devicePath(vaultPath, deviceId);
    if (deviceId === 'legacy') {
      await writeFile(manifest, JSON.stringify({ installed, globalInstalled: referenced(1), detected }));
    } else {
      await writeFile(manifest, JSON.stringify({ installed, global_installed: referenced(1) }));
      await writeFile(path.join(vaultPath, 'state', 'current.json'), JSON.stringify({ detected }));
    }
  }
  assert.deepEqual(await listUnusedSkills(vaultPath), [names[0]]);
  assert.deepEqual(await sweepUnusedSkills({ vaultPath, requirePolicy: false }), [names[0]]);
  assert.deepEqual((await readdir(path.join(vaultPath, 'skills'))).sort(), names.slice(1));
});
