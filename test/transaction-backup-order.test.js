import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyFilesystemPlan, rollbackLatestFilesystemBackup } from '../src/core/transaction.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-backup-order-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const vaultPath = path.join(root, 'vault');
  await fs.mkdir(target);
  const destination = path.join(target, 'demo');
  const backups = path.join(vaultPath, '.skillsync-local', 'transactions', 'backups', 'local');
  const options = { vaultPath, deviceId: 'local', roots: [target], operations: [{ type: 'remove', destination }] };
  return { destination, backups, options };
}

test('rollback order and retention follow apply order across clock jumps and ties', async (t) => {
  const { destination, backups, options } = await fixture(t);
  let clock = Date.UTC(2099, 11, 31, 23, 59, 59, 999);
  t.mock.method(Date, 'now', () => clock);
  await fs.mkdir(backups, { recursive: true });
  const ordinaryFile = '99991231235959999-not-a-backup';
  await fs.writeFile(path.join(backups, ordinaryFile), 'keep');
  const history = [];
  for (const delta of [0, -1000, 0, 30, -20, 1, 3600000, -2000000, 0, -3, 1, -4]) {
    clock += delta;
    const content = 'before apply ' + history.length;
    await fs.writeFile(destination, content);
    const { backupId } = await applyFilesystemPlan(options);
    if (history.length) assert.ok(backupId > history.at(-1).backupId);
    history.push({ backupId, content });
    if (history.length === 2) assert.ok(backupId.startsWith('21000101000000000-'));
    assert.deepEqual((await fs.readdir(backups)).sort(),
      [...history.slice(-10).map((item) => item.backupId), ordinaryFile].sort());
  }

  await fs.writeFile(destination, 'active local edit');
  const failure = new Error('reconciliation failed');
  await assert.rejects(applyFilesystemPlan({ ...options, afterApply() { throw failure; } }), error => error === failure);
  assert.equal(await fs.readFile(destination, 'utf8'), 'active local edit');
  // The failed apply retains its own snapshot and leaves the nine preceding successful applies available.
  for (const { backupId, content } of history.slice(-9).reverse()) {
    assert.equal((await rollbackLatestFilesystemBackup(options)).backupId, backupId);
    assert.equal(await fs.readFile(destination, 'utf8'), content);
  }
  await assert.rejects(rollbackLatestFilesystemBackup(options), /No projection backup/);
  assert.equal(await fs.readFile(path.join(backups, ordinaryFile), 'utf8'), 'keep');
});

test('exhausting the timestamp format preserves the live file and the previous backup', async (t) => {
  const { destination, backups, options } = await fixture(t);
  t.mock.method(Date, 'now', () => Date.UTC(9999, 11, 31, 23, 59, 59, 999));
  await fs.writeFile(destination, 'first');
  const { backupId } = await applyFilesystemPlan(options);
  await fs.writeFile(destination, 'second');
  await assert.rejects(applyFilesystemPlan(options), /Backup history timestamps cannot be advanced/);
  assert.equal(await fs.readFile(destination, 'utf8'), 'second');
  assert.deepEqual(await fs.readdir(backups), [backupId]);
});
