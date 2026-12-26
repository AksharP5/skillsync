import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';
import { hashDirectory } from '../src/core/fs.js';
import { applyFilesystemPlan } from '../src/core/transaction.js';

async function fixture(t) {
  const root = await tempDir(t, 'skillsync-lock-recovery-');
  const vaultPath = path.join(root, 'vault');
  const target = path.join(root, 'target');
  const source = path.join(root, 'source');
  const destination = path.join(target, 'demo');
  await mkdir(source);
  await mkdir(destination, { recursive: true });
  await writeFile(path.join(source, 'SKILL.md'), '# New\n');
  await writeFile(path.join(destination, 'SKILL.md'), '# Old\n');
  const transactions = path.join(vaultPath, '.skillsync-local', 'transactions');
  const lock = path.join(transactions, 'lock');
  const ownerPath = path.join(lock, 'owner.json');
  const options = {
    vaultPath,
    deviceId: 'local',
    roots: [target],
    operations: [{ type: 'copy', source, destination, marker: { source_hash: await hashDirectory(source, { includeExecutableBits: true }) } }],
  };
  return { root, target, destination, transactions, lock, ownerPath, options };
}

async function interrupted(t) {
  const current = await fixture(t);
  const applied = await applyFilesystemPlan(current.options);
  const manifestPath = path.join(current.transactions, 'backups', 'local', applied.backupId, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, state: 'in-progress' }));
  await writeFile(path.join(current.transactions, 'in-progress.json'), JSON.stringify({
    version: 1, device_id: 'local', backup_id: applied.backupId,
  }));
  return { ...current, manifestPath };
}

test('an EEXIST recovery failure releases its lock and retries in the same process', async (t) => {
  const { target, destination, lock, manifestPath, options } = await interrupted(t);
  const failure = Object.assign(new Error('A file is at the target path'), { code: 'EEXIST', path: target });
  await scopedMock(t, 'mkdir', async (originalMkdir, directory, ...args) => {
    if (directory === target) throw failure;
    return originalMkdir(directory, ...args);
  }, () => assert.rejects(() => applyFilesystemPlan(options), (error) => error === failure));
  await assert.rejects(() => lstat(lock), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'in-progress');

  await applyFilesystemPlan(options);

  assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), '# New\n');
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'recovered');
  await assert.rejects(() => lstat(lock), { code: 'ENOENT' });
});

test('an owner-file write failure releases the acquired lock and preserves the original error', async (t) => {
  const { lock, destination, options } = await fixture(t);
  const failure = Object.assign(new Error('Owner filesystem is full'), { code: 'ENOSPC' });
  await scopedMock(t, 'writeFile', async (originalWrite, file, ...args) => {
    if (path.dirname(path.dirname(file)) === path.dirname(lock)
      && path.basename(path.dirname(file)).startsWith('.lock-')) throw failure;
    return originalWrite(file, ...args);
  }, () => assert.rejects(() => applyFilesystemPlan(options), (error) => error === failure));
  await assert.rejects(() => lstat(lock), { code: 'ENOENT' });
  assert.deepEqual((await readdir(path.dirname(lock))).filter(name => name.startsWith('.lock-')), []);
  assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), '# Old\n');

  await applyFilesystemPlan(options);

  assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), '# New\n');
});

for (const owner of ['live', 'starting']) {
  test(`a ${owner} writer keeps its lock when another apply is refused`, async (t) => {
    const { lock, ownerPath, destination, options } = await fixture(t);
    await mkdir(lock, { recursive: true });
    const contents = JSON.stringify({ version: 1, pid: process.pid });
    if (owner === 'live') await writeFile(ownerPath, contents);

    await assert.rejects(() => applyFilesystemPlan(options),
      owner === 'live' ? /already running/ : /already starting/);

    assert.equal((await lstat(lock)).isDirectory(), true);
    if (owner === 'live') assert.equal(await readFile(ownerPath, 'utf8'), contents);
    else assert.deepEqual(await readdir(lock), []);
    assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), '# Old\n');
  });
}

test('a dead writer lock permits interrupted recovery before applying the plan', async (t) => {
  const { lock, ownerPath, manifestPath, destination, options } = await interrupted(t);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  await mkdir(lock);
  await writeFile(ownerPath, JSON.stringify({ version: 1, pid: child.pid }));

  await applyFilesystemPlan(options);

  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'recovered');
  assert.equal(await readFile(path.join(destination, 'SKILL.md'), 'utf8'), '# New\n');
  await assert.rejects(() => lstat(lock), { code: 'ENOENT' });
});

test('a failed lock acquisition never removes a competing writer’s lock', async (t) => {
  const { lock, ownerPath, options } = await fixture(t);
  const contents = JSON.stringify({ version: 1, pid: process.pid });
  const failure = Object.assign(new Error('Cannot create the lock'), { code: 'EACCES', path: lock });
  await scopedMock(t, 'mkdir', async (originalMkdir, directory, ...args) => {
    if (path.dirname(directory) === path.dirname(lock)
      && path.basename(directory).startsWith('.lock-')) {
      await originalMkdir(lock);
      await writeFile(ownerPath, contents);
      throw failure;
    }
    return originalMkdir(directory, ...args);
  }, () => assert.rejects(() => applyFilesystemPlan(options), (error) => error === failure));

  assert.equal(await readFile(ownerPath, 'utf8'), contents);
});

test('a sync killed while copying a skill leaves nothing behind after the next one', async (t) => {
  const { target, destination, options } = await fixture(t);
  await rm(destination, { recursive: true });
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { applyFilesystemPlan } from ${JSON.stringify(new URL('../src/core/transaction.js', import.meta.url).href)};
    const { rename } = fs;
    fs.rename = (from, to) => to === ${JSON.stringify(destination)} ? process.kill(process.pid, 'SIGKILL') : rename(from, to);
    syncBuiltinESMExports();
    await applyFilesystemPlan(${JSON.stringify(options)});
  `], { stdio: 'inherit' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  assert.equal((await readdir(target)).length, 1);

  await applyFilesystemPlan({ ...options, operations: [] });
  assert.deepEqual(await readdir(target), []);
  await applyFilesystemPlan(options);
  assert.deepEqual(await readdir(target), ['demo']);
});
