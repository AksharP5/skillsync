import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs, { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { saveConfig } from '../src/core/config.js';
import { listUnusedSkills, loadDevice, sweepUnusedSkills } from '../src/core/device.js';
import { git } from '../src/core/git.js';
import { deleteSkillFromVault, loadRegistry, rebuildRegistry } from '../src/core/registry.js';

const execFileAsync = promisify(execFile);

async function fixture(t, invalidField = 'installed') {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-delete-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  for (const name of ['deleted', 'retained']) {
    const directory = path.join(vaultPath, 'skills', name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'SKILL.md'), `# ${name}\n`);
    await writeFile(path.join(directory, 'notes.md'), `${name} notes\n`);
  }
  await rebuildRegistry(vaultPath);
  const validPath = path.join(vaultPath, 'devices', 'a-valid.json');
  const invalidPath = path.join(vaultPath, 'devices', 'z-remote.json');
  const valid = {
    generation: 3,
    installed: { deleted: ['codex'], retained: ['codex'] },
    globalInstalled: ['deleted', 'retained'],
  };
  const repaired = {
    desired_generation: 7,
    installed: { deleted: ['codex'], retained: ['claude', '@global'] },
    global_installed: ['retained'],
    globalInstalled: ['deleted', 'retained'],
  };
  const invalid = structuredClone(repaired);
  if (invalidField === 'installed') invalid.installed.retained = 'claude';
  else invalid[invalidField] = 'retained';
  await writeFile(validPath, `${JSON.stringify(valid)}\n`);
  await writeFile(invalidPath, `${JSON.stringify(invalid)}\n`);
  const originals = await Promise.all([validPath, invalidPath, path.join(vaultPath, 'registry.json')].map(file => readFile(file, 'utf8')));
  async function assertPreserved() {
    assert.deepEqual(await Promise.all([validPath, invalidPath, path.join(vaultPath, 'registry.json')].map(file => readFile(file, 'utf8'))), originals);
    for (const name of ['deleted', 'retained']) {
      assert.equal(await readFile(path.join(vaultPath, 'skills', name, 'SKILL.md'), 'utf8'), `# ${name}\n`);
      assert.equal(await readFile(path.join(vaultPath, 'skills', name, 'notes.md'), 'utf8'), `${name} notes\n`);
    }
  }
  async function assertDeleted() {
    await assert.rejects(lstat(path.join(vaultPath, 'skills', 'deleted')), { code: 'ENOENT' });
    assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), ['retained']);
    for (const [id, target, generation] of [['a-valid', 'codex', 4], ['z-remote', 'claude', 8]]) {
      const device = await loadDevice(vaultPath, id);
      assert.deepEqual(device.installed, { retained: [target] });
      assert.deepEqual(device.global_installed, ['retained']);
      assert.equal(device.desired_generation, generation);
    }
  }
  return { root, vaultPath, invalidPath, repaired, assertPreserved, assertDeleted };
}

for (const field of ['installed', 'global_installed', 'globalInstalled']) {
  test(`canonical deletion rejects malformed ${field} before rewriting desired manifests`, async (t) => {
    const { vaultPath, invalidPath, repaired, assertPreserved, assertDeleted } = await fixture(t, field);

    await assert.rejects(deleteSkillFromVault({ vaultPath, skillName: 'deleted' }), (error) => {
      assert.ok(error.message.includes(invalidPath));
      assert.match(error.message, /Cannot read device state.*must be an array/);
      return true;
    });

    await assertPreserved();
    await writeFile(invalidPath, JSON.stringify(repaired));
    await deleteSkillFromVault({ vaultPath, skillName: 'deleted' });
    await assertDeleted();
  });
}

test('CLI deletion preserves malformed remote assignments and succeeds after repair', async (t) => {
  const { root, vaultPath, invalidPath, repaired, assertPreserved, assertDeleted } = await fixture(t);
  const remote = path.join(root, 'remote.git');
  const env = {
    ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, '.config'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'SkillSync Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'SkillSync Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const runGit = (args, cwd) => git(args, cwd, { env });
  const head = async (cwd) => (await runGit(['rev-parse', 'HEAD'], cwd)).stdout.trim();
  await runGit(['init', '--bare', '-b', 'main', remote]);
  await runGit(['init', '-b', 'main', vaultPath]);
  await runGit(['add', '-A'], vaultPath);
  await runGit(['commit', '-m', 'manually edited remote assignments'], vaultPath);
  await runGit(['remote', 'add', 'origin', remote], vaultPath);
  await runGit(['push', '-u', 'origin', 'main'], vaultPath);
  await saveConfig({ version: 1, repoPath: vaultPath, deviceId: 'local' }, path.join(root, '.config', 'skillsync', 'config.json'));
  const initialHead = await head(vaultPath);
  const cliPath = path.resolve('src/cli.js');
  const cli = () => execFileAsync(process.execPath, [cliPath, 'delete', 'deleted', '--yes'], { cwd: root, env, timeout: 20000 });

  await assert.rejects(cli(), (error) => {
    assert.equal(error.code, 1);
    assert.ok(error.stderr.includes(invalidPath));
    assert.match(error.stderr, /Cannot read device state.*must be an array/);
    assert.doesNotMatch(error.stdout, /Deleted deleted/);
    return true;
  });

  await assertPreserved();
  assert.equal(await head(vaultPath), initialHead);
  assert.equal(await head(remote), initialHead);
  assert.equal((await runGit(['status', '--porcelain'], vaultPath)).stdout, '');
  await writeFile(invalidPath, JSON.stringify(repaired));
  assert.match((await cli()).stdout, /Deleted deleted from the vault/);
  await assertDeleted();
  assert.notEqual(await head(vaultPath), initialHead);
  assert.equal(await head(remote), await head(vaultPath));
});

test('a later registry save failure restores assignments and canonical contents', {
  skip: !process.getuid || process.getuid() === 0,
}, async (t) => {
  const { vaultPath, invalidPath, repaired, assertDeleted } = await fixture(t);
  await writeFile(invalidPath, JSON.stringify(repaired));
  await git(['init', vaultPath]);
  const registryPath = path.join(vaultPath, 'registry.json');
  const registry = await readFile(registryPath, 'utf8');
  await chmod(vaultPath, 0o500);
  try {
    await assert.rejects(deleteSkillFromVault({ vaultPath, skillName: 'deleted' }), { code: 'EACCES' });
  } finally {
    await chmod(vaultPath, 0o700);
  }

  assert.equal(await readFile(path.join(vaultPath, 'skills', 'deleted', 'SKILL.md'), 'utf8'), '# deleted\n');
  assert.equal(await readFile(registryPath, 'utf8'), registry);
  for (const [id, target] of [['a-valid', 'codex'], ['z-remote', 'claude']]) {
    const device = await loadDevice(vaultPath, id);
    assert.deepEqual(device.installed, { deleted: ['codex'], retained: [target] });
    assert.deepEqual(device.global_installed, ['deleted', 'retained']);
  }
  await deleteSkillFromVault({ vaultPath, skillName: 'deleted' });
  await assertDeleted();
});


for (const outcome of ['approve', 'veto', 'sweep', 'rollback']) {
  test(`deletion preserves checkout edits from its callback (${outcome})`, async (t) => {
    const { root, vaultPath, invalidPath, repaired } = await fixture(t);
    const registryPath = path.join(vaultPath, 'registry.json');
    const skillPath = path.join(vaultPath, 'skills', 'deleted');
    const originalPath = path.join(root, 'before-callback');
    const backups = path.join(vaultPath, '.skillsync-local', 'deleted-skills');
    const current = {
      version: 1, device_id: 'z-remote', generation: 41,
      installed: { deleted: ['codex'], retained: ['grok'] },
      global_installed: ['retained'],
    };
    if (outcome === 'sweep') {
      // Retain just the other skill until the public beforeDelete hook edits the manifest.
      const retained = JSON.stringify({ global_installed: ['retained'] });
      await writeFile(path.join(vaultPath, 'devices', 'a-valid.json'), retained);
      await writeFile(invalidPath, retained);
    } else if (outcome !== 'veto') {
      await writeFile(invalidPath, JSON.stringify(repaired));
    }

    const registry = await loadRegistry(vaultPath);
    registry.skills.retained.updated_at = '2000-01-01T00:00:00.000Z';
    const registryBytes = JSON.stringify(registry);
    const desiredBytes = `${JSON.stringify(current, null, 2)}\n`;
    const replacement = '# New bytes from the callback\n';
    let calls = 0;
    async function editCheckout(...args) {
      assert.deepEqual(args, outcome === 'sweep' ? ['deleted'] : []);
      calls++;
      await writeFile(registryPath, registryBytes);
      await writeFile(invalidPath, desiredBytes);
      await rename(skillPath, originalPath);
      await writeFile(skillPath, replacement, { mode: 0o640 });
      return outcome !== 'veto';
    }
    const remove = () => deleteSkillFromVault({ vaultPath, skillName: 'deleted', eligible: editCheckout });
    if (outcome === 'rollback') {
      const nativeRename = fs.rename;
      const mocked = t.mock.method(fs, 'rename', (from, to) => {
        if (to === registryPath) throw new Error('Injected registry write failure after callback');
        return nativeRename(from, to);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(remove, /Injected registry write failure after callback/);
      } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
      }
    } else if (outcome === 'sweep') {
      assert.deepEqual(await sweepUnusedSkills({
        vaultPath, requirePolicy: false, beforeDelete: editCheckout,
      }), ['deleted']);
    } else {
      assert.equal(await remove(), outcome === 'approve');
    }

    assert.equal(calls, 1);
    assert.equal(await readFile(path.join(originalPath, 'SKILL.md'), 'utf8'), '# deleted\n');
    if (outcome === 'approve' || outcome === 'sweep') {
      assert.deepEqual((await loadRegistry(vaultPath)).skills, { retained: registry.skills.retained });
      const { installed, global_installed, desired_generation } = await loadDevice(vaultPath, 'z-remote');
      assert.deepEqual(installed, { retained: ['grok'] });
      assert.deepEqual(global_installed, ['retained']);
      assert.equal(desired_generation, 42);
      await assert.rejects(lstat(skillPath), { code: 'ENOENT' });
      const [backup] = await readdir(backups);
      assert.equal(await readFile(path.join(backups, backup, 'deleted'), 'utf8'), replacement);
    } else {
      assert.equal(await readFile(registryPath, 'utf8'), registryBytes);
      assert.equal(await readFile(invalidPath, 'utf8'), desiredBytes);
      assert.equal(await readFile(skillPath, 'utf8'), replacement);
    }
  });
}

test('deletion declines when approval adds a registry alias for the requested folder', async (t) => {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-approval-alias-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const skills = path.join(vaultPath, 'skills');
  await mkdir(path.join(skills, 'café'), { recursive: true });
  await writeFile(path.join(skills, 'café', 'SKILL.md'), '# Keep this folder\n');
  const registry = await rebuildRegistry(vaultPath);
  const [name] = Object.keys(registry.skills);
  const alias = name === name.normalize('NFC') ? name.normalize('NFD') : name.normalize('NFC');
  const skillPath = path.join(skills, name);
  const aliasPath = path.join(skills, alias);
  const nativeLstat = fs.lstat;
  const mocked = t.mock.method(fs, 'lstat', (file, ...args) =>
    nativeLstat(file === aliasPath ? skillPath : file, ...args));
  syncBuiltinESMExports();
  try {
    assert.equal(await deleteSkillFromVault({
      vaultPath, skillName: name,
      async eligible() {
        registry.skills[alias] = { ...registry.skills[name], path: `skills/${alias}` };
        await writeFile(path.join(vaultPath, 'registry.json'), JSON.stringify(registry));
        return true;
      },
    }), false);
    assert.deepEqual(await loadRegistry(vaultPath), registry);
    assert.equal(await readFile(path.join(skillPath, 'SKILL.md'), 'utf8'), '# Keep this folder\n');
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const [first, second] of [['café', 'cafe\u0301'], ['K', '\u212a']]) {
  for (const preexisting of [true, false]) {
    test(`sweep handles ${preexisting ? 'preexisting' : 'hook-introduced'} aliases for ${first}`, async (t) => {
      const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-sweep-alias-'));
      t.after(() => rm(vaultPath, { recursive: true, force: true }));
      const skills = path.join(vaultPath, 'skills');
      await mkdir(path.join(skills, first), { recursive: true });
      await writeFile(path.join(skills, first, 'SKILL.md'), '# Keep these bytes\n');
      const registry = await rebuildRegistry(vaultPath);
      const [name] = Object.keys(registry.skills);
      const alias = name === first ? second : first;
      const canonicalPath = path.join(skills, name);
      const aliasPath = path.join(skills, alias);
      async function addAlias() {
        registry.skills[alias] = { ...registry.skills[name], path: `skills/${alias}` };
        await writeFile(path.join(vaultPath, 'registry.json'), JSON.stringify(registry));
      }
      if (preexisting) await addAlias();

      // Model a volume where these lookup spellings identify the same listed entry.
      const nativeLstat = fs.lstat;
      const mocked = t.mock.method(fs, 'lstat', (file, ...args) =>
        nativeLstat(file === aliasPath ? canonicalPath : file, ...args));
      syncBuiltinESMExports();
      const calls = [];
      try {
        assert.deepEqual(await listUnusedSkills(vaultPath), preexisting ? [name, alias].sort() : [name]);
        assert.deepEqual(await sweepUnusedSkills({
          vaultPath, requirePolicy: false,
          async beforeDelete(skillName) {
            calls.push(skillName);
            await addAlias();
          },
        }), []);
        assert.deepEqual(calls, preexisting ? [] : [name]);
        assert.deepEqual(await loadRegistry(vaultPath), registry);
        assert.equal(await readFile(path.join(canonicalPath, 'SKILL.md'), 'utf8'), '# Keep these bytes\n');
      } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }
}

test('deletion and cleanup preserve independently named Unicode twins across disk, assignments and registry', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-unicode-delete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = 'café';
  const decomposed = composed.normalize('NFD');
  await mkdir(path.join(root, composed));
  if (await lstat(path.join(root, decomposed)).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })) return t.skip('filesystem aliases canonically equivalent filenames');

  for (const [requested, retained] of [[composed, decomposed], [decomposed, composed]]) {
    for (const stale of [false, true]) {
      for (const automatic of [false, true]) {
        const vaultPath = await mkdtemp(path.join(root, 'vault-'));
        const skills = path.join(vaultPath, 'skills');
        for (const name of [requested, retained]) {
          await mkdir(path.join(skills, name), { recursive: true });
          await writeFile(path.join(skills, name, 'SKILL.md'), name);
        }
        await rebuildRegistry(vaultPath);
        if (stale) await rm(path.join(skills, requested), { recursive: true });
        const assigned = automatic ? [retained] : [requested, retained];
        await writeFile(path.join(vaultPath, 'devices', 'laptop.json'), JSON.stringify({
          globalInstalled: assigned, installed: Object.fromEntries(assigned.map((name) => [name, ['agent']])),
        }));

        const remove = () => deleteSkillFromVault({ vaultPath, skillName: requested });
        if (automatic) assert.deepEqual(await sweepUnusedSkills({ vaultPath, requirePolicy: false }), [requested]);
        else assert.equal(await remove(), true);

        assert.equal(await remove(), false);
        assert.deepEqual(await readdir(skills), [retained]);
        assert.equal(await readFile(path.join(skills, retained, 'SKILL.md'), 'utf8'), retained);
        assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), [retained]);
        const device = await loadDevice(vaultPath, 'laptop');
        assert.deepEqual(device.installed, { [retained]: ['agent'] });
        assert.deepEqual(device.global_installed, [retained]);
        if (!stale) {
          const backups = path.join(vaultPath, '.skillsync-local', 'deleted-skills');
          const [backup] = await readdir(backups);
          assert.equal(await readFile(path.join(backups, backup, requested, 'SKILL.md'), 'utf8'), requested);
        }
      }
    }
  }
});

test('an alternate spelling only deletes a registered skill when the filesystem resolves to it', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-registered-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stored = 'café'.normalize('NFD');
  const requested = stored.normalize('NFC');
  const skills = path.join(root, 'skills');
  await mkdir(path.join(skills, stored), { recursive: true });
  await writeFile(path.join(skills, stored, 'SKILL.md'), 'keep its actual spelling');
  await rebuildRegistry(root);
  const [listed] = await readdir(skills);
  await writeFile(path.join(root, 'devices', 'laptop.json'), JSON.stringify({ globalInstalled: [listed] }));
  const resolves = await lstat(path.join(skills, requested)).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });

  assert.equal(await deleteSkillFromVault({ vaultPath: root, skillName: requested }), resolves);
  assert.deepEqual(await readdir(skills), resolves ? [] : [listed]);
  assert.deepEqual(Object.keys((await loadRegistry(root)).skills), resolves ? [] : [listed]);
  assert.deepEqual((await loadDevice(root, 'laptop')).global_installed, resolves ? [] : [listed]);
});

test('a detected-only Unicode alias protects its registry entry during automatic cleanup', async (t) => {
  const vaultPath = await mkdtemp(path.join(tmpdir(), 'skillsync-detected-alias-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const skills = path.join(vaultPath, 'skills');
  await mkdir(path.join(skills, 'café'), { recursive: true });
  await writeFile(path.join(skills, 'café', 'SKILL.md'), '# Retain');
  const [name] = Object.keys((await rebuildRegistry(vaultPath)).skills);
  const alias = name === name.normalize('NFC') ? name.normalize('NFD') : name.normalize('NFC');
  await writeFile(path.join(vaultPath, 'state', 'remote.json'), JSON.stringify({
    detected: { agent: [{ name: alias, in_vault: true }] },
  }));
  const canonicalPath = path.join(skills, name);
  const alternativePath = path.join(skills, alias);
  // Exercise the same-directory lookup on filesystems that distinguish the two spellings.
  const nativeLstat = fs.lstat;
  const mock = t.mock.method(fs, 'lstat', (file, ...args) =>
    nativeLstat(file === alternativePath ? canonicalPath : file, ...args));
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await listUnusedSkills(vaultPath), []);
    assert.deepEqual(await sweepUnusedSkills({ vaultPath, requirePolicy: false }), []);
    assert.equal(await readFile(path.join(canonicalPath, 'SKILL.md'), 'utf8'), '# Retain');
    assert.deepEqual(Object.keys((await loadRegistry(vaultPath)).skills), [name]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
