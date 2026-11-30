import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { hashDirectory } from '../src/core/fs.js';

for (const layout of ['regular', 'symlinked']) for (const change of ['grow', 'shrink']) {
  test(`a ${layout} registry asset cannot ${change} during hashing and can be retried once stable`, async (t) => {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'skillsync-hash-large-file-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const directory = path.join(root, 'skill');
    await fs.mkdir(directory);
    const file = path.join(directory, 'asset.bin');
    const bytes = Buffer.alloc(1024 * 1024 + 1, 7);
    if (layout === 'symlinked') await fs.symlink('../payload.bin', file);
    await fs.writeFile(file, bytes);
    const method = layout === 'regular' ? 'lstat' : 'stat';
    const inspect = fs[method];
    const size = t.mock.method(fs, method, async (...args) => {
      const result = await inspect(...args);
      if (args[0] === file) {
        if (change === 'grow') await fs.appendFile(file, 'x');
        else await fs.truncate(file, bytes.length - 1);
      }
      return result;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(hashDirectory(directory), /File changed while hashing/);
    } finally {
      size.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await fs.stat(file)).size, bytes.length + (change === 'grow' ? 1 : -1));
    await fs.writeFile(file, bytes);
    assert.equal(await hashDirectory(directory),
      'sha256-v2:3718dcffb3b5c28e90d12b5606fd938a1fce55e751b6ae06580717c300a8964d');
  });
}
