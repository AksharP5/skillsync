import '../test-support/git-environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { initGitVault, publishGitVault } from '../test-support/git-vault.js';
import { tempDir } from '../test-support/temp-dir.js';
import {
  addTarget,
  applyLinks,
  autoImportNewLocalSkills,
  initializeLocalPathState,
  loadLocalDevice,
  managedProjections,
  migrateLegacyLocalPathState,
  scanTargets,
  setGlobalInstructionsProfile,
} from '../src/core/device.js';
import {
  applyGlobalInstructions,
  globalInstructionsVaultPath,
  selectGlobalInstructionsProfile,
} from '../src/core/instructions.js';
import { exists } from '../src/core/fs.js';
import {
  commandExists, commitAllIfChanged, git, gitPrivatePath, hashSyncedDirectory, ignoredGitPaths,
  pullRebase, push, pushWithPullRebaseRetry, run,
} from '../src/core/git.js';
import { addSkillToVault, ensureVault, loadRegistry, rebuildRegistry } from '../src/core/registry.js';
import { syncVault } from '../src/core/sync.js';
import { checkVault, checkVaultForPush } from '../src/core/check.js';
import { assignPluginProfile, savePluginProfile } from '../src/core/plugins.js';

async function commitFile(repoPath, fileName, body, message) {
  await writeFile(path.join(repoPath, fileName), body);
  await git(['add', fileName], repoPath);
  await git(['commit', '-m', message], repoPath);
}

async function initializeVaultRepo(vaultPath) {
  await git(['init', vaultPath]);
  await ensureVault(vaultPath);
}

async function writeReportedDevice(vaultPath, deviceId, {
  targets = {},
  instructions = {},
} = {}) {
  await mkdir(path.join(vaultPath, 'state'), { recursive: true });
  await writeFile(path.join(vaultPath, 'state', `${deviceId}.json`), `${JSON.stringify({
    version: 1,
    device_id: deviceId,
    display_name: deviceId,
    applied_generation: 0,
    targets,
    detected: {},
    instructions,
  }, null, 2)}\n`);
}

async function writeDesiredDevice(vaultPath, deviceId, installed = {}, generation = 1) {
  await mkdir(path.join(vaultPath, 'devices'), { recursive: true });
  await writeFile(path.join(vaultPath, 'devices', `${deviceId}.json`), `${JSON.stringify({
    version: 1,
    device_id: deviceId,
    generation,
    installed,
    global_installed: [],
  }, null, 2)}\n`);
}

async function pushRaceFixture(t, duringPush = '') {
  const root = await tempDir(t);
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  const other = path.join(root, 'other');
  const target = path.join(root, 'target');
  const options = { vaultPath: local, deviceId: 'test' };
  const skillPath = path.join('skills', 'demo', 'SKILL.md');

  await git(['init', '--bare', remote]);
  await git(['clone', remote, local]);
  await git(['checkout', '-b', 'main'], local);
  await ensureVault(local);
  await mkdir(path.dirname(path.join(local, skillPath)), { recursive: true });
  await writeFile(path.join(local, skillPath), '# Version 1\n');
  await rebuildRegistry(local);
  await addTarget({ ...options, name: 'codex', targetPath: target, mode: 'copy', autoImport: false });
  await writeDesiredDevice(local, options.deviceId, { demo: ['codex'] });
  await syncVault({ ...options, pull: false, pushChanges: false });
  await commitAllIfChanged(local, 'initial vault');
  await git(['push', '-u', 'origin', 'main'], local);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);
  await git(['clone', remote, other]);
  await writeFile(path.join(other, skillPath), '# Version 2\n');
  await rebuildRegistry(other);

  // Advance the remote after reconciliation, while the first push is in flight.
  const hook = path.join(root, 'receivepack.sh');
  await writeFile(hook, `#!/bin/sh
fixture_root="$(dirname "$0")"
printf 'push\\n' >> "$fixture_root/push-attempts"
if [ ! -e "$fixture_root/remote-pushed" ]; then
  git -C "$fixture_root/other" push >&2 || exit 1
  touch "$fixture_root/remote-pushed"
  ${duringPush}
fi
exec git-receive-pack "$@"
`);
  await git(['config', 'remote.origin.receivepack', `sh '${hook.replaceAll("'", "'\\''")}'`], local);
  await writeFile(path.join(local, 'notes.txt'), 'local change triggers push\n');
  return { root, remote, local, other, target, options, skillPath };
}

test('sync keeps registry hashes stable across clones with different ignored files', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const clone = path.join(root, 'clone');
  const skill = path.join(vault, 'skills', 'captions');
  await initializeVaultRepo(vault);
  await mkdir(path.join(skill, 'fixtures'), { recursive: true });
  await writeFile(path.join(skill, 'SKILL.md'), '# Captions\n');
  await writeFile(path.join(skill, '.gitignore'), 'transcript.json\n');
  await writeFile(path.join(skill, 'fixtures', 'transcript.json'), '{"local":true}\n');
  await syncVault({ vaultPath: vault, pull: false, pushChanges: false });
  await git(['add', '-A'], vault);
  await git(['commit', '-m', 'initial skill'], vault);
  await git(['clone', vault, clone]);

  const before = await readFile(path.join(vault, 'registry.json'), 'utf8');
  await syncVault({ vaultPath: clone, pull: false, pushChanges: false });
  assert.equal(await readFile(path.join(clone, 'registry.json'), 'utf8'), before);
  await writeFile(path.join(skill, 'fixtures', 'transcript.json'), '{"local":"changed"}\n');
  await syncVault({ vaultPath: vault, pull: false, pushChanges: false });
  assert.equal(await readFile(path.join(vault, 'registry.json'), 'utf8'), before);
  await checkVault(vault);
  await addSkillToVault({ vaultPath: vault, sourcePath: skill });
  assert.equal(await readFile(path.join(vault, 'registry.json'), 'utf8'), before);
  assert.equal((await git(['status', '--porcelain'], vault)).stdout, '');

  // Git still syncs explicitly tracked files even when an ignore rule matches.
  await git(['add', '-f', 'skills/captions/fixtures/transcript.json'], vault);
  await syncVault({ vaultPath: vault, pull: false, pushChanges: false });
  const trackedHash = (await loadRegistry(vault)).skills.captions.hash;
  assert.notEqual(trackedHash, JSON.parse(before).skills.captions.hash);
  await writeFile(path.join(skill, 'fixtures', 'transcript.json'), '{"tracked":"changed"}\n');
  await syncVault({ vaultPath: vault, pull: false, pushChanges: false });
  assert.notEqual((await loadRegistry(vault)).skills.captions.hash, trackedHash);
  await unlink(path.join(skill, 'fixtures', 'transcript.json'));
  await syncVault({ vaultPath: vault, pull: false, pushChanges: false });
  assert.equal((await loadRegistry(vault)).skills.captions.hash, JSON.parse(before).skills.captions.hash);
});

test('synced hashes scope ignored files to normalized directories and retain tracked files', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault with spaces');
  await git(['init', vault]);
  await writeFile(path.join(vault, '.gitignore'), '*.cache\n');
  const skillPaths = ['skills/demo', 'skills/demo-more', 'skills/demo[1]', 'skills/demo1'];
  for (const directory of skillPaths) {
    await mkdir(path.join(vault, directory, 'nested'), { recursive: true });
    await writeFile(path.join(vault, directory, 'SKILL.md'), '# Example\n');
    await writeFile(path.join(vault, directory, 'nested', 'generated.cache'), 'original local content\n');
    await writeFile(path.join(vault, directory, 'tracked.cache'), 'original tracked content\n');
  }
  await writeFile(path.join(vault, 'root.cache'), 'root local content\n');
  await git(['add', '-f', ...skillPaths.map(directory => `${directory}/tracked.cache`)], vault);
  const ignored = await ignoredGitPaths(vault);
  assert.deepEqual(await ignoredGitPaths(vault, 'skills/demo[1]'), ['skills/demo[1]/nested/generated.cache']);
  const directories = ['.', 'skills/./demo', 'skills/demo/../demo-more', 'skills/demo[1]', 'skills/demo1'];
  const hashes = await Promise.all(directories.map(directory => hashSyncedDirectory(vault, directory, ignored)));

  for (const directory of skillPaths) {
    await writeFile(path.join(vault, directory, 'nested', 'generated.cache'), 'changed local content\n');
  }
  await writeFile(path.join(vault, 'root.cache'), 'changed root local content\n');
  assert.deepEqual(await Promise.all(directories.map(directory => hashSyncedDirectory(vault, directory))), hashes);

  for (const [index, directory] of skillPaths.entries()) {
    await writeFile(path.join(vault, directory, 'tracked.cache'), 'changed tracked content\n');
    assert.notEqual(await hashSyncedDirectory(vault, directories[index + 1]), hashes[index + 1]);
    assert.notEqual(await hashSyncedDirectory(vault, '.'), hashes[0]);
    await writeFile(path.join(vault, directory, 'tracked.cache'), 'original tracked content\n');
  }
});

test('copy projections retain drift protection when the vault contains ignored files', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const target = path.join(root, 'target');
  const skill = path.join(vault, 'skills', 'captions');
  const deviceId = 'test';
  await initializeVaultRepo(vault);
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, 'SKILL.md'), '# Captions\n');
  await writeFile(path.join(skill, '.gitignore'), 'transcript.json\n');
  await writeFile(path.join(skill, 'transcript.json'), '{}\n');
  await rebuildRegistry(vault);
  await addTarget({ vaultPath: vault, deviceId, name: 'codex', targetPath: target, mode: 'copy' });
  await writeDesiredDevice(vault, deviceId, { captions: ['codex'] });
  await applyLinks({ vaultPath: vault, deviceId });
  assert.deepEqual((await applyLinks({ vaultPath: vault, deviceId })).operations, []);
  assert.equal((await managedProjections({ vaultPath: vault, deviceId }))[0].status, 'ok');
  await writeFile(path.join(target, 'captions', 'transcript.json'), '{"edited":true}\n');
  await assert.rejects(applyLinks({ vaultPath: vault, deviceId }), /Managed copy has local changes/);
});

test('run terminates commands that exceed their timeout', async () => {
  await assert.rejects(
    run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 50 }),
    /timed out after 50ms/,
  );
});

for (const timing of ['before', 'during']) for (const rejectRetry of [false, true]) {
  test(`push ${rejectRetry ? 'stops after a second rejection' : 'publishes rebased work'} when upstream moves ${timing} the first attempt`, async (t) => {
    const { root, remote, local, other, skillPath } = await pushRaceFixture(t);
    await commitAllIfChanged(other, 'remote content update');
    const firstRemoteHead = (await git(['rev-parse', 'HEAD'], other)).stdout;
    if (timing === 'before') await git(['push'], other);
    await commitAllIfChanged(local, 'local change');

    let validations = 0;
    const later = 'another remote change\n';
    const attempt = pushWithPullRebaseRetry(local, {
      beforePush: async () => {
        validations += 1;
        if (rejectRetry && validations === 2) {
          await commitFile(other, 'later.txt', later, 'advance remote again');
          await git(['push'], other);
        }
      },
    });

    if (rejectRetry) await assert.rejects(attempt, /\[rejected\]/);
    else assert.deepEqual(await attempt, { pushed: true, rebased: true });

    assert.equal(validations, 2);
    assert.equal(await readFile(path.join(root, 'push-attempts'), 'utf8'), 'push\npush\n');
    assert.equal((await git(['rev-parse', 'HEAD^'], local)).stdout, firstRemoteHead);
    assert.equal((await git(['log', '-2', '--format=%s'], local)).stdout, 'local change\nremote content update\n');
    assert.equal((await git(['status', '--porcelain'], local)).stdout, '');
    const note = 'local change triggers push\n';
    assert.equal(await readFile(path.join(local, 'notes.txt'), 'utf8'), note);
    assert.equal(await readFile(path.join(local, skillPath), 'utf8'), '# Version 2\n');
    assert.equal((await git(['show', 'main:skills/demo/SKILL.md'], remote)).stdout, '# Version 2\n');

    const remoteHead = (await git(['rev-parse', 'refs/heads/main'], remote)).stdout;
    if (rejectRetry) {
      assert.equal(remoteHead, (await git(['rev-parse', 'HEAD'], other)).stdout);
      assert.equal((await git(['show', 'main:later.txt'], remote)).stdout, later);
      assert.equal((await git(['ls-tree', '--name-only', 'main', 'notes.txt'], remote)).stdout, '');
    } else {
      assert.equal(remoteHead, (await git(['rev-parse', 'HEAD'], local)).stdout);
      assert.equal((await git(['show', 'main:notes.txt'], remote)).stdout, note);
    }
  });
}

test('syncVault pushes existing ahead commits after pulling remote changes', async () => {
  const root = await tempDir();
  const remote = path.join(root, 'remote.git');
  const first = path.join(root, 'first');
  const stale = path.join(root, 'stale');
  const other = path.join(root, 'other');

  await git(['init', '--bare', remote]);
  await git(['clone', remote, first]);
  await writeFile(path.join(first, 'README.md'), '# Vault\n');
  await writeFile(path.join(first, 'registry.json'), `${JSON.stringify({ version: 1, skills: {} }, null, 2)}\n`);
  await git(['add', 'README.md', 'registry.json'], first);
  await git(['commit', '-m', 'initial vault'], first);
  await git(['push', '-u', 'origin', 'HEAD:main'], first);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);

  await git(['clone', remote, stale]);
  await git(['clone', remote, other]);

  await commitFile(other, 'remote.txt', 'remote change\n', 'remote change');
  await git(['push'], other);

  await commitFile(stale, 'local.txt', 'local change\n', 'local change');

  const result = await syncVault({ vaultPath: stale, pull: true });

  assert.equal(result.pushed, true);
  const fresh = path.join(root, 'fresh');
  await git(['clone', remote, fresh]);
  const { stdout } = await git(['log', '--oneline', '--format=%s'], fresh);
  assert.match(stdout, /local change/);
  assert.match(stdout, /remote change/);
});

for (const keepDemo of [true, false]) {
  test(`syncVault reconciles an upstream ${keepDemo ? 'update' : 'uninstall'} and new install before retrying its push`, async (t) => {
    const { root, remote, local, other, target, options, skillPath } = await pushRaceFixture(t);
    await rm(path.join(target, 'demo'), { recursive: true });
    await mkdir(path.join(other, 'skills', 'extra'));
    await writeFile(path.join(other, 'skills', 'extra', 'SKILL.md'), '# Extra\n');
    await rebuildRegistry(other);
    const installed = keepDemo ? { demo: ['codex'], extra: ['codex'] } : { extra: ['codex'] };
    await writeDesiredDevice(other, options.deviceId, installed, 2);
    await commitAllIfChanged(other, 'update content and assignments');

    const result = await syncVault(options);

    assert.equal(result.pushed, true);
    assert.equal(result.rebasedBeforePush, true);
    assert.equal(await readFile(path.join(local, skillPath), 'utf8'), '# Version 2\n');
    if (keepDemo) assert.equal(await readFile(path.join(target, 'demo', 'SKILL.md'), 'utf8'), '# Version 2\n');
    else await assert.rejects(lstat(path.join(target, 'demo')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(target, 'extra', 'SKILL.md'), 'utf8'), '# Extra\n');
    const operations = result.projectionOperations.map(({ skillName, change }) => ({ skillName, change }));
    assert.deepEqual(operations, [
      { skillName: 'demo', change: 'create' },
      { skillName: 'demo', change: keepDemo ? 'replace' : 'remove' },
      { skillName: 'extra', change: 'create' },
    ]);
    const applied = await loadLocalDevice(local, options.deviceId);
    assert.equal(applied.desired_generation, 2);
    assert.equal(applied.applied_generation, 2);
    const reported = JSON.parse((await git(['show', 'main:state/test.json'], remote)).stdout);
    assert.equal(reported.applied_generation, 2);
    assert.equal((await git(['status', '--porcelain'], local)).stdout, '');
    assert.equal((await git(['rev-parse', 'HEAD'], local)).stdout,
      (await git(['rev-parse', 'refs/heads/main'], remote)).stdout);
    assert.equal(await readFile(path.join(root, 'push-attempts'), 'utf8'), 'push\npush\n');
  });
}

for (const { failure, error, expected } of [
  { failure: 'unsafe upstream content', error: /Possible GitHub token: unsafe\.txt/, expected: '# Version 1\n' },
  { failure: 'an edited copy', error: /Managed copy has local changes/, expected: '# Local edit\n' },
  { failure: 'an invalid plugin assignment', error: /Plugin assignment device does not match its file/, expected: '# Version 1\n' },
]) {
  test(`syncVault keeps local projections and skips the second push after ${failure}`, async (t) => {
    const duringPush = failure === 'an edited copy'
      ? 'printf "# Local edit\\n" > "$fixture_root/target/demo/SKILL.md"' : '';
    const { root, remote, local, other, target, options, skillPath } = await pushRaceFixture(t, duringPush);
    if (failure === 'unsafe upstream content') {
      await writeFile(path.join(other, 'unsafe.txt'), `ghp_${'a'.repeat(25)}\n`);
    }
    if (failure === 'an invalid plugin assignment') {
      await writeDesiredDevice(other, options.deviceId, { demo: ['codex'] }, 2);
      await mkdir(path.join(other, 'plugins', 'assignments'), { recursive: true });
      await writeFile(path.join(other, 'plugins', 'assignments', 'test.json'), JSON.stringify({
        version: 1,
        device_id: 'another-device',
        profile: 'shared',
      }));
    }
    await commitAllIfChanged(other, 'upstream update');

    await assert.rejects(syncVault(options), error);

    assert.equal(await readFile(path.join(target, 'demo', 'SKILL.md'), 'utf8'), expected);
    assert.equal((await git(['rev-parse', 'refs/heads/main'], remote)).stdout,
      (await git(['rev-parse', 'HEAD'], other)).stdout);
    assert.equal(await readFile(path.join(root, 'push-attempts'), 'utf8'), 'push\n');
    if (failure === 'unsafe upstream content') {
      assert.equal((await git(['status', '--porcelain'], local)).stdout, '');
    }
    if (failure === 'an invalid plugin assignment') {
      assert.equal(await readFile(path.join(local, skillPath), 'utf8'), '# Version 2\n');
      const device = await loadLocalDevice(local, options.deviceId);
      assert.equal(device.desired_generation, 2);
      assert.equal(device.applied_generation, 1);
    }
  });
}

for (const unavailable of ['neither', 'initial', 'retry']) {
  test(`a rebased sync preserves plugin failures with Claude unavailable on ${unavailable} pass`, async (t) => {
    const { root, options, other } = await pushRaceFixture(t);
    await commitAllIfChanged(other, 'remote content update');
    const selector = 'deploy@anthropic-plugin-directory';
    await savePluginProfile({ vaultPath: options.vaultPath, name: 'shared', plugins: [selector], agent: 'claude' });
    await assignPluginProfile({ vaultPath: options.vaultPath, deviceId: options.deviceId, profile: 'shared', agent: 'claude' });
    const pass = async () => (await exists(path.join(root, 'remote-pushed'))) ? 'retry' : 'initial';
    const installs = [];
    const result = await syncVault({
      ...options,
      retryFailedPlugins: true,
      pluginCommands: {
        commandAvailable: async (command) => command === 'claude' && await pass() !== unavailable,
        runCommand: async (_command, args) => {
          if (args[1] !== 'install') return { stdout: '[]' };
          installs.push(await pass());
          throw new Error('install failed');
        },
      },
    });

    assert.equal(result.rebasedBeforePush, true);
    assert.deepEqual(installs, [unavailable === 'initial' ? 'retry' : 'initial']);
    const failure = `Could not install ${selector}; install or authenticate it from Claude Code /plugin`;
    const missing = 'Claude Code CLI is not installed';
    assert.deepEqual(result.claudePlugins.errors, [
      ...(unavailable === 'initial' ? [missing] : []),
      failure,
      ...(unavailable === 'retry' ? [missing] : []),
    ]);
    assert.equal(result.claudePlugins.errorsChanged, true);
  });
}

test('a push never introduces an unreadable plugin report but tolerates one already upstream', async () => {
  const root = await tempDir();
  const upstream = path.join(root, 'upstream');
  const local = path.join(root, 'local');
  const report = path.join('plugins', 'state', 'other.json');
  await initializeVaultRepo(upstream);
  await mkdir(path.join(upstream, 'plugins', 'state'), { recursive: true });
  await writeFile(path.join(upstream, report), '{"installed": [');
  await commitAllIfChanged(upstream, 'a newer client wrote this report');
  await git(['clone', upstream, local]);
  await ensureVault(local);

  await writeFile(path.join(local, 'notes.txt'), 'unrelated change\n');
  await commitAllIfChanged(local, 'unrelated change');
  await checkVaultForPush(local);
  // A fetched upstream fix to the report is not something this push changes.
  await writeFile(path.join(upstream, report), '{"installed": []}');
  await commitAllIfChanged(upstream, 'the newer client fixed its report');
  await git(['fetch'], local);
  await checkVaultForPush(local);

  await writeFile(path.join(local, report), '{"installed": [{');
  await commitAllIfChanged(local, 'damage the report');
  await assert.rejects(() => checkVaultForPush(local), /Invalid JSON: plugins\/state\/other\.json/);
});

for (const remoteChange of ['edit', 'deletion']) for (const staged of [false, true]) {
  test(`sync leaves a conflict from someone's own pull alone (${staged ? 'staged' : 'working-tree'} edit, upstream ${remoteChange})`, async (t) => {
    const root = await tempDir(t);
    const remote = path.join(root, 'remote.git');
    const local = path.join(root, 'local');
    const other = path.join(root, 'other');
    const skillFile = path.join('skills', 'demo', 'SKILL.md');
    const notes = path.join('skills', 'demo', 'instructions.md');

    await git(['init', '--bare', remote]);
    await git(['clone', remote, local]);
    await git(['checkout', '-b', 'main'], local);
    await ensureVault(local);
    await mkdir(path.dirname(path.join(local, skillFile)), { recursive: true });
    await writeFile(path.join(local, skillFile), '# Demo\n');
    await writeFile(path.join(local, notes), 'Original instruction\n');
    await rebuildRegistry(local);
    await git(['add', '-A'], local);
    await git(['commit', '-m', 'initial vault'], local);
    await git(['push', '-u', 'origin', 'main'], local);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);
    const registryBefore = await readFile(path.join(local, 'registry.json'), 'utf8');

    await git(['clone', remote, other]);
    if (remoteChange === 'deletion') {
      await git(['rm', notes], other);
      await git(['commit', '-m', 'remote deletion'], other);
    } else {
      await commitFile(other, notes, 'Remote instruction\n', 'remote edit');
    }
    await git(['push'], other);
    const remoteHead = (await git(['rev-parse', 'HEAD'], other)).stdout;
    await writeFile(path.join(local, notes), 'Local instruction\n');
    if (staged) await git(['add', notes], local);

    await git(['pull', '--rebase', '--autostash'], local);
    await assert.rejects(syncVault({ vaultPath: local }), /Unresolved Git conflicts/);
    const conflicts = (await git(['ls-files', '--unmerged'], local)).stdout;
    assert.ok(conflicts.includes(notes));
    const conflictedContent = await readFile(path.join(local, notes), 'utf8');
    if (remoteChange === 'edit') assert.match(conflictedContent, /Remote instruction/);
    assert.match(conflictedContent, /Local instruction/);
    assert.equal(await readFile(path.join(local, 'registry.json'), 'utf8'), registryBefore);
    assert.equal((await git(['rev-parse', 'refs/heads/main'], remote)).stdout, remoteHead);

    await assert.rejects(syncVault({ vaultPath: local, pull: false }), /Unresolved Git conflicts/);
    await assert.rejects(commitAllIfChanged(local, 'must not resolve conflicts'), /Unresolved Git conflicts/);
    assert.equal((await git(['ls-files', '--unmerged'], local)).stdout, conflicts);
    assert.equal(await readFile(path.join(local, notes), 'utf8'), conflictedContent);

    await writeFile(path.join(local, notes), 'Resolved instruction\n');
    await git(['add', notes], local);
    const result = await syncVault({ vaultPath: local, pull: false });
    assert.equal(result.pushed, true);
    assert.equal(
      (await git(['show', `main:${notes}`], remote)).stdout,
      'Resolved instruction\n',
    );
  });
}

for (const { name, pull, commits } of [
  {
    name: 'upstream publishes before the local addition',
    pull: false,
    commits: [['upstream', { beta: '# beta\n' }], ['local', { gamma: '# gamma\n' }]],
  },
  {
    name: 'local commits first and then pulls',
    pull: true,
    commits: [['local', { gamma: '# gamma\n' }], ['upstream', { beta: '# beta\n' }]],
  },
  {
    name: 'a stale push replays interleaved additions and edits',
    pull: false,
    commits: [
      ['local', { gamma: '# gamma\n' }],
      ['upstream', { beta: '# beta\n' }],
      ['local', { gamma: '# Edited gamma\n', delta: '# delta\n' }],
      ['upstream', { beta: '# Edited beta\n', epsilon: '# epsilon\n' }],
    ],
  },
]) {
  test(`sync merges registry conflicts when ${name}`, async (t) => {
    const root = await tempDir(t);
    const remote = path.join(root, 'remote.git');
    const local = path.join(root, 'local');
    const upstream = path.join(root, 'upstream');
    const expected = new Map();
    const commitSkills = async (vaultPath, skills) => {
      const changes = Object.entries(skills);
      for (const [skill, content] of changes) {
        const folder = path.join(vaultPath, 'skills', skill);
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, 'SKILL.md'), content);
      }
      const registry = await rebuildRegistry(vaultPath);
      assert.equal(await commitAllIfChanged(vaultPath, `write ${changes.map(([skill]) => skill).join(', ')}`), true);
      for (const [skill, content] of changes) {
        const { hash, updated_at } = registry.skills[skill];
        expected.set(skill, { content, hash, updated_at });
      }
    };

    await git(['init', '--bare', remote]);
    await git(['clone', remote, local]);
    await git(['checkout', '-b', 'main'], local);
    await commitSkills(local, { alpha: '# alpha\n' });
    await git(['push', '-u', 'origin', 'main'], local);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);
    await git(['clone', remote, upstream]);

    for (const [side, changes] of commits) {
      await commitSkills(side === 'local' ? local : upstream, changes);
      if (side === 'upstream') await git(['push'], upstream);
    }

    const result = await syncVault({ vaultPath: local, pull });

    assert.equal(result.pushed, true);
    assert.equal(Boolean(result.rebasedBeforePush), !pull);
    assert.equal((await git(['status', '--porcelain', '--branch'], local)).stdout.trim(), '## main...origin/main');
    assert.equal((await git(['rev-parse', 'HEAD'], local)).stdout, (await git(['rev-parse', 'main'], remote)).stdout);
    const registry = JSON.parse((await git(['show', 'main:registry.json'], remote)).stdout);
    const names = [...expected.keys()].sort();
    assert.deepEqual(Object.keys(registry.skills), names);
    assert.deepEqual((await git(['ls-tree', '--name-only', 'main:skills'], remote)).stdout.trim().split('\n'), names);
    assert.equal(registry.skills.alpha.updated_at, expected.get('alpha').updated_at);
    for (const [skill, { content, hash }] of expected) {
      const skillPath = `skills/${skill}`;
      assert.equal(registry.skills[skill].path, skillPath);
      assert.equal(registry.skills[skill].hash, hash);
      assert.equal(await readFile(path.join(local, skillPath, 'SKILL.md'), 'utf8'), content);
    }
  });
}

test('a failed resolution leaves the live checkout and a concurrent Git lock untouched', async (t) => {
  const root = await tempDir(t);
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  const other = path.join(root, 'other');
  const skillPath = path.join('skills', 'demo', 'SKILL.md');

  await git(['init', '--bare', remote]);
  await git(['clone', remote, local]);
  await git(['checkout', '-b', 'main'], local);
  await ensureVault(local);
  await mkdir(path.dirname(path.join(local, skillPath)), { recursive: true });
  await writeFile(path.join(local, skillPath), '# Demo\nOriginal\n');
  await writeFile(path.join(local, 'notes.txt'), 'committed notes\n');
  await rebuildRegistry(local);
  await commitAllIfChanged(local, 'initial vault');
  await git(['push', '-u', 'origin', 'main'], local);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);
  await git(['clone', remote, other]);
  await commitFile(other, skillPath, '# Demo\nRemote\n', 'remote edit');
  await git(['push'], other);
  await commitFile(local, skillPath, '# Demo\nLocal\n', 'local edit');
  const beforePull = (await git(['rev-parse', 'HEAD'], local)).stdout;
  await writeFile(path.join(local, 'notes.txt'), 'uncommitted notes\n');
  const indexLock = path.join(local, '.git', 'index.lock');
  const resolverFailure = new Error('cannot rebuild registry');
  for (const lockIndex of [false, true]) {
    const resolveConflicts = async () => {
      if (lockIndex) await writeFile(indexLock, 'held by another Git operation', { flag: 'wx' });
      throw resolverFailure;
    };
    await assert.rejects(pullRebase(local, { resolvable: () => true, resolveConflicts }), (error) => error === resolverFailure);
    if (lockIndex) {
      assert.equal(await readFile(indexLock, 'utf8'), 'held by another Git operation');
      await unlink(indexLock);
    }
    assert.equal((await git(['symbolic-ref', '--short', 'HEAD'], local)).stdout.trim(), 'main');
    assert.equal((await git(['rev-parse', 'HEAD'], local)).stdout, beforePull);
    assert.equal((await git(['ls-files', '--unmerged'], local)).stdout, '');
    assert.equal(await readFile(path.join(local, skillPath), 'utf8'), '# Demo\nLocal\n');
    assert.equal(await readFile(path.join(local, 'notes.txt'), 'utf8'), 'uncommitted notes\n');
  }
});

test('sync publishes a branch only to the vault repository branch it follows', async (t) => {
  const root = await tempDir(t);
  const [vaultPath, remote, unrelated] = ['vault', 'remote.git', 'unrelated.git'].map((name) => path.join(root, name));
  await initGitVault(vaultPath, remote);
  await ensureVault(vaultPath);
  await publishGitVault(vaultPath, remote, 'seed');
  await git(['clone', '--quiet', '--bare', remote, unrelated]);
  await git(['remote', 'add', 'unrelated', unrelated], vaultPath);
  await git(['fetch', '--quiet', 'unrelated'], vaultPath);
  const published = () => Promise.all([remote, unrelated].map((repo) => git(['for-each-ref'], repo).then(({ stdout }) => stdout)));
  const before = await published();

  for (const track of [['--no-track', 'experiment', 'main'], ['--track', 'local', 'main'], ['--track', 'other', 'unrelated/main']]) {
    await git(['switch', '--quiet', 'main'], vaultPath);
    await git(['branch', '--quiet', ...track], vaultPath);
    await git(['switch', '--quiet', track[1]], vaultPath);
    await writeFile(path.join(vaultPath, 'notes.txt'), `${track[1]}\n`);
    await assert.rejects(syncVault({ vaultPath, pull: false }), /does not follow a branch|Cannot check for unpushed commits/);
    assert.deepEqual(await published(), before);
  }

  await git(['remote', 'rename', 'origin', 'vault'], vaultPath);
  await assert.rejects(push(vaultPath), /does not follow a branch/);
  await git(['remote', 'rename', 'vault', 'origin'], vaultPath);
  assert.deepEqual(await published(), before);

  await git(['switch', '--quiet', '-c', 'renamed', '--track', 'origin/main'], vaultPath);
  await writeFile(path.join(vaultPath, 'notes.txt'), 'published\n');
  await syncVault({ vaultPath });
  assert.equal((await git(['show', 'main:notes.txt'], remote)).stdout, 'published\n');

  // Someone can switch branches between the check and the push.
  await git(['switch', '--quiet', '-c', 'draft', '--track', 'origin/main'], vaultPath);
  await writeFile(path.join(vaultPath, 'notes.txt'), 'unchecked\n');
  await git(['commit', '--quiet', '-am', 'draft'], vaultPath);
  await git(['switch', '--quiet', 'renamed'], vaultPath);
  await pushWithPullRebaseRetry(vaultPath, {
    beforePush: async () => {
      const checked = await checkVaultForPush(vaultPath);
      await git(['switch', '--quiet', 'draft'], vaultPath);
      return checked;
    },
  });
  assert.equal((await git(['show', 'main:notes.txt'], remote)).stdout, 'published\n');
});

test('sync checks every pending commit on linear and merged histories before pushing', async (t) => {
  const root = await tempDir();
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  t.after(() => rm(root, { recursive: true, force: true }));

  await git(['init', '--bare', remote]);
  await git(['clone', remote, seed]);
  await ensureVault(seed);
  await writeFile(path.join(seed, 'notes.txt'), 'safe notes\n');
  await git(['add', '-A'], seed);
  await git(['commit', '-m', 'initial vault'], seed);
  await git(['push', '-u', 'origin', 'HEAD:main'], seed);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);

  for (const merged of [false, true]) for (const unsafe of [false, true]) {
    const pending = path.join(root, `clone-${merged}-${unsafe}`);
    await git(['clone', remote, pending]);
    const before = (await git(['rev-parse', 'HEAD'], pending)).stdout;
    if (merged) await git(['switch', '-c', 'notes'], pending);
    await commitFile(pending, 'notes.txt', unsafe ? 'sk-proj-1234567890abcdefghijklmnop\n' : 'draft notes\n', 'draft');
    await commitFile(pending, 'notes.txt', 'safe notes\n', 'finish notes');
    if (merged) {
      await git(['switch', 'main'], pending);
      await git(['merge', '--no-ff', '-m', 'merge notes', 'notes'], pending);
    }
    const sync = syncVault({ vaultPath: pending, pull: false });
    if (unsafe) {
      await assert.rejects(sync, /Pending Git history check failed:[\s\S]*Possible API key/, merged ? 'merged history' : 'linear history');
      assert.equal((await git(['rev-parse', 'main'], remote)).stdout, before);
    } else {
      assert.equal((await sync).pushed, true);
      assert.equal((await git(['rev-parse', 'main'], remote)).stdout, (await git(['rev-parse', 'HEAD'], pending)).stdout);
      assert.equal((await git(['show', 'main:notes.txt'], remote)).stdout, 'safe notes\n');
    }
  }
});

test('approved filesystem destinations and adoption history stay private across conflicting synced reports', async (t) => {
  const root = await tempDir(t);
  const vaultPath = path.join(root, 'vault');
  const deviceId = 'victim';
  const options = { vaultPath, deviceId };
  const approved = path.join(root, 'approved');
  const safeTarget = path.join(approved, 'skills');
  const safeInstructions = path.join(approved, 'AGENTS.md');
  const forgedTarget = path.join(root, 'forged', 'skills');
  const forgedInstructions = path.join(root, 'forged', 'AGENTS.md');
  const forgedReport = {
    targets: {
      codex: { path: forgedTarget, mode: 'copy', scan_path: path.dirname(forgedTarget), auto_adopt: true },
    },
    instructions: { version: 1, agents: { paths: [forgedInstructions], applied_profile: null } },
  };

  await initializeVaultRepo(vaultPath);
  await initializeLocalPathState(options);
  const profile = globalInstructionsVaultPath(vaultPath, 'shared');
  await mkdir(path.dirname(profile), { recursive: true });
  await writeFile(profile, '# Shared\n');
  await writeDesiredDevice(vaultPath, deviceId, { safe: ['codex'] });
  await setGlobalInstructionsProfile({ ...options, profile: 'shared' });
  await mkdir(path.join(vaultPath, 'skills', 'safe'), { recursive: true });
  await writeFile(path.join(vaultPath, 'skills', 'safe', 'SKILL.md'), '# Safe\n');
  await rebuildRegistry(vaultPath);

  await t.test('without local approval nothing is projected', async () => {
    await writeReportedDevice(vaultPath, deviceId, forgedReport);
    assert.equal((await applyGlobalInstructions(options)).pending, true);
    await applyLinks(options);
    const local = await loadLocalDevice(vaultPath, deviceId);
    assert.deepEqual(local.targets, {});
    assert.deepEqual(local.instructions.agents.paths, []);
    assert.equal(await exists(forgedInstructions), false);
    assert.equal(await exists(forgedTarget), false);
  });

  const approvedTarget = { path: safeTarget, mode: 'symlink', scan_path: approved, auto_import: true };
  await addTarget({
    ...options,
    name: 'codex',
    targetPath: safeTarget,
    mode: 'symlink',
    scanPath: approved,
    autoImport: true,
  });
  const localSkill = path.join(safeTarget, 'existing', 'SKILL.md');
  await mkdir(path.dirname(localSkill), { recursive: true });
  await writeFile(localSkill, '# Existing\n');
  await scanTargets(options);
  await selectGlobalInstructionsProfile({ ...options, profile: 'shared', targetPaths: [safeInstructions] });

  await t.test('publication shares status and no private paths', async () => {
    await git(['add', '-A'], vaultPath);
    const reported = JSON.parse(await readFile(path.join(vaultPath, 'state', 'victim.json'), 'utf8'));
    assert.deepEqual(reported.targets.codex, { auto_adopt: true });
    assert.deepEqual(reported.detected.codex, [{ name: 'existing', in_vault: false }]);
    assert.deepEqual(reported.instructions.agents, { applied_profile: 'shared' });
    assert.equal(JSON.stringify(reported).includes(root), false);
    assert.equal((await git(['diff', '--cached'], vaultPath)).stdout.includes(root), false);
  });

  await t.test('after approval, conflicting settings and absent targets leave local settings intact', async () => {
    await writeReportedDevice(vaultPath, deviceId, {
      targets: { codex: { ...forgedReport.targets.codex, auto_adopt: false } },
    });
    await applyLinks(options);
    assert.deepEqual((await loadLocalDevice(vaultPath, deviceId)).targets.codex, approvedTarget);
    assert.equal((await lstat(path.join(safeTarget, 'safe'))).isSymbolicLink(), true);
    assert.equal(await exists(forgedTarget), false);
    await writeReportedDevice(vaultPath, deviceId);
    assert.deepEqual((await loadLocalDevice(vaultPath, deviceId)).targets.codex, approvedTarget);
  });

  await t.test('empty synced detection cannot reset the baseline for an approved target', async () => {
    await writeReportedDevice(vaultPath, deviceId, {
      targets: { codex: { path: safeTarget, mode: 'symlink', auto_adopt: true } },
    });
    assert.deepEqual((await autoImportNewLocalSkills(options)).adopted, []);
    assert.equal(await readFile(localSkill, 'utf8'), '# Existing\n');
    assert.equal((await loadRegistry(vaultPath)).skills.existing, undefined);
  });
});

for (const directory of ['devices', 'state']) for (const callerHasClaude of [false, true]) {
  test(`legacy instruction paths in ${directory}/ are pinned before pulling a changed report ${callerHasClaude ? 'with' : 'without'} Claude on the caller's PATH`, async (t) => {
    const root = await tempDir(t);
    const remote = path.join(root, 'remote.git');
    const first = path.join(root, 'first');
    const victim = path.join(root, 'victim');
    const other = path.join(root, 'other');
    const safe = path.join(root, 'approved', 'AGENTS.md');
    const forged = path.join(root, 'forged', 'AGENTS.md');
    const deviceId = 'victim';
    const historicalManifest = path.join(directory, `${deviceId}.json`);
    async function writeLegacyPath(vault, instructionPath) {
      await writeFile(path.join(vault, historicalManifest), JSON.stringify({
        version: 1, device_id: deviceId, display_name: deviceId, installed: {}, targets: {},
        instructions: { version: 1, agents: { paths: [instructionPath], applied_profile: null } },
      }));
    }

    await git(['init', '--bare', remote]);
    await git(['clone', remote, first]);
    await ensureVault(first);
    const profile = globalInstructionsVaultPath(first, 'shared');
    await mkdir(path.dirname(profile), { recursive: true });
    await writeFile(profile, '# Shared\n');
    if (directory === 'state') await writeDesiredDevice(first, deviceId);
    await writeLegacyPath(first, safe);
    await setGlobalInstructionsProfile({ vaultPath: first, deviceId, profile: 'shared' });
    await git(['add', '-A'], first);
    await git(['commit', '-m', 'initial vault'], first);
    await git(['push', '-u', 'origin', 'HEAD:main'], first);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);

    await git(['clone', remote, victim]);
    await git(['clone', remote, other]);
    await writeLegacyPath(other, forged);
    await git(['add', historicalManifest], other);
    await git(['commit', '-m', 'change reported path'], other);
    await git(['push'], other);
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    for (const command of ['git', 'sh']) {
      await symlink((await run('sh', ['-c', `command -v ${command}`])).stdout.trim(), path.join(bin, command));
    }
    const callerBin = path.join(root, 'caller-bin');
    const callerHome = path.join(root, 'caller-home');
    const callerInstructions = path.join(callerHome, '.claude', 'CLAUDE.md');
    await mkdir(callerBin);
    await mkdir(path.dirname(callerInstructions), { recursive: true });
    // Matching contents would allow a Claude-enabled sync to replace the file with a profile link.
    await writeFile(callerInstructions, '# Shared\n');
    if (callerHasClaude) {
      await writeFile(path.join(callerBin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const originalEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
    try {
      Object.assign(process.env, { PATH: [callerBin, bin].join(path.delimiter), HOME: callerHome });
      assert.equal(await commandExists('claude'), callerHasClaude);

      // Only Git and sh should be visible during the legacy-path sync.
      Object.assign(process.env, { PATH: bin, HOME: root });
      await syncVault({
        vaultPath: victim,
        deviceId,
        pull: true,
        pushChanges: false,
      });
    } finally {
      Object.assign(process.env, originalEnv);
    }
    const local = await loadLocalDevice(victim, deviceId);

    assert.deepEqual(local.instructions.agents.paths, [safe]);
    assert.equal((await lstat(safe)).isSymbolicLink(), true);
    assert.equal(await readFile(safe, 'utf8'), '# Shared\n');
    assert.equal(await exists(forged), false);
    assert.equal(await exists(path.join(root, '.claude', 'CLAUDE.md')), false);
    assert.equal((await lstat(callerInstructions)).isFile(), true);
    assert.equal(await readFile(callerInstructions, 'utf8'), '# Shared\n');
  });
}

for (const linked of [false, true]) {
  test(`a ${linked ? 'linked' : 'main'} worktree keeps private state outside the index and refuses a trackable copy`, async (t) => {
    const root = await tempDir(t);
    const main = path.join(root, 'main');
    const vault = linked ? path.join(root, 'linked') : main;
    await initializeVaultRepo(main);
    await commitAllIfChanged(main, 'initial vault');
    if (linked) await git(['worktree', 'add', '-b', 'linked', vault], main);
    const head = (await git(['rev-parse', 'HEAD'], vault)).stdout;
    await initializeLocalPathState({ vaultPath: vault, deviceId: 'local' });
    const privatePath = await gitPrivatePath(vault, 'local', 'devices', 'local.json');
    const contents = await readFile(privatePath, 'utf8');
    assert.equal(JSON.parse(contents).device_id, 'local');
    if (linked) assert.equal(privatePath.startsWith(`${vault}${path.sep}`), false);
    assert.equal((await git(['status', '--porcelain'], vault)).stdout, '');

    const fallback = path.join('.skillsync-local', 'devices', 'local.json');
    await mkdir(path.dirname(path.join(vault, fallback)), { recursive: true });
    await writeFile(path.join(vault, fallback), contents);
    for (const staged of [false, true]) {
      if (staged) await git(['add', fallback], vault);
      await assert.rejects(syncVault({ vaultPath: vault, pull: false }), /Reserved local state path in Git-backed vault/);
      assert.equal((await git(['rev-parse', 'HEAD'], vault)).stdout, head);
      assert.equal((await git(['ls-files', '--', fallback], vault)).stdout.trim(), staged ? fallback : '');
      assert.equal(await readFile(path.join(vault, fallback), 'utf8'), contents);
    }
  });
}

test('invalid private local path state fails closed', async () => {
  const root = await tempDir();
  const vault = path.join(root, 'vault');
  const deviceId = 'macbook';

  await initializeVaultRepo(vault);
  await initializeLocalPathState({ vaultPath: vault, deviceId });
  const privatePath = await gitPrivatePath(vault, 'local', 'devices', `${deviceId}.json`);
  await writeFile(privatePath, `${JSON.stringify({
    version: 999,
    device_id: deviceId,
    targets: {},
    detected: {},
    instructions: { paths: [], auto_paths: [] },
  })}\n`);

  await assert.rejects(
    () => loadLocalDevice(vault, deviceId),
    /Unsupported local device path state version/,
  );
  await assert.rejects(
    () => migrateLegacyLocalPathState({ vaultPath: vault, deviceId }),
    /Unsupported local device path state version/,
  );
});

test('push checks reject new Claude marketplace credentials even after a later commit removes them', async (t) => {
  const root = await tempDir(t);
  const upstream = path.join(root, 'upstream');
  const local = path.join(root, 'local');
  await initializeVaultRepo(upstream);
  const directory = 'plugins/claude/profiles';
  await mkdir(path.join(upstream, directory), { recursive: true });
  const legacy = JSON.stringify({ plugins: ['notes@team'], marketplaces: { team: 'https://me:synthetic-password@example.org/team' } });
  await commitFile(upstream, directory + '/legacy.json', legacy, 'legacy profile');
  await git(['clone', upstream, local]);
  await ensureVault(local);
  await commitFile(local, 'notes.txt', 'ordinary change', 'unrelated edit');
  await checkVaultForPush(local);

  const file = directory + '/new.json';
  await commitFile(local, file, legacy, 'add unsafe profile');
  const blocked = () => assert.rejects(checkVaultForPush(local), (error) => {
    assert.match(error.message, /marketplace.*plugins\/claude\/profiles\/new.json/);
    assert.doesNotMatch(error.message, /synthetic-password/);
    return true;
  });
  await blocked();
  await commitFile(local, file, '{}', 'clear unsafe source');
  await blocked();
});

test('the first push checks each report and assignment after a large multilingual report', async (t) => {
  const vault = await tempDir(t);
  await initializeVaultRepo(vault);
  for (const directory of ['plugins/state', 'globals/assignments', 'globals/agents']) {
    await mkdir(path.join(vault, directory), { recursive: true });
  }
  const report = 'plugins/state/office.json';
  const profile = 'team[1]';
  await writeFile(path.join(vault, 'globals/agents', profile + '.md'), 'Shared instructions\n');
  await writeFile(path.join(vault, 'globals/assignments/desk.json'), JSON.stringify({ profile }));
  await writeFile(path.join(vault, 'globals/assignments/work.json'), JSON.stringify({ profile: 'other' }));
  await writeFile(path.join(vault, 'plugins/state/laptop.json'), JSON.stringify({
    installed: ['café'.repeat(64 * 1024)],
  }, null, 2));
  await writeFile(path.join(vault, report), '');
  await commitAllIfChanged(vault, 'initial reports');
  await assert.rejects(checkVaultForPush(vault), (error) => {
    assert.equal(error.code, 'SKILLSYNC_CHECK_FAILED');
    assert.match(error.message, /Invalid JSON: plugins\/state\/office\.json/);
    assert.match(error.message, /work\.json refers to a missing profile: other/);
    assert.doesNotMatch(error.message, /desk\.json|laptop\.json/);
    return true;
  });
  await writeFile(path.join(vault, 'globals/agents/other.md'), 'Other instructions\n');
  await writeFile(path.join(vault, report), '{}');
  await commitAllIfChanged(vault, 'repair the pending reports');
  await checkVaultForPush(vault);
});
