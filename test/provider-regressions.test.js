import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { checkPendingGitHistory, checkVault } from '../src/core/check.js';
import { commitAllIfChanged, git, gitPrivatePath, pullRebase } from '../src/core/git.js';
import { assignPluginProfile, loadLocalPluginState, savePluginProfile } from '../src/core/plugins.js';
import { daemonInvocation, renderSystemdUserService } from '../src/core/service.js';
import { discoverSkillFolders, importSourceForAgent } from '../src/core/source.js';
import { syncVault } from '../src/core/sync.js';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'skillsync-provider-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('pending history starts at the first commit on each branch, including an orphan', async (t) => {
  const vault = await fixture(t);
  await git(['init', '-b', 'main'], vault);
  await git(['config', 'user.name', 'SkillSync Test'], vault);
  await git(['config', 'user.email', 'test@example.invalid'], vault);
  for (const branch of ['main', 'orphan']) {
    if (branch === 'orphan') await git(['switch', '--orphan', branch], vault);
    assert.deepEqual(await checkPendingGitHistory(vault), { commits: 0 });
    const filename = `${branch}.txt`;
    await writeFile(path.join(vault, filename), `${branch} notes\n`);
    assert.deepEqual(await checkPendingGitHistory(vault), { commits: 0 });
    await git(['add', '--', filename], vault);
    assert.deepEqual(await checkPendingGitHistory(vault), { commits: 0 });
    await git(['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', branch], vault);
    assert.equal((await git(['show', `HEAD:${filename}`], vault)).stdout, `${branch} notes\n`);
    assert.deepEqual(await checkPendingGitHistory(vault), { commits: 1 });
  }
});

test('vault validation reports metadata with the wrong file type', async (t) => {
  const vault = await fixture(t);
  await mkdir(path.join(vault, 'registry.json'));
  await writeFile(path.join(vault, 'skills'), 'Expected to be a directory\n');
  await writeFile(path.join(vault, 'state'), '{}\n');
  await writeFile(path.join(vault, 'vault.json'), '{"version":1,"policies":{"delete_unassigned_skills":false}}\n');

  await assert.rejects(checkVault(vault), (error) => {
    assert.equal(error.code, 'SKILLSYNC_CHECK_FAILED');
    assert.match(error.message, /Missing or invalid JSON: registry\.json/);
    assert.match(error.message, /Expected directory: skills/);
    assert.match(error.message, /Expected directory: state/);
    return true;
  });
});

for (const linked of [false, true]) {
  test(`sync leaves a user rebase intact before and after staging a resolution in a ${linked ? 'linked' : 'main'} worktree`, async (t) => {
    const root = await fixture(t);
    const main = path.join(root, 'main');
    const topic = linked ? path.join(root, 'linked') : main;
    await git(['init', '-b', 'main', main]);
    await git(['config', 'user.email', 'test@example.invalid'], main);
    await git(['config', 'user.name', 'SkillSync Test'], main);
    await writeFile(path.join(main, 'notes.txt'), 'original\n');
    await commitAllIfChanged(main, 'original');
    if (linked) await git(['worktree', 'add', '-b', 'topic', topic], main);
    else await git(['switch', '-c', 'topic'], main);
    const file = path.join(topic, 'notes.txt');
    await writeFile(file, 'topic\n');
    await commitAllIfChanged(topic, 'topic edit');
    if (!linked) await git(['switch', 'main'], main);
    await writeFile(path.join(main, 'notes.txt'), 'main\n');
    await commitAllIfChanged(main, 'main edit');
    if (!linked) await git(['switch', 'topic'], main);
    await assert.rejects(git(['rebase', 'main'], topic));

    for (const resolved of [false, true]) {
      if (resolved) {
        await writeFile(file, 'resolved\n');
        await git(['add', '--', 'notes.txt'], topic);
      }
      const content = await readFile(file, 'utf8');
      const index = (await git(['ls-files', '--stage'], topic)).stdout;
      assert.equal((await git(['ls-files', '--unmerged'], topic)).stdout === '', resolved);
      for (const operation of [
        () => pullRebase(topic),
        () => commitAllIfChanged(topic, 'sync'),
        () => syncVault({ vaultPath: topic, pull: false }),
      ]) {
        await assert.rejects(operation, /rebase is already in progress|[Uu]nresolved Git conflicts/);
        assert.equal((await git(['ls-files', '--stage'], topic)).stdout, index);
        assert.equal(await readFile(file, 'utf8'), content);
      }
    }
    await git(['-c', 'core.editor=true', 'rebase', '--continue'], topic);
    assert.equal((await git(['show', 'HEAD:notes.txt'], topic)).stdout, 'resolved\n');
  });
}

for (const outcome of ['successful', 'failed']) {
  test(`a ${outcome} daily update lets another sync run and preserves its install failure`, async (t) => {
    const vaultPath = await fixture(t);
    const agent = 'claude';
    const deviceId = 'device';
    const installed = 'other@anthropic-plugin-directory';
    const missing = 'deploy@anthropic-plugin-directory';
    await git(['init', '-b', 'main'], vaultPath);
    const local = await gitPrivatePath(vaultPath, 'plugins');
    await mkdir(local, { recursive: true });
    await writeFile(path.join(local, 'claude.json'), JSON.stringify({
      version: 1, update_failure: 'previous daily update failure',
    }));
    const profile = { vaultPath, agent, name: 'shared' };
    await savePluginProfile({ ...profile, plugins: [installed] });
    await assignPluginProfile({ vaultPath, profile: 'shared', deviceId, agent });

    let installs = 0;
    let updates = 0;
    const options = {
      vaultPath, deviceId, pull: false, pushChanges: false,
      pluginCommands: {
        commandAvailable: async (command) => command === 'claude',
        claudeConfigDir: vaultPath,
        runCommand: async (_command, args) => {
          if (args[1] === 'list') {
            return { stdout: JSON.stringify([{ id: installed, enabled: true, scope: 'user' }]) };
          }
          if (args[1] === 'install') {
            installs++;
            throw new Error('Installation unavailable');
          }
          if (args[1] === 'update') {
            updates++;
            await savePluginProfile({ ...profile, plugins: [installed, missing] });
            await syncVault(options);
            if (outcome === 'failed') throw new Error('Update unavailable');
          }
          return { stdout: '[]' };
        },
      },
    };
    const result = await syncVault({ ...options, updatePlugins: true });
    assert.equal(updates, 1);
    assert.equal(installs, 1, 'the second sync runs while the updater is active');
    const errors = outcome === 'failed'
      ? [`Could not update ${installed}; update it from Claude Code /plugin`]
      : [];
    assert.deepEqual(result.claudePlugins.errors, errors);
    const state = await loadLocalPluginState(vaultPath, agent);
    assert.deepEqual(state.update_errors, errors);
    assert.ok(state.failed[missing]);

    await syncVault({ ...options, updatePlugins: true });
    assert.equal(updates, 1, 'the daily update was recorded');
    assert.equal(installs, 1, 'the next background sync remembers the failed install');
  });
}

test('import rejects names inherited from Object.prototype', () => {
  for (const name of ['constructor', '__proto__']) {
    assert.throws(() => importSourceForAgent(name), /Usage: skillsync import/);
  }
});

test('source discovery skips marker directories and links while finding neighboring skills', async (t) => {
  const source = await fixture(t);
  for (const folder of ['invalid/SKILL.md/decoy', 'invalid/child', 'valid', 'valid/nested']) {
    await mkdir(path.join(source, folder), { recursive: true });
    await writeFile(path.join(source, folder, 'SKILL.md'), '# Real skill\n');
  }
  await mkdir(path.join(source, 'linked-marker'));
  await symlink(path.join('..', 'valid', 'SKILL.md'), path.join(source, 'linked-marker', 'SKILL.md'));
  await symlink('valid', path.join(source, 'linked-folder'), 'dir');
  for (const fullDepth of [false, true]) {
    const skills = await discoverSkillFolders(source, { fullDepth });
    const expected = fullDepth ? ['invalid/child', 'valid', 'valid/nested'] : ['invalid/child', 'valid'];
    assert.deepEqual(skills.map(({ relative }) => relative).sort(), expected);
  }
});

test('daemon invocation keeps PATH directory whitespace and resolves relative installations', async (t) => {
  const directory = await fixture(t);
  const plain = path.join(directory, 'bin');
  const spaced = path.join(directory, 'bin ');
  for (const bin of [plain, spaced]) {
    await mkdir(bin);
    await writeFile(path.join(bin, 'skillsync'), '#!/bin/sh\n', { mode: 0o755 });
  }
  for (const directories of [[plain, spaced], [spaced, plain]]) {
    for (const relative of [false, true]) {
      const entries = relative ? directories.map((bin) => path.relative(process.cwd(), bin)) : directories;
      const pathValue = entries.join(path.delimiter);
      assert.deepEqual(await daemonInvocation({ pathValue, cliPath: '/checkout/cli.js' }), {
        command: path.join(directories[0], 'skillsync'),
        args: ['daemon'],
      });
    }
  }
});

test('systemd keeps control characters inside their quoted values', () => {
  const unit = renderSystemdUserService({
    command: '/opt/tools/bin/skillsync',
    args: ['/checkout/line\nbreak\rwith\ttab/cli.js', 'daemon'],
    pathValue: '/opt/tools/with\nnewline/bin',
  });
  assert.ok(unit.includes('ExecStart="/opt/tools/bin/skillsync" "/checkout/line\\nbreak\\rwith\\ttab/cli.js" "daemon"\n'));
  assert.ok(unit.includes('Environment="PATH=/opt/tools/bin:/opt/tools/with\\nnewline/bin:'));
});
