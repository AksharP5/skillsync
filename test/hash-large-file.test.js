import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { hashDirectory } from '../src/core/fs.js';

test('registry-format hashes stream large files and detect growth during the read', async (t) => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-hash-large-file-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'asset.bin');
  await fs.writeFile(file, Buffer.alloc(1024 * 1024 + 1, 7));
  assert.equal(await hashDirectory(directory),
    'sha256-v2:3718dcffb3b5c28e90d12b5606fd938a1fce55e751b6ae06580717c300a8964d');

  const open = fs.open;
  const handle = t.mock.method(fs, 'open', async (...args) => {
    const result = await open(...args);
    if (args[0] === file) await fs.appendFile(file, 'growth');
    return result;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(hashDirectory(directory), /File changed while hashing/);
  } finally {
    handle.mock.restore();
    syncBuiltinESMExports();
  }
});
