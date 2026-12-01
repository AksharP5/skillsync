import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyFilesystemPlan, rollbackLatestFilesystemBackup } from '../src/core/transaction.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';

for (const deferRecovery of [false, true]) {
  const recovery = deferRecovery ? 'during the next apply' : 'immediately';
  test(`a partial manual rollback recovers ${recovery} and preserves both attempts`, async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-rollback-retry-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const vaultPath = path.join(root, 'vault');
    const target = path.join(root, 'target');
    const destinations = ['first', 'second'].map((name) => path.join(target, name));
    const operations = [];
    for (const destination of destinations) {
      const source = path.join(root, path.basename(destination));
      await fs.mkdir(destination, { recursive: true });
      await fs.mkdir(source);
      await fs.writeFile(path.join(destination, 'SKILL.md'), 'Original\n');
      await fs.writeFile(path.join(source, 'SKILL.md'), 'Updated\n');
      operations.push({ type: 'copy', destination, source });
    }
    const options = { vaultPath, deviceId: 'local', roots: [target] };
    const { backupId } = await applyFilesystemPlan({ ...options, operations });
    const transactionRoot = path.join(vaultPath, '.skillsync-local', 'transactions');
    const backupPath = path.join(transactionRoot, 'backups', 'local', backupId);
    const notes = path.join(destinations[0], 'notes.md');
    await fs.writeFile(notes, 'First local edit\n');

    await scopedMock(t, 'cp', async (cp, source, ...args) => {
      if (source === path.join(backupPath, 'entries', '1')) throw new Error('Restore interrupted');
      if (deferRecovery && source.startsWith(path.join(backupPath, 'replaced-'))) {
        throw new Error('Recovery interrupted');
      }
      return cp(source, ...args);
    }, () => assert.rejects(rollbackLatestFilesystemBackup(options), /Restore interrupted/));

    if (deferRecovery) {
      await assert.rejects(fs.lstat(notes), { code: 'ENOENT' });
      await applyFilesystemPlan({ ...options, roots: [] });
    }
    assert.equal(await fs.readFile(notes, 'utf8'), 'First local edit\n');
    assert.equal(await fs.readFile(path.join(destinations[0], 'SKILL.md'), 'utf8'), 'Updated\n');
    const [firstSnapshot] = (await fs.readdir(backupPath)).filter((name) => name.startsWith('replaced-'));
    await fs.writeFile(notes, 'Second local edit\n');

    const result = await rollbackLatestFilesystemBackup(options);
    assert.equal(result.backupId, backupId);
    for (const destination of destinations) {
      assert.equal(await fs.readFile(path.join(destination, 'SKILL.md'), 'utf8'), 'Original\n');
    }
    assert.equal(await fs.readFile(path.join(backupPath, firstSnapshot, 'entries', '0', 'notes.md'), 'utf8'), 'First local edit\n');
    assert.equal(await fs.readFile(path.join(result.replacedPath, 'entries', '0', 'notes.md'), 'utf8'), 'Second local edit\n');
  });
}

for (const damage of ['invalid JSON', 'unknown state', 'unreadable link']) {
  test(`rollback stops at a backup with ${damage} and skips unfinished backups after repair`, async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-latest-backup-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const vaultPath = path.join(root, 'vault');
    const target = path.join(root, 'target');
    const destination = path.join(target, 'demo');
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    await fs.mkdir(destination, { recursive: true });
    await fs.writeFile(path.join(destination, 'SKILL.md'), 'Original\n');
    const sourceFile = path.join(source, 'SKILL.md');
    const options = { vaultPath, deviceId: 'local', roots: [target] };
    const operations = [{ type: 'copy', destination, source }];
    await fs.writeFile(sourceFile, 'First update\n');
    const first = await applyFilesystemPlan({ ...options, operations });
    await fs.writeFile(sourceFile, 'Second update\n');
    const { backupId } = await applyFilesystemPlan({ ...options, operations });
    const backups = path.join(vaultPath, '.skillsync-local', 'transactions', 'backups', 'local');
    const manifest = path.join(backups, backupId, 'manifest.json');
    const saved = await fs.readFile(manifest);
    await fs.unlink(manifest);
    if (damage === 'unreadable link') await fs.symlink('manifest.json', manifest);
    else await fs.writeFile(manifest, damage === 'invalid JSON' ? '{' : JSON.stringify({ ...JSON.parse(saved), state: 'unknown' }));
    await assert.rejects(rollbackLatestFilesystemBackup(options), (error) => {
      const message = damage === 'unknown state' ? 'Invalid projection backup manifest' : 'Could not read projection backup';
      assert.ok(error.message.includes(message) && error.message.includes(backupId));
      if (damage === 'unreadable link') assert.equal(error.cause.code, 'ELOOP');
      return true;
    });
    assert.equal(await fs.readFile(path.join(destination, 'SKILL.md'), 'utf8'), 'Second update\n');
    await fs.unlink(manifest);
    await fs.writeFile(manifest, saved);
    for (const state of ['missing', 'in-progress']) {
      const interrupted = path.join(backups, `29990101000000000-${state}`);
      await fs.mkdir(interrupted);
      if (state !== 'missing') await fs.writeFile(path.join(interrupted, 'manifest.json'), JSON.stringify({ state }));
    }
    for (const [id, bytes] of [[backupId, 'First update\n'], [first.backupId, 'Original\n']]) {
      assert.equal((await rollbackLatestFilesystemBackup(options)).backupId, id);
      assert.equal(await fs.readFile(path.join(destination, 'SKILL.md'), 'utf8'), bytes);
    }
  });
}

test('a failed capture preserves live files and earlier rollback even when its cleanup fails', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-capture-cleanup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  await fs.mkdir(target);
  const files = ['a', 'b'].map((name) => path.join(target, name));
  const options = {
    vaultPath: path.join(root, 'vault'), deviceId: 'local', roots: [target],
    operations: files.map((destination) => ({ type: 'remove', destination })),
  };
  for (const failedFile of files) {
    for (const file of files) await fs.writeFile(file, 'before');
    const previous = await applyFilesystemPlan(options);
    for (const file of files) await fs.writeFile(file, 'edited');

    const capture = new Error('Backup volume full');
    const cleanup = new Error('Backup directory became read-only');
    const backups = path.join(options.vaultPath, '.skillsync-local', 'transactions', 'backups', 'local');
    const copyFile = fs.copyFile;
    const remove = fs.rm;
    const copyMock = t.mock.method(fs, 'copyFile', (source, ...args) => {
      if (source === failedFile) throw capture;
      return copyFile(source, ...args);
    });
    const removeMock = t.mock.method(fs, 'rm', (directory, ...args) => {
      if (path.dirname(directory) === backups) throw cleanup;
      return remove(directory, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(applyFilesystemPlan(options), (error) => {
        assert.ok(error.message.includes(capture.message));
        assert.ok(error.message.includes(cleanup.message));
        assert.deepEqual(error.errors, [capture, cleanup]);
        assert.equal(error.cause, capture);
        return true;
      });
    } finally {
      copyMock.mock.restore();
      removeMock.mock.restore();
      syncBuiltinESMExports();
    }
    for (const file of files) assert.equal(await fs.readFile(file, 'utf8'), 'edited');
    assert.equal((await rollbackLatestFilesystemBackup(options)).backupId, previous.backupId);
    for (const file of files) assert.equal(await fs.readFile(file, 'utf8'), 'before');
  }
});

test('interrupting rollback snapshot capture keeps local edits and releases the space for retry', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-rollback-capture-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const target = path.join(root, 'target');
  await fs.mkdir(target);
  const destinations = ['first', 'second'].map(name => path.join(target, name));
  const options = { vaultPath, deviceId: 'local', roots: [target] };
  for (const destination of destinations) await fs.writeFile(destination, 'original');
  const operations = destinations.map(destination => ({ type: 'remove', destination }));
  const { backupId } = await applyFilesystemPlan({ ...options, operations });
  const transactions = path.join(vaultPath, '.skillsync-local', 'transactions');
  const backup = path.join(transactions, 'backups', 'local', backupId);
  const before = await fs.readdir(backup);
  for (const destination of destinations) await fs.writeFile(destination, 'edited ' + path.basename(destination));

  for (const phase of [...destinations, 'manifest']) {
    const method = phase === 'manifest' ? 'rename' : 'copyFile';
    const original = fs[method];
    const failure = Object.assign(new Error('Rollback backup volume full'), { code: 'ENOSPC' });
    const mock = t.mock.method(fs, method, async (from, to, ...args) => {
      if (from === phase) {
        await fs.writeFile(to, 'partial copy');
        throw failure;
      }
      if (phase === 'manifest' && to.startsWith(path.join(backup, 'replaced-')) && path.basename(to) === 'manifest.json') throw failure;
      return original(from, to, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(rollbackLatestFilesystemBackup(options), error => error === failure);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await fs.readdir(backup), before, phase);
    await assert.rejects(fs.lstat(path.join(transactions, 'in-progress.json')), { code: 'ENOENT' });
    for (const destination of destinations) {
      assert.equal(await fs.readFile(destination, 'utf8'), 'edited ' + path.basename(destination));
    }
  }
  const { replacedPath } = await rollbackLatestFilesystemBackup(options);
  for (const [index, destination] of destinations.entries()) {
    assert.equal(await fs.readFile(destination, 'utf8'), 'original');
    assert.equal(await fs.readFile(path.join(replacedPath, 'entries', String(index)), 'utf8'), 'edited ' + path.basename(destination));
  }
});
