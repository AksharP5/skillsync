import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { hashDirectory } from '../src/core/fs.js';

for (const includeExecutableBits of [false, true]) {
  test(`directory hashes distinguish binary content from file boundaries, executable bits ${includeExecutableBits}`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-hash-framing-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const left = path.join(root, 'left');
    const right = path.join(root, 'right');
    await mkdir(left);
    await mkdir(right);
    for (const chunk of ['', 'x', '\0b\0', 'é']) {
      for (const tail of ['', '\0', '123', chunk]) {
        const separator = includeExecutableBits ? '\0b\x000\0' : '\0b\0';
        await writeFile(path.join(left, 'a'), chunk + separator + tail, { mode: 0o644 });
        await writeFile(path.join(right, 'a'), chunk, { mode: 0o644 });
        await writeFile(path.join(right, 'b'), tail, { mode: 0o644 });
        const hash = (directory, legacy) => hashDirectory(directory, { includeExecutableBits, legacy });
        assert.equal(await hash(left, true), await hash(right, true));
        assert.notEqual(await hash(left, false), await hash(right, false));
      }
    }
  });
}

test('legacy hash verification retains the original content and executable formats', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-legacy-hash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'a'), 'x');
  await chmod(path.join(root, 'a'), 0o644);
  assert.equal(await hashDirectory(root, { legacy: true }),
    'sha256:9702daf1994748818090bc1579c00984a67885e04aea8046fb1f1c5826564acb');
  assert.equal(await hashDirectory(root, { legacy: true, includeExecutableBits: true }),
    'sha256-exec:b42283548414bdbe37a27cbfc2c6ded347faae34a3e42bf68527b727f6d9c77d');
});
