import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs, { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { tempDir } from '../test-support/temp-dir.js';
import { acquireDirectoryLease } from '../src/core/lease.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';

test('a worker cannot replace a live lease held by another worker in the same process', async (t) => {
  const root = await tempDir(t);
  const release = await acquireDirectoryLease(root);
  t.after(release);
  const earlier = new Date(Date.now() - 60_000);
  await fs.utimes(root, earlier, earlier);
  const before = await fs.stat(root);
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
  const exited = once(worker, 'exit');
  let message;
  worker.once('message', (result) => { message = result; });

  // The worker delivers all messages before its final exit event.
  const [exitCode] = await exited;
  assert.equal(exitCode, 0, 'Lease worker exited unsuccessfully');
  assert.equal(typeof message, 'string', 'Lease worker exited without a result');
  assert.match(message, /Another SkillSync apply is already running/);
  assert.equal((await fs.stat(root)).mtimeMs, before.mtimeMs, 'a busy check must leave the lock directory alone');
});

test('a stale lock is reclaimed after its PID is reused during the same boot', {
  skip: !existsSync(`/proc/${process.ppid}/stat`),
}, async (t) => {
  const root = await tempDir(t);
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
    const root = await tempDir(t);
    const release = await acquireDirectoryLease(root);
    t.after(release);
    const lock = path.join(root, 'lock');
    const [owner] = await fs.readdir(lock);
    const ownerFile = path.join(lock, layout === 'legacy' ? 'owner.json' : owner);
    if (layout === 'legacy') await fs.rename(path.join(lock, owner), ownerFile);
    const original = await fs.readFile(ownerFile);
    const older = new Date(Date.now() - 120_000);
    await fs.utimes(lock, older, older);

    const failure = Object.assign(new Error('Cannot read lease owner'), { code: 'EIO' });
    await scopedMock(t, 'readFile', (readFile, ...args) => {
      if (args[0] === ownerFile) return Promise.reject(failure);
      return readFile(...args);
    }, () => assert.rejects(acquireDirectoryLease(root), (error) => error === failure));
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
