import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { tempDir } from '../test-support/temp-dir.js';
import { scopedMock } from '../test-support/scoped-fs-mock.js';
import { loadLocalDevice } from '../src/core/device.js';
import {
  applyGlobalInstructions,
  importGlobalInstructionsProfile,
  reconcileGlobalInstructionProviders,
  selectGlobalInstructionsProfile,
} from '../src/core/instructions.js';

test('instruction backups preserve long and short filenames without replacing existing backups', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-01T12:34:56.789Z') });
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-instruction-backups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const profile = '# Shared instructions\n';
  await mkdir(path.join(vaultPath, 'globals'), { recursive: true });
  await writeFile(path.join(vaultPath, 'globals', 'AGENTS.md'), profile);

  const short = path.join(root, 'AGENTS.md.skillsync-backup-20261001123456789');
  const fallback = path.join(root, 'instructions.skillsync-backup-20261001123456789');
  await writeFile(short, '# Earlier short backup\n');
  await writeFile(fallback, '# Earlier long backup\n');
  const paths = ['AGENTS.md', `${'a'.repeat(240)}.md`, `${'b'.repeat(240)}.md`].map((name) => path.join(root, name));
  const contents = ['# Original short\n', '# Original long A\n', '# Original long B\n'];
  for (const [index, destination] of paths.entries()) await writeFile(destination, contents[index]);

  const { backups } = await selectGlobalInstructionsProfile({ vaultPath, deviceId: 'local', profile: 'shared', targetPaths: paths });
  assert.deepEqual(backups.map(({ backup }) => backup), [`${short}-1`, `${fallback}-1`, `${fallback}-2`]);
  assert.equal(await readFile(short, 'utf8'), '# Earlier short backup\n');
  assert.equal(await readFile(fallback, 'utf8'), '# Earlier long backup\n');
  for (const [index, { destination, backup }] of backups.entries()) {
    assert.equal(destination, paths[index]);
    assert.equal(await readFile(backup, 'utf8'), contents[index]);
    assert.equal((await lstat(destination)).isSymbolicLink(), true);
    assert.equal(await readFile(destination, 'utf8'), profile);
  }
});

test('a later instruction backup failure restores active files and permits the same import to retry',
  { skip: !process.getuid || process.getuid() === 0 }, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-instruction-backups-'));
    const firstDirectory = path.join(root, 'codex');
    const secondDirectory = path.join(root, 'opencode');
    t.after(async () => {
      await chmod(secondDirectory, 0o755);
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(firstDirectory);
    await mkdir(secondDirectory);
    const alias = path.join(root, 'alias');
    await symlink(firstDirectory, alias, 'dir');
    const sourcePath = path.join(firstDirectory, 'AGENTS.md');
    const second = path.join(secondDirectory, 'AGENTS.md');
    const original = '# Complete Codex instructions\n';
    const other = '# Distinct OpenCode instructions\n';
    await writeFile(sourcePath, original);
    await writeFile(second, other);
    const options = {
      vaultPath: path.join(root, 'vault'),
      deviceId: 'local',
      profile: 'shared',
      sourcePath,
      targetPaths: [sourcePath, path.join(alias, 'AGENTS.md'), second],
    };
    await chmod(secondDirectory, 0o555);

    await assert.rejects(() => importGlobalInstructionsProfile(options), { code: 'EACCES' });

    assert.equal((await lstat(sourcePath)).isFile(), true);
    assert.equal(await readFile(sourcePath, 'utf8'), original);
    assert.equal(await readFile(second, 'utf8'), other);
    assert.deepEqual(await readdir(firstDirectory), ['AGENTS.md']);
    assert.deepEqual(await readdir(secondDirectory), ['AGENTS.md']);

    await chmod(secondDirectory, 0o755);
    const result = await importGlobalInstructionsProfile(options);

    assert.equal(result.backups.length, 2);
    assert.equal(await readFile(result.backups[0].backup, 'utf8'), original);
    assert.equal(await readFile(result.backups[1].backup, 'utf8'), other);
    for (const destination of options.targetPaths) {
      assert.equal((await lstat(destination)).isSymbolicLink(), true);
      assert.equal(await readFile(destination, 'utf8'), original);
    }
  });

test('a failed import names the backup of a file it already linked',
  { skip: !process.getuid || process.getuid() === 0 }, async (t) => {
    const root = await tempDir(t, 'skillsync-instruction-retained-', { restoreWritePermissions: true });
    const sourcePath = path.join(root, 'codex', 'AGENTS.md');
    const replaced = path.join(root, 'opencode', 'AGENTS.md');
    const locked = path.join(root, 'locked');
    for (const directory of [path.dirname(sourcePath), path.dirname(replaced), locked]) await mkdir(directory);
    await writeFile(sourcePath, '# Codex instructions\n');
    await writeFile(replaced, '# The only copy of these notes\n');
    await chmod(locked, 0o555);

    const error = await importGlobalInstructionsProfile({
      vaultPath: path.join(root, 'vault'),
      deviceId: 'local',
      profile: 'local',
      sourcePath,
      targetPaths: [replaced, path.join(locked, 'sub', 'AGENTS.md')],
    }).then(() => assert.fail('import should fail'), (failure) => failure);

    assert.equal(error.cause?.code, 'EACCES');
    assert.equal((await lstat(replaced)).isSymbolicLink(), true);
    const [backup] = (await readdir(path.dirname(replaced)))
      .filter((name) => name.startsWith('AGENTS.md.skillsync-backup-'))
      .map((name) => path.join(path.dirname(replaced), name));
    assert.equal(await readFile(backup, 'utf8'), '# The only copy of these notes\n');
    assert.equal(error.message, `${error.cause.message}\nPreserved previous local path: ${backup}`);
  });

for (const order of [['alias/AGENTS.md', 'alias'], ['real-dir/AGENTS.md', 'alias', 'alias/AGENTS.md']]) {
  test(`a failed import to ${order.join(', ')} reports kept backups at paths that still exist`, async (t) => {
    const root = await tempDir(t, 'skillsync-instruction-alias-backup-');
    const sourcePath = path.join(root, 'source.md');
    await writeFile(sourcePath, '# Profile\n');
    await mkdir(path.join(root, 'real-dir'));
    await writeFile(path.join(root, 'real-dir', 'AGENTS.md'), '# The only copy of these notes\n');
    await symlink('real-dir', path.join(root, 'alias'), 'dir');

    const error = await importGlobalInstructionsProfile({
      vaultPath: path.join(root, 'vault'),
      deviceId: 'local',
      profile: 'local',
      sourcePath,
      targetPaths: order.map((target) => path.join(root, target)),
    }).then(() => assert.fail('import should fail'), (failure) => failure);

    const reported = [
      ...error.message.matchAll(/^Preserved previous local path: (.+)$/gm),
      ...error.message.matchAll(/backup retained at (.+?): /g),
    ].map((match) => match[1]);
    assert.equal(reported.length, 2);
    for (const backup of reported) await lstat(backup);
    const [real] = (await readdir(path.join(root, 'real-dir'))).filter((name) => name.includes('.skillsync-backup-'));
    assert.ok(reported.includes(path.join(await realpath(path.join(root, 'real-dir')), real)));
    assert.equal(await readFile(path.join(root, 'real-dir', real), 'utf8'), '# The only copy of these notes\n');
  });
}

test('failed instruction restoration keeps its backup and still restores other active files', async (t) => {
  const root = await tempDir(t, 'skillsync-instruction-restore-');
  const destinations = ['first.md', 'second.md', 'third.md'].map((name) => path.join(root, name));
  const contents = ['# First\n', '# Second\n', '# Third\n'];
  for (const [index, destination] of destinations.entries()) {
    await writeFile(destination, contents[index]);
  }
  const backupFailure = Object.assign(new Error('Backup filesystem unavailable'), { code: 'EIO' });
  const restoreFailure = Object.assign(new Error('Restore permission denied'), { code: 'EACCES' });
  let retainedBackup;
  await scopedMock(t, 'rename', async (originalRename, source, destination) => {
    if (source === destinations[2]) throw backupFailure;
    if (destination === destinations[1] && source.includes('.skillsync-backup-')) {
      retainedBackup = source;
      throw restoreFailure;
    }
    return originalRename(source, destination);
  }, async () => {
    await assert.rejects(() => importGlobalInstructionsProfile({
      vaultPath: path.join(root, 'vault'),
      deviceId: 'local',
      profile: 'shared',
      sourcePath: destinations[0],
      targetPaths: destinations,
    }), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0], backupFailure);
      assert.equal(error.errors[1].cause, restoreFailure);
      assert.ok(error.message.includes(backupFailure.message));
      assert.ok(error.message.includes(restoreFailure.message));
      assert.ok(error.message.includes(retainedBackup));
      assert.ok(error.message.includes(destinations[1]));
      return true;
    });
  });
  assert.equal(await readFile(destinations[0], 'utf8'), contents[0]);
  assert.equal(await readFile(retainedBackup, 'utf8'), contents[1]);
  await assert.rejects(() => lstat(destinations[1]), { code: 'ENOENT' });
  assert.equal(await readFile(destinations[2], 'utf8'), contents[2]);
});

test('an unreadable backup directory still restores the other files and reports the kept backup',
  { skip: !process.getuid || process.getuid() === 0 }, async (t) => {
    const root = await tempDir(t, 'skillsync-instruction-unreadable-', { restoreWritePermissions: true });
    const destinations = ['first', 'second', 'third'].map((name) => path.join(root, name, 'AGENTS.md'));
    for (const destination of destinations) {
      await mkdir(path.dirname(destination));
      await writeFile(destination, `# ${path.basename(path.dirname(destination))}\n`);
    }
    // The lookup can't confirm the unreadable backup, so the stored physical path is reported (/private/var on macOS).
    const physicalBackupDir = await realpath(path.dirname(destinations[1]));
    const backupFailure = Object.assign(new Error('Backup filesystem unavailable'), { code: 'EIO' });
    await scopedMock(t, 'rename', async (originalRename, source, destination) => {
      if (source === destinations[2]) {
        await chmod(path.dirname(destinations[1]), 0o000);
        throw backupFailure;
      }
      return originalRename(source, destination);
    }, async () => {
      await assert.rejects(() => importGlobalInstructionsProfile({
        vaultPath: path.join(root, 'vault'),
        deviceId: 'local',
        profile: 'shared',
        sourcePath: destinations[0],
        targetPaths: destinations,
      }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors[0], backupFailure);
        assert.match(error.message, new RegExp(`Could not restore ${destinations[1]}; backup retained at ${physicalBackupDir}/AGENTS\\.md\\.skillsync-backup-`));
        return true;
      });
    });
    assert.equal(await readFile(destinations[0], 'utf8'), '# first\n');
    await chmod(path.dirname(destinations[1]), 0o755);
    const [kept] = (await readdir(path.dirname(destinations[1]))).filter((name) => name.includes('.skillsync-backup-'));
    assert.equal(await readFile(path.join(path.dirname(destinations[1]), kept), 'utf8'), '# second\n');
  });

for (const failure of ['detachment', 'assignment', 'path-state']) {
  test(`failed instruction ${failure} restores the import source and permits retry`,
    { skip: !process.getuid || process.getuid() === 0 }, async (t) => {
      const root = await mkdtemp(path.join(tmpdir(), 'skillsync-instruction-preparation-'));
      let protectedDirectory;
      t.after(async () => {
        if (protectedDirectory) await chmod(protectedDirectory, 0o755);
        await rm(root, { recursive: true, force: true });
      });
      const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
      const old = path.join(root, 'codex', 'AGENTS.md');
      const sourcePath = path.join(root, 'opencode', 'AGENTS.md');
      await mkdir(path.dirname(old));
      await mkdir(path.dirname(sourcePath));
      await writeFile(old, '# Original profile\n');
      await importGlobalInstructionsProfile({ ...options, profile: 'original', sourcePath: old });
      await writeFile(sourcePath, '# Next complete profile\n');
      protectedDirectory = failure === 'detachment'
        ? path.dirname(old)
        : path.join(options.vaultPath, failure === 'assignment' ? 'globals/assignments' : 'state');
      const operation = () => importGlobalInstructionsProfile({
        ...options,
        profile: 'next',
        sourcePath,
        targetPaths: failure === 'detachment' ? [sourcePath] : [old, sourcePath],
      });
      let mock;
      if (failure === 'path-state') {
        const original = fs.rename;
        const localState = path.join(options.vaultPath, '.skillsync-local', 'devices', 'local.json');
        mock = t.mock.method(fs, 'rename', async (source, destination) => {
          if (destination === localState) throw Object.assign(new Error('Injected path-state failure'), { code: 'EIO' });
          return original(source, destination);
        });
        syncBuiltinESMExports();
      } else {
        await chmod(protectedDirectory, 0o555);
      }
      try {
        await assert.rejects(operation, { code: failure === 'path-state' ? 'EIO' : 'EACCES' });
      } finally {
        mock?.mock.restore();
        syncBuiltinESMExports();
      }

      assert.equal((await lstat(sourcePath)).isFile(), true);
      assert.equal(await readFile(sourcePath, 'utf8'), '# Next complete profile\n');
      assert.equal(await readFile(old, 'utf8'), '# Original profile\n');
      assert.deepEqual(await readdir(path.dirname(sourcePath)), ['AGENTS.md']);

      await chmod(protectedDirectory, 0o755);
      await operation();

      assert.equal((await lstat(sourcePath)).isSymbolicLink(), true);
      assert.equal(await readFile(sourcePath, 'utf8'), '# Next complete profile\n');
      const device = await loadLocalDevice(options.vaultPath, options.deviceId);
      assert.equal(device.instructions.agents.applied_profile, 'next');
    });
}

test('failed automatic Claude configuration restores working standalone instructions',
  { skip: !process.getuid || process.getuid() === 0 }, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-claude-preparation-'));
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const options = { vaultPath: path.join(root, 'vault'), deviceId: 'local' };
    const sourcePath = path.join(root, 'codex', 'AGENTS.md');
    const claudePath = path.join(root, 'claude', 'CLAUDE.md');
    const content = '# Complete shared instructions\n';
    await mkdir(path.dirname(sourcePath));
    await mkdir(path.dirname(claudePath));
    await writeFile(sourcePath, content);
    await writeFile(claudePath, content);
    await importGlobalInstructionsProfile({ ...options, profile: 'shared', sourcePath });
    const before = (await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents;
    const operation = () => reconcileGlobalInstructionProviders({
      ...options, claudePath, commandExistsFn: async () => true,
    });
    const localState = path.join(options.vaultPath, '.skillsync-local', 'devices', 'local.json');
    await scopedMock(t, 'rename', async (original, source, destination) => {
      if (destination === localState) throw Object.assign(new Error('Injected path-state failure'), { code: 'EIO' });
      return original(source, destination);
    }, () => assert.rejects(operation, { code: 'EIO' }));

    assert.equal((await lstat(claudePath)).isFile(), true);
    assert.equal(await readFile(claudePath, 'utf8'), content);
    assert.deepEqual(await readdir(path.dirname(claudePath)), ['CLAUDE.md']);
    assert.deepEqual((await loadLocalDevice(options.vaultPath, options.deviceId)).instructions.agents, before);

    const result = await operation();
    assert.equal(result.backups.length, 1);
    assert.equal(await readFile(result.backups[0], 'utf8'), content);
    await applyGlobalInstructions(options);
    assert.equal((await lstat(claudePath)).isSymbolicLink(), true);
    assert.equal(await readFile(claudePath, 'utf8'), content);
  });
