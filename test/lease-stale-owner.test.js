import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { acquireDirectoryLease } from '../src/core/lease.js';

test('lease ownership follows the recorded process incarnation for both owner formats', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-lease-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = path.join(root, 'lock');
  const release = await acquireDirectoryLease(root);
  const [name] = await readdir(lock);
  const own = JSON.parse(await readFile(path.join(lock, name), 'utf8'));
  await release();

  const scenarios = [
    ['legacy live PID', { pid: process.pid }, true],
    ['same process', own, true],
    ['another worker', { ...own, process: 'another-worker' }, true],
    ['earlier process', { pid: process.pid, process: 'earlier' }, false],
    ['previous time origin', { ...own, time_origin: own.time_origin - 1 }, false],
  ];
  if (own.boot_id && existsSync(`/proc/${process.ppid}/stat`)) {
    for (const pid of [process.pid, process.ppid]) {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const start = /^\d+ \(.*\) (.*)$/.exec(stat.trim())[1].split(' ')[19];
      for (const boot of ['current', 'old']) {
        for (const processStart of ['current', 'old']) {
          const owner = {
            pid, boot_id: boot === 'current' ? own.boot_id : 'previous-boot',
            start_ticks: processStart === 'current' ? start : '0',
          };
          scenarios.push([`pid ${pid}, ${boot} boot, ${processStart} start`, owner, boot === 'current' && processStart === 'current']);
        }
      }
    }
  }

  for (const ownerName of [name, 'owner.json']) {
    for (const [label, owner, live] of scenarios) {
      await mkdir(lock);
      await writeFile(path.join(lock, ownerName), JSON.stringify({ version: 1, ...owner }));
      if (live) {
        await assert.rejects(acquireDirectoryLease(root), /already running/, label);
        assert.deepEqual(await readdir(lock), [ownerName], label);
        await rm(lock, { recursive: true });
      } else {
        const releaseReplacement = await acquireDirectoryLease(root);
        await releaseReplacement();
        assert.deepEqual(await readdir(root), [], label);
      }
    }
  }
});
