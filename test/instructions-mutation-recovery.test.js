import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  globalInstructionsVaultPath,
  importGlobalInstructionsProfile,
  selectGlobalInstructionsProfile,
  sweepUnusedGlobalInstructionProfiles,
} from '../src/core/instructions.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-instruction-mutation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
  const destination = path.join(root, 'AGENTS.md');
  await writeFile(destination, '# Original\n');
  await importGlobalInstructionsProfile({ ...options, profile: 'original', sourcePath: destination });
  return { root, options, destination };
}

test('a failed managed link replacement keeps the old instructions readable until retry', async (t) => {
  const { options, destination } = await fixture(t);
  const next = globalInstructionsVaultPath(options.vaultPath, 'next');
  await writeFile(next, '# Next\n');
  const canonicalNext = await realpath(next);
  const selectNext = () => selectGlobalInstructionsProfile({ ...options, profile: 'next' });
  const originalSymlink = fs.symlink;
  const mock = t.mock.method(fs, 'symlink', async (target, link, ...args) => {
    if (path.resolve(path.dirname(link), target) === canonicalNext) {
      throw Object.assign(new Error('Simulated symlink failure'), { code: 'EIO' });
    }
    return originalSymlink(target, link, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(selectNext, { code: 'EIO' });
    assert.equal(await readFile(destination, 'utf8'), '# Original\n');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }

  await selectNext();
  assert.equal(await readFile(destination, 'utf8'), '# Next\n');
});

test('selecting a profile cannot replace another profile through a directory alias', async (t) => {
  const { root, options, destination } = await fixture(t);
  const next = globalInstructionsVaultPath(options.vaultPath, 'next');
  await writeFile(next, '# Next\n');
  const alias = path.join(root, 'alias');
  await symlink(path.dirname(next), alias, 'dir');

  await assert.rejects(
    selectGlobalInstructionsProfile({
      ...options,
      profile: 'original',
      targetPaths: [path.join(alias, path.basename(next))],
    }),
    /cannot be its vault profile file or another vault profile file/,
  );
  assert.equal(await readFile(destination, 'utf8'), '# Original\n');
  assert.equal(await readFile(next, 'utf8'), '# Next\n');
  assert.equal((await lstat(next)).isFile(), true);
});

test('profile sweep cannot prune an import between creation and selection', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-instruction-import-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const profile = 'new';
  const sourcePath = path.join(root, 'AGENTS.md');
  const canonical = globalInstructionsVaultPath(vaultPath, profile);
  await writeFile(sourcePath, '# New\n');
  let markProfileWritten;
  let resumeImport;
  const profileWritten = new Promise((resolve) => { markProfileWritten = resolve; });
  const resume = new Promise((resolve) => { resumeImport = resolve; });
  const originalRename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (source, destination) => {
    await originalRename(source, destination);
    if (destination === canonical) {
      markProfileWritten();
      await resume;
    }
  });
  syncBuiltinESMExports();
  const importing = importGlobalInstructionsProfile({ vaultPath, deviceId: 'local', profile, sourcePath });
  try {
    await Promise.race([profileWritten, importing]);
    await assert.rejects(sweepUnusedGlobalInstructionProfiles(vaultPath), /instructions update is already running/);
  } finally {
    resumeImport();
    await importing.finally(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
  }
  assert.deepEqual(await sweepUnusedGlobalInstructionProfiles(vaultPath), []);
  assert.equal(await readFile(sourcePath, 'utf8'), '# New\n');
});

test('a failed Cursor cleanup leaves the unused profile discoverable for a retry', async (t) => {
  const { options } = await fixture(t);
  const unused = globalInstructionsVaultPath(options.vaultPath, 'unused');
  const rule = path.join(options.vaultPath, 'globals', 'cursor', 'unused.mdc');
  await mkdir(path.dirname(rule), { recursive: true });
  await writeFile(unused, '# Unused\n');
  await writeFile(rule, '# Stale generated rule\n');
  const originalRemove = fs.rm;
  const mock = t.mock.method(fs, 'rm', async (target, ...args) => {
    if (target === rule) {
      throw Object.assign(new Error('Simulated rule cleanup failure'), { code: 'EIO' });
    }
    return originalRemove(target, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(sweepUnusedGlobalInstructionProfiles(options.vaultPath), { code: 'EIO' });
    assert.equal(await readFile(unused, 'utf8'), '# Unused\n');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }

  assert.deepEqual(await sweepUnusedGlobalInstructionProfiles(options.vaultPath), ['unused']);
  await assert.rejects(lstat(unused), { code: 'ENOENT' });
  await assert.rejects(lstat(rule), { code: 'ENOENT' });
});
