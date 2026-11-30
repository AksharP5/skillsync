import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { applyFilesystemPlan, rollbackLatestFilesystemBackup } from '../src/core/transaction.js';

test('rollback preserves post-apply edits regardless of which kind of entry replaces the projection', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-rollback-edits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'target');
  const source = path.join(root, 'source');
  await mkdir(source);
  await writeFile(path.join(source, 'SKILL.md'), '# Vault');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local', roots: [target] };
  const kinds = ['file', 'directory', 'symlink', 'missing'];
  const operations = kinds.map(kind => ({ type: 'copy', source, destination: path.join(target, kind) }));
  await applyFilesystemPlan({ ...options, operations });

  for (const { destination } of operations) {
    const kind = path.basename(destination);
    if (kind !== 'directory') await rm(destination, { recursive: true });
    if (kind === 'directory') await writeFile(path.join(destination, 'notes.md'), 'Edited directory');
    if (kind === 'file') await writeFile(destination, Buffer.from([0, 255]));
    if (kind === 'symlink') await symlink('../my-local-edit', destination);
  }

  const { replacedPath } = await rollbackLatestFilesystemBackup(options);
  const { entries } = JSON.parse(await readFile(path.join(replacedPath, 'manifest.json'), 'utf8'));
  assert.deepEqual(entries.map(entry => entry.type), kinds);
  for (const entry of entries) {
    await assert.rejects(readlink(entry.destination), { code: 'ENOENT' });
    if (entry.type === 'directory') assert.equal(await readFile(path.join(entry.stored, 'notes.md'), 'utf8'), 'Edited directory');
    if (entry.type === 'file') assert.deepEqual(await readFile(entry.stored), Buffer.from([0, 255]));
    if (entry.type === 'symlink') assert.equal(entry.link, '../my-local-edit');
  }
});
