import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyFilesystemPlan, rollbackLatestFilesystemBackup } from '../src/core/transaction.js';

async function snapshot(file) {
  const info = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (info.isSymbolicLink()) return { link: await fs.readlink(file) };
  if (info.isFile()) return { bytes: await fs.readFile(file), mode: info.mode & 0o777 };
  const children = {};
  for (const name of await fs.readdir(file)) children[name] = await snapshot(path.join(file, name));
  return { children, mode: info.mode & 0o777 };
}

test('every failed operation prefix restores the original targets and permits the same plan to retry', async (t) => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-roundtrip-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const source = path.join(root, 'source');
  await fs.mkdir(target);
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'SKILL.md'), '# Replacement');
  const operations = [];
  for (const kind of ['absent', 'file', 'directory', 'link']) {
    for (const type of ['copy', 'remove', 'symlink']) {
      const destination = path.join(target, `${kind}-${type}`);
      if (kind === 'file') await fs.writeFile(destination, type, { mode: 0o650 });
      if (kind === 'link') await fs.symlink('missing-relative-target', destination);
      if (kind === 'directory') {
        await fs.mkdir(destination, { mode: 0o750 });
        await fs.writeFile(path.join(destination, 'notes'), Buffer.from([0, 255, type.length]));
        await fs.symlink('notes', path.join(destination, 'shortcut'));
      }
      operations.push({ type, source, destination });
    }
  }
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local', roots: [target], operations };
  const original = await snapshot(target);
  for (const failedAt of operations.keys()) {
    const failure = new Error('interrupted at operation ' + failedAt);
    await assert.rejects(applyFilesystemPlan({
      ...options,
      fault(index) { if (index === failedAt) throw failure; },
    }), error => error.cause === failure);
    assert.deepEqual(await snapshot(target), original, failure.message);
  }
  await applyFilesystemPlan(options);
  for (const { type, destination } of operations) {
    if (type === 'copy') assert.deepEqual(await snapshot(destination), await snapshot(source));
    if (type === 'symlink') assert.equal(await fs.realpath(destination), await fs.realpath(source));
    if (type === 'remove') assert.equal(await snapshot(destination), null);
  }
  await rollbackLatestFilesystemBackup(options);
  assert.deepEqual(await snapshot(target), original);
});
