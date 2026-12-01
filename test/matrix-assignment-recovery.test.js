import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { recoverMatrixAssignments, writeMatrixAssignments } from '../src/core/matrix-assignment-transaction.js';

async function readSnapshot(file) {
  try {
    return { bytes: await readFile(file), mode: (await stat(file)).mode & 0o777 };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function putSnapshot(file, snapshot) {
  if (snapshot === null) {
    await rm(file, { force: true });
  } else {
    await writeFile(file, snapshot.bytes);
    await chmod(file, snapshot.mode);
  }
}

test('matrix recovery restores every interrupted staging prefix and resumes after interrupted recovery', {
  skip: process.platform === 'win32',
}, async (t) => {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-matrix-recovery-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const journal = path.join(vaultPath, 'matrix-assignments.json');
  for (const directory of ['state', 'devices']) await mkdir(path.join(vaultPath, directory));
  const options = {
    vaultPath,
    journal,
    readHead: async () => 'a'.repeat(40),
    beginReports: async () => {},
    finishReports: async () => {},
  };
  const interrupted = new Error('Interrupted after saving the recovery record');

  for (const count of [1, 2, 3]) {
    const updates = Array.from({ length: count }, (_, index) => ({
      directory: index === 0 ? 'state' : 'devices',
      deviceId: `worker-${index}`,
      value: { generation: index + 1 },
    }));
    const files = updates.map(({ directory, deviceId }) => path.join(vaultPath, directory, deviceId + '.json'));
    const setFiles = (snapshots) => Promise.all(files.map((file, index) => putSnapshot(file, snapshots[index])));
    const assertFiles = async (expected, label) => {
      assert.deepEqual(await Promise.all(files.map(readSnapshot)), expected, label);
    };

    for (let present = 0; present < 1 << count; present++) {
      const original = files.map((_, index) => present & (1 << index)
        ? { bytes: Buffer.from(' { "generation" : 0 }\r\n'), mode: index % 2 ? 0o640 : 0o600 }
        : null);
      const staged = original.map((before, index) => ({
        bytes: Buffer.from(`{\n  "generation": ${index + 1}\n}\n`),
        mode: before?.mode ?? (0o666 & ~process.umask()),
      }));
      await setFiles(original);
      let stop = false;
      await assert.rejects(writeMatrixAssignments({
        ...options,
        readHead: async () => {
          if (stop) throw interrupted;
          return options.readHead();
        },
        finishReports: async () => {
          stop = true;
          throw interrupted;
        },
      }, updates), { cause: interrupted });
      const checkpoint = await readFile(journal);
      await assertFiles(staged, 'the real writer recorded and staged every update');

      const reset = async (filesAtStop) => {
        await setFiles(filesAtStop);
        await writeFile(journal, checkpoint);
      };
      for (let prefix = 0; prefix <= count; prefix++) {
        const atPrefix = (size) => [...staged.slice(0, size), ...original.slice(size)];
        const filesAtStop = atPrefix(prefix);
        const label = `files=${count}, originals=${present}, writes=${prefix}`;
        for (const edit of ['bytes', 'mode']) {
          const index = filesAtStop.findLastIndex(Boolean);
          if (index === -1) continue;
          const divergent = filesAtStop.slice();
          const { bytes, mode } = filesAtStop[index];
          divergent[index] = edit === 'bytes'
            ? { bytes: Buffer.concat([bytes, Buffer.from('\n')]), mode }
            : { bytes, mode: mode ^ 0o100 };
          await reset(divergent);

          await assert.rejects(recoverMatrixAssignments(options), /recovery found changes/, `${label}, ${edit} edit`);
          await assertFiles(divergent, label);
          assert.deepEqual(await readFile(journal), checkpoint);
        }
        for (let restored = 0; restored <= prefix; restored++) {
          const recoveryLabel = `${label}, restores=${restored}`;
          await reset(filesAtStop);
          let checks = 0;
          await assert.rejects(recoverMatrixAssignments({
            ...options,
            readHead: async () => {
              if (checks++ > restored) throw interrupted;
              return options.readHead();
            },
            finishReports: async () => { throw interrupted; },
          }), /interrupted|recovery remains pending/i, recoveryLabel);
          await assertFiles(atPrefix(prefix - restored), recoveryLabel);
          assert.deepEqual(await readFile(journal), checkpoint);

          await recoverMatrixAssignments(options);
          await recoverMatrixAssignments(options);
          await assertFiles(original, recoveryLabel);
          await assert.rejects(readFile(journal), { code: 'ENOENT' });
        }
      }
    }
  }
});
