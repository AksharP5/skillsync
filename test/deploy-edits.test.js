import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, lstat, mkdir, open, readFile, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { seedAssignedTarget } from '../test-support/assigned-target.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';
import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, applyLinks, installSkill } from '../src/core/device.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';
import { applyFilesystemPlan } from '../src/core/transaction.js';

async function fixture(t) {
  const root = await tempDir(t, 'skillsync-deploy-edits-');
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local' };
  const skill = (parent, name) => path.join(parent, name, 'SKILL.md');
  const publish = async (content) => {
    for (const name of ['alpha', 'bravo']) {
      await mkdir(path.join(vaultPath, 'skills', name), { recursive: true });
      await writeFile(skill(path.join(vaultPath, 'skills'), name), `# ${name} ${content}\n`);
    }
    await rebuildRegistry(vaultPath);
  };
  await publish('first');
  await addTarget({ ...options, name: 'codex', targetPath, mode: 'copy', autoImport: false });
  for (const skillName of ['alpha', 'bravo']) await installSkill({ ...options, skillName, targets: ['codex'] });
  await applyLinks(options);
  await publish('second');
  return {
    options, targetPath,
    read: (name) => readFile(skill(targetPath, name), 'utf8'),
    edit: (name, content) => writeFile(skill(targetPath, name), content),
  };
}

test('an edit made while other copies deploy is kept and reported', async (t) => {
  const { options, targetPath, read, edit } = await fixture(t);
  await assert.rejects(applyLinks({
    ...options,
    fault: async (index) => { if (index === 0) await edit('bravo', '# bravo edited\n'); },
  }), /bravo changed while sync was updating it/);
  assert.equal(await read('alpha'), '# alpha first\n');
  assert.equal(await read('bravo'), '# bravo edited\n');
  assert.deepEqual((await readdir(targetPath)).sort(), ['alpha', 'bravo']);

  const { blockedPaths } = await applyLinks({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 1);
  assert.equal(await read('alpha'), '# alpha second\n');
  assert.equal(await read('bravo'), '# bravo edited\n');
});

test('an edit made while rollback stages a copy survives and the other skill is restored', async (t) => {
  const { options, targetPath, read, edit } = await fixture(t);
  const backups = path.join(options.vaultPath, '.skillsync-local', 'transactions', 'backups');
  let edited = false;
  await scopedMock(t, 'cp', async (copy, source, ...args) => {
    if (!edited && source.startsWith(backups)) {
      edited = true;
      await edit('alpha', '# During restore');
    }
    return copy(source, ...args);
  }, () => assert.rejects(applyLinks({
    ...options, afterApply: () => { throw new Error('report failed'); },
  }), /report failed/));
  assert.equal(await read('alpha'), '# During restore');
  assert.equal(await read('bravo'), '# bravo first\n');
  assert.deepEqual((await readdir(targetPath)).sort(), ['alpha', 'bravo']);
});

test('a different managed copy is not mistaken for the one being rolled back', async (t) => {
  const { options, targetPath, read } = await fixture(t);
  await assert.rejects(applyLinks({
    ...options,
    afterApply: async () => {
      await cp(path.join(targetPath, 'bravo'), path.join(targetPath, 'alpha'), { recursive: true });
      throw new Error('report failed');
    },
  }), /report failed/);
  assert.equal(await read('alpha'), '# bravo second\n');
  assert.equal(await read('bravo'), '# bravo first\n');
});

test('a file saved as rollback recreates a removed symlink wins the path', async (t) => {
  const root = await tempDir(t, 'skillsync-restore-link-');
  const destination = path.join(root, 'example');
  await symlink('previous', destination);
  await scopedMock(t, 'symlink', async (create, target, file, ...args) => {
    await writeFile(destination, 'local draft', { flag: 'wx' });
    return create(target, file, ...args);
  }, () => assert.rejects(applyFilesystemPlan({
    vaultPath: path.join(root, 'vault'), deviceId: 'local', roots: [root],
    operations: [{ type: 'remove', destination }],
    fault: () => { throw new Error('stop'); },
  }), /was rolled back: stop/));
  assert.equal(await readFile(destination, 'utf8'), 'local draft');
});

async function killAfterFirstDeployment(options) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { applyLinks } from ${JSON.stringify(new URL('../src/core/device.js', import.meta.url).href)};
    await applyLinks({ ...${JSON.stringify(options)}, fault: () => process.kill(process.pid, 'SIGKILL') });
  `], { stdio: 'inherit' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
}

test('rollback leaves open files in later, untouched skills in place', async (t) => {
  const { options, targetPath, read } = await fixture(t);
  const file = await open(path.join(targetPath, 'bravo', 'SKILL.md'), 'a');
  t.after(() => file.close());
  await assert.rejects(applyLinks({
    ...options,
    fault: () => { throw new Error('stop after alpha'); },
  }), /stop after alpha/);
  await file.write('my next edit');
  assert.equal(await read('alpha'), '# alpha first\n');
  assert.equal(await read('bravo'), '# bravo first\nmy next edit');
});

test('an edit made after a sync was killed survives its recovery', async (t) => {
  const { options, targetPath, read, edit } = await fixture(t);
  await killAfterFirstDeployment(options);
  assert.equal(await read('alpha'), '# alpha second\n');
  await edit('alpha', '# alpha edited\n');

  const { blockedPaths } = await applyLinks({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 1);
  assert.equal(await read('alpha'), '# alpha edited\n');
  assert.equal(await read('bravo'), '# bravo second\n');
  assert.deepEqual((await readdir(targetPath)).sort(), ['alpha', 'bravo']);
});

test('a new skill is adopted after a sync was killed while linking it', async (t) => {
  const root = await tempDir(t, 'skillsync-adopt-kill-');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local', pull: false, pushChanges: false };
  await mkdir(targetPath);
  await addTarget({ ...options, name: 'codex', targetPath, mode: 'symlink' });
  await syncVault(options);
  const skill = path.join(targetPath, 'alpha');
  await mkdir(skill);
  await writeFile(path.join(skill, 'SKILL.md'), '# alpha\n');

  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { syncVault } from ${JSON.stringify(new URL('../src/core/sync.js', import.meta.url).href)};
    const { link, rename, symlink } = fs;
    const killAfter = (operation) => async (from, to, ...args) => {
      await operation(from, to, ...args);
      if (to === ${JSON.stringify(skill)}) process.kill(process.pid, 'SIGKILL');
    };
    Object.assign(fs, { link: killAfter(link), rename: killAfter(rename), symlink: killAfter(symlink) });
    syncBuiltinESMExports();
    await syncVault(${JSON.stringify(options)});
  `], { stdio: 'inherit' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  assert.ok((await lstat(skill)).isSymbolicLink());

  await syncVault(options);
  assert.ok((await lstat(skill)).isSymbolicLink());
  assert.equal(await readFile(path.join(skill, 'SKILL.md'), 'utf8'), '# alpha\n');
});

test('a kill after moving a copy aside keeps the edit made since backup', async (t) => {
  const { options, targetPath, read } = await fixture(t);
  const bravo = path.join(targetPath, 'bravo');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { applyLinks } from ${JSON.stringify(new URL('../src/core/device.js', import.meta.url).href)};
    const bravo = ${JSON.stringify(bravo)};
    const { rename } = fs;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (from === bravo) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
    await applyLinks({
      ...${JSON.stringify(options)},
      fault: async (index) => { if (index === 0) await fs.writeFile(bravo + '/SKILL.md', '# My edit'); },
    });
  `], { stdio: 'inherit' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  assert.equal(await read('alpha'), '# alpha second\n');
  await assert.rejects(read('bravo'), { code: 'ENOENT' });

  await applyFilesystemPlan({ ...options, roots: [targetPath] });
  assert.equal(await read('alpha'), '# alpha first\n');
  assert.equal(await read('bravo'), '# My edit');
  assert.deepEqual((await readdir(targetPath)).sort(), ['alpha', 'bravo']);
  assert.equal((await applyLinks({ ...options, skipBlockedPaths: true })).blockedPaths.length, 1);
  assert.equal(await read('bravo'), '# My edit');
});

for (const interrupted of [false, true]) {
  test(`${interrupted ? 'recovery' : 'rollback'} keeps a new user symlink and undoes the deployed link`, async (t) => {
    const root = await tempDir(t, 'skillsync-deploy-link-');
    const { options, targetPath } = await seedAssignedTarget(root, {
      skills: { alpha: '# Alpha', beta: '# Beta' }, autoImport: false,
    });
    const beta = path.join(targetPath, 'beta');
    if (interrupted) {
      await killAfterFirstDeployment(options);
      await symlink('../my-link', beta);
      await applyFilesystemPlan({ ...options, roots: [targetPath] });
    } else {
      await assert.rejects(applyLinks({
        ...options,
        fault: async (index) => { if (index === 0) await symlink('../my-link', beta); },
      }), /beta changed while sync was updating it/);
    }
    assert.equal(await readlink(beta), '../my-link');
    assert.deepEqual(await readdir(targetPath), ['beta']);
  });
}
