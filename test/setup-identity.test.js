import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { tempDir } from '../test-support/temp-dir.js';
import { saveConfig } from '../src/core/config.js';
import { addTarget, applyLinks, defaultDeviceId, installSkill, loadLocalDevice } from '../src/core/device.js';
import { rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';

const execFileAsync = promisify(execFile);

async function fixture(t, { emptyRemote = false } = {}) {
  const root = await tempDir(t, 'skillsync-setup-identity-');
  const vaultPath = path.join(root, 'vault');
  const remote = path.join(root, 'remote.git');
  const targetPath = path.join(root, 'custom-codex', 'skills');
  const deviceId = `${defaultDeviceId()}-saved`;
  const repo = 'https://github.com/test/skills';
  const configPath = path.join(root, '.config', 'skillsync', 'config.json');
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, '.config'),
  };
  const realGit = (await execFileAsync('/bin/sh', ['-c', 'command -v git'], { env })).stdout.trim();
  const git = (args, cwd) => execFileAsync(realGit, args, { cwd, env });
  await git(['init', '--bare', '-b', 'main', remote]);
  await git(['init', '-b', 'main', vaultPath]);
  await mkdir(path.join(vaultPath, 'skills', 'demo'), { recursive: true });
  await writeFile(path.join(vaultPath, 'skills', 'demo', 'SKILL.md'), '# Demo\n');
  await rebuildRegistry(vaultPath);
  const options = { vaultPath, deviceId };
  await addTarget({ ...options, name: 'codex', targetPath, mode: 'copy', autoImport: false });
  await installSkill({ ...options, skillName: 'demo', targets: ['codex'] });
  await applyLinks(options);
  await saveConfig({ version: 1, repo, repoPath: vaultPath, deviceId }, configPath);
  await git(['add', '-A'], vaultPath);
  await git(['commit', '-m', 'configured device'], vaultPath);
  await git(['remote', 'add', 'origin', remote], vaultPath);
  if (!emptyRemote) await git(['push', '-u', 'origin', 'main'], vaultPath);
  await git(['remote', 'set-url', 'origin', repo], vaultPath);
  await git(['remote', 'set-url', '--push', 'origin', remote], vaultPath);

  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'gh'), `#!/bin/sh
if [ "$1" = auth ] && [ "$2" = status ]; then exit 0; fi
if [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = test/skills ]; then printf '%s\\n' "$SKILLSYNC_TEST_REPO_VIEW"; exit 0; fi
exit 1
`, { mode: 0o755 });
  await writeFile(path.join(bin, 'git'), `#!/bin/sh
case "$1" in
  push) if [ "$SKILLSYNC_TEST_FAIL_PUSH" = 1 ]; then echo "test push unavailable" >&2; exit 1; fi ;;
esac
case "$1" in
  clone|pull|push) exec "$SKILLSYNC_TEST_REAL_GIT" -c "url.file://$SKILLSYNC_TEST_REMOTE.insteadOf=$SKILLSYNC_TEST_REPO_URL" "$@" ;;
  *) exec "$SKILLSYNC_TEST_REAL_GIT" "$@" ;;
esac
`, { mode: 0o755 });
  const cli = (args, overrides) => execFileAsync(process.execPath, [path.resolve('src/cli.js'), ...args], {
    cwd: root,
    env: {
      ...env,
      PATH: [bin, process.env.PATH].join(path.delimiter),
      SKILLSYNC_TEST_REAL_GIT: realGit,
      SKILLSYNC_TEST_REMOTE: remote,
      SKILLSYNC_TEST_REPO_URL: repo,
      SKILLSYNC_TEST_REPO_VIEW: JSON.stringify({ isPrivate: true, url: repo }),
      ...overrides,
    },
    timeout: 20000,
  });
  return { root, vaultPath, targetPath, deviceId, configPath, cli, git, remote };
}

test('refuses a vault path that Git resolves to another worktree before changing either directory', async (t) => {
  const { root, vaultPath, configPath, deviceId, cli, git, remote } = await fixture(t);
  const nested = path.join(vaultPath, 'incomplete checkout');
  await mkdir(path.join(nested, '.git'), { recursive: true });
  const alternate = path.join(root, 'alternate checkout');
  await mkdir(alternate);
  const gitDir = (await git(['rev-parse', '--absolute-git-dir'], vaultPath)).stdout.replace(/\n$/, '');
  await git(['config', 'core.worktree', vaultPath], vaultPath);
  await writeFile(path.join(alternate, '.git'), `gitdir: ${gitDir}\n`);
  const draft = path.join(vaultPath, 'worktree-only.txt');
  await writeFile(draft, 'uncommitted notes\n');
  const originalConfig = await readFile(configPath, 'utf8');
  const originalStatus = (await git(['status', '--porcelain'], vaultPath)).stdout;
  const refs = (cwd) => git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads'], cwd);
  const originalRefs = await Promise.all([vaultPath, remote].map(async (cwd) => (await refs(cwd)).stdout));
  const offline = { GIT_ALLOW_PROTOCOL: 'file' };
  const wrongRoot = /Vault path must be the Git worktree root/;

  for (const selected of [nested, alternate]) {
    assert.equal((await git(['rev-parse', '--show-toplevel'], selected)).stdout, `${await realpath(vaultPath)}\n`);
    for (const args of [
      ['connect', 'test/skills', '--path', selected],
      ['setup', '--repo', 'test/skills', '--path', selected, '--yes'],
    ]) {
      await assert.rejects(cli(args, offline), wrongRoot);
    }
    assert.equal(await readFile(configPath, 'utf8'), originalConfig);

    await saveConfig({ repo: 'https://github.com/test/skills', repoPath: selected, deviceId }, configPath);
    const saved = await readFile(configPath, 'utf8');
    for (const args of [['status'], ['sync', '--no-pull'], ['doctor']]) {
      await assert.rejects(cli(args, offline), (error) => wrongRoot.test(error.stderr + error.stdout));
    }
    await assert.rejects(syncVault({ vaultPath: selected, deviceId, pull: false, pushChanges: false }), wrongRoot);
    assert.equal(await readFile(configPath, 'utf8'), saved);
    await writeFile(configPath, originalConfig);
    assert.deepEqual(await readdir(selected), ['.git']);
  }

  assert.deepEqual(await Promise.all([vaultPath, remote].map(async (cwd) => (await refs(cwd)).stdout)), originalRefs);
  assert.equal((await git(['status', '--porcelain'], vaultPath)).stdout, originalStatus);
  assert.equal(await readFile(draft, 'utf8'), 'uncommitted notes\n');
});

test('setup adds the Codex skill folder that CODEX_HOME points to', async (t) => {
  const { root, cli } = await fixture(t);
  const codexHome = path.join(root, 'work', 'codex');
  await mkdir(path.join(codexHome, 'skills'), { recursive: true });
  const vaultPath = path.join(root, 'new checkout');
  await cli(['setup', '--repo', 'test/skills', '--path', vaultPath, '--yes'], {
    CODEX_HOME: codexHome, GIT_ALLOW_PROTOCOL: 'file',
  });
  const { targets } = await loadLocalDevice(vaultPath, defaultDeviceId());
  assert.equal(targets.codex.path, path.join(codexHome, 'skills'));
});

test('connect accepts linked worktrees and independent checkouts inside another repository', async (t) => {
  const { root, vaultPath, configPath, cli, git } = await fixture(t);
  const linked = path.join(root, 'linked worktree');
  await git(['worktree', 'add', '-b', 'linked', linked], vaultPath);
  const enclosing = path.join(root, 'unrelated repository');
  await git(['init', '-b', 'main', enclosing]);
  const empty = path.join(enclosing, 'existing empty directory');
  await mkdir(empty);
  for (const selected of [linked, empty, path.join(enclosing, 'independent vault \t\n')]) {
    await cli(['connect', 'test/skills', '--path', selected], { GIT_ALLOW_PROTOCOL: 'file' });
    assert.equal((await git(['rev-parse', '--show-toplevel'], selected)).stdout, `${await realpath(selected)}\n`);
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).repoPath, selected);
    assert.equal(await readFile(path.join(selected, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Demo\n');
  }
});

test('connect clones the verified GitHub repository into the requested checkout path', async (t) => {
  const { root, vaultPath, configPath, cli, git } = await fixture(t);
  const cwd = await realpath(root);
  const verifiedRepo = 'https://github.com/test/skills';
  const head = (await git(['rev-parse', 'HEAD'], vaultPath)).stdout;
  for (const [repo, destination] of [
    ['test/skills', 'Shared vault'],
    ['https://github.com/test/skills.git', path.join(root, 'Équipe')],
    ['git@github.com:test/skills.git', '開発 資料'],
    ['ssh://git@github.com/test/skills.git', path.join(root, 'Dépôt partagé')],
  ]) {
    await cli(['connect', repo, '--path', destination], { GIT_ALLOW_PROTOCOL: 'file' });
    const checkout = path.resolve(cwd, destination);
    assert.equal((await git(['rev-parse', 'HEAD'], checkout)).stdout, head);
    assert.equal(await readFile(path.join(checkout, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Demo\n');
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved.repo, verifiedRepo);
    assert.equal((await git(['remote', 'get-url', 'origin'], checkout)).stdout.trim(), verifiedRepo);
    assert.equal(saved.repoPath, checkout);
  }
});

test('setup republishes a clean checkout after the initial push fails', async (t) => {
  for (const emptyRemote of [false, true]) for (const pushDefault of ['current', 'simple']) {
    const { cli, git, vaultPath, remote } = await fixture(t, { emptyRemote });
    if (!emptyRemote) await git(['branch', '--unset-upstream'], vaultPath);
    await git(['config', 'push.default', pushDefault], vaultPath);
    const args = ['setup', '--repo', 'test/skills', '--path', vaultPath, '--yes'];
    const refs = () => git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads'], remote);
    const before = (await refs()).stdout;

    await assert.rejects(cli(args, { SKILLSYNC_TEST_FAIL_PUSH: '1' }), /test push unavailable/);
    assert.equal((await git(['status', '--porcelain'], vaultPath)).stdout, '');
    assert.equal((await refs()).stdout, before);
    await assert.rejects(git(['rev-parse', '--verify', '@{u}'], vaultPath));

    assert.match((await cli(args)).stdout, /SkillSync setup complete/);
    const localHead = (await git(['rev-parse', 'HEAD'], vaultPath)).stdout;
    assert.equal((await git(['rev-parse', 'refs/heads/main'], remote)).stdout, localHead);
    assert.equal((await git(['rev-parse', '@{u}'], vaultPath)).stdout, localHead);
  }
});

test('repeating setup on a side branch does not publish it to main', async (t) => {
  const { cli, git, vaultPath, remote } = await fixture(t);
  const before = (await git(['rev-parse', 'main'], remote)).stdout;
  await git(['switch', '--quiet', '-c', 'experiment'], vaultPath);
  await writeFile(path.join(vaultPath, 'notes.txt'), 'draft\n');
  await assert.rejects(cli(['setup', '--repo', 'test/skills', '--path', vaultPath, '--yes']), /does not follow a branch/);
  assert.equal((await git(['rev-parse', 'main'], remote)).stdout, before);
});

test('initial setup checks intermediate commits before publishing to an empty or seeded remote', async (t) => {
  for (const emptyRemote of [true, false]) for (const rejectedDraft of [false, true]) {
    const { cli, git, vaultPath, remote } = await fixture(t, { emptyRemote });
    if (!emptyRemote) await git(['branch', '--unset-upstream'], vaultPath);
    await git(['config', 'push.default', 'current'], vaultPath);
    const refs = () => git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads'], remote);
    const before = (await refs()).stdout;
    const draft = rejectedDraft ? 'sk-proj-1234567890abcdefghijklmnop' : 'draft notes';
    for (const [message, text] of [['write draft', draft], ['finish draft', 'reviewed notes']]) {
      await writeFile(path.join(vaultPath, 'notes.txt'), text + '\n');
      await git(['add', 'notes.txt'], vaultPath);
      await git(['commit', '-m', message], vaultPath);
    }

    const setup = cli(['setup', '--repo', 'test/skills', '--path', vaultPath, '--yes'], { GIT_ALLOW_PROTOCOL: 'file' });
    if (rejectedDraft) {
      await assert.rejects(setup, /Pending Git history check failed/);
      assert.equal((await refs()).stdout, before);
    } else {
      await setup;
      const localHead = (await git(['rev-parse', 'HEAD'], vaultPath)).stdout;
      assert.equal((await git(['rev-parse', 'main'], remote)).stdout, localHead);
      assert.equal((await git(['show', 'main:notes.txt'], remote)).stdout, 'reviewed notes\n');
    }
  }
});

for (const command of ['setup', 'connect']) {
  for (const selection of ['configured', 'alias', 'different']) {
    const sameCheckout = selection !== 'different';
    const behavior = selection === 'alias'
      ? 'preserves identity and copy ownership through a directory alias'
      : sameCheckout ? 'preserves the configured device identity' : 'uses the hostname default for a different checkout';
    test(`${command} ${behavior}`, async (t) => {
      const { root, vaultPath, targetPath, deviceId, configPath, cli } = await fixture(t);
      const original = await loadLocalDevice(vaultPath, deviceId);
      const alias = path.join(root, 'vault-alias');
      if (selection === 'alias') await symlink(vaultPath, alias, 'dir');
      const selected = selection === 'alias' ? alias : sameCheckout ? './vault' : path.join(root, 'new-vault');
      const args = command === 'setup'
        ? ['setup', '--repo', 'test/skills', '--path', selected, '--yes']
        : ['connect', 'test/skills', '--path', selected];

      await cli(args);

      const config = JSON.parse(await readFile(configPath, 'utf8'));
      assert.equal(config.deviceId, sameCheckout ? deviceId : defaultDeviceId());
      assert.equal(config.repoPath, sameCheckout ? vaultPath : selected);
      const current = await loadLocalDevice(config.repoPath, config.deviceId);
      assert.deepEqual(current.targets, sameCheckout ? original.targets : {});
      assert.deepEqual(current.installed, sameCheckout ? original.installed : {});
      assert.equal(await readFile(path.join(targetPath, 'demo', 'SKILL.md'), 'utf8'), '# Demo\n');
      if (sameCheckout) {
        const { stdout } = await cli(['installed']);
        assert.match(stdout, /demo/);
        assert.match(stdout, /copy from/);
        assert.doesNotMatch(stdout, /No skills are recorded/);
      }
    });
  }
}

test('connect accepts its own checkout when Git rewrites the vault URL to a mirror', async (t) => {
  const { vaultPath, configPath, cli, remote } = await fixture(t);
  await writeFile(configPath, '{}');
  await cli(['connect', 'test/skills', '--path', vaultPath], {
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${remote}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/test/skills',
  });
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).repoPath, vaultPath);
});

test('connecting through a link to a checkout saves the checkout, so later syncs work', async (t) => {
  const { root, configPath, cli } = await fixture(t);
  const checkout = path.join(root, 'checkout');
  await cli(['connect', 'test/skills', '--path', checkout], { GIT_ALLOW_PROTOCOL: 'file' });
  await rm(configPath);
  const link = path.join(root, 'link');
  await symlink(checkout, link);
  await cli(['connect', 'test/skills', '--path', link], { GIT_ALLOW_PROTOCOL: 'file' });
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).repoPath, await realpath(checkout));
  await cli(['sync', '--no-pull'], { GIT_ALLOW_PROTOCOL: 'file' });
});

test('setup follows a link at the default checkout path even without a saved config', async (t) => {
  const { root, configPath, vaultPath, cli } = await fixture(t);
  await rm(configPath);
  await mkdir(path.join(root, '.skillsync'));
  await symlink(vaultPath, path.join(root, '.skillsync', 'repo'), 'dir');

  await cli(['setup', '--repo', 'test/skills', '--yes'], { GIT_ALLOW_PROTOCOL: 'file' });
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).repoPath, await realpath(vaultPath));
  await cli(['sync', '--no-pull'], { GIT_ALLOW_PROTOCOL: 'file' });
});

test('reconnecting repairs a saved checkout link and preserves the device and its managed copies', async (t) => {
  const { root, configPath, vaultPath, deviceId, cli } = await fixture(t);
  const link = path.join(root, 'saved-link');
  await symlink(vaultPath, link, 'dir');
  await saveConfig({ repoPath: link, deviceId }, configPath);

  await cli(['connect', 'test/skills', '--path', vaultPath], { GIT_ALLOW_PROTOCOL: 'file' });
  const saved = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(saved.deviceId, deviceId);
  assert.equal(saved.repoPath, vaultPath);
  await cli(['sync', '--no-pull'], { GIT_ALLOW_PROTOCOL: 'file' });
  assert.match((await cli(['installed'])).stdout, /copy from/);
});

test('reconnecting keeps the saved spelling when only the checkout parent is a link', async (t) => {
  const { root, configPath, cli } = await fixture(t);
  const parent = path.join(root, 'parent');
  await symlink(root, parent, 'dir');
  const checkout = path.join(parent, 'another');
  await cli(['connect', 'test/skills', '--path', checkout], { GIT_ALLOW_PROTOCOL: 'file' });
  await cli(['connect', 'test/skills', '--path', await realpath(checkout)], { GIT_ALLOW_PROTOCOL: 'file' });
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).repoPath, checkout);
  await cli(['sync', '--no-pull'], { GIT_ALLOW_PROTOCOL: 'file' });
});
