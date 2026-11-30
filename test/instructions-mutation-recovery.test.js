import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  forkGlobalInstructionsProfile,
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

test('a failed managed link replacement keeps existing instruction content readable until retry', async (t) => {
  for (const file of ['AGENTS.md', 'skillsync.mdc']) for (const failure of ['symlink', 'rename']) {
    const { root, options, destination: agents } = await fixture(t);
    const destination = path.join(root, file);
    if (destination !== agents) {
      await selectGlobalInstructionsProfile({ ...options, profile: 'original', targetPaths: [destination] });
    }
    const originalBytes = await readFile(destination);
    const next = globalInstructionsVaultPath(options.vaultPath, 'next');
    await writeFile(next, '# Next\n');
    const nextLink = file === 'AGENTS.md' ? next : path.join(options.vaultPath, 'globals', 'cursor', 'next.mdc');
    const source = path.join(await realpath(path.dirname(nextLink)), path.basename(nextLink));
    const selectNext = () => selectGlobalInstructionsProfile({ ...options, profile: 'next' });
    const operation = fs[failure];
    const mock = t.mock.method(fs, failure, async (from, to, ...args) => {
      const replacing = failure === 'rename' ? to === destination : path.resolve(path.dirname(to), from) === source;
      if (replacing) throw Object.assign(new Error('Simulated link replacement failure'), { code: 'EIO' });
      return operation(from, to, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(selectNext, { code: 'EIO' });
      assert.deepEqual(await readFile(destination), originalBytes);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }

    await selectNext();
    assert.equal(await realpath(destination), source);
    assert.equal(await readFile(destination, 'utf8'), originalBytes.toString().replace('# Original\n', '# Next\n'));
  }
});

test('profile selection preserves named, shared and generated rule sources through directory aliases', async (t) => {
  const { root, options, destination } = await fixture(t);
  const alias = path.join(root, 'alias');
  await symlink(options.vaultPath, alias, 'dir');
  for (const relative of ['globals/AGENTS.md', 'globals/agents/next.md', 'globals/cursor/next.mdc']) {
    const source = path.join(options.vaultPath, relative);
    await mkdir(path.dirname(source), { recursive: true });
    for (const existing of [false, true]) {
      if (existing) await writeFile(source, '# Keep this profile\n');
      for (const parent of [alias, options.vaultPath]) {
        await assert.rejects(selectGlobalInstructionsProfile({
          ...options, profile: 'original', targetPaths: [path.join(parent, relative)],
        }), /cannot be its vault profile file or another vault profile file/);
        assert.equal(await readFile(destination, 'utf8'), '# Original\n');
        if (existing) {
          assert.equal((await lstat(source)).isFile(), true);
          assert.equal(await readFile(source, 'utf8'), '# Keep this profile\n');
        } else {
          await assert.rejects(lstat(source), { code: 'ENOENT' });
        }
      }
    }
  }
});

for (const profile of ['original', 'requested']) for (const initiallyMatches of [false, true]) {
  const direction = initiallyMatches ? 'away from' : 'toward';
  test(`importing as ${profile} uses the snapshot captured before an edit ${direction} matching bytes`, async (t) => {
    const { root, options, destination } = await fixture(t);
    const sourcePath = path.join(root, 'incoming.md');
    const projection = path.join(root, 'second', 'AGENTS.md');
    const captured = initiallyMatches ? '# Original\n' : '# New\n';
    const edited = initiallyMatches ? '# New\n' : '# Original\n';
    await writeFile(sourcePath, captured);
    let changed = false;
    const read = fs.readFile;
    const mock = t.mock.method(fs, 'readFile', async (file, ...args) => {
      const contents = await read(file, ...args);
      if (file === sourcePath && !changed) {
        changed = true;
        await writeFile(sourcePath, edited);
      }
      return contents;
    });
    syncBuiltinESMExports();
    try {
      const importing = importGlobalInstructionsProfile({
        ...options, deviceId: 'second', profile, sourcePath, targetPaths: [projection],
      });
      if (profile === 'original' && !initiallyMatches) {
        await assert.rejects(importing, /Instruction profile already exists with different content: original/);
        await assert.rejects(lstat(projection), { code: 'ENOENT' });
      } else {
        const result = await importing;
        assert.equal(result.profile, initiallyMatches ? 'original' : 'requested');
        assert.equal(result.deduplicated, initiallyMatches && profile === 'requested');
        assert.equal(await readFile(result.source, 'utf8'), captured);
        assert.equal(await readFile(projection, 'utf8'), captured);
      }
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await readFile(destination, 'utf8'), '# Original\n');
    assert.equal(await readFile(sourcePath, 'utf8'), edited);
  });
}

for (const operation of ['import', 'fork']) {
  test(`a sweep cannot prune a profile between ${operation} and assignment`, async (t) => {
    const { root, options, destination } = await fixture(t);
    const profile = 'new';
    const canonical = globalInstructionsVaultPath(options.vaultPath, profile);
    const source = path.join(root, 'incoming.md');
    await writeFile(source, '# New\n');
    let markProfileWritten;
    let resume;
    const profileWritten = new Promise((resolve) => { markProfileWritten = resolve; });
    const pause = new Promise((resolve) => { resume = resolve; });
    const rename = fs.rename;
    const mock = t.mock.method(fs, 'rename', async (from, to) => {
      await rename(from, to);
      if (to === canonical) {
        markProfileWritten();
        await pause;
      }
    });
    syncBuiltinESMExports();
    const mutation = operation === 'fork'
      ? forkGlobalInstructionsProfile({ ...options, profile })
      : importGlobalInstructionsProfile({ ...options, profile, sourcePath: source, targetPaths: [destination] });
    try {
      await Promise.race([profileWritten, mutation]);
      await assert.rejects(sweepUnusedGlobalInstructionProfiles(options.vaultPath), /instructions update is already running/);
    } finally {
      resume();
      await mutation.finally(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
    }
    assert.deepEqual(await sweepUnusedGlobalInstructionProfiles(options.vaultPath), []);
    assert.equal(await realpath(destination), await realpath(canonical));
    assert.equal(await readFile(destination, 'utf8'), operation === 'fork' ? '# Original\n' : '# New\n');
  });
}

test('unused profiles remain discoverable and sweep converges after either removal fails', async (t) => {
  for (const failure of ['rule', 'profile']) {
    const { options, destination } = await fixture(t);
    const unused = globalInstructionsVaultPath(options.vaultPath, 'unused');
    const rule = path.join(options.vaultPath, 'globals', 'cursor', 'unused.mdc');
    await mkdir(path.dirname(rule), { recursive: true });
    await writeFile(unused, '# Unused\n');
    await writeFile(rule, '# Stale generated rule\n');
    const originalRemove = fs.rm;
    const mock = t.mock.method(fs, 'rm', async (target, ...args) => {
      if (target === (failure === 'rule' ? rule : unused)) {
        throw Object.assign(new Error('Simulated profile cleanup failure'), { code: 'EIO' });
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
    assert.equal(await readFile(destination, 'utf8'), '# Original\n');
    assert.deepEqual(await sweepUnusedGlobalInstructionProfiles(options.vaultPath), []);
  }
});
