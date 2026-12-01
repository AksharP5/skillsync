import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyFilesystemPlan, rollbackLatestFilesystemBackup } from '../src/core/transaction.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';

test('failed backup attempts leave the last successful snapshot available', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-incomplete-backup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const target = path.join(root, 'target');
  const destination = path.join(target, 'notes');
  await fs.mkdir(target);
  const options = { vaultPath, deviceId: 'local', roots: [target], operations: [{ type: 'remove', destination }] };
  await fs.writeFile(destination, 'original');
  const first = await applyFilesystemPlan(options);
  await fs.writeFile(destination, 'edited');
  const backups = path.join(vaultPath, '.skillsync-local', 'transactions', 'backups', 'local');
  for (const method of ['rename', 'chmod']) {
    await t.test(`failed initial manifest ${method} discards the captured payload`, async (t) => {
      const previousBackups = (await fs.readdir(backups)).sort();
      const ioError = Object.assign(new Error('Cannot publish the backup manifest'), { code: 'EIO' });
      await scopedMock(t, method, async (operation, from, to, ...rest) => {
        const manifest = method === 'rename' ? to : from;
        if (path.basename(manifest) === 'manifest.json' && JSON.parse(await fs.readFile(from)).state === 'in-progress') {
          throw ioError;
        }
        return operation(from, to, ...rest);
      }, () => assert.rejects(applyFilesystemPlan(options), (error) => error === ioError));
      assert.equal(await fs.readFile(destination, 'utf8'), 'edited');
      assert.deepEqual((await fs.readdir(backups)).sort(), previousBackups);
    });
  }
  const error = Object.assign(new Error('Backup volume full'), { code: 'ENOSPC' });
  await scopedMock(t, 'copyFile', (copyFile, from, ...args) => {
    if (from === destination) throw error;
    return copyFile(from, ...args);
  }, async () => {
    for (let attempt = 0; attempt <= 10; attempt++) {
      await assert.rejects(applyFilesystemPlan(options), failure => failure === error);
      assert.equal(await fs.readFile(destination, 'utf8'), 'edited');
    }
  });
  assert.deepEqual(await fs.readdir(backups), [first.backupId]);
  // Simulate old crashes before the manifest or recovery marker could be published.
  for (let attempt = 0; attempt < 10; attempt++) {
    const unfinished = path.join(backups, `2099010100000000${attempt}-interrupted`);
    await fs.mkdir(unfinished);
    if (attempt % 2) {
      await fs.writeFile(path.join(unfinished, 'manifest.json'), JSON.stringify({ state: 'in-progress' }));
    }
  }
  // Damaged metadata can still contain a completed state left from a previous run.
  for (const state of ['rolled-back', 'recovered']) {
    for (const field of ['id', 'version', 'device_id', 'roots', 'entries']) {
      const id = `20990201000000000-${state}-${field}`;
      const directory = path.join(backups, id);
      await fs.mkdir(directory);
      const manifest = { id, version: 1, device_id: 'local', roots: [target], state, entries: [{ destination, type: 'missing' }] };
      delete manifest[field];
      await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
    }
  }
  for (const type of ['file', 'directory']) {
    for (let i = 0; i < 5; i++) {
      const id = `2099030100000000${i}-${type}`;
      const directory = path.join(backups, id);
      await fs.mkdir(directory);
      const stored = path.join(directory, 'payload');
      if (i % 2 && type === 'file') await fs.mkdir(stored);
      if (i % 2 && type === 'directory') await fs.writeFile(stored, 'wrong type');
      await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({
        id, version: 1, device_id: 'local', roots: [target], state: 'recovered',
        entries: [{ destination, type, stored, mode: 0o644 }],
      }));
    }
  }
  const corrupt = path.join(backups, '20000101000000000-damaged');
  await fs.mkdir(corrupt);
  await fs.writeFile(path.join(corrupt, 'manifest.json'), '{');
  const second = await applyFilesystemPlan(options);
  for (const [result, content] of [[second, 'edited'], [first, 'original']]) {
    assert.equal((await rollbackLatestFilesystemBackup(options)).backupId, result.backupId);
    assert.equal(await fs.readFile(destination, 'utf8'), content);
  }
  await assert.rejects(rollbackLatestFilesystemBackup(options), /Could not read projection backup.*damaged/);
  assert.equal(await fs.readFile(path.join(corrupt, 'manifest.json'), 'utf8'), '{');
});
