import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';
import {
  addGlobalInstructionsPath,
  applyGlobalInstructions,
  discoverGlobalInstructions,
  forkGlobalInstructionsProfile,
  importGlobalInstructionsProfile,
  reconcileGlobalInstructionProviders,
} from '../src/core/instructions.js';

async function fixture(t) {
  const root = await tempDir(t, 'skillsync-instruction-edits-');
  const [first, second, added] = ['codex', 'opencode', 'extra'].map((name) => path.join(root, name, 'AGENTS.md'));
  for (const file of [first, second, added]) await mkdir(path.dirname(file));
  await writeFile(first, '# Shared\n');
  const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
  await importGlobalInstructionsProfile({
    ...options, profile: 'personal', sourcePath: first, targetPaths: [first, second],
  });
  return { root, options, first, second, added };
}

for (const command of ['link', 'fork']) {
  test(`${command} leaves other files with local edits alone`, async (t) => {
    const { options, first, second, added } = await fixture(t);
    await unlink(second);
    await writeFile(second, '# My edit\n');
    await writeFile(added, '# Old\n');

    const { backups } = command === 'link'
      ? await addGlobalInstructionsPath({ ...options, targetPath: added })
      : await forkGlobalInstructionsProfile({ ...options, profile: 'copy' });

    assert.deepEqual(backups.map(({ destination }) => destination), command === 'link' ? [added] : []);
    assert.equal(await readFile(second, 'utf8'), '# My edit\n');
    assert.equal(await readFile(first, 'utf8'), '# Shared\n');
    assert.equal(await readFile(added, 'utf8'), command === 'link' ? '# Shared\n' : '# Old\n');
    const { blockedPaths } = await applyGlobalInstructions({ ...options, skipBlockedPaths: true });
    assert.equal(blockedPaths.length, 1);
    assert.ok(blockedPaths[0].includes(second));
  });
}

test('sync keeps your link when ".." reaches another file through a linked folder', async (t) => {
  const { root, options, first } = await fixture(t);
  const mine = path.join(root, 'dotfiles', 'vault', 'globals', 'agents', 'personal.md');
  await mkdir(path.dirname(mine), { recursive: true });
  await writeFile(mine, '# Mine\n');
  await mkdir(path.join(root, 'dotfiles', 'nested'));
  await symlink(path.join(root, 'dotfiles', 'nested'), path.join(root, 'alias'));
  const link = `${root}/alias/../vault/globals/agents/personal.md`;
  await rm(first);
  await symlink(link, first);
  assert.equal(await readFile(first, 'utf8'), '# Mine\n');

  const { blockedPaths } = await applyGlobalInstructions({ ...options, skipBlockedPaths: true });
  assert.equal(blockedPaths.length, 1);
  assert.equal(await readlink(first), link);
});

test('broken links stay unmanaged and do not interrupt other instruction updates', async (t) => {
  const { root, options, first, second, added } = await fixture(t);
  await writeFile(path.join(root, 'plain'), 'plain file');
  await symlink('loop', path.join(root, 'loop'));
  for (const [name, code] of [['missing', 'ENOENT'], ['plain', 'ENOTDIR'], ['loop', 'ELOOP']]) {
    const link = `${root}/${name}/../vault/globals/agents/personal.md`;
    await unlink(first);
    await symlink(link, first);
    await unlink(second);
    await assert.rejects(readFile(first), { code });

    const { blockedPaths } = await applyGlobalInstructions({ ...options, skipBlockedPaths: true });
    assert.equal(await readlink(first), link);
    assert.equal(await readFile(second, 'utf8'), '# Shared\n');
    assert.equal(blockedPaths.length, 1);
    assert.ok(blockedPaths[0].includes(first));
    const [entry] = await discoverGlobalInstructions({ ...options, configuredPaths: [first], providerPaths: [] });
    assert.equal(entry.profile, null);
    assert.equal(entry.hash, null);
    await symlink(link, added);
    const result = await reconcileGlobalInstructionProviders({ ...options, claudePath: added, commandExistsFn: async () => true });
    assert.deepEqual(result.conflicts, [added]);
    await unlink(added);
  }
});

for (const operation of ['instructions link', 'instructions link in place', 'automatic Claude adoption', 'automatic Claude adoption in place', 'Claude rollback']) {
  test(`${operation} preserves an editor save and the backup made before it`, async (t) => {
    const { options, added } = await fixture(t);
    const manual = operation.startsWith('instructions link');
    const destination = manual ? added : path.join(path.dirname(added), 'CLAUDE.md');
    const original = manual ? '# Local\n' : '# Shared\n';
    const edit = '# New local edit\n';
    await writeFile(destination, original);
    await writeFile(destination + '.save', edit);
    const save = () => operation.endsWith('in place') ? writeFile(destination, edit) : rename(destination + '.save', destination);
    const linking = () => manual
      ? addGlobalInstructionsPath({ ...options, targetPath: destination })
      : reconcileGlobalInstructionProviders({ ...options, claudePath: destination, commandExistsFn: async () => true });
    let backup;
    const rollback = operation === 'Claude rollback';
    const localState = path.join(options.vaultPath, '.skillsync-local', 'devices', 'local.json');
    await scopedMock(t, 'copyFile', async (copy, from, to, flags) => {
      await copy(from, to, flags);
      if (from !== destination) return;
      backup = to;
      if (!rollback) await save();
    }, () => scopedMock(t, 'rename', async (move, from, to) => {
      if (rollback && to === localState) {
        await save();
        throw new Error('Could not save Claude configuration');
      }
      return move(from, to);
    }, async () => {
      await assert.rejects(linking, (error) => {
        assert.match(error.message, rollback ? /Could not save Claude configuration/ : /changed/i);
        assert.ok(error.message.includes(backup));
        return true;
      });
    }));
    assert.equal((await lstat(destination)).isFile(), true);
    assert.equal(await readFile(destination, 'utf8'), edit);
    assert.equal(await readFile(backup, 'utf8'), original);
  });
}

test('a link operation killed after its backup leaves the original in place', async (t) => {
  const { options, added } = await fixture(t);
  await writeFile(added, '# Old\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { addGlobalInstructionsPath } from ${JSON.stringify(new URL('../src/core/instructions.js', import.meta.url).href)};
    for (const name of ['copyFile', 'rename']) {
      const original = fs[name];
      fs[name] = async (from, to, flags) => {
        await original(from, to, flags);
        if (to.includes('.skillsync-backup-')) process.kill(process.pid, 'SIGKILL');
      };
    }
    syncBuiltinESMExports();
    await addGlobalInstructionsPath(${JSON.stringify({ ...options, targetPath: added })});
  `], { stdio: 'inherit' });
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  assert.equal((await readdir(path.dirname(added))).length, 2);
  assert.equal((await lstat(added)).isFile(), true);
  assert.equal(await readFile(added, 'utf8'), '# Old\n');
});
