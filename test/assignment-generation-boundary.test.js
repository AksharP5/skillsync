import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyMatrixAssignments, installSkill, uninstallSkill } from '../src/core/device.js';
import { writeJson } from '../src/core/fs.js';
import { deleteSkillFromVault, rebuildRegistry } from '../src/core/registry.js';

const max = Number.MAX_SAFE_INTEGER;
const notesPath = 'skills/notes/SKILL.md';
const assetsPath = 'skills/notes/example.bin';
const manifestPaths = ['a-peer', 'worker', 'z-untouched'].flatMap((device) =>
  [`devices/${device}.json`, `state/${device}.json`]);
const notes = '# Notes\n';
const asset = Buffer.from([0, 255, 10]);

function matrixChange(deviceId, skillName) {
  return { deviceId, displayName: deviceId, skillName, before: [], after: ['global'] };
}

const scenarios = [
  { name: 'install', apply: installSkill, before: [], after: ['notes'], advance: 1 },
  { name: 'uninstall', apply: uninstallSkill, before: ['notes'], after: [], advance: 1 },
  { name: 'repeat install', apply: installSkill, before: ['notes'], after: ['notes'], advance: 0 },
  {
    name: 'matrix batch',
    before: [],
    after: ['extra', 'notes'],
    advance: 2,
    apply: ({ vaultPath }) => applyMatrixAssignments({
      vaultPath,
      changes: [
        matrixChange('a-peer', 'extra'),
        matrixChange('worker', 'notes'),
        matrixChange('worker', 'extra'),
      ],
    }),
  },
  {
    name: 'vault deletion',
    before: ['notes'],
    after: [],
    advance: 1,
    apply: deleteSkillFromVault,
  },
];

for (const { name, apply, before, after, advance } of scenarios) {
  for (const generation of [max - 2, max - 1, max, 2 ** 53, 2 ** 53 + 2]) {
    test(`${name} with desired generation ${generation}`, async (t) => {
      const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-assignment-generation-'));
      t.after(() => rm(vaultPath, { recursive: true, force: true }));
      for (const [file, data] of [[notesPath, notes], [assetsPath, asset], ['skills/extra/SKILL.md', '# Extra\n']]) {
        const destination = path.join(vaultPath, file);
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o750 });
        await writeFile(destination, data);
      }
      await rebuildRegistry(vaultPath);
      for (const [device_id, original, global_installed] of [
        ['a-peer', 7, ['notes']],
        ['worker', generation, before],
        ['z-untouched', 2 ** 53, []],
      ]) {
        await writeJson(path.join(vaultPath, 'devices', `${device_id}.json`), {
          version: 1, device_id, generation: original, installed: {}, global_installed,
        });
        await writeJson(path.join(vaultPath, 'state', `${device_id}.json`), {
          version: 1, device_id, applied_generation: original, display_name: device_id, targets: {}, detected: {},
        });
      }
      const read = (file) => readFile(path.join(vaultPath, file));
      const files = [...manifestPaths, 'registry.json', notesPath, assetsPath];
      const contents = await Promise.all(files.map(read));
      const mode = (await lstat(path.join(vaultPath, 'skills/notes'))).mode;
      const action = () => apply({ vaultPath, deviceId: 'worker', skillName: 'notes', targets: ['global'] });

      if (advance && generation > max - advance) {
        await assert.rejects(action, /device worker: desired generation .* has no safe successor/);
        assert.deepEqual(await Promise.all(files.map(read)), contents);
        assert.equal((await lstat(path.join(vaultPath, 'skills/notes'))).mode, mode);
        return;
      }

      await action();
      if (!advance) {
        assert.deepEqual(await Promise.all(files.map(read)), contents);
        return;
      }
      assert.deepEqual(JSON.parse(await read('devices/worker.json')), {
        version: 1, device_id: 'worker', generation: generation + advance, installed: {}, global_installed: after,
      });
      for (const file of manifestPaths.filter((file) => file.startsWith('state/') || file.includes('z-untouched'))) {
        assert.deepEqual(await read(file), contents[files.indexOf(file)]);
      }
      const deletion = name === 'vault deletion';
      const matrix = name === 'matrix batch';
      assert.deepEqual(JSON.parse(await read('devices/a-peer.json')), {
        version: 1, device_id: 'a-peer', generation: deletion || matrix ? 8 : 7,
        installed: {}, global_installed: deletion ? [] : matrix ? ['extra', 'notes'] : ['notes'],
      });
      if (deletion) {
        await assert.rejects(lstat(path.join(vaultPath, 'skills/notes')), { code: 'ENOENT' });
        assert.deepEqual(Object.keys(JSON.parse(await read('registry.json')).skills), ['extra']);
      } else {
        assert.deepEqual(await Promise.all(['registry.json', notesPath, assetsPath].map(read)), contents.slice(-3));
      }
    });
  }
}
