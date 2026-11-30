import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { saveConfig } from '../src/core/config.js';
import { addTarget, applyLinks, defaultDeviceId, installSkill, loadLocalDevice } from '../src/core/device.js';
import { rebuildRegistry } from '../src/core/registry.js';

const execFileAsync = promisify(execFile);

async function fixture(t, { emptyRemote = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'skillsync-setup-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'SkillSync Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'SkillSync Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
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
