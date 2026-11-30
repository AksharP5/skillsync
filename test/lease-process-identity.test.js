import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { acquireDirectoryLease } from '../src/core/lease.js';

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-lease-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('a worker cannot replace a live lease held by another worker in the same process', async (t) => {
  const root = await temporaryRoot(t);
  const release = await acquireDirectoryLease(root);
  t.after(release);
  const moduleUrl = new URL('../src/core/lease.js', import.meta.url);
  const source = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { acquireDirectoryLease } from ${JSON.stringify(moduleUrl.href)};
    try {
      const release = await acquireDirectoryLease(workerData);
      await release();
      parentPort.postMessage('Acquired live lease');
    } catch (error) {
      parentPort.postMessage(error.message);
    }
  `;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { workerData: root });
  t.after(() => worker.terminate());

  const [message] = await once(worker, 'message');
  assert.match(message, /Another SkillSync apply is already running/);
});

test('a stale lock is reclaimed after its PID is reused during the same boot', {
  skip: !existsSync(`/proc/${process.ppid}/stat`),
}, async (t) => {
  const root = await temporaryRoot(t);
  const lock = path.join(root, 'lock');
  await mkdir(lock);
  await writeFile(path.join(lock, 'owner.json'), JSON.stringify({
    version: 1, pid: process.ppid, start_ticks: '0',
  }));

  const release = await acquireDirectoryLease(root);
  await release();
  await assert.rejects(acquireDirectoryLease(root, {
    recover: () => { throw new Error('Recovery error'); },
  }), /Recovery error/);
});

for (const layout of ['current', 'legacy']) {
  test(`a ${layout} owner whose record cannot be read keeps its lease, while a stale malformed record can be reclaimed`, async (t) => {
    const root = await temporaryRoot(t);
    const release = await acquireDirectoryLease(root);
    t.after(release);
    const lock = path.join(root, 'lock');
    const [owner] = await fs.readdir(lock);
    const ownerFile = path.join(lock, layout === 'legacy' ? 'owner.json' : owner);
    if (layout === 'legacy') await fs.rename(path.join(lock, owner), ownerFile);
    const original = await fs.readFile(ownerFile);
    const older = new Date(Date.now() - 120_000);
    await fs.utimes(lock, older, older);

    const readFile = fs.readFile;
    const failure = Object.assign(new Error('Cannot read lease owner'), { code: 'EIO' });
    const read = t.mock.method(fs, 'readFile', (...args) => {
      if (args[0] === ownerFile) return Promise.reject(failure);
      return readFile(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(acquireDirectoryLease(root), (error) => error === failure);
    } finally {
      read.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await fs.readFile(ownerFile), original);
    await assert.rejects(acquireDirectoryLease(root), /already running/);
    await writeFile(ownerFile, '{');
    const now = new Date();
    await fs.utimes(lock, now, now);
    await assert.rejects(acquireDirectoryLease(root), /already starting/);
    await fs.utimes(lock, older, older);
    const replacement = await acquireDirectoryLease(root);
    await replacement();
    assert.deepEqual(await fs.readdir(root), []);
  });
}
