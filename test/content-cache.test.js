import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rename, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { checkVault } from '../src/core/check.js';
import { addTarget, installSkill } from '../src/core/device.js';
import { hashDirectory } from '../src/core/fs.js';
import { git, withVaultContentCache } from '../src/core/git.js';
import { refreshChangedRegistryEntries } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';
import { tempDir } from '../test-support/temp-dir.js';

const SETTLE_MS = 3_100;

async function createVault(t) {
  const root = await tempDir(t, 'skillsync-content-cache-');
  const vaultPath = path.join(root, 'vault');
  const skill = path.join(vaultPath, 'skills', 'demo');
  await git(['init', '--quiet', vaultPath]);
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, 'SKILL.md'), '# Demo\n');
  await writeFile(path.join(skill, 'notes.md'), 'first version\n');
  const copies = path.join(root, 'copies');
  await refreshChangedRegistryEntries(vaultPath);
  await addTarget({ vaultPath, deviceId: 'local', name: 'copies', targetPath: copies, mode: 'copy' });
  await installSkill({ vaultPath, deviceId: 'local', skillName: 'demo', targets: ['copies'] });
  const options = { vaultPath, deviceId: 'local', pull: false, pushChanges: false };
  await syncVault(options);
  return { vaultPath, options, notes: path.join(skill, 'notes.md'), copy: path.join(copies, 'demo', 'notes.md') };
}

async function countReads(t, files, operation) {
  let reads = 0;
  await scopedMock(t, 'readFile', (read, file, ...args) => {
    if (files.includes(file)) reads++;
    return read(file, ...args);
  }, operation);
  return reads;
}

test('sync reads a settled skill once, then notices edits that keep its size and modification time', async (t) => {
  const { vaultPath, options, notes, copy } = await createVault(t);
  await delay(SETTLE_MS);
  assert.ok(await countReads(t, [notes, copy], () => syncVault(options)) > 0);
  assert.equal(await countReads(t, [notes, copy], () => syncVault(options)), 0);

  const { atime, mtime } = await stat(notes);
  await writeFile(notes, 'other version\n');
  await utimes(notes, atime, mtime);
  await syncVault(options);
  assert.equal(await readFile(copy, 'utf8'), 'other version\n');
  await checkVault(vaultPath);

  await writeFile(copy, 'local change!\n');
  await assert.rejects(syncVault(options), /Managed copy has local changes/);
});

test('sync rejects a secret added to a skill whose earlier contents passed the check', async (t) => {
  const { options, notes } = await createVault(t);
  await delay(SETTLE_MS);
  await syncVault(options);
  await appendFile(notes, `ghp_${'a'.repeat(25)}\n`);
  // The second attempt must not remember the first one's failure as a pass.
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(syncVault(options), /Possible GitHub token: skills\/demo\/notes\.md/);
  }
});

test('remembered directory hashes change with file names, link targets and exclusions', async (t) => {
  const { vaultPath, notes } = await createVault(t);
  const skill = path.dirname(notes);
  const linked = path.join(vaultPath, 'linked.md');
  await writeFile(linked, 'linked\n');
  await symlink('../../linked.md', path.join(skill, 'link.md'));
  await delay(SETTLE_MS);
  const agrees = async (options) => {
    const remembered = await withVaultContentCache(vaultPath, () => hashDirectory(skill, options));
    assert.equal(remembered, await hashDirectory(skill, options));
    return remembered;
  };
  const hashes = [await agrees(), await agrees({ exclude: ['notes.md'] }), await agrees({ legacy: true })];
  await rename(notes, path.join(skill, 'renamed.md'));
  hashes.push(await agrees());
  await writeFile(linked, 'edited\n');
  hashes.push(await agrees());
  assert.equal(new Set(hashes).size, hashes.length);
});

test('an unreadable or older cache file is ignored and replaced', async (t) => {
  const { vaultPath, options } = await createVault(t);
  const cachePath = path.join(vaultPath, '.git', 'skillsync', 'content-cache.json');
  await delay(SETTLE_MS);
  const { version: current } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const content of ['{', 'null', JSON.stringify({ version: current, entries: [1] }),
    '{"version":"0.0.0","entries":[["file:x",{}]]}']) {
    await writeFile(cachePath, content);
    await syncVault(options);
    const { version, entries } = JSON.parse(await readFile(cachePath, 'utf8'));
    assert.equal(version, current);
    assert.ok(entries.length > 0);
    assert.ok(entries.every(([key]) => key !== 'file:x'));
  }
});
