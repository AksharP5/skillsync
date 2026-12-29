import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { checkVault } from '../src/core/check.js';
import { addTarget, installSkill, previewSkillSync, removeTarget, uninstallSkill } from '../src/core/device.js';
import { hashDirectory } from '../src/core/fs.js';
import { git, withVaultContentCache } from '../src/core/git.js';
import { refreshChangedRegistryEntries } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';
import { observeFileReads, scopedMock } from '../test-support/scoped-fs-mock.js';
import { tempDir } from '../test-support/temp-dir.js';

function settleFiles(t) {
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 61_000);
}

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
  return { vaultPath, options, copies, notes: path.join(skill, 'notes.md'), copy: path.join(copies, 'demo', 'notes.md') };
}

async function countReads(t, files, operation) {
  let reads = 0;
  await observeFileReads(t, (file) => {
    if (files.includes(file)) reads++;
  }, operation);
  return reads;
}

test('a repeat registry refresh walks an unchanged skill once and notices new files', async (t) => {
  const { vaultPath, notes } = await createVault(t);
  const skill = path.dirname(notes);
  settleFiles(t);
  const refresh = () => refreshChangedRegistryEntries(vaultPath);
  const before = await refresh();
  let visits = 0;
  const same = await scopedMock(t, 'readdirSync', (read, directory, ...args) => {
    if (path.resolve(directory) === skill) visits++;
    return read(directory, ...args);
  }, refresh);
  assert.equal(visits, 1);
  assert.deepEqual(same, before);

  await writeFile(path.join(skill, 'extra.md'), 'Another file\n');
  assert.notEqual((await refresh()).skills.demo.hash, before.skills.demo.hash);
  await checkVault(vaultPath);
});

test('a fresh vault check reads small skill files once and still validates files Git ignores', async (t) => {
  const { vaultPath, notes } = await createVault(t);
  const settings = path.join(path.dirname(notes), 'settings.json');
  const local = path.join(path.dirname(notes), 'ignored.local');
  await writeFile(path.join(vaultPath, '.gitignore'), '*.local\n');
  await writeFile(local, 'local notes\n');
  await writeFile(settings, '{"enabled": true}');
  await refreshChangedRegistryEntries(vaultPath);

  const reads = new Map();
  await observeFileReads(t, (file) => {
    if (file === settings || file === local) reads.set(file, (reads.get(file) || 0) + 1);
  }, () => checkVault(vaultPath));
  assert.equal(reads.get(settings), 1);
  assert.equal(reads.get(local), 1);

  await writeFile(local, `ghp_${'a'.repeat(25)}`);
  await writeFile(settings, '{"enabled":');
  await assert.rejects(checkVault(vaultPath), (error) => {
    assert.match(error.message, /Possible GitHub token: skills\/demo\/ignored\.local/);
    assert.match(error.message, /Invalid JSON: skills\/demo\/settings\.json/);
    assert.match(error.message, /Registry hash is stale: demo/);
    return true;
  });
});

test('a sync preview checks a skill that arrived during validation before planning links', async (t) => {
  const { vaultPath, options, notes } = await createVault(t);
  const late = path.join(vaultPath, 'skills', 'late');
  await writeFile(notes, Buffer.alloc(128 * 1024));
  await scopedMock(t, 'readFile', async (read, file, ...args) => {
    const bytes = await read(file, ...args);
    if (file === notes) {
      await mkdir(late);
      await symlink('../demo/SKILL.md', path.join(late, 'SKILL.md'));
    }
    return bytes;
  }, () => assert.rejects(previewSkillSync(options), /Skill folder must contain a regular SKILL.md/));
});

test('a preview hashes only the source needed to remove a copy with an incomplete marker', async (t) => {
  const { vaultPath, options, notes, copy } = await createVault(t);
  const other = path.join(vaultPath, 'skills', 'unassigned');
  await mkdir(other);
  const file = path.join(other, 'SKILL.md');
  await writeFile(file, '# Other\n');
  await uninstallSkill({ ...options, skillName: 'demo' });
  const markerFile = path.join(path.dirname(copy), '.skillsync-owned.json');
  const marker = JSON.parse(await readFile(markerFile, 'utf8'));
  delete marker.source_hash;
  await writeFile(markerFile, JSON.stringify(marker));
  await writeFile(path.join(vaultPath, '.gitignore'), '*.local\n');
  await writeFile(path.join(path.dirname(notes), 'ignored.local'), 'not part of the registry\n');

  const reads = await countReads(t, [file], async () => {
    const plan = await previewSkillSync(options);
    assert.deepEqual(plan.operations.map(({ destination }) => destination), [path.dirname(copy)]);
  });
  assert.equal(reads, 1);
  await writeFile(notes, 'new source without a registry refresh\n');
  const preview = await previewSkillSync(options);
  assert.deepEqual(preview.operations, []);
  assert.match(preview.blockedPaths[0], /Managed copy has local changes/);
  assert.equal(await readFile(copy, 'utf8'), 'first version\n');
});

test('sync reads a settled skill once, then notices edits that keep its size and modification time', async (t) => {
  const { vaultPath, options, notes, copy } = await createVault(t);
  settleFiles(t);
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

test('a blocked copy is rechecked without rereading other settled skills', async (t) => {
  const { vaultPath, options, copies, copy } = await createVault(t);
  const other = path.join(vaultPath, 'skills', 'other');
  await mkdir(other);
  await writeFile(path.join(other, 'SKILL.md'), '# Other\n');
  await refreshChangedRegistryEntries(vaultPath);
  await installSkill({ vaultPath, deviceId: 'local', skillName: 'other', targets: ['copies'] });
  const otherFiles = [path.join(other, 'SKILL.md'), path.join(copies, 'other', 'SKILL.md')];
  settleFiles(t);
  await syncVault(options);
  await writeFile(copy, 'work in progress\n');
  const sync = () => syncVault({ ...options, skipBlockedPaths: true });
  await sync();
  const reads = await countReads(t, otherFiles, async () => {
    const { blockedPaths } = await sync();
    assert.equal(blockedPaths.length, 1);
  });
  assert.equal(await readFile(copy, 'utf8'), 'work in progress\n');
  assert.equal(reads, 0);
});

test('editing a skill does not read its large files again', async (t) => {
  const { vaultPath, options, notes } = await createVault(t);
  const asset = path.join(path.dirname(notes), 'asset.bin');
  await writeFile(asset, Buffer.alloc(2 * 1024 * 1024));
  await refreshChangedRegistryEntries(vaultPath);
  settleFiles(t);
  const check = () => withVaultContentCache(vaultPath, () => checkVault(vaultPath, { verifyRegistry: false }));
  await syncVault(options);
  await writeFile(notes, 'other version\n');
  assert.equal(await countReads(t, [asset], check), 0);
  await appendFile(asset, `ghp_${'a'.repeat(25)}\n`);
  await assert.rejects(check(), /Possible GitHub token: skills\/demo\/asset\.bin/);
});

test('a skill file added or removed since the last sync is noticed', async (t) => {
  const { vaultPath, options, copy, notes } = await createVault(t);
  const added = path.join(path.dirname(notes), 'added.md');
  settleFiles(t);
  await syncVault(options);
  await writeFile(added, 'new\n');
  await syncVault(options);
  assert.equal(await readFile(path.join(path.dirname(copy), 'added.md'), 'utf8'), 'new\n');
  await rm(added);
  await syncVault(options);
  await assert.rejects(readFile(path.join(path.dirname(copy), 'added.md')), { code: 'ENOENT' });
  await checkVault(vaultPath);
});

test('sync rejects a secret added to a skill whose earlier contents passed the check', async (t) => {
  const { options, notes } = await createVault(t);
  settleFiles(t);
  await syncVault(options);
  await appendFile(notes, `ghp_${'a'.repeat(25)}\n`);
  // The second attempt must not remember the first one's failure as a pass.
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(syncVault(options), /Possible GitHub token: skills\/demo\/notes\.md/);
  }
});

async function corruptCache(vaultPath, key, value) {
  const cachePath = path.join(vaultPath, '.git', 'skillsync', 'content-cache.json');
  const cache = JSON.parse(await readFile(cachePath, 'utf8'));
  const entry = cache.entries.find(([stored]) => stored === key);
  entry[1].value = value;
  await writeFile(cachePath, JSON.stringify(cache));
}

test('a wrong remembered result cannot commit a secret', async (t) => {
  const { vaultPath, options, notes } = await createVault(t);
  settleFiles(t);
  await appendFile(notes, `ghp_${'a'.repeat(25)}\n`);
  await assert.rejects(syncVault(options), /Possible GitHub token/);
  await corruptCache(vaultPath, `skill:${path.dirname(notes)}`, []);
  await assert.rejects(syncVault({ ...options, pushChanges: true }), /Possible GitHub token: skills\/demo\/notes\.md/);
  assert.equal((await git(['rev-list', '--all', '--count'], vaultPath)).stdout.trim(), '0');
});

test('a wrong remembered result cannot replace or remove an edited copy', async (t) => {
  const { vaultPath, options, notes, copy } = await createVault(t);
  settleFiles(t);
  const original = await hashDirectory(path.dirname(notes), { includeExecutableBits: true });
  await writeFile(copy, 'local change!\n');
  await writeFile(notes, 'other version\n');
  for (const change of [
    () => syncVault(options),
    () => removeTarget({ vaultPath, deviceId: 'local', name: 'copies' }),
  ]) {
    await assert.rejects(syncVault(options), /Managed copy has local changes/);
    await corruptCache(vaultPath, `sha256-exec-v2:${path.dirname(copy)}`, original.split(':')[1]);
    await assert.rejects(change(), /Managed copy has local changes/);
    assert.equal(await readFile(copy, 'utf8'), 'local change!\n');
  }
});

test('remembered directory hashes change with file names, link targets and exclusions', async (t) => {
  const { vaultPath, notes } = await createVault(t);
  const skill = path.dirname(notes);
  const linked = path.join(vaultPath, 'linked.md');
  await writeFile(linked, 'linked\n');
  await symlink('../../linked.md', path.join(skill, 'link.md'));
  settleFiles(t);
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

test('replacing a remembered folder with a file does not fail the operation', async (t) => {
  const { vaultPath, notes } = await createVault(t);
  const reference = path.join(path.dirname(notes), 'reference');
  await mkdir(reference);
  await writeFile(path.join(reference, 'guide.md'), 'guide\n');
  settleFiles(t);
  const check = () => withVaultContentCache(vaultPath, () => checkVault(vaultPath, { verifyRegistry: false }));
  await check();
  await rm(reference, { recursive: true });
  await writeFile(reference, 'now a file\n');
  await check();
});

test('an unreadable or older cache file is ignored and replaced', async (t) => {
  const { vaultPath, options } = await createVault(t);
  const cachePath = path.join(vaultPath, '.git', 'skillsync', 'content-cache.json');
  settleFiles(t);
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

test('processes with different locales share remembered results', async (t) => {
  const { vaultPath, notes } = await createVault(t);
  const skill = path.dirname(notes);
  await writeFile(path.join(skill, 'check.md'), 'x\n');
  await writeFile(path.join(skill, 'form.md'), 'x\n');
  await refreshChangedRegistryEntries(vaultPath);
  settleFiles(t);
  const check = () => withVaultContentCache(vaultPath, () => checkVault(vaultPath));
  const compare = String.prototype.localeCompare;
  // Czech sorts "ch" after "h".
  t.mock.method(String.prototype, 'localeCompare', function inEnglish(other) { return compare.call(this, other, 'en'); });
  await check();
  t.mock.method(String.prototype, 'localeCompare', function inCzech(other) { return compare.call(this, other, 'cs'); });
  assert.equal(await countReads(t, [notes], check), 0);
});
