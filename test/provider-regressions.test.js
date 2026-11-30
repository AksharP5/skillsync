import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

test('a vault on an unborn branch has no pending commits', async (t) => {
  const vault = await fixture(t);
  await git(['init'], vault);
  assert.deepEqual(await checkPendingGitHistory(vault), { commits: 0 });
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

test('source discovery skips a SKILL.md directory and finds regular skill files', async (t) => {
  const source = await fixture(t);
  await mkdir(path.join(source, 'invalid', 'SKILL.md'), { recursive: true });
  await mkdir(path.join(source, 'valid'));
  await writeFile(path.join(source, 'valid', 'SKILL.md'), '# Real skill\n');
  assert.deepEqual((await discoverSkillFolders(source)).map(({ name }) => name), ['valid']);
});

test('daemon invocation keeps PATH directory whitespace and resolves relative installations', async (t) => {
  const directory = await fixture(t);
  const bin = path.join(directory, 'bin ');
  await mkdir(bin);
  const command = path.join(bin, 'skillsync');
  await writeFile(command, '#!/bin/sh\n', { mode: 0o755 });
  const pathValue = path.relative(process.cwd(), bin);
  assert.deepEqual(await daemonInvocation({ pathValue, cliPath: '/checkout/cli.js' }), {
    command,
    args: ['daemon'],
  });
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
