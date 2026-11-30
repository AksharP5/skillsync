import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { addTarget, loadLocalDevice, newDevice, saveDevice } from '../src/core/device.js';
import { git, gitPrivatePath, withGitPrivatePathCache } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

test('sync reuses private paths while reading fresh state and resolving Git metadata on each tick', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-git-paths-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaultPath = path.join(root, 'vault');
  const targetPath = path.join(root, 'target');
  const options = { vaultPath, deviceId: 'local', pull: false, pushChanges: false };
  await git(['init', '--quiet', vaultPath]);
  await mkdir(targetPath);
  await addTarget({ ...options, name: 'codex', targetPath, autoImport: false });
  await syncVault(options);
  let resolutions = 0;
  const original = childProcess.spawn;
  const mock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command === 'git' && args.join(' ') === 'rev-parse --git-path skillsync/local/devices/local.json') resolutions++;
    return original(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    await syncVault(options);
    assert.equal(resolutions, 1);
    await mkdir(path.join(targetPath, 'new-local'));
    await writeFile(path.join(targetPath, 'new-local', 'SKILL.md'), '# Local\n');
    resolutions = 0;
    await syncVault(options);
    assert.equal(resolutions, 1);
    assert.deepEqual((await loadLocalDevice(vaultPath, 'local')).detected.codex, [
      { name: 'new-local', path: 'new-local', in_vault: false },
    ]);
    const metadata = path.join(root, 'separate.git');
    await git(['init', '--quiet', '--separate-git-dir', metadata], vaultPath);
    resolutions = 0;
    await syncVault(options);
    assert.equal(resolutions, 1);
    assert.equal(await gitPrivatePath(vaultPath, 'local', 'devices', 'local.json'),
      path.join(await realpath(metadata), 'skillsync', 'local', 'devices', 'local.json'));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('private path reuse keeps linked worktree metadata separate', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-worktree-paths-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'worktree');
  await git(['init', '--quiet', repo]);
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--quiet', '--allow-empty', '-m', 'initial'], repo);
  await git(['worktree', 'add', '-b', 'linked', worktree], repo);
  const expected = await Promise.all([repo, worktree].map((cwd) => gitPrivatePath(cwd, 'transactions')));
  assert.notEqual(expected[0], expected[1]);
  await withGitPrivatePathCache(async () => {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await Promise.all([repo, worktree].map((cwd) => gitPrivatePath(cwd, 'transactions'))), expected);
    }
  });
});

test('private Git paths preserve every character of the requested filename', async (t) => {
  const vault = await mkdtemp(path.join(tmpdir(), 'skillsync-private-names-'));
  t.after(() => rm(vault, { recursive: true, force: true }));
  await git(['init', '--quiet', vault]);
  const parent = path.join(vault, '.git', 'skillsync');
  await withGitPrivatePathCache(async () => {
    for (const prefix of ['', ' ']) for (const suffix of ['', ' ', '\t', '\n']) {
      const name = `${prefix}café${suffix}`;
      assert.equal(await gitPrivatePath(vault, name), path.join(parent, name));
    }
  });
});

for (const linkedVault of [false, true]) {
  test(`a Git hook syncs and preserves remnants in its configured ${linkedVault ? 'linked' : 'plain'} vault`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'skillsync-git-hook-vault-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const remote = path.join(root, 'remote.git');
    const peer = path.join(root, 'peer');
    const clone = path.join(root, 'clone');
    const vaultPath = linkedVault ? path.join(root, 'linked-vault') : clone;
    const runner = linkedVault ? peer : path.join(root, 'hook-runner');
    const home = path.join(root, 'home');
    const env = {
      HOME: home,
      GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    };
    const runGit = (args, cwd) => git(args, cwd, { env });
    await runGit(['init', '--bare', '-b', 'main', remote], root);
    await runGit(['clone', remote, peer], root);
    await mkdir(path.join(peer, 'skills', 'example'), { recursive: true });
    await writeFile(path.join(peer, '.gitignore'), '*.cache\n');
    await writeFile(path.join(peer, 'skills', 'example', 'SKILL.md'), '# Example\n');
    await rebuildRegistry(peer);
    await saveDevice(peer, newDevice('local'));
    await runGit(['add', '-A'], peer);
    await runGit(['commit', '-m', 'seed'], peer);
    await runGit(['push', '-u', 'origin', 'main'], peer);
    await runGit(['clone', remote, clone], root);
    if (linkedVault) {
      await runGit(['switch', '--detach'], clone);
      await runGit(['worktree', 'add', vaultPath, 'main'], clone);
    }
    const remnant = path.join(vaultPath, 'skills', 'example', 'local.cache');
    await writeFile(remnant, 'local vault data\n');
    await runGit(['rm', '-r', 'skills/example'], peer);
    await rebuildRegistry(peer);
    await runGit(['add', '-A'], peer);
    await runGit(['commit', '-m', 'upstream deletion'], peer);
    await runGit(['push'], peer);
    if (!linkedVault) await runGit(['worktree', 'add', '-b', 'run-hook', runner], peer);

    const config = path.join(home, '.config', 'skillsync');
    await mkdir(config, { recursive: true });
    await writeFile(path.join(config, 'config.json'), JSON.stringify({ repoPath: vaultPath, deviceId: 'local' }));
    const hooks = path.join(root, 'hooks');
    await mkdir(hooks);
    await writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_CLI" "$FIXTURE_ACTION"\n', { mode: 0o755 });
    await runGit(['config', 'core.hooksPath', hooks], runner);
    const invokeHook = (action) => git(['commit', '--allow-empty', '-m', `run ${action} from the hook`], runner, { env: {
      ...env, XDG_CONFIG_HOME: path.join(home, '.config'), CODEX_HOME: path.join(home, '.codex'),
      FIXTURE_NODE: process.execPath, FIXTURE_CLI: fileURLToPath(new URL('../src/cli.js', import.meta.url)),
      FIXTURE_ACTION: action,
    } });
    const privateState = await gitPrivatePath(vaultPath, 'local', 'devices', 'local.json');
    const callerState = await gitPrivatePath(runner, 'local', 'devices', 'local.json');
    const callerBytes = linkedVault ? await readFile(callerState, 'utf8') : null;
    await assert.rejects(readFile(privateState), { code: 'ENOENT' });
    if (!linkedVault) {
      const reported = await invokeHook('status');
      assert.ok(reported.stderr.includes(`Vault: ${vaultPath}`));
      assert.equal(JSON.parse(await readFile(privateState, 'utf8')).device_id, 'local');
      await assert.rejects(readFile(callerState), { code: 'ENOENT' });
    }

    const { stderr } = await invokeHook('sync');
    assert.match(stderr, /Synced\b/);
    assert.equal(JSON.parse(await readFile(privateState, 'utf8')).device_id, 'local');
    await assert.rejects(readFile(remnant), { code: 'ENOENT' });
    const backupRoot = await gitPrivatePath(vaultPath, 'deleted-skills');
    const backups = await readdir(backupRoot);
    assert.equal(backups.length, 1);
    assert.equal(await readFile(path.join(backupRoot, backups[0], 'example', 'local.cache'), 'utf8'), 'local vault data\n');
    if (callerBytes === null) await assert.rejects(readFile(callerState), { code: 'ENOENT' });
    else assert.equal(await readFile(callerState, 'utf8'), callerBytes);
    await assert.rejects(readdir(await gitPrivatePath(runner, 'deleted-skills')), { code: 'ENOENT' });
    assert.equal((await runGit(['status', '--porcelain'], runner)).stdout, '');
  });
}
