import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkVault } from '../src/core/check.js';
import {
  addSkillToVault, deleteSkillFromVault, ensureSkillInRegistry, ensureVault, loadRegistry, loadVaultConfig,
  rebuildRegistry, refreshChangedRegistryEntries, setVaultPolicy,
} from '../src/core/registry.js';

test('concurrent imports publish exactly the successful skills and allow the rest to retry', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-concurrent-add-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const count of [2, 4, 6]) {
    const vaultPath = path.join(root, `vault-${count}`);
    await ensureVault(vaultPath);
    const names = Array.from({ length: count }, (_, i) => `skill-${i}`);
    const source = (name) => path.join(root, `sources-${count}`, name);
    for (const name of names) {
      await mkdir(source(name), { recursive: true });
      await writeFile(path.join(source(name), 'SKILL.md'), name);
    }
    const add = (name) => addSkillToVault({ vaultPath, sourcePath: source(name) });
    const results = await Promise.allSettled(names.map(add));
    const imported = names.filter((_, i) => results[i].status === 'fulfilled');
    assert.ok(imported.length > 0);
    assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills).sort(), imported);
    assert.deepEqual((await readdir(path.join(vaultPath, 'skills'))).sort(), imported);

    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      assert.match(result.reason.message, /references update/);
      await add(names[index]);
    }
    const saved = await loadRegistry(vaultPath);
    assert.deepEqual(Object.keys(saved.skills).sort(), names);
    assert.deepEqual(await rebuildRegistry(vaultPath), saved);
    for (const name of names) assert.equal(await readFile(path.join(vaultPath, 'skills', name, 'SKILL.md'), 'utf8'), name);
  }
});

for (const [writer, update] of [
  ['refreshing the registry', refreshChangedRegistryEntries],
  ['updating one entry', (vault) => ensureSkillInRegistry(vault, 'first')],
  ['rebuilding the registry', rebuildRegistry],
]) {
  test(`${writer} preserves an import or deletion started while hashing a changed skill`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-refresh-race-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sourcePath = path.join(root, 'source');
    await mkdir(sourcePath);
    await writeFile(path.join(sourcePath, 'SKILL.md'), '# Example\n');
    for (const operation of ['import', 'delete']) {
      const vaultPath = path.join(root, operation);
      await addSkillToVault({ vaultPath, sourcePath, name: 'first' });
      const changed = path.join(vaultPath, 'skills', 'first', 'z.txt');
      await writeFile(changed, 'updated content');
      const competingWrite = () => operation === 'import'
        ? addSkillToVault({ vaultPath, sourcePath, name: 'second' })
        : deleteSkillFromVault({ vaultPath, skillName: 'first' });
      const read = fs.readFile;
      let competed = false;
      let retry = false;
      const mock = t.mock.method(fs, 'readFile', async (file, ...args) => {
        const bytes = await read(file, ...args);
        if (!competed && file === changed) {
          competed = true;
          await competingWrite().catch((error) => {
            if (error.code !== 'SKILLSYNC_LEASE_BUSY') throw error;
            retry = true;
          });
        }
        return bytes;
      });
      syncBuiltinESMExports();
      try {
        await update(vaultPath);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.ok(competed);
      if (retry) {
        assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), ['first']);
        assert.deepEqual(await readdir(path.join(vaultPath, 'skills')), ['first']);
        await checkVault(vaultPath);
        await competingWrite();
      }
      const expected = operation === 'import' ? ['first', 'second'] : [];
      assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills).sort(), expected);
      assert.deepEqual((await readdir(path.join(vaultPath, 'skills'))).sort(), expected);
      await checkVault(vaultPath);
    }
  });
}

test('initialization cannot replace a registry or policy published after a missing-file observation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-first-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'demo');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'SKILL.md'), '# Demo');
  for (const file of ['registry.json', 'vault.json']) {
    const vaultPath = path.join(root, file.slice(0, -5));
    await mkdir(vaultPath);
    if (file === 'vault.json') await writeFile(path.join(vaultPath, 'registry.json'), '{"version":1,"skills":{}}');
    const stat = fs.stat;
    let published = false;
    const mock = t.mock.method(fs, 'stat', async (target, ...args) => {
      try {
        return await stat(target, ...args);
      } catch (error) {
        if (!published && target === path.join(vaultPath, file) && error.code === 'ENOENT') {
          published = true;
          if (file === 'registry.json') await addSkillToVault({ vaultPath, sourcePath });
          else await setVaultPolicy({ vaultPath, name: 'delete_unassigned_skills', enabled: true });
        }
        throw error;
      }
    });
    syncBuiltinESMExports();
    try {
      await ensureVault(vaultPath);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(published);
    if (file === 'registry.json') assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), ['demo']);
    else assert.equal((await loadVaultConfig(vaultPath)).policies.delete_unassigned_skills, true);
  }
});

test('simultaneous first readers in separate processes all see complete metadata', { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-first-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const module = new URL('../src/core/registry.js', import.meta.url).href;
  const childCode = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { once } from 'node:events';
    import { loadRegistry, loadVaultConfig } from ${JSON.stringify(module)};
    const [vaultPath, hardLinks] = process.argv.slice(1);
    if (hardLinks === 'unsupported') {
      fs.link = async () => { throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' }); };
      syncBuiltinESMExports();
    }
    const start = once(process, 'message');
    process.send('ready');
    await start;
    process.disconnect();
    console.log(JSON.stringify(await Promise.all([loadRegistry(vaultPath), loadVaultConfig(vaultPath)])));
  `;
  for (const hardLinks of ['supported', 'unsupported']) {
    const vaultPath = path.join(root, hardLinks);
    const children = Array.from({ length: 4 }, () => spawn(process.execPath, [
      '--input-type=module', '-e', childCode, vaultPath, hardLinks,
    ], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] }));
    t.after(() => children.forEach((child) => { if (child.exitCode === null) child.kill(); }));
    const results = children.map(async (child) => {
      const closed = once(child, 'close');
      const output = [];
      for await (const chunk of child.stdout) output.push(chunk);
      assert.equal((await closed)[0], 0);
      return JSON.parse(Buffer.concat(output));
    });
    await Promise.all(children.map((child) => once(child, 'message')));
    for (const child of children) child.send('start');
    for (const metadata of await Promise.all(results)) {
      assert.deepEqual(metadata, [{ version: 1, skills: {} }, { version: 1, policies: { delete_unassigned_skills: false } }]);
    }
    assert.deepEqual((await readdir(vaultPath)).sort(), ['devices', 'registry.json', 'skills', 'state', 'vault.json']);
  }
});

test('dangling vault metadata links remain intact and prevent fallback to empty state', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-dangling-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, load] of [['registry.json', loadRegistry], ['vault.json', loadVaultConfig]]) {
    const vaultPath = path.join(root, file.slice(0, -5));
    await mkdir(vaultPath);
    const destination = path.join(vaultPath, file);
    await fs.symlink('missing.json', destination);
    await assert.rejects(load(vaultPath), { code: 'ENOENT' });
    assert.equal(await fs.readlink(destination), 'missing.json');
  }
});
