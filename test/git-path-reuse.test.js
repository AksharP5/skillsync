import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { tempDir } from '../test-support/temp-dir.js';
import { addTarget, loadLocalDevice, newDevice, saveDevice } from '../src/core/device.js';
import { git, gitPrivatePath, withGitPrivatePathCache } from '../src/core/git.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

test('sync reuses private paths while reading fresh state and resolving Git metadata on each tick', async (t) => {
  const root = await tempDir(t, 'skillsync-git-paths-');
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
    if (command === 'git' && args.join(' ') === 'rev-parse --git-path skillsync') resolutions++;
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
  const root = await tempDir(t, 'skillsync-worktree-paths-');
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'worktree');
  await git(['init', '--quiet', repo]);
  await git(['commit', '--quiet', '--allow-empty', '-m', 'initial'], repo);
  await git(['worktree', 'add', '-b', 'linked', worktree], repo);
  const expected = await Promise.all([repo, worktree].map((cwd) => gitPrivatePath(cwd, 'transactions')));
  assert.notEqual(expected[0], expected[1]);
  await withGitPrivatePathCache(async () => {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await Promise.all([repo, worktree].map((cwd) => gitPrivatePath(cwd, 'transactions'))), expected);
    }
  });
});

test('sync through a symlink and .. sees a rebase paused in the checkout Git opens', async (t) => {
  const root = await tempDir(t, 'skillsync-alias-rebase-');
  const physical = path.join(root, 'real', 'vault');
  const lexical = path.join(root, 'vault');
  await mkdir(path.join(root, 'real', 'nested'), { recursive: true });
  await symlink(path.join(root, 'real', 'nested'), path.join(root, 'alias'));
  for (const vault of [physical, lexical]) {
    await git(['init', '--quiet', vault]);
    await rebuildRegistry(vault);
    await git(['add', '-A'], vault);
    await git(['commit', '--quiet', '-m', 'seed'], vault);
  }
  await git(['commit', '--quiet', '--allow-empty', '-m', 'next'], physical);
  await assert.rejects(git(['rebase', '--exec', 'false', 'HEAD~1'], physical));

  // Path joining would resolve the .. lexically, to the other checkout.
  const vaultPath = [root, 'alias', '..', 'vault'].join(path.sep);
  await assert.rejects(syncVault({ vaultPath, pull: false, pushChanges: false }), /A Git rebase is already in progress/);
});

test('private Git paths preserve every character of the requested filename', async (t) => {
  const vault = await tempDir(t, 'skillsync-private-names-');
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
    const root = await tempDir(t, 'skillsync-git-hook-vault-');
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

test('a receive hook publishes and clones independent vault history', async (t) => {
  const root = await tempDir(t, 'skillsync-receive-hook-');
  const upstream = path.join(root, 'upstream.git');
  const vault = path.join(root, 'vault');
  const receiver = path.join(root, 'receiver.git');
  const sender = path.join(root, 'sender');
  const cloned = path.join(root, 'cloned');
  const home = path.join(root, 'home');
  const env = {
    HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), CODEX_HOME: path.join(home, '.codex'),
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_ALLOW_PROTOCOL: 'file',
  };
  const runGit = (args, cwd) => git(args, cwd, { env });
  await runGit(['init', '--bare', '-b', 'main', upstream], root);
  await runGit(['init', '--bare', '-b', 'main', receiver], root);
  await runGit(['clone', upstream, vault], root);
  await rebuildRegistry(vault);
  await runGit(['add', '-A'], vault);
  await runGit(['commit', '-m', 'seed vault'], vault);
  await runGit(['push', '-u', 'origin', 'main'], vault);
  await mkdir(path.join(vault, 'skills', 'example'));
  const skillText = '# Added during receive\n';
  await writeFile(path.join(vault, 'skills', 'example', 'SKILL.md'), skillText);
  await runGit(['init', '-b', 'main', sender], root);
  await runGit(['commit', '--allow-empty', '-m', 'run receive hook'], sender);
  const config = path.join(home, '.config', 'skillsync');
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, 'config.json'), JSON.stringify({ repoPath: vault, deviceId: 'local' }));

  await writeFile(path.join(receiver, 'hooks', 'pre-receive'), [
    '#!/bin/sh',
    'set -eu',
    'test -d "$GIT_QUARANTINE_PATH"',
    'test "$GIT_NAMESPACE" = fixture',
    '"$FIXTURE_NODE" "$FIXTURE_CLI" sync',
    'exec git -c "$FIXTURE_URL_CONFIG" -c \'alias.clone-fixture=!exec "$FIXTURE_NODE" "$FIXTURE_CLONE_SCRIPT"\' clone-fixture',
    '',
  ].join('\n'), { mode: 0o755 });
  const cloneScript = path.join(root, 'clone.mjs');
  const vaultUrl = pathToFileURL(path.join(root, 'vault-alias')).href;
  const gitModule = new URL('../src/core/git.js', import.meta.url).href;
  await writeFile(cloneScript, [
    `import { cloneRepo } from ${JSON.stringify(gitModule)};`,
    `await cloneRepo(${JSON.stringify(vaultUrl)}, ${JSON.stringify(cloned)});`,
  ].join('\n'));
  const author = 'receive-hook@example.invalid';
  await git(['push', '--receive-pack=git --namespace=fixture receive-pack', receiver, 'main'], sender, { env: {
    ...env, GIT_AUTHOR_EMAIL: author,
    FIXTURE_NODE: process.execPath, FIXTURE_CLI: fileURLToPath(new URL('../src/cli.js', import.meta.url)),
    FIXTURE_CLONE_SCRIPT: cloneScript, FIXTURE_URL_CONFIG: `url.${pathToFileURL(upstream).href}.insteadOf=${vaultUrl}`,
  } });

  assert.equal((await runGit(['show', 'main:skills/example/SKILL.md'], upstream)).stdout, skillText);
  assert.equal((await runGit(['show', '-s', '--format=%ae', 'HEAD'], cloned)).stdout.trim(), author);
  assert.equal(await readFile(path.join(cloned, 'skills', 'example', 'SKILL.md'), 'utf8'), skillText);
  await runGit(['fsck', '--full'], vault);
});
